import {
  type SafeTx, attachAgentSignature, agentTypedData, buildSafeTx, checkSalt, compilePolicy, describeSafeTx, encodePolicyCall, encodeSafeExecution, encodeTransfer, predictRoles,
  readAllowances, readTokenBalance, roleKey, safeTypedData, sameRules,
} from "@wally/shared";
import { type Address, encodeFunctionData, parseAbi } from "viem";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseSafeTx } from "../src/delegations";
import { type Harness, account, startHarness } from "./harness";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h?.stop(); });

const WETH: Address = "0x4200000000000000000000000000000000000006";
const shop = account().address;
const units = (n: number) => BigInt(Math.round(n * 1e6));
const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];
const reasons = (body: any) => body.decision.reasons.map((r: any) => r.code);
const rules = (over: object = {}) => ({
  tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: "15", monthly: "20" }], recipients: [{ address: shop, label: "Shop" }],
  contracts: [], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), ...over,
});
const daily = (n: string) => ({ tokens: [{ token: "USDC", perPayment: "5", daily: n, weekly: "15", monthly: "20" }] });
const pay = (amount: string, over: object = {}) => ({ type: "transfer", token: "USDC", to: shop, amount, ...over });
const held = (of: Address, token: "USDC" | "EURC" = "USDC") => readTokenBalance(h.chain, 84532, token, of);

type Human = Awaited<ReturnType<Harness["signIn"]>>;
type Agent = Awaited<ReturnType<Human["agent"]>>;
/** An owner, a funded wallet, and an agent whose first policy is in force. */
async function setup(over: object = {}) {
  const human = await h.signIn();
  const wallet = await human.deployedWallet();
  await human.fund(wallet.address);
  const agent = await human.agent();
  const { body: policy } = await human.publish(wallet.id, agent.id, rules(over));
  expect(policy).toMatchObject({ status: "active", version: 1 });
  return { human, wallet, agent, policy };
}
/** The agent ignores Wally and has any account submit its own signature. */
async function direct(agent: Agent, safe: Address, data: `0x${string}`) {
  const roles = predictRoles(84532, safe), salt = checkSalt(`direct-${Math.random()}`);
  return h.fork.send(attachAgentSignature(roles, data, salt, await agent.signer.signTypedData(agentTypedData(84532, roles, data, salt))));
}
const paidDirectly = (agent: Agent, safe: Address, version: number, amount: number) => direct(agent, safe, encodePolicyCall(version, encodeTransfer(84532, "USDC", shop, units(amount))));
const asOwner = async (human: Human, safe: Address, tx: SafeTx) => h.fork.send(encodeSafeExecution(safe, tx, await human.owner.signTypedData(safeTypedData(84532, safe, tx))));
const events = async (human: Human, id: string) => (await human.as("GET", `/wallets/${id}/events?limit=100`)).body.data.map((e: any) => e.type) as string[];
const budget = async (who: { as: Human["as"] | Agent["as"] }, id: string, window = "daily") => (await who.as("GET", `/wallets/${id}/policy`)).body.budgets[0].windows.find((w: any) => w.window === window);
const scan = async () => { while (await h.newWorker().scan()); await h.settle(); };

