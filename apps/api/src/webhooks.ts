import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { request } from "node:https";
import type { User } from "./auth";
import { newSecret } from "./auth";
import { type Db, audit, newId, transaction } from "./db";
import { ApiError, conflict, notFound, unprocessable } from "./errors";
import { type EventType, save } from "./events";
import { AddressNotAllowed, isPublicAddress, resolve } from "./public-address";

const MAX_WEBHOOKS = 10;
const TIMEOUT_MS = 10_000;
/** Longer than an attempt can take, so that only a crashed one is taken over. */
const LEASE_SECONDS = 30;
/** Seconds to wait after each failed attempt. After the last, the delivery has failed. */
export const RETRY_AFTER = [10, 60, 300, 1_800, 7_200, 43_200];
const KEEP_DAYS = 30;

// AES-256-GCM. The webhook's ID is bound in, so one secret cannot be passed off as another's.
export function encryptSecret(key: Buffer, id: string, secret: string) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(id));
  return Buffer.concat([iv, cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()]);
}
export function decryptSecret(key: Buffer, id: string, stored: Buffer) {
  const decipher = createDecipheriv("aes-256-gcm", key, stored.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(id)).setAuthTag(stored.subarray(-16));
  return Buffer.concat([decipher.update(stored.subarray(12, -16)), decipher.final()]).toString("utf8");
}
export const signPayload = (secret: string, seconds: number, body: string) => `t=${seconds},v1=${createHmac("sha256", secret).update(`${seconds}.${body}`).digest("hex")}`;

const webhookView = (r: any) => ({ id: r.id as string, url: r.url as string, events: r.events as EventType[], createdAt: r.created_at as Date });
const deliveryView = (r: any) => ({
  id: r.id as string, eventId: r.event_id as string, type: r.type as string, status: r.status as "pending" | "delivered" | "failed" | "cancelled", attempts: r.attempts as number,
  nextAttemptAt: r.status === "pending" ? r.next_attempt_at as Date : null, responseCode: r.last_response_code as number | null, error: r.last_error as string | null,
  deliveredAt: r.delivered_at as Date | null, createdAt: r.created_at as Date,
});

type Allow = (ip: string) => boolean;
async function checkUrl(text: string, allow: Allow) {
  const invalid = (why: string) => unprocessable("invalid_url", why);
  if (!URL.canParse(text)) throw invalid("That is not a web address.");
  const url = new URL(text);
  if (url.protocol !== "https:") throw invalid("The address must start with https://.");
  if (url.username || url.password) throw invalid("The address must not contain a user name or password.");
  url.hash = "";
  await resolve(url.hostname, allow).catch((e) => { throw invalid(e instanceof AddressNotAllowed ? "That address is not on the public internet." : "That address could not be found."); });
  return url.href;
}

async function findWebhook(db: Pick<Db, "query">, user: User, id: string) {
  const { rows: [row] } = await db.query("SELECT * FROM webhooks WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL", [id, user.projectId]);
  if (!row) throw notFound("Webhook");
  return row;
}

export async function createWebhook(db: Db, user: User, key: Buffer | undefined, input: { url: string; events: EventType[] }, allow: Allow = isPublicAddress) {
  if (!key) throw new ApiError(503, "webhooks_off", "Webhooks are not set up on this server.");
  const url = await checkUrl(input.url, allow);
  const id = newId("whk"), secret = newSecret("whsec_");
  return transaction(db, async (tx) => {
    await tx.query("SELECT FROM projects WHERE id = $1 FOR UPDATE", [user.projectId]); // so that two requests cannot both take the last place
    const { rows: [{ count }] } = await tx.query("SELECT count(*)::int AS count FROM webhooks WHERE project_id = $1 AND deleted_at IS NULL", [user.projectId]);
    if (count >= MAX_WEBHOOKS) throw conflict("too_many_webhooks", `At most ${MAX_WEBHOOKS} webhooks.`);
    const { rows: [row] } = await tx.query("INSERT INTO webhooks (id, project_id, url, events, secret_encrypted) VALUES ($1, $2, $3, $4, $5) RETURNING *", [id, user.projectId, url, [...new Set(input.events)], encryptSecret(key, id, secret)]);
    await audit(tx, { projectId: user.projectId, type: "webhook.created", actor: { type: "user", id: user.userId }, data: { webhookId: id, events: row.events } });
    return { ...webhookView(row), secret };
  });
}

export async function listWebhooks(db: Db, user: User) {
  const { rows } = await db.query("SELECT * FROM webhooks WHERE project_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id", [user.projectId]);
  return { data: rows.map(webhookView) };
}

export async function deleteWebhook(db: Db, user: User, id: string) {
  await transaction(db, async (tx) => {
    await findWebhook(tx, user, id);
    const { rowCount } = await tx.query("UPDATE webhooks SET deleted_at = now(), secret_encrypted = NULL WHERE id = $1 AND deleted_at IS NULL", [id]);
    if (!rowCount) return;
    await tx.query("UPDATE webhook_deliveries SET status = 'cancelled' WHERE webhook_id = $1 AND status = 'pending'", [id]);
    await audit(tx, { projectId: user.projectId, type: "webhook.deleted", actor: { type: "user", id: user.userId }, data: { webhookId: id } });
  });
}

