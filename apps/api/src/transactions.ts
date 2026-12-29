import { createHash } from "node:crypto";
import {
  type Decision, type PolicyRules, type TransactionRequest, agentTypedData, encodePolicyCall, encodeTransfer, evaluate, findToken, limitsMatch,
  normalizeSignature, parseAmount, predictRoles, probeDelegation, recoverAgentSigner,
} from "@wally/shared";
import { type Address, type Hex, type PublicClient, getAddress, hashTypedData, isAddressEqual, keccak256, toHex } from "viem";
import { APPROVAL_TX, approvalLive, approvalStatus, expireApprovals, openApproval } from "./approval-state";
import type { Agent } from "./auth";
import { fromChain } from "./chain";
import { type Db, type Queryable, address, audit, bytes, enqueue, hex, newId, transaction } from "./db";
import { OPEN_REMOVAL, forProbe } from "./delegations";
import { conflict, notFound, unprocessable } from "./errors";
import { currentPolicy, readBudgets, readReservations } from "./policies";
import { type Caller, type WalletRow, findWallet } from "./wallets";

const SIGN_MINUTES = 5;
/** A payment must not reach the chain just after the policy ends. */
const EXPIRY_MARGIN = 60;
export const MAX_OPEN = 20;

const HOUR = 3_600_000;
/** How long a request waits for the owner. */
const WAIT = { min: HOUR / 6, usual: 24 * HOUR, max: 7 * 24 * HOUR };

const SELECT = `SELECT t.*, p.version, ap.id AS approval_id, ap.status AS approval_status, ap.expires_at AS approval_expires_at, ap.failure_code AS approval_failure, ap.settled_at AS approval_settled_at,
  ap.signed_until, ${APPROVAL_TX} AS approval_tx FROM transactions t LEFT JOIN policies p ON p.delegation_id = t.delegation_id LEFT JOIN approvals ap ON ap.transaction_id = t.id`;
/** What an agent reads while the owner decides. */
const PROGRESS: Record<string, string> = { PENDING: "awaiting_approval", APPROVED: "queued", EXECUTING: "submitted", EXECUTED: "confirmed", FAILED: "failed", REJECTED: "rejected", EXPIRED: "expired", CANCELLED: "cancelled" };
/** The same status as `transactionView` gives, for the database to filter by. */
const SHOWN_STATUS = `CASE WHEN ap.id IS NULL THEN CASE WHEN t.status = 'awaiting_signature' AND t.sign_by <= now() THEN 'expired' ELSE t.status END
  WHEN ap.status = 'PENDING' AND ap.expires_at <= now() THEN 'expired'
  ELSE CASE ap.status ${Object.entries(PROGRESS).map(([from, to]) => `WHEN '${from}' THEN '${to}'`).join(" ")} END END`;
export const transactionStatuses = ["rejected", "awaiting_approval", "cancelled", "awaiting_signature", "queued", "submitted", "confirmed", "failed", "expired"] as const;
const isExpired = (row: any) => row.status === "awaiting_signature" && row.sign_by <= new Date();

const transactionView = (row: any) => {
  const { type, token, to, amount, data } = row.request as TransactionRequest;
  const asked = row.approval_id !== null;
  const status = (asked ? PROGRESS[approvalStatus(row.approval_status, row.approval_expires_at)] : isExpired(row) ? "expired" : row.status) as string;
  const hash = asked ? row.approval_tx : row.tx_hash;
  return {
    id: row.id as string, walletId: row.wallet_id as string, agentId: row.agent_id as string | null, policyVersion: row.version as number | null,
    /** `direct`: the agent used the contracts without asking Wally. The same limits applied. */
    source: row.source as "api" | "direct",
    type, token: token ?? null, to: to ?? null, amount: amount ?? null, data: data ?? null, status,
    decision: row.outcome ? { outcome: row.outcome, reasons: row.reasons } as Decision : null,
    /** Set when the policy asks for the owner's approval. */
    approvalId: row.approval_id as string | null, approvalExpiresAt: status === "awaiting_approval" ? row.approval_expires_at as Date : null,
    failureCode: (asked ? row.approval_failure : row.failure_code) as string | null, txHash: hash ? hex(hash) : null,
    /** A payment the agent signed has no end date of its own. It could still land while its policy version is in force. */
    signatureLive: asked ? approvalLive(row.approval_status, row.signed_until, row.approval_failure) : status === "failed" && row.signature !== null,
    signBy: status === "awaiting_signature" ? row.sign_by as Date : null, createdAt: row.created_at as Date, settledAt: (asked ? row.approval_settled_at : row.settled_at) as Date | null,
  };
};