describe("publishing a policy", () => {
  test("create, review, sign, pay, and see what is left", async () => {
    const human = await h.signIn();
    const wallet = await human.deployedWallet();
    await human.fund(wallet.address);
    const agent = await human.agent();
    const policy = rules({ contracts: [{ address: WETH.toLowerCase(), label: "WETH", methods: ["withdraw(uint256 amount)"] }] });
    expect(code(await agent.request(wallet.id, pay("1")))).toEqual([404, "not_found"]);
    const created = await human.as("POST", `/wallets/${wallet.id}/policies`, { agentId: agent.id, policy });
    expect(created).toMatchObject({ status: 201, body: { policy: { version: 1, status: "awaiting_signature", rules: { contracts: [{ address: WETH, methods: ["withdraw(uint256)"] }] } }, ownerAction: { kind: "install_policy" } } });
    expect(code(await human.as("GET", `/wallets/${wallet.id}/policy`))).toEqual([404, "not_found"]); // nothing is in force until the owner signs

    // The browser reads the exact bytes, and they must be the rules on screen.
    const prepared = (await human.as("POST", `/owner-actions/${created.body.ownerAction.id}/prepare`)).body;
    const read = describeSafeTx(parseSafeTx(prepared.safeTx), { chainId: 84532, safe: wallet.address, owner: human.owner.address, allowances: await readAllowances(h.chain, 84532, wallet.address) });
    if (read.kind !== "policy") throw new Error(read.kind);
    expect(read).toMatchObject({ agent: agent.signer.address, version: 1 });
    expect(sameRules(read.policy, compilePolicy(84532, created.body.policy.rules))).toBe(true);

    for (const signer of [agent.signer, account()]) expect(code(await human.sign(created.body.ownerAction.id, signer))).toEqual([422, "invalid_signature"]);
    expect((await human.sign(created.body.ownerAction.id)).status).toBe(202);
    await h.settle();
    expect((await agent.as("GET", `/wallets/${wallet.id}/policy`)).body).toMatchObject({ version: 1, status: "active", changedOutsideWally: false, budgets: [{ token: "USDC", balance: "1000", windows: [{ window: "daily", limit: "10", spent: "0", reserved: "0", available: "10" }, { window: "weekly" }, { window: "monthly" }] }] });

    const before = await held(shop);
    const asked = await agent.request(wallet.id, pay("4.5"));
    expect(asked).toMatchObject({ status: 201, body: { status: "awaiting_signature", decision: { outcome: "ALLOWED", reasons: [] }, policyVersion: 1, source: "api" } });
    expect(await budget(human, wallet.id)).toMatchObject({ spent: "0", reserved: "4.5", available: "5.5" });
    const signature = await agent.signPayload(asked.body.typedData);
    expect((await agent.as("POST", `/transactions/${asked.body.id}/signature`, { signature })).body.status).toBe("queued");
    expect(code(await agent.as("POST", `/transactions/${asked.body.id}/signature`, { signature }))).toEqual([409, "transaction_wrong_status"]);
    await h.settle();
    expect((await agent.as("GET", `/transactions/${asked.body.id}`)).body).toMatchObject({ status: "confirmed", failureCode: null, txHash: expect.stringMatching(/^0x/) });
    expect(await held(shop) - before).toBe(units(4.5));
    expect(await budget(human, wallet.id)).toMatchObject({ spent: "4.5", reserved: "0", available: "5.5" });
    expect(await events(human, wallet.id)).toEqual(expect.arrayContaining(["policy.created", "owner_action.signed", "policy.active", "transaction.allowed", "transaction.signed", "transaction.confirmed"]));

    // The approved method works through the same path. Nothing else on that contract does.
    await human.publish(wallet.id, agent.id, { ...policy, contracts: [{ address: WETH, label: "", methods: ["withdraw(uint256)"] }] });
    const call = (signature: string, args: readonly unknown[]) => ({ type: "call", to: WETH, data: encodeFunctionData({ abi: parseAbi([signature] as never) as never, args: args as never } as never) });
    const done = await agent.submit(wallet.id, call("function withdraw(uint256)", [0n]));
    await h.settle();
    expect((await agent.as("GET", `/transactions/${done.body.id}`)).body).toMatchObject({ status: "confirmed", type: "call" });
    expect(reasons((await agent.request(wallet.id, call("function approve(address,uint256)", [shop, 1n]))).body)).toEqual(["method_not_approved"]);
  });

  test("invalid rules are refused with the field that is wrong, and nothing is recorded", async () => {
    const human = await h.signIn();
    const wallet = await human.deployedWallet();
    const agent = await human.agent();
    const cases: [object, string][] = [
      [daily("0"), "tokens.0.daily"], [daily("4"), "tokens.0.daily"], [daily("1.0000001"), "tokens.0.daily"], [daily("-5"), "tokens.0.daily"], [daily("1e9"), "tokens.0.daily"],
      [{ recipients: [] }, "recipients"], [{ recipients: [{ address: "0x1234", label: "" }] }, "recipients.0.address"], [{ recipients: [{ address: wallet.address, label: "" }] }, "recipients.0.address"],
      [{ tokens: [{ token: "DAI", perPayment: "1", daily: "1", weekly: null, monthly: null }] }, "tokens.0.token"],
      [{ expiresAt: new Date(Date.now() - 1000).toISOString() }, "expiresAt"], [{ expiresAt: new Date(Date.now() + 400 * 86_400_000).toISOString() }, "expiresAt"],
      [{ contracts: [{ address: wallet.address, label: "", methods: ["pause()"] }] }, "contracts.0.address"], [{ contracts: [{ address: WETH, label: "", methods: ["approve(address,uint256)"] }] }, "contracts.0.methods.0"],
      [{ contracts: [{ address: account().address, label: "", methods: ["claim()"] }] }, "contracts.0.address"], // no code there
    ];
    for (const [over, path] of cases) {
      const res = await human.as("POST", `/wallets/${wallet.id}/policies`, { agentId: agent.id, policy: rules(over) });
      expect([...code(res), res.body.error.details?.fields?.map((f: any) => f.path)], JSON.stringify(over)).toEqual([422, "invalid_policy", expect.arrayContaining([path])]);
    }
    for (const policy of [null, "x", [], { ...rules(), surprise: true }]) expect(code(await human.as("POST", `/wallets/${wallet.id}/policies`, { agentId: agent.id, policy }))).toEqual([422, "invalid_policy"]);
    expect((await human.as("GET", `/wallets/${wallet.id}/policies`)).body.data).toEqual([]);
  });

  test("an edit is a new version. The old one stays readable, cannot be altered, and stops working", async () => {
    const { human, wallet, agent } = await setup();
    await agent.submit(wallet.id, pay("5"));
    await h.settle();
    expect((await human.publish(wallet.id, agent.id, rules(daily("7")))).body).toMatchObject({ version: 2, status: "active" });
    expect(await budget(human, wallet.id)).toMatchObject({ limit: "7", spent: "5", available: "2" }); // what was spent carries over
    const { data } = (await human.as("GET", `/wallets/${wallet.id}/policies`)).body;
    expect(data.map((p: any) => [p.version, p.status, p.rules.tokens[0].daily])).toEqual([[2, "active", "7"], [1, "superseded", "10"]]);
    await expect(h.db.query("UPDATE policies SET rules = '{}'")).rejects.toThrow(/permission denied/);
    await expect(h.db.query("DELETE FROM policies")).rejects.toThrow(/permission denied/);
    expect((await paidDirectly(agent, wallet.address, 1, 1)).status).toBe("reverted");
    expect(reasons((await agent.request(wallet.id, pay("3"))).body)).toEqual(["over_daily_limit"]);
  });

  test("a wallet has one change in progress at a time, and a cancelled one never takes effect", async () => {
    const { human, wallet, agent } = await setup();
    const results = await Promise.all(Array.from({ length: 5 }, () => human.as("POST", `/wallets/${wallet.id}/policies`, { agentId: agent.id, policy: rules(daily("6")) })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    const { ownerAction, policy } = results.find((r) => r.status === 201)!.body;
    expect((await human.as("POST", `/owner-actions/${ownerAction.id}/cancel`)).status).toBe(200);
    expect(code(await human.sign(ownerAction.id))[0]).toBe(409);
    expect((await human.as("GET", `/wallets/${wallet.id}/policies/${policy.version}`)).body.status).toBe("cancelled");
    expect(await budget(human, wallet.id)).toMatchObject({ limit: "10" });
  });

  test("a policy replaces a link from Phase 1, and another agent inherits what was spent", async () => {
    const human = await h.signIn();
    const wallet = await human.deployedWallet();
    await human.fund(wallet.address);
    const [first, second] = [await human.agent(), await human.agent()];
    await human.link(wallet.id, first.id);
    expect(reasons((await first.request(wallet.id, pay("1"))).body)).toEqual(["no_policy"]);
    expect((await human.publish(wallet.id, first.id, rules())).body.status).toBe("active");
    expect(code(await first.as("POST", `/wallets/${wallet.id}/delegation/check`))).toEqual([409, "not_a_link"]);
    await first.submit(wallet.id, pay("5"));
    await h.settle();
    expect((await human.publish(wallet.id, second.id, rules())).body.status).toBe("active");
    expect((await first.as("GET", `/wallets/${wallet.id}/policy`)).status).toBe(404);
    expect(await budget(second, wallet.id)).toMatchObject({ spent: "5" });
    expect((await paidDirectly(first, wallet.address, 1, 1)).status).toBe("reverted");
  });

  test("if the agent pays while the owner is signing, the change is not applied and the owner is asked again", async () => {
    const { human, wallet, agent } = await setup();
    const { body: { ownerAction } } = await human.as("POST", `/wallets/${wallet.id}/policies`, { agentId: agent.id, policy: rules(daily("8")) });
    await human.sign(ownerAction.id);
    expect((await paidDirectly(agent, wallet.address, 1, 5)).status).toBe("success"); // lands before the owner's change
    await h.settle();
    expect((await human.as("GET", `/owner-actions/${ownerAction.id}`)).body).toMatchObject({ status: "awaiting_signature", failureCode: "budget_changed" });
    expect(await budget(human, wallet.id)).toMatchObject({ limit: "10", spent: "5" });
    await human.sign(ownerAction.id);
    await h.settle();
    expect((await human.as("GET", `/owner-actions/${ownerAction.id}`)).body).toMatchObject({ status: "confirmed", failureCode: null });
    expect(await budget(human, wallet.id)).toMatchObject({ limit: "8", spent: "5", available: "3" });
  });

  test("the largest policy fits the gas cap", async () => {
    const recipients = Array.from({ length: 50 }, (_, i) => ({ address: account().address, label: `r${i}` }));
    const tokens = ["USDC", "EURC"].map((token) => ({ token, perPayment: "5", daily: "10", weekly: "15", monthly: "20" }));
    const contracts = [{ address: WETH, label: "", methods: Array.from({ length: 10 }, (_, i) => `method${i}(uint256)`) }];
    const { wallet, agent } = await setup({ recipients, tokens, contracts });
    const { body } = await agent.submit(wallet.id, { type: "transfer", token: "EURC", to: recipients[49]!.address, amount: "5" });
    await h.settle();
    expect((await agent.as("GET", `/transactions/${body.id}`)).body.status).toBe("confirmed");
    expect(await held(recipients[49]!.address, "EURC")).toBe(units(5));
  });
});

describe("decisions", () => {
  test("a rejected request lists every rule it breaks, is recorded, and has nothing to sign", async () => {
    const { human, wallet, agent } = await setup();
    const stranger = account().address;
    const table: [object, string, string[]][] = [
      [pay("11", { to: stranger }), "REJECTED", ["recipient_not_approved", "over_payment_limit", "over_daily_limit"]],
      [pay("5.000001"), "REJECTED", ["over_payment_limit"]], [pay("0"), "REJECTED", ["invalid_amount"]], [pay("1", { token: "EURC" }), "REJECTED", ["token_not_approved"]],
      [{ type: "call", to: WETH, data: "0x12345678" }, "REJECTED", ["contract_not_approved"]], [{ type: "approve", token: "USDC", to: shop, amount: "1" }, "REJECTED", ["unsupported_transaction"]],
    ];
    for (const [request, outcome, codes] of table) {
      const dry = await agent.as("POST", `/wallets/${wallet.id}/transactions/evaluate`, request);
      expect([dry.body.outcome, dry.body.reasons.map((r: any) => r.code), dry.body.policyVersion]).toEqual([outcome, codes, 1]);
      const { status, body } = await agent.request(wallet.id, request);
      expect([status, body.status, body.typedData, reasons(body)]).toEqual([201, "rejected", null, codes]);
      expect(code(await agent.as("POST", `/transactions/${body.id}/signature`, { signature: `0x${"11".repeat(65)}` }))).toEqual([409, "transaction_wrong_status"]);
    }
    const { data } = (await human.as("GET", `/wallets/${wallet.id}/transactions`)).body;
    expect(data).toHaveLength(table.length); // dry runs are not recorded
    expect((await human.as("POST", `/wallets/${wallet.id}/transactions/evaluate`, pay("5"))).body.outcome).toBe("ALLOWED");
    expect((await h.db.query("SELECT FROM jobs WHERE kind = 'transaction'")).rowCount).toBe(0);
  });

  test("expiry, a disabled agent and an unreadable chain never lead to ALLOWED", async () => {
    const { human, wallet, agent } = await setup({ expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString() });
    h.rpc.fault = "down";
    try {
      expect(code(await agent.request(wallet.id, pay("1")))).toEqual([503, "chain_unavailable"]);
      expect(code(await agent.as("POST", `/wallets/${wallet.id}/transactions/evaluate`, pay("1")))).toEqual([503, "chain_unavailable"]);
    } finally { h.rpc.fault = "none"; }
    const signed = await agent.submit(wallet.id, pay("1"));
    const snapshot = await h.fork.client.snapshot();
    await h.fork.client.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000) + 2 * 3600 + 1) });
    await h.fork.client.mine({ blocks: 1 });
    const late = await agent.request(wallet.id, pay("1"));
    expect(late.body.decision).toMatchObject({ outcome: "POLICY_EXPIRED", reasons: [{ code: "policy_expired" }] });
    await h.settle(); // signed in time, but the chain is past the end
    expect((await agent.as("GET", `/transactions/${signed.body.id}`)).body).toMatchObject({ status: "failed", failureCode: "policy_expired", signatureLive: true });
    await h.fork.client.revert({ id: snapshot });
    const queued = await agent.submit(wallet.id, pay("1"));
    await human.as("POST", `/agents/${agent.id}/disable`);
    expect((await agent.request(wallet.id, pay("1"))).status).toBe(401);
    await h.settle();
    expect((await human.as("GET", `/transactions/${queued.body.id}`)).body).toMatchObject({ status: "failed", failureCode: "agent_disabled" });
  });
});

