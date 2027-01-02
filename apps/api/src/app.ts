import { randomBytes } from "node:crypto";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { HTTPException } from "hono/http-exception";
import { type Hex, type PublicClient, getAddress, isAddress, isHex } from "viem";
import { z } from "zod";
import * as agents from "./agents";
import * as approvals from "./approvals";
import { type Agent, type User, authenticate, checkOrigin, createNonce, rateLimiter, requireAgent, requireUser, signIn, signOut } from "./auth";
import type { Config } from "./config";
import type { Db } from "./db";
import * as delegations from "./delegations";
import { ApiError, notFound } from "./errors";
import { eventTypes } from "./events";
import * as monitoring from "./monitoring";
import * as policies from "./policies";
import * as transactions from "./transactions";
import * as wallets from "./wallets";
import * as webhooks from "./webhooks";

export type Env = { Variables: { db: Db; chain: PublicClient; config: Config; requestId: string; caller: User | Agent } };
type Deps = { db: Db; chain: PublicClient; config: Config; clientIp: (c: Context<Env>) => string;
  /** Which addresses a webhook may lead to. Only tests change this. */
  allowWebhookTo?: (ip: string) => boolean };

const hexOf = (bytes: number) => z.custom<Hex>((v) => isHex(v) && v.length === 2 + bytes * 2, `must be ${bytes} bytes of hex`);
const evmAddress = z.string().refine((v) => isAddress(v, { strict: false }), "must be an address").transform((v) => getAddress(v));
/** Loose on purpose: a request that breaks the rules should be answered with the rule it breaks, not a format error. */
const transactionRequest = z.strictObject({
  type: z.string().min(1).max(40), token: z.string().max(60).optional(), to: z.string().max(60).optional(), amount: z.string().max(80).optional(),
  data: z.string().max(8194).regex(/^0x([0-9a-fA-F]{2})*$/, "must be hex").optional(),
});
/** Text that is shown to the owner. Invisible characters could make it read as something else. */
const plainText = z.string().trim().min(1).max(500).regex(/^[^\p{C}\p{Zl}\p{Zp}]*$/u, "must be one line of visible text");
const evaluateRequest = transactionRequest.extend({ requireApproval: z.boolean().optional() });
const createRequest = evaluateRequest.extend({ reason: plainText.optional(), approvalExpiresAt: z.iso.datetime().transform((v) => new Date(v)).optional() });
const idempotencyKey = (c: Context<Env>) => {
  const key = c.req.header("idempotency-key");
  if (!key || !/^[\w-]{8,100}$/.test(key)) throw new ApiError(400, "idempotency_key_required", "Send an Idempotency-Key header of 8 to 100 letters, digits, hyphens or underscores.");
  return key;
};
const page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), cursor: z.string().max(40).optional() });
const listOf = <T extends z.ZodType<string, string>>(item: T, max: number) => z.string().transform((v) => v.split(",")).pipe(z.array(item).min(1).max(max));
const paymentFilter = page.extend({
  status: listOf(z.enum(transactions.transactionStatuses), 9).optional(),
  search: listOf(z.string().toLowerCase().regex(/^(txn_[0-9a-f]{24}|0x[0-9a-f]{40}|0x[0-9a-f]{64})$/, "must be a payment ID, an address or a transaction hash"), 50).optional(),
});
const name = z.string().trim().min(1).max(60);

async function body<T extends z.ZodType>(c: Context<Env>, schema: T): Promise<z.output<T>> {
  let json: unknown;
  try { json = await c.req.json(); } catch (e) { if (e instanceof HTTPException) throw e; throw new ApiError(400, "invalid_request", "The body must be JSON."); }
  return parse(schema, json);
}
function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ApiError(400, "invalid_request", "Some fields are not valid.", { fields: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
  }
  return result.data;
}
const id = (c: Context<Env>) => parse(z.string().regex(/^[a-z]{3}_[0-9a-f]{24}$/), c.req.param("id"));

