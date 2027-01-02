import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type IncomingHttpHeaders, type Server, type ServerResponse, createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SafeTx, agentTypedData, getNetwork, safeTypedData } from "@wally/shared";
import { giveUsdc, startFork } from "@wally/shared/testing";
import pg from "pg";
import type { Address, Hex, PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { createApp } from "../src/app";
import { createChain } from "../src/chain";
import type { Config } from "../src/config";
import { createPool, migrate } from "../src/db";
import { parseSafeTx } from "../src/delegations";
import { createWorker } from "../src/worker";

export const ORIGIN = "http://localhost:3000";
const ADMIN = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5499/postgres";
export type Account = ReturnType<typeof privateKeyToAccount>;
export const account = () => privateKeyToAccount(generatePrivateKey());

/** A fresh database, used through the same restricted role as production. */
async function freshDatabase() {
  const name = `wally_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  const owner = createPool(url.href);
  await migrate(owner);
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD 'test' IN ROLE wally_app`);
  url.username = name; url.password = "test";
  const db = createPool(url.href);
  return { db, owner, url: url.href, drop: async () => {
    await Promise.all([db.end(), owner.end()]);
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.query(`DROP ROLE ${name}`);
    await admin.end();
  } };
}

export type RpcFault = "none" | "down" | "send-fails" | "send-lands-but-reply-lost";

/** Sits in front of the local chain so that a test can break the RPC the way real ones break. */
async function faultyRpc(target: string) {
  const state = { fault: "none" as RpcFault, sends: [] as Hex[], before: null as null | ((body: string) => Promise<unknown>) };
  const server: Server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    await state.before?.(body);
    const isSend = body.includes("eth_sendRawTransaction");
    if (isSend) state.sends.push(JSON.parse(body).params[0]);
    const broken = state.fault === "down" || (isSend && state.fault !== "none");
    if (!broken || state.fault === "send-lands-but-reply-lost") {
      const answer = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body }).then((r) => r.text());
      if (!broken) { res.setHeader("content-type", "application/json"); return void res.end(answer); }
    }
    res.statusCode = 502; res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { state, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, stop: () => { server.closeAllConnections(); server.close(); } };
}