describe("duplicates and races", () => {
  test("fifty simultaneous requests cannot reserve more than the limit", async () => {
    const { human, wallet, agent } = await setup();
    const before = await held(shop);
    const all = await Promise.all(Array.from({ length: 50 }, () => agent.request(wallet.id, pay("1"))));
    expect(all.filter((r) => r.status !== 201)).toEqual([]);
    const allowed = all.filter((r) => r.body.status === "awaiting_signature");
    expect(allowed).toHaveLength(10);
    expect(await budget(human, wallet.id)).toMatchObject({ reserved: "10", available: "0" });
    for (const r of allowed) await agent.as("POST", `/transactions/${r.body.id}/signature`, { signature: await agent.signPayload(r.body.typedData) });
    await Promise.all([h.settle(), h.settle(), h.settle()]);
    await h.settle();
    expect(await held(shop) - before).toBe(units(10));
    expect(await budget(human, wallet.id)).toMatchObject({ spent: "10", reserved: "0", available: "0" });
  }, 60_000);

  test("one key means one payment, and a key cannot be reused for something else", async () => {
    const { wallet, agent } = await setup();
    const before = await held(shop);
    const same = await Promise.all(Array.from({ length: 10 }, () => agent.request(wallet.id, pay("2"), "invoice-0001")));
    expect(new Set(same.map((r) => r.body.id)).size).toBe(1);
    expect(same.filter((r) => r.status === 201)).toHaveLength(1);
    expect(code(await agent.request(wallet.id, pay("3"), "invoice-0001"))).toEqual([409, "idempotency_conflict"]);
    expect(code(await agent.request(wallet.id, pay("2"), "short"))).toEqual([400, "idempotency_key_required"]);
    const signature = await agent.signPayload(same[0]!.body.typedData);
    const signed = await Promise.all(Array.from({ length: 5 }, () => agent.as("POST", `/transactions/${same[0]!.body.id}/signature`, { signature })));
    expect(signed.map((r) => r.status).sort()).toEqual([202, 409, 409, 409, 409]);
    await h.settle();
    expect(await held(shop) - before).toBe(units(2));
    expect((await agent.request(wallet.id, pay("2"), "invoice-0001")).body).toMatchObject({ status: "confirmed", typedData: null });
  });

  test("a signature only fits the request it was made for", async () => {
    const { wallet, agent } = await setup();
    const [a, b] = [await agent.request(wallet.id, pay("1")), await agent.request(wallet.id, pay("2"))];
    const forA = await agent.signPayload(a.body.typedData);
    expect(code(await agent.as("POST", `/transactions/${b.body.id}/signature`, { signature: forA }))).toEqual([422, "invalid_signature"]);
    const tampered = structuredClone(a.body.typedData);
    tampered.message.data = encodePolicyCall(1, encodeTransfer(84532, "USDC", shop, units(5)));
    expect(code(await agent.as("POST", `/transactions/${a.body.id}/signature`, { signature: await agent.signPayload(tampered) }))).toEqual([422, "invalid_signature"]);
  });

  test("an unsigned request gives its money back after five minutes", async () => {
    const { human, wallet, agent } = await setup();
    const { body } = await agent.request(wallet.id, pay("5"));
    await h.ownerDb.query("UPDATE transactions SET sign_by = now() - interval '1 second' WHERE id = $1", [body.id]);
    expect((await human.as("GET", `/transactions/${body.id}`)).body.status).toBe("expired");
    expect(code(await agent.as("POST", `/transactions/${body.id}/signature`, { signature: await agent.signPayload(body.typedData) }))).toEqual([409, "transaction_expired"]);
    expect(await budget(human, wallet.id)).toMatchObject({ reserved: "0", available: "10" });
  });
});