export async function testWebhook(db: Db, user: User, id: string) {
  await findWebhook(db, user, id);
  const [delivery] = await save(db, [id], "webhook.test", { message: "This is a test from Wally." });
  return deliveryView((await db.query("SELECT * FROM webhook_deliveries WHERE id = $1", [delivery])).rows[0]);
}

export async function listDeliveries(db: Db, user: User, webhookId: string, limit: number, cursor?: string) {
  await findWebhook(db, user, webhookId);
  const { rows } = await db.query(
    `SELECT * FROM webhook_deliveries WHERE webhook_id = $1 AND ($2::text IS NULL OR (created_at, id) < (SELECT c.created_at, c.id FROM webhook_deliveries c WHERE c.id = $2 AND c.webhook_id = $1))
     ORDER BY created_at DESC, id DESC LIMIT $3`, [webhookId, cursor ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  return { data: page.map(deliveryView), nextCursor: rows.length > limit ? page.at(-1)!.id as string : null };
}

/** Sends the same message again, with the same event ID, so a receiver that had it after all can tell. */
export async function resend(db: Db, user: User, id: string) {
  const { rows: [found] } = await db.query("SELECT d.webhook_id FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = $1 AND w.project_id = $2 AND w.deleted_at IS NULL", [id, user.projectId]);
  if (!found) throw notFound("Delivery");
  const { rows: [row] } = await db.query(
    "UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = NULL, delivered_at = NULL WHERE id = $1 AND status IN ('failed', 'delivered') RETURNING *", [id]);
  if (!row) throw conflict("delivery_pending", "This message is already waiting to be sent.");
  return deliveryView(row);
}

/** One attempt. Connects only to an address that was just checked, and never follows a redirect. */
export function post(url: string, body: string, headers: Record<string, string>, { allow = isPublicAddress, ca, timeoutMs = TIMEOUT_MS }: { allow?: Allow; ca?: string; timeoutMs?: number } = {}): Promise<number> {
  const signal = AbortSignal.timeout(timeoutMs);
  const run = async () => {
    const addresses = await resolve(new URL(url).hostname, allow);
    signal.throwIfAborted();
    return new Promise<number>((done, fail) => {
      const req = request(url, {
        method: "POST", signal, ca, agent: false, headers: { ...headers, "content-length": Buffer.byteLength(body) },
        // The name is not looked up again, so it cannot lead somewhere else than what was checked.
        lookup: (_host, options, answer) => (options.all ? answer(null, addresses) : answer(null, addresses[0]!.address, addresses[0]!.family)),
      }, (res) => { done(res.statusCode!); res.destroy(); });
      req.on("error", fail);
      req.end(body);
    });
  };
  // A name server that never answers cannot be interrupted, so stop waiting for it.
  return Promise.race([run(), new Promise<never>((_, fail) => signal.addEventListener("abort", () => fail(signal.reason)))]);
}

/** Sends what is due. Apart from the jobs that move money, so a slow receiver never holds one up. */
export function createSender({ db, key, allow, ca, timeoutMs }: { db: Db; key: Buffer; allow?: Allow; ca?: string; timeoutMs?: number }) {
  /** Takes one due message. Returns false when there is nothing to send. */
  return async function deliverOne(): Promise<boolean> {
    const { rows: [d] } = await db.query(
      `UPDATE webhook_deliveries d SET locked_until = now() + interval '${LEASE_SECONDS} seconds', attempts = d.attempts + 1 FROM webhooks w WHERE w.id = d.webhook_id AND d.id = (
         SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now() AND (locked_until IS NULL OR locked_until < now()) ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT 1
       ) RETURNING d.id, d.payload, d.attempts, w.id AS webhook_id, w.url, w.secret_encrypted`);
    if (!d) return false;
    let code: number | null = null, error: string | null = null;
    try {
      if (!d.secret_encrypted) throw new Error("deleted");
      let secret: string;
      try { secret = decryptSecret(key, d.webhook_id, d.secret_encrypted); } catch { throw new Error("secret_unreadable"); }
      code = await post(d.url, d.payload, { "content-type": "application/json", "user-agent": "Wally-Webhooks", "wally-signature": signPayload(secret, Math.floor(Date.now() / 1000), d.payload) }, { allow, ca, timeoutMs });
      if (code < 200 || code > 299) error = "unexpected_status";
    } catch (e) {
      // A short code only. Details of a failed connection would tell a user about the server's network.
      const known = e instanceof Error && (e instanceof AddressNotAllowed || ["secret_unreadable", "deleted"].includes(e.message));
      error = known ? (e as Error).message : e instanceof Error && ["TimeoutError", "AbortError"].includes(e.name) ? "timeout" : "connection_failed";
    }
    const wait = error ? RETRY_AFTER[d.attempts - 1] : undefined;
    await db.query(
      `UPDATE webhook_deliveries SET status = $2, last_response_code = $3, last_error = $4, locked_until = NULL, delivered_at = CASE WHEN $2 = 'delivered' THEN now() END, next_attempt_at = now() + $5 * interval '1 second'
       WHERE id = $1 AND status = 'pending' AND attempts = $6`, [d.id, !error ? "delivered" : wait === undefined ? "failed" : "pending", code, error, wait ?? 0, d.attempts]);
    return true;
  };
}

export const removeOldDeliveries = (db: Db) => db.query(`DELETE FROM webhook_deliveries WHERE status <> 'pending' AND created_at < now() - interval '${KEEP_DAYS} days'`);