export type Received = { headers: IncomingHttpHeaders; body: string; event: any };
/** A receiver of webhooks with its own certificate. `answer` decides how it behaves. */
export async function startReceiver() {
  const dir = mkdtempSync(join(tmpdir(), "wally-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  const [tlsKey, ca] = ["key", "cert"].map((f) => readFileSync(`${dir}/${f}.pem`, "utf8")) as [string, string];
  rmSync(dir, { recursive: true });
  const state = { got: [] as Received[], answer: (res: ServerResponse): unknown => res.end() };
  const server = createTlsServer({ key: tlsKey, cert: ca }, async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    state.got.push({ headers: req.headers, body, event: JSON.parse(body) });
    state.answer(res);
  });
  await new Promise<void>((r) => server.listen(0, r));
  return { state, ca, url: `https://localhost:${(server.address() as { port: number }).port}/hook`, stop: () => { server.closeAllConnections(); server.close(); } };
}
const isLoopback = (ip: string) => ip === "127.0.0.1" || ip === "::1";

/** `live` runs the same code against the real network, with a funded relayer and no fault injection. */
export async function startHarness(live?: { url: string; relayer: Account }) {
  const [madeDatabase, madeFork] = await Promise.allSettled([freshDatabase(), live ? (live as unknown as Awaited<ReturnType<typeof startFork>>) : startFork()]);
  if (madeDatabase.status === "rejected") { if (!live && madeFork.status === "fulfilled") madeFork.value.stop(); throw madeDatabase.reason; } // or the fork outlives the tests
  if (madeFork.status === "rejected") { await madeDatabase.value.drop(); throw madeFork.reason; }
  const database = madeDatabase.value, fork = madeFork.value;
  const rpc = live ? { state: { fault: "none" as RpcFault, sends: [] as Hex[], before: null }, url: live.url, stop() {} } : await faultyRpc(fork.url);
  const config: Config = { DATABASE_URL: database.url, RPC_URL: rpc.url, RPC_URL_FALLBACK: undefined, CHAIN_ID: 84532, APP_ORIGIN: ORIGIN, WEBHOOK_KEY: randomBytes(32) };
  const chain = createChain(config);
  const { db } = database;
  let ip = 0;
  const app = createApp({ db, chain, config, clientIp: () => `test-${ip++}`, allowWebhookTo: isLoopback });
  const newWorker = (leaseSeconds?: number, over: { ca?: string; timeoutMs?: number } = {}) => createWorker({ db, chain, chainId: 84532, relayer: fork.relayer, leaseSeconds, confirmations: 0, webhooks: { key: config.WEBHOOK_KEY!, allow: isLoopback, ...over } });
  await db.query("INSERT INTO relayers (address) VALUES ($1)", [Buffer.from(fork.relayer.address.slice(2), "hex")]);

  /** Runs jobs until none are left, ignoring retry delays. */
  async function settle(worker = newWorker()) {
    for (let i = 0; i < 200; i++) {
      if (live) await new Promise((r) => setTimeout(r, 700));
      await db.query("UPDATE jobs SET run_at = now()");
      if (!(await worker.runOne())) return;
    }
    throw new Error("Jobs never settled");
  }

  type Result = { status: number; body: any; headers: Headers };
  async function call(method: string, path: string, options: { json?: unknown; headers?: Record<string, string> } = {}): Promise<Result> {
    const res = await app.request(`/v1${path}`, { method, headers: { origin: ORIGIN, "content-type": "application/json", ...options.headers }, body: options.json === undefined ? undefined : JSON.stringify(options.json) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  const siwe = (address: Address, nonce: string, over: object = {}) =>
    createSiweMessage({ address, nonce, chainId: 84532, domain: new URL(ORIGIN).host, uri: ORIGIN, version: "1", issuedAt: new Date(), ...over });

  /** A person using the API with a real signature, as the dashboard does. */
  async function signIn(owner: Account = account()) {
    const { body: { nonce } } = await call("POST", "/auth/nonce", { json: {} });
    const message = siwe(owner.address, nonce);
    const res = await call("POST", "/auth/verify", { json: { message, signature: await owner.signMessage({ message }) } });
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const as = (method: string, path: string, json?: unknown, headers = {}) => call(method, path, { json, headers: { cookie, ...headers } });
    const createWallet = (name = "Travel agent", key = randomBytes(8).toString("hex")) => as("POST", "/wallets", { name }, { "idempotency-key": key });
    return {
      owner, cookie, as, createWallet,
      async deployedWallet() {
        const { body } = await createWallet();
        await as("POST", `/wallets/${body.id}/deploy`);
        await settle();
        return (await as("GET", `/wallets/${body.id}`)).body;
      },
      async agent(signer: Account = account()) {
        const { body } = await as("POST", "/agents", { slug: `agent-${randomBytes(4).toString("hex")}`, name: "Test agent", signerAddress: signer.address });
        return this.agentClient(body.id, signer);
      },
      /** Acts as an agent that is already registered. */
      async agentClient(id: string, signer: Account) {
        const { body: key } = await as("POST", `/agents/${id}/api-keys`, { name: "test" });
        const call2 = (method: string, path: string, json?: unknown) => call(method, path, { json, headers: { authorization: `Bearer ${key.secret}`, origin: "" } });
        /** Asks, signs and submits, as an agent that uses the API does. */
        const request = (walletId: string, json: object, key2 = randomBytes(8).toString("hex")) =>
          call("POST", `/wallets/${walletId}/transactions`, { json, headers: { authorization: `Bearer ${key.secret}`, origin: "", "idempotency-key": key2 } });
        const signPayload = (t: any) => signer.signTypedData(agentTypedData(t.domain.chainId, t.domain.verifyingContract, t.message.data, t.message.salt));
        const submit = async (walletId: string, json: object) => {
          const asked = await request(walletId, json);
          if (asked.body.status !== "awaiting_signature") return asked;
          return call2("POST", `/transactions/${asked.body.id}/signature`, { signature: await signPayload(asked.body.typedData) });
        };
        return { request, signPayload, submit, id, signer, keyId: key.id as string, secret: key.secret as string, as: call2 };
      },
      async sign(actionId: string, signer: Account = owner) {
        const prepared = await as("POST", `/owner-actions/${actionId}/prepare`);
        if (prepared.status !== 200) return prepared;
        const tx: SafeTx = parseSafeTx(prepared.body.safeTx);
        const signature = await signer.signTypedData(safeTypedData(84532, prepared.body.safeAddress, tx));
        return as("POST", `/owner-actions/${actionId}/signature`, { safeTxHash: prepared.body.safeTxHash, signature });
      },
      /** Reviews and signs one request, as the dashboard does. */
      async approve(approvalId: string, signer: Account = owner) {
        const prepared = await as("POST", `/approvals/${approvalId}/prepare`);
        if (prepared.status !== 200) return prepared;
        const signature = await signer.signTypedData(safeTypedData(84532, prepared.body.safeAddress, parseSafeTx(prepared.body.safeTx)));
        return as("POST", `/approvals/${approvalId}/approve`, { safeTxHash: prepared.body.safeTxHash, signature });
      },
      async link(walletId: string, agentId: string, expiresAt = new Date(Date.now() + 7 * 86_400_000)) {
        const res = await as("POST", `/wallets/${walletId}/delegation`, { agentId, expiresAt: expiresAt.toISOString() });
        if (res.status !== 201) return res;
        const signed = await this.sign(res.body.ownerAction.id);
        if (signed.status !== 202) return signed;
        await settle();
        return as("GET", `/wallets/${walletId}/delegation`);
      },
      /** Money in both tokens, on the local chain only. */
      async fund(safe: Address, amount = 1000) {
        for (const t of Object.values(getNetwork(84532).tokens)) await giveUsdc(fork.client, t.address, safe, BigInt(amount) * 10n ** 6n);
      },
      async publish(walletId: string, agentId: string, policy: object) {
        const res = await as("POST", `/wallets/${walletId}/policies`, { agentId, policy });
        if (res.status !== 201) return res;
        const signed = await this.sign(res.body.ownerAction.id);
        if (signed.status !== 202) return signed;
        await settle();
        return as("GET", `/wallets/${walletId}/policies/${res.body.policy.version}`);
      },
      async revoke(walletId: string) {
        const { body } = await as("POST", `/wallets/${walletId}/delegation/revoke`);
        await this.sign(body.id);
        await settle();
        return as("GET", `/owner-actions/${body.id}`);
      },
    };
  }

  return {
    db, ownerDb: database.owner, fork, rpc: rpc.state, rpcUrl: rpc.url, chain: chain as PublicClient, app, call, siwe, signIn, settle, newWorker, config,
    async stop() { rpc.stop(); if (!live) fork.stop(); await database.drop(); },
  };
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;