describe("failures", () => {
  test("a payment the chain refuses is recorded as failed, with the reason, and its money is released", async () => {
    const { human, wallet, agent } = await setup();
    const { body } = await agent.submit(wallet.id, pay("5"));
    for (const amount of [5, 5]) expect((await paidDirectly(agent, wallet.address, 1, amount)).status).toBe("success"); // spends the day's limit first
    await h.settle();
    expect((await agent.as("GET", `/transactions/${body.id}`)).body).toMatchObject({ status: "failed", failureCode: "over_daily_limit", txHash: null });
    expect(await budget(human, wallet.id)).toMatchObject({ spent: "10", reserved: "0", available: "0" });
  });

  test("a payment that passes the simulation but reverts when mined is failed, not paid", async () => {
    const { human, wallet, agent } = await setup();
    const { body } = await agent.submit(wallet.id, pay("5"));
    const before = await held(shop);
    // Stop after broadcasting, then let the budget disappear in the same block, ahead of it.
    await h.fork.client.setAutomine(false);
    try {
      expect(await h.newWorker().runOne()).toBe(true);
      const roles = predictRoles(84532, wallet.address);
      await h.fork.client.setBalance({ address: agent.signer.address, value: 10n ** 18n });
      for (const [nonce, amount] of [[0, 5], [1, 5]] as const) {
        await h.fork.client.sendRawTransaction({ serializedTransaction: await agent.signer.signTransaction({ chainId: 84532, type: "eip1559", to: roles, data: encodePolicyCall(1, encodeTransfer(84532, "USDC", shop, units(amount))), nonce, gas: 1_000_000n, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 10n ** 10n }) });
      }
      await h.fork.client.mine({ blocks: 1 });
    } finally { await h.fork.client.setAutomine(true); }
    await h.settle();
    expect((await agent.as("GET", `/transactions/${body.id}`)).body).toMatchObject({ status: "failed", failureCode: "over_daily_limit", txHash: expect.stringMatching(/^0x/) });
    expect(await held(shop) - before).toBe(units(10));
    expect(await events(human, wallet.id)).toContain("transaction.failed");
  });

  test("a worker that dies around broadcasting pays exactly once", async () => {
    for (const fault of ["send-fails", "send-lands-but-reply-lost"] as const) {
      const { wallet, agent } = await setup();
      const before = await held(shop);
      const { body } = await agent.submit(wallet.id, pay("3"));
      h.rpc.sends.length = 0; h.rpc.fault = fault;
      try { await h.newWorker().runOne(); } finally { h.rpc.fault = "none"; }
      await h.db.query("UPDATE jobs SET locked_until = NULL");
      await h.settle();
      expect((await agent.as("GET", `/transactions/${body.id}`)).body.status, fault).toBe("confirmed");
      expect(await held(shop) - before, fault).toBe(units(3));
      expect(new Set(h.rpc.sends).size, fault).toBe(1);
    }
  });

  test("an agent that submits its own signature is not paid twice", async () => {
    const { wallet, agent } = await setup();
    const before = await held(shop);
    const asked = await agent.request(wallet.id, pay("3"));
    const { data, salt } = asked.body.typedData.message;
    const signature = await agent.signPayload(asked.body.typedData);
    await agent.as("POST", `/transactions/${asked.body.id}/signature`, { signature });
    await h.fork.send(attachAgentSignature(predictRoles(84532, wallet.address), data, salt, signature));
    await h.settle();
    expect((await agent.as("GET", `/transactions/${asked.body.id}`)).body.status).toBe("confirmed");
    expect(await held(shop) - before).toBe(units(3));
  });
});

