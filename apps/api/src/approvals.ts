import {
  APPROVAL_SECONDS, type ApprovalTerms, type Decision, type TransactionRequest, approvalKey, encodeApproval, normalizeSignature, probeApproval, recoverSafeSigner, safeTypedData,
} from "@wally/shared";
import { type Hex, type PublicClient, hashTypedData, isAddressEqual } from "viem";
import { APPROVAL_TX, approvalLive, approvalStatus, cancelApprovals, lockWallet } from "./approval-state";
import type { User } from "./auth";
import { fromChain } from "./chain";
import { type Db, type Queryable, address, audit, bytes, enqueue, hex, newId, transaction, violated } from "./db";
import { readExpected, serializeSafeTx } from "./delegations";
import { ApiError, conflict, notFound, unprocessable } from "./errors";
import { decide } from "./transactions";
import { type Caller, type WalletRow, findWallet } from "./wallets";

/** Too little time to sign, send and confirm. */
const MIN_SECONDS = 60;

const SELECT = `SELECT ap.*, ${APPROVAL_TX} AS seen_tx, t.request, t.outcome, t.reasons, p.version, g.name AS agent_name, g.signer_address, w.name AS wallet_name
  FROM approvals ap JOIN transactions t ON t.id = ap.transaction_id JOIN policies p ON p.delegation_id = ap.delegation_id JOIN agents g ON g.id = ap.agent_id JOIN wallets w ON w.id = ap.wallet_id`;

const approvalView = (row: any) => {
  const { type, token, to, amount } = row.request as TransactionRequest;
  return {
    id: row.id as string, walletId: row.wallet_id as string, walletName: row.wallet_name as string, transactionId: row.transaction_id as string,
    agentId: row.agent_id as string, agentName: row.agent_name as string, agentAddress: address(row.signer_address), policyVersion: row.version as number,
    /** What the agent asked for, and the exact call that Wally built from it. */
    request: { type, token: token ?? null, to: to ?? null, amount: amount ?? null }, call: { to: address(row.call_to), data: hex(row.call_data), value: "0" },
    decision: { outcome: row.outcome, reasons: row.reasons } as Decision,
    /** The agent's own words. Nothing checks them. */
    reason: row.reason as string | null,
    status: approvalStatus(row.status, row.expires_at), expiresAt: row.expires_at as Date, createdAt: row.created_at as Date,
    decidedAt: row.decided_at as Date | null, note: row.decision_note as string | null, signedUntil: row.signed_until as Date | null, safeTxHash: row.safe_tx_hash ? hex(row.safe_tx_hash) : null,
    failureCode: row.failure_code as string | null, txHash: row.seen_tx ? hex(row.seen_tx) : null, settledAt: row.settled_at as Date | null,
    /** Wally no longer sends it, but anyone who already has the owner's signature could until `signedUntil`. */
    signatureLive: approvalLive(row.status, row.signed_until, row.failure_code),
  };
};
export type ApprovalView = ReturnType<typeof approvalView>;

/** The owner sees the wallet's requests. An agent sees only its own. Anything else looks like it does not exist. */
const VISIBLE = "w.project_id = $1 AND (w.owner_user_id = $2 OR ap.agent_id = $3)";
const visibleTo = (caller: Caller) => [caller.projectId, caller.kind === "user" ? caller.userId : null, caller.kind === "agent" ? caller.agentId : null];

async function findApproval(q: Queryable, caller: Caller, id: string, lock = "") {
  const { rows: [row] } = await q.query(`${SELECT} WHERE ${VISIBLE} AND ap.id = $4 ${lock}`, [...visibleTo(caller), id]);
  if (!row) throw notFound("Approval");
  return row;
}
export const getApproval = async (q: Queryable, caller: Caller, id: string) => approvalView(await findApproval(q, caller, id));

export async function listApprovals(db: Db, caller: Caller, by: { walletId?: string; open?: boolean; limit: number; cursor?: string }) {
  if (by.walletId) await findWallet(db, caller, by.walletId);
  const { rows } = await db.query(
    `${SELECT} WHERE ${VISIBLE} AND ($4::text IS NULL OR ap.wallet_id = $4)
     AND ($5::boolean IS NOT TRUE OR ap.status IN ('APPROVED', 'EXECUTING') OR (ap.status = 'PENDING' AND ap.expires_at > now()))
     AND ($6::text IS NULL OR (ap.created_at, ap.id) < (SELECT c.created_at, c.id FROM approvals c WHERE c.id = $6))
     ORDER BY ap.created_at DESC, ap.id DESC LIMIT $7`, [...visibleTo(caller), by.walletId ?? null, by.open ?? null, by.cursor ?? null, by.limit + 1]);
  const page = rows.slice(0, by.limit);
  return { data: page.map(approvalView), nextCursor: rows.length > by.limit ? page.at(-1)!.id as string : null };
}

