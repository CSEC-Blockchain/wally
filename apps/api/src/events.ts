import { randomBytes } from "node:crypto";
import type { Queryable } from "./db";

/*
 * Turns entries of the activity log into what the outside world hears. Runs inside the transaction that makes the
 * change, so a message exists exactly when its change does. An entry that is not listed here is never sent.
 */

export const eventTypes = ["transaction.updated", "approval.created", "approval.decided", "wallet.updated", "policy.activated", "wallet.alert", "service.alert"] as const;
export type EventType = (typeof eventTypes)[number];
type Entry = { projectId: string | null; walletId?: string; type: string; data?: object };
type Data = { transactionId?: string; approvalId?: string; code?: string | null; txHash?: string; reasons?: string[]; expiresAt?: Date; version?: number; byOwner?: boolean; problem?: string | null };

const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("hex")}`;

/** The status a payment has after each entry, in the words of the API. */
const PAYMENT: Record<string, string> = {
  "transaction.allowed": "awaiting_signature", "transaction.needs_approval": "awaiting_approval", "transaction.rejected": "rejected", "transaction.signed": "queued", "transaction.submitted": "submitted",
  "transaction.confirmed": "confirmed", "transaction.failed": "failed", "transaction.expired": "expired", "transaction.direct": "confirmed",
  "approval.approved": "queued", "approval.rejected": "rejected", "approval.expired": "expired", "approval.cancelled": "cancelled", "approval.execution_attempted": "submitted", "approval.executed": "confirmed", "approval.failed": "failed",
};
const DECIDED: Record<string, string> = { "approval.approved": "APPROVED", "approval.rejected": "REJECTED", "approval.expired": "EXPIRED", "approval.cancelled": "CANCELLED" };
const WALLET = ["wallet.created", "wallet.deployed", "wallet.deploy_failed", "wallet.onchain_problem", "wallet.onchain_problem_cleared", "wallet.rules_changed_outside", "delegation.active", "delegation.revoked", "policy.active", "policy.disabled"];

/** Why the owner should look, if they should. */
function alertFor({ type, data = {} }: Entry): string | null {
  const d = data as Data;
  if (type === "transaction.direct") return d.byOwner ? null : "paid_without_wally";
  if (type === "wallet.rules_changed_outside") return "rules_changed";
  if (type === "wallet.onchain_problem") return d.problem ? "wallet_changed" : null;
  if (type === "delegation.unexpected_access") return "unexpected_access";
  return d.code === "verification_failed" && /\.(\w+_)?failed$/.test(type) ? "unexpected_result" : null;
}

export async function announce(q: Queryable, entry: Entry) {
  const { projectId, walletId, type } = entry;
  if (!projectId || !walletId) return;
  const d = (entry.data ?? {}) as Data;
  const alert = alertFor(entry);
  const about = { transactionId: d.transactionId ?? null, approvalId: d.approvalId ?? null, txHash: d.txHash ?? null };
  if (alert) await q.query("INSERT INTO alerts (id, project_id, wallet_id, code, data) VALUES ($1, $2, $3, $4, $5)", [newId("alr"), projectId, walletId, alert, about]);

  const messages: [EventType, object][] = [];
  if (PAYMENT[type]) {
    messages.push(["transaction.updated", { transaction: { id: d.transactionId, walletId, approvalId: about.approvalId, status: PAYMENT[type], source: type === "transaction.direct" ? "direct" : "api", failureCode: d.code ?? null, reasons: d.reasons ?? [], txHash: about.txHash } }]);
  }
  if (type === "approval.requested") messages.push(["approval.created", { approval: { id: d.approvalId, transactionId: d.transactionId, walletId, status: "PENDING", expiresAt: d.expiresAt } }]);
  if (DECIDED[type]) messages.push(["approval.decided", { approval: { id: d.approvalId, transactionId: d.transactionId, walletId, status: DECIDED[type], failureCode: d.code ?? null } }]);
  if (WALLET.includes(type)) messages.push(["wallet.updated", { wallet: { id: walletId, change: type, code: d.code ?? d.problem ?? null, txHash: about.txHash } }]);
  if (type === "policy.active") messages.push(["policy.activated", { policy: { walletId, version: d.version, txHash: about.txHash } }]);
  if (alert) messages.push(["wallet.alert", { alert: { code: alert, walletId, ...about } }]);
  for (const [event, data] of messages) await send(q, event, data, projectId);
}

/** Saves one message for each webhook that asked for this event. Without a project, for every project. */
export async function send(q: Queryable, type: EventType, data: object, projectId: string | null) {
  const { rows } = await q.query("SELECT id FROM webhooks WHERE deleted_at IS NULL AND ($1::text IS NULL OR project_id = $1) AND $2 = ANY(events)", [projectId, type]);
  if (rows.length) await save(q, rows.map((r) => r.id as string), type, data);
}

export async function save(q: Queryable, webhookIds: string[], type: string, data: object): Promise<string[]> {
  const id = newId("evt");
  const payload = JSON.stringify({ id, type, createdAt: new Date(), data });
  const ids = webhookIds.map(() => newId("dlv"));
  await q.query("INSERT INTO webhook_deliveries (id, webhook_id, event_id, type, payload) SELECT d, w, $3, $4, $5 FROM unnest($1::text[], $2::text[]) AS t(d, w)", [ids, webhookIds, id, type, payload]);
  return ids;
}
