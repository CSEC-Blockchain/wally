import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { getNetwork } from "@wally/shared";
import { verifyChain } from "../src/chain";
import { apiConfig, workerConfig } from "../src/config";
import { type Harness, ORIGIN, account, startHarness } from "./harness";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h?.stop(); });
const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];

describe("sign-in", () => {
  const attempt = async (over: object, signer = account(), as = signer) => {
    const { body: { nonce } } = await h.call("POST", "/auth/nonce", { json: {} });
    const message = h.siwe(as.address, nonce, over);
    return { message, res: await h.call("POST", "/auth/verify", { json: { message, signature: await signer.signMessage({ message }) } }) };
  };
  test.each([
    ["another site's domain", { domain: "evil.example" }], ["another site's address", { uri: "https://evil.example" }], ["another chain", { chainId: 1 }],
    ["an old message", { issuedAt: new Date(Date.now() - 3600_000) }], ["a message that already expired", { expirationTime: new Date(Date.now() - 1000) }],
  ])("refuses %s", async (_, over) => expect(code((await attempt(over)).res)).toEqual([401, "invalid_signature"]));
  test("refuses someone else's signature", async () => expect(code((await attempt({}, account(), account())).res)).toEqual([401, "invalid_signature"]));
  test("refuses an invented nonce", async () => expect(code((await attempt({ nonce: "abcdefgh12345678" })).res)).toEqual([401, "nonce_expired"]));
  test("a signed message works once", async () => {
    const signer = account();
    const { message, res } = await attempt({}, signer);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly.*SameSite=Lax/i);
    expect(code(await h.call("POST", "/auth/verify", { json: { message, signature: await signer.signMessage({ message }) } }))).toEqual([401, "nonce_expired"]);
  });
  test("signing in twice keeps one project, even at the same moment", async () => {
    const owner = account();
    await Promise.all([h.signIn(owner), h.signIn(owner), h.signIn(owner)]);
    const { rows } = await h.db.query("SELECT count(*)::int AS n FROM project_members m JOIN users u ON u.id = m.user_id WHERE u.address = $1", [Buffer.from(owner.address.slice(2), "hex")]);
    expect(rows[0].n).toBe(1);
  });
  test("signing out ends the session, and only a hash was stored", async () => {
    const human = await h.signIn();
    const token = human.cookie.split("=")[1]!;
    expect((await h.db.query("SELECT FROM sessions WHERE token_hash = $1", [Buffer.from(token)])).rowCount).toBe(0);
    expect((await human.as("GET", "/me")).status).toBe(200);
    expect((await human.as("POST", "/auth/logout")).status).toBe(204);
    expect(code(await human.as("GET", "/me"))).toEqual([401, "unauthenticated"]);
  });
  test("with a list, only the people on it can use Wally, and leaving the list ends their access", async () => {
    const [invited, stranger] = [await h.signIn(), account()];
    const agent = await invited.agent();
    try {
      h.config.ALLOWED_ADDRESSES = [invited.owner.address];
      expect(code((await attempt({}, stranger)).res)).toEqual([403, "not_invited"]);
      expect((await h.db.query("SELECT FROM users WHERE address = $1", [Buffer.from(stranger.address.slice(2), "hex")])).rowCount).toBe(0);
      expect((await attempt({}, invited.owner)).res.status).toBe(200);
      expect((await invited.as("GET", "/me")).status).toBe(200);
      expect(code(await agent.as("GET", "/wallets/wal_000000000000000000000000"))[0]).toBe(404);
      h.config.ALLOWED_ADDRESSES = [stranger.address];
      expect(code(await invited.as("GET", "/me"))).toEqual([401, "unauthenticated"]);
      expect(code(await agent.as("GET", "/wallets/wal_000000000000000000000000"))).toEqual([401, "unauthenticated"]);
    } finally { h.config.ALLOWED_ADDRESSES = undefined; }
  });
  test("an expired session is refused", async () => {
    const human = await h.signIn();
    await h.db.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
    expect((await human.as("GET", "/wallets")).status).toBe(401);
  });
});

