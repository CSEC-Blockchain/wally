import { createHash, randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { type Hex, isAddressEqual, recoverMessageAddress } from "viem";
import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import type { Env } from "./app";
import type { Config } from "./config";
import { address, audit, bytes, newId, transaction } from "./db";
import type { Address } from "viem";
import { ApiError } from "./errors";

const SESSION_HOURS = 12;
const NONCE_MINUTES = 5;

/** Secrets are 256-bit random values, so a plain SHA-256 is enough to store them. */
export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest();
export const newSecret = (prefix: string) => prefix + randomBytes(32).toString("base64url");

export type User = { kind: "user"; userId: string; address: Address; projectId: string };
export type Agent = { kind: "agent"; agentId: string; projectId: string };

const unauthenticated = () => new ApiError(401, "unauthenticated", "Sign in or send a valid key.");

const mayUse = (config: Config, who: Address) => !config.ALLOWED_ADDRESSES || config.ALLOWED_ADDRESSES.some((a) => isAddressEqual(a, who));

const secure = (origin: string) => origin.startsWith("https://");
const cookieName = (origin: string) => (secure(origin) ? "__Host-wally_session" : "wally_session");

export async function createNonce(c: Context<Env>) {
  const nonce = generateSiweNonce();
  const { rows: [row] } = await c.var.db.query(
    `INSERT INTO auth_nonces (nonce, expires_at) VALUES ($1, now() + interval '${NONCE_MINUTES} minutes') RETURNING expires_at`, [nonce]);
  await c.var.db.query("DELETE FROM auth_nonces WHERE expires_at < now() - interval '1 hour'");
  return { nonce, expiresAt: row.expires_at };
}

/** Sign-In with Ethereum. The message is bound to this site, this chain and a single-use nonce. */
export async function signIn(c: Context<Env>, message: string, signature: Hex) {
  const { db, config } = c.var;
  const invalid = new ApiError(401, "invalid_signature", "That sign-in message is not valid for this site.");
  const fields = parseSiweMessage(message);
  const { nonce, issuedAt } = fields;
  const fresh = issuedAt && Math.abs(Date.now() - issuedAt.getTime()) < NONCE_MINUTES * 2 * 60_000;
  if (!nonce || !fresh || fields.chainId !== config.CHAIN_ID || fields.uri !== config.APP_ORIGIN || fields.version !== "1"
    || !validateSiweMessage({ message: fields, domain: new URL(config.APP_ORIGIN).host, time: new Date() })) throw invalid;

  // Used up before the signature is checked, so a nonce allows one attempt.
  const used = await db.query("UPDATE auth_nonces SET used_at = now() WHERE nonce = $1 AND used_at IS NULL AND expires_at > now()", [nonce]);
  if (!used.rowCount) throw new ApiError(401, "nonce_expired", "That sign-in request expired. Try again.");
  const signer = await recoverMessageAddress({ message, signature }).catch(() => { throw invalid; });
  if (!fields.address || !isAddressEqual(signer, fields.address)) throw invalid;
  if (!mayUse(config, signer)) throw new ApiError(403, "not_invited", "This wallet address is not on the list for this preview.");

  const token = newSecret("");
  const user = await transaction(db, async (tx) => {
    const { rows: [row] } = await tx.query(
      `INSERT INTO users (id, address) VALUES ($1, $2)
       ON CONFLICT (address) DO UPDATE SET last_sign_in_at = now() RETURNING id`, [newId("usr"), bytes(signer)]);
    // The row lock above makes a simultaneous first sign-in wait, so only one project is created.
    let { rows: [member] } = await tx.query("SELECT project_id FROM project_members WHERE user_id = $1", [row.id]);
    if (!member) {
      member = { project_id: newId("prj") };
      await tx.query("INSERT INTO projects (id, name) VALUES ($1, 'My project')", [member.project_id]);
      await tx.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')", [member.project_id, row.id]);
    }
    await tx.query("DELETE FROM sessions WHERE expires_at < now()");
    await tx.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '${SESSION_HOURS} hours')`, [hashSecret(token), row.id]);
    await audit(tx, { projectId: member.project_id, type: "user.signed_in", actor: { type: "user", id: row.id } });
    return { id: row.id as string, address: signer };
  });
  setCookie(c, cookieName(config.APP_ORIGIN), token, {
    httpOnly: true, secure: secure(config.APP_ORIGIN), sameSite: "Lax", path: "/", maxAge: SESSION_HOURS * 3600,
  });
  return user;
}

export async function signOut(c: Context<Env>) {
  const name = cookieName(c.var.config.APP_ORIGIN);
  const token = getCookie(c, name);
  if (token) await c.var.db.query("DELETE FROM sessions WHERE token_hash = $1", [hashSecret(token)]);
  deleteCookie(c, name, { path: "/", secure: secure(c.var.config.APP_ORIGIN) });
}

/** Browsers send Origin with every state-changing request, so another site cannot use the owner's cookie. */
export const checkOrigin: MiddlewareHandler<Env> = async (c, next) => {
  const usesCookie = !c.req.header("authorization");
  if (usesCookie && !["GET", "HEAD"].includes(c.req.method) && c.req.header("origin") !== c.var.config.APP_ORIGIN) {
    throw new ApiError(403, "bad_origin", "This request did not come from the dashboard.");
  }
  await next();
};

/** Finds out who is calling. Which of them may continue is decided per route by `requireUser` or `anyone`. */
export const authenticate: MiddlewareHandler<Env> = async (c, next) => {
  const { db, config } = c.var;
  const header = c.req.header("authorization");
  if (header) {
    const secret = /^Bearer (wly_agt_[\w-]{43})$/.exec(header)?.[1];
    if (!secret) throw unauthenticated();
    const { rows: [key] } = await db.query(
      `UPDATE api_keys k SET last_used_at = now() FROM agents a
       WHERE k.secret_hash = $1 AND k.revoked_at IS NULL AND a.id = k.agent_id AND a.status = 'active'
       RETURNING k.agent_id, k.project_id, ARRAY(SELECT '0x' || encode(u.address, 'hex') FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = k.project_id) AS people`, [hashSecret(secret)]);
    if (!key || !key.people.some((p: Address) => mayUse(config, p))) throw unauthenticated();
    c.set("caller", { kind: "agent", agentId: key.agent_id, projectId: key.project_id });
  } else {
    const token = getCookie(c, cookieName(config.APP_ORIGIN));
    if (!token) throw unauthenticated();
    const { rows: [row] } = await db.query(
      `SELECT u.id, u.address, m.project_id FROM sessions s JOIN users u ON u.id = s.user_id JOIN project_members m ON m.user_id = u.id
       WHERE s.token_hash = $1 AND s.expires_at > now()`, [hashSecret(token)]);
    if (!row || !mayUse(config, address(row.address))) throw unauthenticated();
    c.set("caller", { kind: "user", userId: row.id, address: address(row.address), projectId: row.project_id });
  }
  await next();
};

export function requireUser(c: Context<Env>): User {
  if (c.var.caller.kind !== "user") throw new ApiError(403, "insufficient_scope", "Only a signed-in person can do this.");
  return c.var.caller;
}
export function requireAgent(c: Context<Env>): Agent {
  if (c.var.caller.kind !== "agent") throw new ApiError(403, "insufficient_scope", "Only the agent itself can do this. Use its key.");
  return c.var.caller;
}

/** Fixed window, kept in memory: enough for one API process. */
export function rateLimiter() {
  const windows = new Map<string, { count: number; resetAt: number }>();
  return (key: string, limit: number, seconds = 60) => {
    const now = Date.now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetAt < now) windows.delete(k);
    let window = windows.get(key);
    if (!window || window.resetAt < now) windows.set(key, (window = { count: 0, resetAt: now + seconds * 1000 }));
    if (++window.count > limit) throw new ApiError(429, "rate_limited", "Too many requests. Try again shortly.", { retryAfterSeconds: Math.ceil((window.resetAt - now) / 1000) });
  };
}