/** Gathers the facts and asks the evaluator. With `tx`, the caller holds the wallet's lock. */
export async function decide(q: Queryable, chain: PublicClient, wallet: WalletRow, agentId: string | null, request: TransactionRequest) {
  const found = await currentPolicy(q, wallet.id);
  const row = found && (agentId === null || found.agent_id === agentId) ? found : null;
  const { rows: [state] } = await q.query(
    `SELECT a.status = 'active' AS active, EXISTS (SELECT FROM owner_actions o WHERE o.delegation_id = $2 AND ${OPEN_REMOVAL}) AS ending FROM agents a WHERE a.id = $1`,
    [row?.agent_id ?? agentId, row?.delegation_id ?? null]);
  const base = { chainId: wallet.chain_id as number, agentActive: state?.active ?? true, walletReady: wallet.status === "deployed" && !wallet.onchain_problem };
  if (!row || !base.walletReady) return { row, decision: evaluate({ ...base, policy: null, now: 0, access: "none", budgets: {}, balances: {} }, request) };

  const rules = row.rules as PolicyRules;
  const reserved = await readReservations(q, wallet.id);
  return fromChain(async () => {
    const b = await readBudgets(chain, wallet, rules, reserved);
    const probe = await probeDelegation(chain, forProbe(wallet, { ...row, kind: "policy", role_number: row.version }), b.at);
    const access = state.ending ? "ending" : !probe.authorized && probe.reason !== "expired" ? "none"
      : row.rules_changed_at || !limitsMatch(b.policy, b.allowances) ? "changed" : "ok";
    return {
      row, decision: evaluate({
        ...base, policy: rules, access, now: b.now + EXPIRY_MARGIN,
        budgets: Object.fromEntries(b.tokens.map((t) => [t.token, Object.fromEntries(t.windows.map((w) => [w.window, w.available]))])),
        balances: Object.fromEntries(b.tokens.map((t) => [t.token, t.unreserved])),
      }, request),
    };
  });
}

/** A dry run. Nothing is stored or reserved, and the answer can be out of date a moment later. */
export async function evaluateTransaction(db: Db, chain: PublicClient, caller: Caller, walletId: string, request: TransactionRequest) {
  const wallet = await findWallet(db, caller, walletId);
  const { row, decision } = await decide(db, chain, wallet, caller.kind === "agent" ? caller.agentId : null, request);
  return { ...decision, policyVersion: (row?.version ?? null) as number | null };
}

/** The exact call a request stands for. A transfer's bytes are always built here, never taken from the agent. */
export function callFor(chainId: number, request: TransactionRequest) {
  const token = request.type === "transfer" ? findToken(chainId, request.token) : null;
  const to = getAddress(request.to!.toLowerCase());
  return token ? encodeTransfer(chainId, token, to, parseAmount(chainId, token, request.amount)!) : { to, data: request.data as Hex };
}

/** Everything the agent signs comes from our stored record. The salt ties one signature to one request. */
export function payloadFor(chainId: number, safe: Address, version: number, id: string, request: TransactionRequest) {
  const roles = predictRoles(chainId, safe);
  const data = encodePolicyCall(version, callFor(chainId, request));
  const salt = keccak256(toHex(`wally:transaction:${id}`));
  const typedData = agentTypedData(chainId, roles, data, salt);
  return { roles, data, salt, typedData, hash: hashTypedData(typedData) };
}

/** What an agent can add for the case that the owner has to decide. */
export type ApprovalWishes = { reason?: string; approvalExpiresAt?: Date };