export function createApp({ db, chain, config, clientIp, allowWebhookTo }: Deps) {
  const limit = rateLimiter();
  const app = new Hono<Env>();

  app.use(async (c, next) => {
    c.set("db", db); c.set("chain", chain); c.set("config", config);
    c.set("requestId", `req_${randomBytes(9).toString("hex")}`);
    c.header("Cache-Control", "no-store");
    c.header("X-Request-Id", c.var.requestId);
    await next();
  });
  app.use(secureHeaders());
  app.use(bodyLimit({ maxSize: 32 * 1024 }));

  app.onError((error, c) => {
    const known = error instanceof ApiError ? error
      : error instanceof HTTPException ? new ApiError(error.status as never, error.status === 413 ? "too_large" : "invalid_request", "The request could not be read.")
      : new ApiError(500, "internal_error", "Something went wrong on our side.");
    // Only the type and stack of an unexpected error are logged. Requests can carry signatures and keys.
    if (known.status === 500) console.error(c.var.requestId, error.stack);
    return c.json({ error: { code: known.code, message: known.message, requestId: c.var.requestId, details: known.details } }, known.status);
  });
  app.notFound(() => { throw notFound("Route"); });

  app.get("/health", async (c) => { await db.query("SELECT 1"); return c.json({ ok: true }); });

  const v1 = new Hono<Env>();
  v1.use(checkOrigin);

  v1.post("/auth/nonce", async (c) => { limit(`auth:${clientIp(c)}`, 20); return c.json(await createNonce(c)); });
  v1.post("/auth/verify", async (c) => {
    limit(`auth:${clientIp(c)}`, 20);
    const input = await body(c, z.strictObject({ message: z.string().max(2000), signature: hexOf(65) }));
    return c.json({ user: await signIn(c, input.message, input.signature) });
  });
  v1.post("/auth/logout", async (c) => { await signOut(c); return c.body(null, 204); });

  // Everything below needs a caller. Each handler then says which kind it accepts.
  v1.use(authenticate);
  v1.use(async (c, next) => {
    const who = c.var.caller.kind === "user" ? c.var.caller.userId : c.var.caller.agentId;
    limit(`all:${who}`, 300);
    if (c.req.method !== "GET") limit(`write:${who}`, c.var.caller.kind === "agent" ? 120 : 40); // a payment takes an agent two writes
    await next();
  });

  v1.get("/me", (c) => { const u = requireUser(c); return c.json({ user: { id: u.userId, address: u.address }, chainId: config.CHAIN_ID }); });

  v1.post("/agents", async (c) => {
    const user = requireUser(c);
    const input = await body(c, z.strictObject({ slug: z.string().regex(/^[a-z0-9-]{3,40}$/, "use 3 to 40 lowercase letters, digits or hyphens"), name, signerAddress: evmAddress }));
    return c.json(await agents.createAgent(db, chain, user, input), 201);
  });
  v1.get("/agents", async (c) => c.json(await agents.listAgents(db, requireUser(c).projectId)));
  v1.get("/agents/:id", async (c) => c.json(await agents.getAgent(db, requireUser(c).projectId, id(c))));
  v1.post("/agents/:id/disable", async (c) => c.json(await agents.disableAgent(db, requireUser(c), id(c))));
  v1.post("/agents/:id/api-keys", async (c) => {
    const user = requireUser(c);
    return c.json(await agents.createAgentKey(db, user, id(c), (await body(c, z.strictObject({ name }))).name), 201);
  });
  v1.get("/agents/:id/api-keys", async (c) => c.json(await agents.listAgentKeys(db, requireUser(c), id(c))));
  v1.delete("/api-keys/:id", async (c) => { await agents.revokeKey(db, requireUser(c), id(c)); return c.body(null, 204); });

  v1.post("/wallets", async (c) => {
    const user = requireUser(c);
    const key = idempotencyKey(c);
    const input = await body(c, z.strictObject({ name, chainId: z.int().optional() }));
    const { wallet, created } = await wallets.createWallet(db, chain, config.CHAIN_ID, user, key, input);
    return c.json(wallet, created ? 201 : 200);
  });
  v1.get("/wallets", async (c) => {
    const q = parse(page, c.req.query());
    return c.json(await wallets.listWallets(db, requireUser(c), q.limit, q.cursor));
  });
  v1.get("/wallets/:id", async (c) => c.json(wallets.walletView(await wallets.findWallet(db, c.var.caller, id(c)))));
  v1.post("/wallets/:id/deploy", async (c) => c.json(await wallets.requestDeployment(db, requireUser(c), id(c)), 202));
  v1.get("/wallets/:id/balance", async (c) => c.json(await wallets.getBalance(db, chain, c.var.caller, id(c))));
  v1.get("/wallets/:id/events", async (c) => { const q = parse(page, c.req.query()); return c.json(await wallets.listEvents(db, requireUser(c), id(c), q.limit, q.cursor)); });

  v1.post("/wallets/:id/delegation", async (c) => {
    const user = requireUser(c);
    const input = await body(c, z.strictObject({ agentId: z.string().max(40), expiresAt: z.iso.datetime().transform((v) => new Date(v)) }));
    return c.json(await delegations.requestDelegation(db, chain, user, id(c), input), 201);
  });
  v1.get("/wallets/:id/delegation", async (c) => c.json(await delegations.getDelegation(db, chain, c.var.caller, id(c))));
  v1.post("/wallets/:id/delegation/revoke", async (c) => c.json(await delegations.requestRevocation(db, requireUser(c), id(c)), 201));
  v1.post("/wallets/:id/delegation/check", async (c) => {
    const agent = requireAgent(c);
    limit(`check:${agent.agentId}`, 10, 3600); // each one costs the relayer gas
    return c.json(await delegations.createCheck(db, chain, agent, id(c)), 201);
  });
  v1.get("/delegation-checks/:id", async (c) => c.json(await delegations.getCheck(db, requireAgent(c), id(c))));
  v1.post("/delegation-checks/:id/signature", async (c) => {
    const agent = requireAgent(c);
    return c.json(await delegations.signCheck(db, chain, agent, id(c), (await body(c, z.strictObject({ signature: hexOf(65) }))).signature), 202);
  });

  v1.post("/wallets/:id/policies", async (c) => {
    const user = requireUser(c);
    const input = await body(c, z.strictObject({ agentId: z.string().max(40), policy: z.unknown() }));
    return c.json(await policies.createPolicy(db, chain, user, id(c), input), 201);
  });
  v1.get("/wallets/:id/policies", async (c) => c.json(await policies.listPolicies(db, requireUser(c), id(c))));
  v1.get("/wallets/:id/policies/:version", async (c) => c.json(await policies.getPolicyVersion(db, requireUser(c), id(c), parse(z.coerce.number().int().min(1).max(2 ** 31 - 1), c.req.param("version")))));
  v1.get("/wallets/:id/policy", async (c) => c.json(await policies.getPolicy(db, chain, c.var.caller, id(c))));
  v1.post("/wallets/:id/policy/disable", async (c) => c.json(await policies.disablePolicy(db, requireUser(c), id(c)), 201));

  v1.post("/wallets/:id/transactions/evaluate", async (c) => c.json(await transactions.evaluateTransaction(db, chain, c.var.caller, id(c), await body(c, evaluateRequest))));
  v1.post("/wallets/:id/transactions", async (c) => {
    const agent = requireAgent(c);
    const { reason, approvalExpiresAt, ...request } = await body(c, createRequest);
    const { created, body: result } = await transactions.createTransaction(db, chain, agent, id(c), idempotencyKey(c), request, { reason, approvalExpiresAt });
    return c.json(result, created ? 201 : 200);
  });
  v1.get("/wallets/:id/transactions", async (c) => c.json(await transactions.listTransactions(db, c.var.caller, id(c), parse(paymentFilter, c.req.query()))));
  v1.get("/transactions/:id", async (c) => c.json(await transactions.getTransaction(db, c.var.caller, id(c))));
  v1.post("/transactions/:id/signature", async (c) => {
    const agent = requireAgent(c);
    limit(`pay:${agent.agentId}`, 120, 3600); // each one costs the relayer gas
    return c.json(await transactions.signTransaction(db, agent, id(c), (await body(c, z.strictObject({ signature: hexOf(65) }))).signature), 202);
  });

  v1.get("/approvals", async (c) => {
    const q = parse(page.extend({ walletId: z.string().max(40).optional(), open: z.stringbool().optional() }), c.req.query());
    return c.json(await approvals.listApprovals(db, c.var.caller, q));
  });
  v1.get("/approvals/:id", async (c) => c.json(await approvals.getApproval(db, c.var.caller, id(c))));
  // Only a signed-in owner decides. An agent's key is refused here before anything is looked up.
  v1.post("/approvals/:id/prepare", async (c) => c.json(await approvals.prepareApproval(db, chain, requireUser(c), id(c))));
  v1.post("/approvals/:id/approve", async (c) => {
    const user = requireUser(c);
    return c.json(await approvals.approve(db, chain, user, id(c), await body(c, z.strictObject({ safeTxHash: hexOf(32), signature: hexOf(65) }))), 202);
  });
  v1.post("/approvals/:id/reject", async (c) => {
    const user = requireUser(c);
    return c.json(await approvals.reject(db, user, id(c), (await body(c, z.strictObject({ note: plainText.optional() }))).note ?? null));
  });
  v1.post("/approvals/:id/cancel", async (c) => c.json(await approvals.cancelApproval(db, c.var.caller, id(c))));

  v1.get("/owner-actions/:id", async (c) => c.json(await delegations.getOwnerAction(db, requireUser(c), id(c))));
  v1.post("/owner-actions/:id/prepare", async (c) => c.json(await delegations.prepareOwnerAction(db, chain, requireUser(c), id(c))));
  v1.post("/owner-actions/:id/signature", async (c) => {
    const user = requireUser(c);
    return c.json(await delegations.signOwnerAction(db, chain, user, id(c), await body(c, z.strictObject({ safeTxHash: hexOf(32), signature: hexOf(65) }))), 202);
  });
  v1.post("/owner-actions/:id/cancel", async (c) => c.json(await delegations.cancelOwnerAction(db, requireUser(c), id(c))));

  // Webhooks tell about every wallet of a project, so an agent's key is refused on all of these.
  v1.get("/webhooks", async (c) => c.json(await webhooks.listWebhooks(db, requireUser(c))));
  v1.post("/webhooks", async (c) => {
    const user = requireUser(c);
    return c.json(await webhooks.createWebhook(db, user, config.WEBHOOK_KEY, await body(c, z.strictObject({ url: z.string().trim().max(2000), events: z.array(z.enum(eventTypes)).min(1).max(eventTypes.length) })), allowWebhookTo), 201);
  });
  v1.delete("/webhooks/:id", async (c) => { await webhooks.deleteWebhook(db, requireUser(c), id(c)); return c.body(null, 204); });
  v1.post("/webhooks/:id/test", async (c) => c.json(await webhooks.testWebhook(db, requireUser(c), id(c)), 202));
  v1.get("/webhooks/:id/deliveries", async (c) => { const q = parse(page, c.req.query()); return c.json(await webhooks.listDeliveries(db, requireUser(c), id(c), q.limit, q.cursor)); });
  v1.post("/webhook-deliveries/:id/resend", async (c) => c.json(await webhooks.resend(db, requireUser(c), id(c)), 202));

  v1.get("/status", async (c) => c.json(await monitoring.getStatus(db, requireUser(c), config.CHAIN_ID, config.WEBHOOK_KEY !== undefined)));
  v1.get("/alerts", async (c) => c.json(await monitoring.listAlerts(db, requireUser(c))));
  v1.post("/alerts/:id/dismiss", async (c) => { await monitoring.dismissAlert(db, requireUser(c), id(c)); return c.body(null, 204); });

  app.route("/v1", v1);
  return app;
}
