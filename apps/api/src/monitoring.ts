import { formatEther } from "viem";
import type { User } from "./auth";
import { type Db, transaction } from "./db";
import { notFound } from "./errors";
import { send } from "./events";

/** Enough for about ten payments at ten times the usual price of gas on Base Sepolia. */
export const LOW_GAS = 200_000_000_000_000n; // 0.0002 ETH

export const recordHeartbeat = (db: Db, chainId: number) => db.query(
  "INSERT INTO service_status (chain_id, worker_seen_at) VALUES ($1, now()) ON CONFLICT (chain_id) DO UPDATE SET worker_seen_at = now()", [chainId]);

/** Tells every project once when the gas account runs low, and again only after it was filled up. */
export const recordGas = (db: Db, chainId: number, balance: bigint) => transaction(db, async (tx) => {
  const low = balance < LOW_GAS;
  const { rows: [before] } = await tx.query("SELECT gas_low FROM service_status WHERE chain_id = $1 FOR UPDATE", [chainId]);
  if (!before) return; // the first heartbeat comes before this
  await tx.query("UPDATE service_status SET gas_balance = $2, gas_low = $3 WHERE chain_id = $1", [chainId, balance.toString(), low]);
  if (low && !before.gas_low) await send(tx, "service.alert", { alert: { code: "gas_low" } }, null);
});

export async function getStatus(db: Db, user: User, chainId: number, webhooksOn: boolean) {
  const { rows: [s] } = await db.query(
    `SELECT s.worker_seen_at, s.worker_seen_at > now() - interval '1 minute' AS running, s.gas_balance, s.gas_low, greatest(c.latest_block - c.next_block + 1, 0)::int AS behind, c.updated_at AS scanned_at
     FROM (SELECT $1::int AS chain_id) k LEFT JOIN service_status s USING (chain_id) LEFT JOIN chain_cursors c USING (chain_id)`, [chainId]);
  const { rows: [n] } = await db.query(
    `SELECT
       (SELECT count(*)::int FROM transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.project_id = $1 AND t.status IN ('queued', 'submitted') AND t.updated_at < now() - interval '2 minutes')
       + (SELECT count(*)::int FROM owner_actions o JOIN wallets w ON w.id = o.wallet_id WHERE w.project_id = $1 AND o.status IN ('queued', 'submitted') AND o.updated_at < now() - interval '2 minutes') AS stuck,
       (SELECT count(*)::int FROM webhook_deliveries d JOIN webhooks h ON h.id = d.webhook_id WHERE h.project_id = $1 AND h.deleted_at IS NULL AND d.status = 'pending') AS waiting,
       (SELECT count(*)::int FROM webhook_deliveries d JOIN webhooks h ON h.id = d.webhook_id WHERE h.project_id = $1 AND h.deleted_at IS NULL AND d.status = 'failed') AS failed`, [user.projectId]);
  return {
    worker: { running: s.running ?? false, seenAt: s.worker_seen_at as Date | null },
    chain: { blocksBehind: s.behind as number | null, readAt: s.scanned_at as Date | null },
    gas: { balance: s.gas_balance === null ? null : formatEther(BigInt(s.gas_balance)), low: s.gas_low ?? false },
    stuckPayments: n.stuck as number,
    webhooks: { on: webhooksOn, waiting: n.waiting as number, failed: n.failed as number },
  };
}

export async function listAlerts(db: Db, user: User) {
  const { rows } = await db.query(
    `SELECT a.id, a.wallet_id, a.code, a.data, a.created_at, w.name FROM alerts a JOIN wallets w ON w.id = a.wallet_id
     WHERE a.project_id = $1 AND a.dismissed_at IS NULL ORDER BY a.created_at DESC, a.id DESC LIMIT 100`, [user.projectId]);
  return { data: rows.map((r) => ({ id: r.id as string, code: r.code as string, walletId: r.wallet_id as string, walletName: r.name as string, ...r.data as { transactionId: string | null; approvalId: string | null; txHash: string | null }, createdAt: r.created_at as Date })) };
}
export async function dismissAlert(db: Db, user: User, id: string) {
  const { rowCount } = await db.query("UPDATE alerts SET dismissed_at = coalesce(dismissed_at, now()) WHERE id = $1 AND project_id = $2", [id, user.projectId]);
  if (!rowCount) throw notFound("Alert");
}
