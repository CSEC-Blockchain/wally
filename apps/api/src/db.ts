import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import pg from "pg";
import { type Address, type Hex, bytesToHex, getAddress, hexToBytes } from "viem";
import { announce } from "./events";

export type Db = pg.Pool;
export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

export const createPool = (connectionString: string) => {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on("error", (error) => console.error("database connection lost:", error.message));
  return pool;
};

export async function transaction<T>(db: Db, run: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export const bytes = (hex: Hex) => Buffer.from(hexToBytes(hex));
export const hex = (value: Buffer): Hex => bytesToHex(value);
export const address = (value: Buffer): Address => getAddress(bytesToHex(value));
export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("hex")}`;

/** The name of the unique constraint a query violated, if that is why it failed. */
export const violated = (error: unknown) => (error instanceof pg.DatabaseError && error.code === "23505" ? error.constraint : undefined);

export type Actor = { type: "user" | "agent" | "system"; id?: string };
/** Records what happened, and saves the messages and alerts that follow from it. Call it after the change itself. */
export async function audit(q: Queryable, event: { projectId: string | null; walletId?: string; type: string; actor: Actor; data?: object }) {
  await q.query(
    "INSERT INTO audit_events (id, project_id, wallet_id, type, actor_type, actor_id, data) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [newId("evt"), event.projectId, event.walletId ?? null, event.type, event.actor.type, event.actor.id ?? null, event.data ?? {}],
  );
  await announce(q, event);
}

export type JobKind = "deploy_safe" | "owner_action" | "delegation_check" | "refresh_wallet" | "transaction";
export const enqueue = (q: Queryable, kind: JobKind, subjectId: string) =>
  q.query("INSERT INTO jobs (kind, subject_id) VALUES ($1, $2) ON CONFLICT (kind, subject_id) DO NOTHING", [kind, subjectId]);

/** Applies each migration once, in order, one runner at a time. */
export async function migrate(db: Db) {
  const dir = new URL("../migrations/", import.meta.url);
  return transaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(728401)");
    await tx.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await tx.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const pending = readdirSync(dir).filter((f) => f.endsWith(".sql") && !done.has(f)).sort();
    for (const name of pending) {
      await tx.query(readFileSync(new URL(name, dir), "utf8"));
      await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
    return pending;
  });
}