/** When a request stops waiting: at the agent's time or after a day, but never after the policy ends. */
function waitUntil(wish: Date | undefined, rules: PolicyRules) {
  const wait = wish ? wish.getTime() - Date.now() : WAIT.usual;
  if (wait < WAIT.min || wait > WAIT.max) throw unprocessable("invalid_expiry", "A request for approval must last between 10 minutes and 7 days.");
  return new Date(Math.floor(Math.min(Date.now() + wait, Date.parse(rules.expiresAt)) / 1000) * 1000);
}

export async function createTransaction(db: Db, chain: PublicClient, agent: Agent, walletId: string, key: string, request: TransactionRequest, wishes: ApprovalWishes = {}) {
  // Added only when used, so that keys from before approvals still match their requests.
  const extra = [request.requireApproval || null, wishes.reason ?? null, wishes.approvalExpiresAt?.toISOString() ?? null];
  const requestHash = createHash("sha256").update(JSON.stringify([walletId, request.type, request.token ?? null, request.to ?? null, request.amount ?? null, request.data ?? null, ...(extra.some((e) => e !== null) ? extra : [])])).digest();
  return transaction(db, async (tx) => {
    // One decision at a time per wallet, so that two requests can never reserve the same money.
    const wallet = await findWallet(tx, agent, walletId, "FOR UPDATE OF w");
    const respond = (row: any, created: boolean) => ({
      created, body: { ...transactionView(row), typedData: row.status === "awaiting_signature" && !isExpired(row) ? payloadFor(wallet.chain_id, address(wallet.address), row.version, row.id, row.request).typedData : null },
    });
    const { rows: [existing] } = await tx.query(`${SELECT} WHERE t.agent_id = $1 AND t.idempotency_key = $2`, [agent.agentId, key]);
    if (existing) {
      if (!requestHash.equals(existing.request_hash)) throw conflict("idempotency_conflict", "That key was used with a different request.");
      return respond(existing, false);
    }
    const { rows: [{ open }] } = await tx.query("SELECT count(*)::int AS open FROM transactions WHERE wallet_id = $1 AND (status IN ('queued', 'submitted') OR (status = 'awaiting_signature' AND sign_by > now()))", [walletId]);
    if (open >= MAX_OPEN) throw conflict("too_many_open", `At most ${MAX_OPEN} payments can be in progress for a wallet.`);

    const { row: policy, decision } = await decide(tx, chain, wallet, agent.agentId, request);
    const id = newId("txn");
    const allowed = decision.outcome === "ALLOWED", ask = decision.outcome === "REQUIRES_APPROVAL";
    const token = request.type === "transfer" ? findToken(wallet.chain_id, request.token) : null;
    const amount = token ? parseAmount(wallet.chain_id, token, request.amount) : null;
    const payload = allowed ? payloadFor(wallet.chain_id, address(wallet.address), policy.version, id, request) : null;
    await tx.query(
      `INSERT INTO transactions (id, wallet_id, delegation_id, agent_id, source, idempotency_key, request_hash, request, token, amount, outcome, reasons, status, payload_hash, sign_by)
       VALUES ($1, $2, $3, $4, 'api', $5, $6, $7, $8, $9, $10, $11, $12, $13, CASE WHEN $12 = 'awaiting_signature' THEN now() + interval '${SIGN_MINUTES} minutes' END)`,
      [id, walletId, policy?.delegation_id ?? null, agent.agentId, key, requestHash, request, amount === null ? null : token, amount?.toString() ?? null, decision.outcome,
        JSON.stringify(decision.reasons), allowed ? "awaiting_signature" : ask ? "needs_approval" : "rejected", payload ? bytes(payload.hash) : null]);
    await audit(tx, { projectId: agent.projectId, walletId, type: allowed ? "transaction.allowed" : ask ? "transaction.needs_approval" : "transaction.rejected", actor: { type: "agent", id: agent.agentId },
      data: { transactionId: id, policyVersion: policy?.version ?? null, outcome: decision.outcome, reasons: decision.reasons.map((r) => r.code) } });
    if (ask) {
      await expireApprovals(tx, walletId);
      await openApproval(tx, { transactionId: id, walletId, projectId: agent.projectId, delegationId: policy.delegation_id, agentId: agent.agentId, call: callFor(wallet.chain_id, request), reason: wishes.reason ?? null, expiresAt: waitUntil(wishes.approvalExpiresAt, policy.rules) });
    }
    return respond((await tx.query(`${SELECT} WHERE t.id = $1`, [id])).rows[0], true);
  });
}