describe("taking access away", () => {
  test("disabling stops payments when asked, ends them on-chain when signed, and can be undone with a new version", async () => {
    const { human, wallet, agent } = await setup();
    const queued = await agent.submit(wallet.id, pay("1"));
    const { body: action } = await human.as("POST", `/wallets/${wallet.id}/policy/disable`);
    expect(action.kind).toBe("disable_policy");
    expect((await human.as("POST", `/wallets/${wallet.id}/policy/disable`)).body.id).toBe(action.id);
    const refused = await agent.request(wallet.id, pay("1"));
    expect(refused.body.decision).toMatchObject({ outcome: "INSUFFICIENT_PERMISSION", reasons: [{ code: "access_ending" }] });
    await h.settle();
    expect((await agent.as("GET", `/transactions/${queued.body.id}`)).body).toMatchObject({ status: "failed", failureCode: "access_ending" });
    // Until the owner's transaction lands, only the chain's limits apply. This is why the docs do not call the pause a guarantee.
    expect((await paidDirectly(agent, wallet.address, 1, 1)).status).toBe("success");

    await human.sign(action.id);
    await h.settle();
    expect((await human.as("GET", `/wallets/${wallet.id}/policy`)).body).toMatchObject({ status: "disabled", version: 1 });
    expect((await paidDirectly(agent, wallet.address, 1, 1)).status).toBe("reverted");
    expect(reasons((await agent.request(wallet.id, pay("1"))).body)).toEqual(["no_access"]);
    expect(code(await human.as("POST", `/wallets/${wallet.id}/policy/disable`))).toEqual([409, "nothing_to_disable"]);

    expect((await human.publish(wallet.id, agent.id, rules())).body).toMatchObject({ version: 2, status: "active" });
    expect(await budget(human, wallet.id)).toMatchObject({ spent: "1" }); // switching off and on does not refill the budget
    expect(await events(human, wallet.id)).toEqual(expect.arrayContaining(["policy.disable_requested", "policy.disabled"]));
  });

  test("revoking removes the agent entirely, also after disabling", async () => {
    const { human, wallet, agent } = await setup();
    expect((await human.revoke(wallet.id)).body).toMatchObject({ status: "confirmed", kind: "revoke_agent" });
    expect((await agent.request(wallet.id, pay("1"))).status).toBe(404);
    expect((await paidDirectly(agent, wallet.address, 1, 1)).status).toBe("reverted");
    await human.publish(wallet.id, agent.id, rules());
    await human.sign((await human.as("POST", `/wallets/${wallet.id}/policy/disable`)).body.id);
    await h.settle();
    expect((await human.as("POST", `/wallets/${wallet.id}/delegation/revoke`)).body.status).toBe("confirmed"); // nothing left to sign
    expect((await agent.as("GET", `/wallets/${wallet.id}`)).status).toBe(404);
  });
});

