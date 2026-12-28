import { type Actor, type Queryable, audit, bytes, newId } from "./db";
import { ApiError, conflict } from "./errors";
import { type Address, type Hex, concat, keccak256 } from "viem";

/*
 * The steps of an approval that other parts of Wally trigger. A database trigger refuses any step outside the lifecycle.
 */

/**
 * Locks are always taken in this order: wallet, approval, owner action. Anything that decides under the wallet's lock
 * (payments, approvals, changes of access) then never overlaps with a step of an approval, and none can block each other.
 */
export const lockWallet = (q: Queryable, id: string) => q.query("SELECT FROM wallets WHERE id = $1 FOR KEY SHARE", [id]);

/** Requests reserve no money, so this is what stops an agent from flooding the owner. */
export const MAX_PENDING = 5;

export async function openApproval(tx: Queryable, a: { transactionId: string; walletId: string; projectId: string; delegationId: string; agentId: string; call: { to: Address; data: Hex }; reason: string | null; expiresAt: Date }) {
  const callHash = keccak256(concat([a.call.to, a.call.data]));
  const { rows: open } = await tx.query("SELECT id, status, agent_id, call_hash FROM approvals WHERE wallet_id = $1 AND status IN ('PENDING', 'APPROVED', 'EXECUTING')", [a.walletId]);
  const same = open.find((o) => o.agent_id === a.agentId && bytes(callHash).equals(o.call_hash));
  if (same) throw new ApiError(409, "approval_exists", "The same request is already waiting for the owner or being carried out.", { approvalId: same.id });
  if (open.filter((o) => o.status === "PENDING").length >= MAX_PENDING) throw conflict("too_many_approvals", `At most ${MAX_PENDING} requests can wait for the owner of a wallet.`);
  const id = newId("apr");
  await tx.query(
    `INSERT INTO approvals (id, transaction_id, wallet_id, delegation_id, agent_id, call_to, call_data, call_hash, reason, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, a.transactionId, a.walletId, a.delegationId, a.agentId, bytes(a.call.to), bytes(a.call.data), bytes(callHash), a.reason, a.expiresAt]);
  await audit(tx, { projectId: a.projectId, walletId: a.walletId, type: "approval.requested", actor: { type: "agent", id: a.agentId }, data: { approvalId: id, transactionId: a.transactionId, callHash, expiresAt: a.expiresAt } });
  return id;
}

/** Ends the matching requests. A signature that was not sent yet is deleted, so Wally can no longer send it. */
async function close(q: Queryable, status: "CANCELLED" | "EXPIRED", code: string, actor: Actor, where: string, values: unknown[]) {
  await q.query(`SELECT FROM wallets WHERE id IN (SELECT a.wallet_id FROM approvals a WHERE $1::text IS NOT NULL AND ${where}) ORDER BY id FOR KEY SHARE`, [code, ...values]);
  const { rows } = await q.query(
    `UPDATE approvals a SET status = '${status}', failure_code = $1, settled_at = now(), updated_at = now() FROM wallets w WHERE w.id = a.wallet_id AND ${where}
     RETURNING a.id, a.transaction_id, a.wallet_id, a.safe_tx_hash IS NOT NULL AS signed, w.project_id`, [code, ...values]);
  if (!rows.length) return 0;
  await q.query("UPDATE owner_actions SET status = 'cancelled', failure_code = $2, signature = NULL, updated_at = now() WHERE approval_id = ANY($1) AND status IN ('awaiting_signature', 'queued')", [rows.map((r) => r.id), code]);
  for (const r of rows) {
    await audit(q, { projectId: r.project_id, walletId: r.wallet_id, type: status === "EXPIRED" ? "approval.expired" : "approval.cancelled", actor, data: { approvalId: r.id, transactionId: r.transaction_id, code, signed: r.signed } });
  }
  return rows.length;
}

export type CancelReason = "cancelled_by_owner" | "withdrawn_by_agent" | "agent_disabled" | "access_ending" | "policy_changed" | "rules_changed";
/** Cancels what waits for the owner, and what the owner signed but Wally has not sent. */
export const cancelApprovals = (q: Queryable, by: { walletId?: string; agentId?: string; id?: string }, code: CancelReason, actor: Actor, statuses = ["PENDING", "APPROVED"]) =>
  close(q, "CANCELLED", code, actor, "a.status = ANY($2) AND ($3::text IS NULL OR a.wallet_id = $3) AND ($4::text IS NULL OR a.agent_id = $4) AND ($5::text IS NULL OR a.id = $5) AND num_nonnulls($3, $4, $5) > 0",
    [statuses, by.walletId ?? null, by.agentId ?? null, by.id ?? null]);

export const expireApprovals = (q: Queryable, walletId?: string) =>
  close(q, "EXPIRED", "not_decided_in_time", { type: "system" }, "a.status = 'PENDING' AND a.expires_at <= now() AND ($2::text IS NULL OR a.wallet_id = $2)", [walletId ?? null]);

/** A request nobody decided on is over at its time, also before the worker has recorded that. */
export const approvalStatus = (status: string, expiresAt: Date) => (status === "PENDING" && expiresAt <= new Date() ? "EXPIRED" : status);
/** The owner's signature exists and the chain would still accept it, although Wally no longer sends it. */
export const approvalLive = (status: string, signedUntil: Date | null, failure: string | null) =>
  ["CANCELLED", "FAILED", "EXPIRED"].includes(status) && signedUntil !== null && signedUntil > new Date() && !["nonce_used", "policy_changed"].includes(failure ?? "");
/** For an approval `ap`: where it ran, or else the last attempt. */
export const APPROVAL_TX = `coalesce(ap.tx_hash, (SELECT s.tx_hash FROM chain_submissions s JOIN owner_actions o ON o.id = s.subject_id WHERE o.approval_id = ap.id AND s.status <> 'dropped' ORDER BY s.created_at DESC LIMIT 1))`;