function requirePending(row: any) {
  const status = approvalStatus(row.status, row.expires_at);
  if (status === "EXPIRED") throw conflict("approval_expired", "This request was not decided in time. The agent has to ask again.");
  if (status !== "PENDING") throw conflict("approval_wrong_status", "This request was already decided, withdrawn or cancelled.");
}

/** Asks the evaluator again, because the policy, the budgets and the agent can all have changed since the request. */
async function requireStillPossible(q: Queryable, chain: PublicClient, wallet: WalletRow, row: any) {
  const { row: policy, decision } = await decide(q, chain, wallet, row.agent_id, row.request);
  if (policy && policy.delegation_id !== row.delegation_id) throw conflict("policy_changed", "The policy changed since this request. The agent has to ask again.");
  if (decision.outcome !== "REQUIRES_APPROVAL" && decision.outcome !== "ALLOWED") {
    throw new ApiError(409, "approval_not_possible", `The policy does not permit this now. ${decision.reasons.map((r) => r.message).join(" ")}`, { reasons: decision.reasons });
  }
}

/** What the owner's signature stands for, from the stored request alone. */
export const termsOf = (wallet: WalletRow, row: { id: string; version: number; signer_address: Buffer; call_to: Buffer; call_data: Buffer }, validUntil: Date): ApprovalTerms => ({
  chainId: wallet.chain_id, safe: address(wallet.address), agent: address(row.signer_address), version: row.version, request: approvalKey(row.id),
  deadline: Math.floor(validUntil.getTime() / 1000), call: { to: address(row.call_to), data: hex(row.call_data) },
});
export const approvalHash = (terms: ApprovalTerms, nonce: bigint) => hashTypedData(safeTypedData(terms.chainId, terms.safe, encodeApproval(terms, nonce)));

/** Builds the exact transaction to sign, after checking that the chain would accept it now. */
export async function prepareApproval(db: Db, chain: PublicClient, user: User, id: string) {
  const row = await findApproval(db, user, id);
  requirePending(row);
  const wallet = await findWallet(db, user, row.wallet_id);
  await requireStillPossible(db, chain, wallet, row);
  const [{ safe }, block] = await Promise.all([readExpected(chain, wallet), fromChain(() => chain.getBlock())]);
  const now = Number(block.timestamp);
  const deadline = Math.min(Math.floor(row.expires_at.getTime() / 1000), now + APPROVAL_SECONDS);
  if (deadline < now + MIN_SECONDS) throw conflict("approval_expired", "Too little time is left to carry this out. The agent has to ask again.");
  const validUntil = new Date(deadline * 1000);
  const terms = termsOf(wallet, row, validUntil);
  const answer = await fromChain(() => probeApproval(chain, terms));
  if (answer !== "allowed") throw new ApiError(409, "approval_not_possible", `The wallet's rules refuse this now (${answer}).`, { reasons: [{ code: answer, message: "The contracts refused it." }] });

  const tx = encodeApproval(terms, safe.nonce);
  const safeTxHash = approvalHash(terms, safe.nonce);
  await transaction(db, async (q) => {
    await lockWallet(q, wallet.id);
    requirePending(await findApproval(q, user, id, "FOR UPDATE OF ap"));
    await q.query(
      `INSERT INTO owner_actions (id, wallet_id, delegation_id, kind, approval_id, valid_until, safe_nonce, safe_tx, safe_tx_hash) VALUES ($1, $2, $3, 'approve_transaction', $4, $5, $6, $7, $8)
       ON CONFLICT (approval_id) WHERE status IN ('awaiting_signature', 'queued', 'submitted')
       DO UPDATE SET valid_until = excluded.valid_until, safe_nonce = excluded.safe_nonce, safe_tx = excluded.safe_tx, safe_tx_hash = excluded.safe_tx_hash, updated_at = now()`,
      [newId("act"), wallet.id, row.delegation_id, id, validUntil, safe.nonce.toString(), serializeSafeTx(tx), bytes(safeTxHash)]);
  });
  return { safeTx: serializeSafeTx(tx), safeTxHash, chainId: terms.chainId, safeAddress: terms.safe, validUntil };
}

const changed = () => conflict("approval_changed", "The transaction changed. Review and sign it again.");