describe("what happens outside Wally", () => {
  test("a payment made straight through the contracts appears once and counts", async () => {
    const { human, wallet, agent } = await setup();
    await scan();
    const receipt = await paidDirectly(agent, wallet.address, 1, 2.5);
    const viaApi = await agent.submit(wallet.id, pay("1"));
    await h.settle();
    await scan(); await scan();
    const { data } = (await human.as("GET", `/wallets/${wallet.id}/transactions`)).body;
    expect(data).toHaveLength(2);
    expect(data.find((t: any) => t.source === "direct")).toMatchObject({ type: "transfer", token: "USDC", to: shop, amount: "2.5", status: "confirmed", txHash: receipt.transactionHash, agentId: agent.id, policyVersion: 1, decision: null });
    expect(data.find((t: any) => t.id === viaApi.body.id)).toMatchObject({ source: "api", status: "confirmed" });
    expect(await budget(human, wallet.id)).toMatchObject({ spent: "3.5" });
    expect((await human.as("GET", `/wallets/${wallet.id}/policy`)).body.changedOutsideWally).toBe(false);
  });

  test("if the owner changes the rules without Wally, Wally stops relaying until a new policy is published", async () => {
    const { human, wallet, agent } = await setup();
    await scan();
    const roles = predictRoles(84532, wallet.address);
    const nonce = async () => h.fork.client.readContract({ address: wallet.address, abi: parseAbi(["function nonce() view returns (uint256)"]), functionName: "nonce" });
    const allow = encodeFunctionData({ abi: parseAbi(["function allowTarget(bytes32,address,uint8)"]), args: [roleKey("policy", 1), WETH, 0] });
    expect((await asOwner(human, wallet.address, buildSafeTx({ to: roles, data: allow }, await nonce()))).status).toBe("success");
    await scan();
    expect((await human.as("GET", `/wallets/${wallet.id}/policy`)).body.changedOutsideWally).toBe(true);
    expect((await agent.request(wallet.id, pay("1"))).body.decision).toMatchObject({ outcome: "INSUFFICIENT_PERMISSION", reasons: [{ code: "rules_changed" }] });
    expect(await events(human, wallet.id)).toContain("wallet.rules_changed_outside");
    await human.publish(wallet.id, agent.id, rules());
    await scan();
    expect((await agent.request(wallet.id, pay("1"))).body.decision.outcome).toBe("ALLOWED");
  });
});