describe("who may do what", () => {
  const routes: [string, string][] = [
    ["GET", "/me"], ["GET", "/wallets"], ["POST", "/wallets"], ["GET", "/wallets/ID"], ["POST", "/wallets/ID/deploy"], ["GET", "/wallets/ID/balance"], ["GET", "/wallets/ID/events"],
    ["GET", "/wallets/ID/delegation"], ["POST", "/wallets/ID/delegation"], ["POST", "/wallets/ID/delegation/revoke"], ["POST", "/wallets/ID/delegation/check"],
    ["GET", "/agents"], ["POST", "/agents"], ["GET", "/agents/ID"], ["POST", "/agents/ID/disable"], ["POST", "/agents/ID/api-keys"], ["GET", "/agents/ID/api-keys"], ["DELETE", "/api-keys/ID"],
    ["GET", "/owner-actions/ID"], ["POST", "/owner-actions/ID/prepare"], ["POST", "/owner-actions/ID/signature"], ["POST", "/owner-actions/ID/cancel"],
    ["GET", "/delegation-checks/ID"], ["POST", "/delegation-checks/ID/signature"],
    ["POST", "/wallets/ID/policies"], ["GET", "/wallets/ID/policies"], ["GET", "/wallets/ID/policies/1"], ["GET", "/wallets/ID/policy"], ["POST", "/wallets/ID/policy/disable"],
    ["POST", "/wallets/ID/transactions/evaluate"], ["POST", "/wallets/ID/transactions"], ["GET", "/wallets/ID/transactions"], ["GET", "/transactions/ID"], ["POST", "/transactions/ID/signature"],
  ];
  test.each(routes)("%s %s needs a caller", async (method, path) => {
    const url = path.replace("ID", "wal_000000000000000000000000");
    expect(code(await h.call(method, url, { json: method === "GET" ? undefined : {} }))).toEqual([401, "unauthenticated"]);
    for (const bad of ["Bearer nope", `Bearer wly_agt_${"a".repeat(43)}`]) expect((await h.call(method, url, { headers: { authorization: bad }, json: method === "GET" ? undefined : {} })).status).toBe(401);
  });

  test("another site cannot use the owner's cookie", async () => {
    const human = await h.signIn();
    for (const origin of ["https://evil.example", "", "null", `${ORIGIN}.evil.example`]) {
      expect(code(await human.as("POST", "/agents", { slug: "abc", name: "x", signerAddress: account().address }, { origin }))).toEqual([403, "bad_origin"]);
    }
  });

  test("one person cannot see or change anything of another's", async () => {
    const [alice, mallory] = [await h.signIn(), await h.signIn()];
    const wallet = await alice.deployedWallet();
    const agent = await alice.agent();
    const theirs = await mallory.agent();
    const { body: { ownerAction } } = await alice.as("POST", `/wallets/${wallet.id}/delegation`, { agentId: agent.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    for (const [method, path, json] of [
      ["GET", `/wallets/${wallet.id}`], ["POST", `/wallets/${wallet.id}/deploy`], ["GET", `/wallets/${wallet.id}/balance`], ["GET", `/wallets/${wallet.id}/events`], ["GET", `/wallets/${wallet.id}/delegation`],
      ["POST", `/wallets/${wallet.id}/delegation`, { agentId: theirs.id, expiresAt }], ["POST", `/wallets/${wallet.id}/delegation/revoke`],
      ["GET", `/agents/${agent.id}`], ["POST", `/agents/${agent.id}/disable`], ["POST", `/agents/${agent.id}/api-keys`, { name: "x" }], ["DELETE", `/api-keys/${agent.keyId}`],
      ["GET", `/owner-actions/${ownerAction.id}`], ["POST", `/owner-actions/${ownerAction.id}/prepare`], ["POST", `/owner-actions/${ownerAction.id}/cancel`],
      ["POST", `/owner-actions/${ownerAction.id}/signature`, { safeTxHash: `0x${"0".repeat(64)}`, signature: `0x${"0".repeat(130)}` }],
    ] as [string, string, unknown?][]) expect([path, ...code(await mallory.as(method, path, json))]).toEqual([path, 404, "not_found"]);
    expect((await mallory.as("GET", "/wallets")).body.data).toEqual([]);
    const own = await mallory.deployedWallet();
    expect((await mallory.as("POST", `/wallets/${own.id}/delegation`, { agentId: agent.id, expiresAt })).status).toBe(404); // cannot borrow Alice's agent
    expect((await theirs.as("GET", `/wallets/${wallet.id}`)).status).toBe(404);
    expect((await agent.as("GET", "/me")).status).toBe(403); // the key still works, but an agent is not a person
  });

  test("an agent's key cannot act as its owner", async () => {
    const human = await h.signIn();
    const wallet = await human.deployedWallet();
    const agent = await human.agent();
    await human.link(wallet.id, agent.id);
    expect((await agent.as("GET", `/wallets/${wallet.id}`)).status).toBe(200);
    for (const [method, path] of [["GET", "/wallets"], ["GET", "/agents"], ["POST", "/wallets"], ["POST", `/wallets/${wallet.id}/deploy`], ["POST", `/wallets/${wallet.id}/delegation`], ["POST", `/wallets/${wallet.id}/delegation/revoke`], ["POST", `/agents/${agent.id}/api-keys`], ["POST", `/agents/${agent.id}/disable`], ["DELETE", `/api-keys/${agent.keyId}`]] as const) {
      expect(code(await agent.as(method, path, method === "GET" ? undefined : {})), path).toEqual([403, "insufficient_scope"]);
    }
    const view = (await agent.as("GET", `/wallets/${wallet.id}/delegation`)).body;
    expect(view).toMatchObject({ pending: null, ownerActions: [], history: [] });
    expect((await human.as("POST", `/wallets/${wallet.id}/delegation/check`)).status).toBe(403);

    // Disabling stops the key at once and says plainly that the chain still trusts the agent.
    expect((await human.as("POST", `/agents/${agent.id}/disable`)).body).toMatchObject({ status: "disabled", onChainAccess: true });
    expect((await agent.as("GET", `/wallets/${wallet.id}`)).status).toBe(401);
  });

  test("a revoked key stops working", async () => {
    const human = await h.signIn();
    const agent = await human.agent();
    expect((await agent.as("GET", "/me")).status).toBe(403);
    expect((await human.as("DELETE", `/api-keys/${agent.keyId}`)).status).toBe(204);
    expect((await agent.as("GET", "/me")).status).toBe(401);
  });
});

describe("input", () => {
  test("agents need their own plain key", async () => {
    const human = await h.signIn();
    const make = (signerAddress: string, slug = `s-${Math.random().toString(36).slice(2, 10)}`) => human.as("POST", "/agents", { slug, name: "x", signerAddress });
    expect(code(await make(human.owner.address))).toEqual([422, "signer_is_owner"]);
    expect(code(await make(getNetwork(84532).contracts.usdc.address))).toEqual([422, "signer_is_contract"]);
    expect(code(await make(h.fork.relayer.address))).toEqual([422, "invalid_signer"]);
    expect(code(await make(`0x${"0".repeat(40)}`))).toEqual([422, "invalid_signer"]);
    const signer = account().address;
    expect((await make(signer, "travel")).status).toBe(201);
    expect(code(await make(signer))).toEqual([409, "signer_in_use"]);
    expect(code(await make(account().address, "travel"))).toEqual([409, "slug_taken"]);
    for (const bad of ["0x123", "not an address", ""]) expect((await make(bad)).status).toBe(400);
  });

  test("wallets need a name, a key and the right chain", async () => {
    const human = await h.signIn();
    const post = (json: unknown, headers = {}) => human.as("POST", "/wallets", json, headers);
    const key = { "idempotency-key": "key-12345" };
    expect(code(await post({ name: "x" }))).toEqual([400, "idempotency_key_required"]);
    expect(code(await post({ name: "x", chainId: 8453 }, key))).toEqual([422, "unsupported_chain"]);
    for (const bad of [{}, { name: "" }, { name: "x".repeat(61) }, { name: "x", ownerAddress: account().address }, [], null]) expect((await post(bad, key)).status).toBe(400);
    expect((await human.as("GET", "/wallets/nonsense")).status).toBe(400);
    expect((await human.as("GET", "/wallets/wal_000000000000000000000000")).status).toBe(404);
  });

  test("a smart contract cannot own a wallet, but an EIP-7702 account can", async () => {
    const human = await h.signIn();
    await h.fork.client.setCode({ address: human.owner.address, bytecode: "0x6001" });
    expect(code(await human.createWallet())).toEqual([422, "invalid_owner"]);
    await h.fork.client.setCode({ address: human.owner.address, bytecode: `0xef0100${"ab".repeat(20)}` });
    expect((await human.createWallet()).status).toBe(201);
  });

  test("a project has a wallet limit, enforced under parallel requests, and lists in pages", async () => {
    const human = await h.signIn();
    const all = await Promise.all(Array.from({ length: 13 }, () => human.createWallet()));
    expect(all.filter((r) => r.status === 201)).toHaveLength(10);
    expect(all.filter((r) => r.body.error?.code === "wallet_limit_reached")).toHaveLength(3);
    const seen: string[] = [];
    let cursor = "";
    do {
      const { body } = await human.as("GET", `/wallets?limit=4${cursor && `&cursor=${cursor}`}`);
      seen.push(...body.data.map((w: any) => w.id));
      cursor = body.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(10);
    expect(seen).toHaveLength(10);
  });

  test("links are validated and limited to one at a time", async () => {
    const human = await h.signIn();
    const [a, b] = [await human.agent(), await human.agent()];
    const soon = new Date(Date.now() + 86_400_000).toISOString();
    const undeployed = (await human.createWallet()).body;
    expect(code(await human.as("POST", `/wallets/${undeployed.id}/delegation`, { agentId: a.id, expiresAt: soon }))).toEqual([409, "wallet_not_deployed"]);
    const [w1, w2] = [await human.deployedWallet(), await human.deployedWallet()];
    const ask = (walletId: string, agentId: string, expiresAt = soon) => human.as("POST", `/wallets/${walletId}/delegation`, { agentId, expiresAt });
    for (const ms of [-1000, 60_000, 91 * 86_400_000]) expect(code(await ask(w1.id, a.id, new Date(Date.now() + ms).toISOString()))).toEqual([422, "invalid_expiry"]);
    const both = await Promise.all([ask(w1.id, a.id), ask(w1.id, b.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const open = both.find((r) => r.status === 201)!.body;
    expect(code(await ask(w2.id, open.delegation.agentId))).toEqual([409, "agent_has_wallet"]);
    expect((await human.as("POST", `/owner-actions/${open.ownerAction.id}/cancel`)).body.status).toBe("cancelled");
    expect(code(await human.as("POST", `/owner-actions/${open.ownerAction.id}/prepare`))).toEqual([409, "owner_action_wrong_status"]);
    expect((await ask(w2.id, open.delegation.agentId)).status).toBe(201);
    await human.as("POST", `/agents/${b.id}/disable`);
    expect(code(await ask(w1.id, b.id))).toEqual([409, "agent_disabled"]);
  });

  test("oversized and broken bodies are refused without details", async () => {
    expect((await h.call("POST", "/auth/verify", { json: { message: "x".repeat(40_000), signature: "0x" } })).status).toBe(413);
    const res = await h.app.request("/v1/auth/verify", { method: "POST", headers: { origin: ORIGIN }, body: "{" });
    expect(res.status).toBe(400);
  });

  test("repeated requests from one caller are slowed down", async () => {
    const human = await h.signIn();
    const results = [];
    for (let i = 0; i < 45; i++) results.push((await human.as("POST", "/agents", {})).status);
    expect(results.filter((s) => s === 429).length).toBeGreaterThan(0);
  });
});

describe("safeguards", () => {
  test("the application cannot rewrite the audit log or delete records", async () => {
    await h.signIn();
    for (const sql of ["UPDATE audit_events SET type = 'x'", "DELETE FROM audit_events", "TRUNCATE audit_events", "DELETE FROM wallets", "DELETE FROM chain_submissions", "ALTER TABLE wallets ADD COLUMN x int", "SELECT * FROM schema_migrations"]) {
      await expect(h.db.query(sql), sql).rejects.toThrow(/permission denied|must be owner/);
    }
  });

  test("no key material reaches the database", async () => {
    const human = await h.signIn();
    const agent = await human.agent();
    const { rows: tables } = await h.ownerDb.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    for (const { table_name } of tables) {
      const { rows } = await h.ownerDb.query(`SELECT row_to_json(t)::text AS row FROM ${table_name} t`);
      for (const { row } of rows) for (const secret of [agent.secret, human.cookie.split("=")[1]!]) expect(row).not.toContain(secret);
    }
  });

  test("startup refuses the wrong chain, and config errors never print values", async () => {
    await expect(verifyChain({ ...h.config, CHAIN_ID: 84532 })).resolves.toBeUndefined();
    await expect(verifyChain({ ...h.config, CHAIN_ID: 1 })).rejects.toThrow("expected 1");
    await h.fork.client.setCode({ address: getNetwork(84532).contracts.multiSendCallOnly.address, bytecode: "0x00" });
    await expect(verifyChain(h.config)).rejects.toThrow("Unexpected code at multiSendCallOnly");
    const env = { DATABASE_URL: "postgres://x", RPC_URL: "https://rpc.example/secret-token", APP_ORIGIN: ORIGIN, RELAYER_PRIVATE_KEY: "0xsecretvalue" };
    expect(() => workerConfig(env as never)).toThrow(/RELAYER_PRIVATE_KEY/);
    try { workerConfig(env as never); } catch (e) { expect(String(e)).not.toMatch(/secretvalue|secret-token/); }
    expect(() => apiConfig({ ...env, CHAIN_ID: "1" } as never)).toThrow(/CHAIN_ID/);
    expect(() => apiConfig({ ...env, APP_ORIGIN: "https://x.example/path" } as never)).toThrow(/APP_ORIGIN/);
    const hosted = { ...env, APP_ORIGIN: "https://x.example" };
    for (const list of [undefined, "", "0x1234", "nobody"]) expect(() => apiConfig({ ...hosted, ALLOWED_ADDRESSES: list } as never), list).toThrow(/ALLOWED_ADDRESSES/);
    expect(apiConfig({ ...hosted, ALLOWED_ADDRESSES: "*" } as never).ALLOWED_ADDRESSES).toBeUndefined();
    const [a, b] = [account().address, account().address];
    expect(apiConfig({ ...hosted, ALLOWED_ADDRESSES: `${a}, ${b.toLowerCase()}` } as never).ALLOWED_ADDRESSES).toEqual([a, b]);
  });
});