async function findTransaction(q: Queryable, caller: Caller, id: string, lock = "") {
  const { rows: [row] } = caller.kind === "agent"
    ? await q.query(`${SELECT} JOIN wallets w ON w.id = t.wallet_id WHERE t.id = $1 AND w.project_id = $2 AND t.agent_id = $3 ${lock}`, [id, caller.projectId, caller.agentId])
    : await q.query(`${SELECT} JOIN wallets w ON w.id = t.wallet_id WHERE t.id = $1 AND w.project_id = $2 AND w.owner_user_id = $3 ${lock}`, [id, caller.projectId, caller.userId]);
  if (!row) throw notFound("Transaction");
  return row;
}
export const getTransaction = async (db: Db, caller: Caller, id: string) => transactionView(await findTransaction(db, caller, id));

export async function listTransactions(db: Db, caller: Caller, walletId: string, by: { limit: number; cursor?: string; status?: string[]; search?: string[] }) {
  await findWallet(db, caller, walletId);
  const { rows } = await db.query(
    `${SELECT} WHERE t.wallet_id = $1 AND ($2::text IS NULL OR t.agent_id = $2)
     AND ($3::text IS NULL OR (t.created_at, t.id) < (SELECT c.created_at, c.id FROM transactions c WHERE c.id = $3 AND c.wallet_id = $1))
     AND ($5::text[] IS NULL OR ${SHOWN_STATUS} = ANY($5))
     AND ($6::text[] IS NULL OR t.id = ANY($6) OR lower(t.request->>'to') = ANY($6) OR '0x' || encode(CASE WHEN ap.id IS NULL THEN t.tx_hash ELSE ${APPROVAL_TX} END, 'hex') = ANY($6))
     ORDER BY t.created_at DESC, t.id DESC LIMIT $4`, [walletId, caller.kind === "agent" ? caller.agentId : null, by.cursor ?? null, by.limit + 1, by.status ?? null, by.search ?? null]);
  const page = rows.slice(0, by.limit);
  return { data: page.map(transactionView), nextCursor: rows.length > by.limit ? page.at(-1)!.id as string : null };
}

export async function signTransaction(db: Db, agent: Agent, id: string, signature: Hex) {
  return transaction(db, async (tx) => {
    const row = await findTransaction(tx, agent, id, "FOR UPDATE OF t");
    if (row.status !== "awaiting_signature") throw conflict("transaction_wrong_status", "This transaction is not waiting for a signature.");
    if (isExpired(row)) throw conflict("transaction_expired", "This transaction was not signed in time. Request it again with a new key.");
    const wallet = await findWallet(tx, agent, row.wallet_id);
    const { rows: [d] } = await tx.query(
      `SELECT a.signer_address FROM delegations d JOIN agents a ON a.id = d.agent_id
       WHERE d.id = $1 AND d.status = 'active' AND NOT EXISTS (SELECT FROM owner_actions o WHERE o.delegation_id = d.id AND ${OPEN_REMOVAL})`, [row.delegation_id]);
    if (!d) throw conflict("policy_changed", "The policy changed or is being removed. Request the transaction again.");
    const { typedData } = payloadFor(wallet.chain_id, address(wallet.address), row.version, id, row.request);
    const signer = await recoverAgentSigner(typedData, signature).catch(() => null);
    if (!signer || !isAddressEqual(signer, address(d.signer_address))) throw unprocessable("invalid_signature", "That signature is not from this agent's key.");
    await tx.query("UPDATE transactions SET status = 'queued', signature = $2, updated_at = now() WHERE id = $1", [id, bytes(normalizeSignature(signature))]);
    await enqueue(tx, "transaction", id);
    await audit(tx, { projectId: agent.projectId, walletId: wallet.id, type: "transaction.signed", actor: { type: "agent", id: agent.agentId }, data: { transactionId: id } });
    return transactionView((await tx.query(`${SELECT} WHERE t.id = $1`, [id])).rows[0]);
  });
}