describe("who may do what", () => {
  test("another person's agent, wallet, policy and payments are out of reach", async () => {
    const a = await setup(), b = await setup();
    const { body: txn } = await a.agent.request(a.wallet.id, pay("1"));
    for (const [method, path, json] of [
      ["GET", `/wallets/${a.wallet.id}/policy`], ["GET", `/wallets/${a.wallet.id}/policies`], ["GET", `/wallets/${a.wallet.id}/policies/1`], ["POST", `/wallets/${a.wallet.id}/policies`, { agentId: b.agent.id, policy: rules() }],
      ["POST", `/wallets/${a.wallet.id}/policy/disable`], ["GET", `/wallets/${a.wallet.id}/transactions`], ["GET", `/transactions/${txn.id}`], ["POST", `/wallets/${a.wallet.id}/transactions/evaluate`, pay("1")],
    ] as [string, string, unknown?][]) expect([path, ...code(await b.human.as(method, path, json))]).toEqual([path, 404, "not_found"]);
    expect(code(await b.human.as("POST", `/wallets/${b.wallet.id}/policies`, { agentId: a.agent.id, policy: rules() }))).toEqual([404, "not_found"]);
    for (const path of [`/wallets/${a.wallet.id}/policy`, `/wallets/${a.wallet.id}/transactions`, `/transactions/${txn.id}`]) expect((await b.agent.as("GET", path)).status, path).toBe(404);
    expect((await b.agent.request(a.wallet.id, pay("1"))).status).toBe(404);
    const colleague = await a.human.agent(); // same owner, but not this wallet's agent
    expect((await colleague.as("GET", `/transactions/${txn.id}`)).status).toBe(404);
    expect((await b.agent.as("POST", `/transactions/${txn.id}/signature`, { signature: await a.agent.signPayload(txn.typedData) })).status).toBe(404);
  });

  test("an agent cannot touch policies, and an owner cannot pay as the agent", async () => {
    const { human, wallet, agent } = await setup();
    for (const [method, path, json] of [
      ["POST", `/wallets/${wallet.id}/policies`, { agentId: agent.id, policy: rules(daily("9999")) }], ["GET", `/wallets/${wallet.id}/policies`], ["GET", `/wallets/${wallet.id}/policies/1`], ["POST", `/wallets/${wallet.id}/policy/disable`],
    ] as [string, string, unknown?][]) expect([path, ...code(await agent.as(method, path, json))]).toEqual([path, 403, "insufficient_scope"]);
    expect(code(await human.as("POST", `/wallets/${wallet.id}/transactions`, pay("1")))).toEqual([403, "insufficient_scope"]);
    const other = await human.deployedWallet();
    expect(code(await human.as("POST", `/wallets/${other.id}/policies`, { agentId: agent.id, policy: rules() }))).toEqual([409, "agent_has_wallet"]);
  });
});