/** The owner's signature is the approval. What is stored here only tells the worker to send it. */
export async function approve(db: Db, chain: PublicClient, user: User, id: string, input: { safeTxHash: Hex; signature: Hex }) {
  const row = await findApproval(db, user, id);
  requirePending(row);
  const wallet = await findWallet(db, user, row.wallet_id);
  const { rows: [action] } = await db.query("SELECT * FROM owner_actions WHERE approval_id = $1 AND status = 'awaiting_signature'", [id]);
  if (!action || hex(action.safe_tx_hash) !== input.safeTxHash.toLowerCase()) throw changed();
  const terms = termsOf(wallet, row, action.valid_until), nonce = BigInt(action.safe_nonce);
  // Built again from the request, so that nothing written to the database in between can be signed.
  if (approvalHash(terms, nonce) !== input.safeTxHash.toLowerCase()) throw changed();
  const signer = await recoverSafeSigner(terms.chainId, terms.safe, encodeApproval(terms, nonce), input.signature).catch(() => null);
  if (!signer || !isAddressEqual(signer, address(wallet.owner_address))) throw unprocessable("invalid_signature", "That signature is not from the wallet's owner.");
  // The owner recorded here is not enough. The chain decides who owns the wallet.
  const [{ safe }, block] = await Promise.all([readExpected(chain, wallet), fromChain(() => chain.getBlock())]);
  if (safe.nonce !== nonce) throw conflict("safe_nonce_stale", "The wallet made another transaction since. Review and sign it again.");
  if (Number(block.timestamp) >= terms.deadline) throw conflict("safe_nonce_stale", "The time to sign ran out. Review and sign it again.");

  try {
    return await transaction(db, async (q) => {
      // The same lock that payments take, so that an approval and a payment cannot both count on the same money.
      const locked = await findWallet(q, user, wallet.id, "FOR UPDATE OF w");
      const now = await findApproval(q, user, id, "FOR UPDATE OF ap");
      requirePending(now);
      await requireStillPossible(q, chain, locked, now);
      await q.query("UPDATE approvals SET status = 'APPROVED', decided_by = $2, decided_at = now(), signed_until = $3, safe_tx_hash = $4, updated_at = now() WHERE id = $1", [id, user.userId, action.valid_until, action.safe_tx_hash]);
      const { rowCount } = await q.query("UPDATE owner_actions SET status = 'queued', signature = $3, updated_at = now() WHERE id = $1 AND status = 'awaiting_signature' AND safe_tx_hash = $2",
        [action.id, action.safe_tx_hash, bytes(normalizeSignature(input.signature))]);
      if (!rowCount) throw changed();
      await enqueue(q, "owner_action", action.id);
      await audit(q, { projectId: user.projectId, walletId: wallet.id, type: "approval.approved", actor: { type: "user", id: user.userId },
        data: { approvalId: id, transactionId: row.transaction_id, safeTxHash: input.safeTxHash, callHash: hex(row.call_hash), policyVersion: row.version, signedUntil: action.valid_until } });
      return getApproval(q, user, id);
    });
  } catch (error) {
    if (violated(error) === "one_owner_action_in_flight") throw conflict("owner_action_in_progress", "Another signed action for this wallet is still in progress. Try again when it has finished.");
    throw error;
  }
}

/** Needs no wallet signature: without one from the owner there is nothing that could run. */
export async function reject(db: Db, user: User, id: string, note: string | null) {
  const { wallet_id } = await findApproval(db, user, id);
  return transaction(db, async (q) => {
    await lockWallet(q, wallet_id);
    const row = await findApproval(q, user, id, "FOR UPDATE OF ap");
    requirePending(row);
    await q.query("UPDATE approvals SET status = 'REJECTED', decided_by = $2, decided_at = now(), decision_note = $3, settled_at = now(), updated_at = now() WHERE id = $1", [id, user.userId, note]);
    await q.query("UPDATE owner_actions SET status = 'cancelled', updated_at = now() WHERE approval_id = $1 AND status = 'awaiting_signature'", [id]);
    await audit(q, { projectId: user.projectId, walletId: row.wallet_id, type: "approval.rejected", actor: { type: "user", id: user.userId }, data: { approvalId: id, transactionId: row.transaction_id, note } });
    return getApproval(q, user, id);
  });
}

/** The agent can withdraw a request nobody decided on. The owner can also stop one that was signed but not sent. */
export async function cancelApproval(db: Db, caller: Caller, id: string) {
  const { wallet_id } = await findApproval(db, caller, id);
  return transaction(db, async (q) => {
    await lockWallet(q, wallet_id);
    const row = await findApproval(q, caller, id, "FOR UPDATE OF ap");
    if (caller.kind === "agent" || row.status !== "APPROVED") requirePending(row);
    await (caller.kind === "agent" ? cancelApprovals(q, { id }, "withdrawn_by_agent", { type: "agent", id: caller.agentId }, ["PENDING"]) : cancelApprovals(q, { id }, "cancelled_by_owner", { type: "user", id: caller.userId }));
    return getApproval(q, caller, id);
  });
}
