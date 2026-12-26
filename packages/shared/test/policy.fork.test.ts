import { type Address, type Hex, encodeFunctionData, formatUnits, keccak256, pad, parseAbi, toFunctionSelector, toHex } from "viem";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type Decision, type PolicyRules, type SafeTx, WINDOWS, accrue, agentTypedData, attachAgentSignature, budgetKey, budgetKeys, buildSafeTx, checkSalt, compilePolicy,
  describeSafeTx, encodeDisablePolicy, encodeInstallPolicy, encodeLinkAgent, encodePolicyCall, encodeSafeDeployment, encodeSafeExecution, encodeTransfer, evaluate,
  explainRevert, findToken, getNetwork, limitsMatch, parsePolicy, policyMatchesLogs, predictRoles, predictSafe, probeDelegation, readAllowances, readSafe,
  readTokenBalance, revertData, roleKey, rolesAbi, safeSaltNonce, safeTypedData,
} from "../src";
import { account, giveUsdc, startFork } from "./fork";

/*
 * Every call here goes straight to the contracts, signed by the agent's own key. Wally's API is not involved,
 * so what these tests refuse is refused by the chain itself.
 */

const chainId = 84532;
const { contracts, tokens } = getNetwork(chainId);
const HOUR = 3600, DAY = 86_400;
const owner = account(), shop = account().address, stranger = account();
const WETH: Address = "0x4200000000000000000000000000000000000006"; // a real third-party contract with harmless methods
let fork: Awaited<ReturnType<typeof startFork>>;
let start = 0;
type Signer = ReturnType<typeof account>;
const c = () => fork.client as never;
const now = async () => Number((await fork.client.getBlock()).timestamp);
const units = (n: number) => BigInt(Math.round(n * 1e6));

/** A fresh deployed Safe with money in it, and helpers to act as its owner and its agent. */
async function wallet(name: string, funds = 1000) {
  const salt = safeSaltNonce(name);
  const safe = predictSafe(chainId, owner.address, salt), roles = predictRoles(chainId, safe);
  await fork.send(encodeSafeDeployment(chainId, owner.address, salt));
  for (const t of Object.values(tokens)) await giveUsdc(fork.client, t.address, safe, units(funds));
  const rules = (over: Partial<PolicyRules> = {}): PolicyRules => {
    const r = parsePolicy({ tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: "15", monthly: "20" }], recipients: [{ address: shop, label: "" }], contracts: [], expiresAt: new Date((start + 60 * DAY) * 1000).toISOString(), ...over }, { chainId, safe, now: start });
    if (!r.ok) throw new Error(JSON.stringify(r.problems));
    return r.rules;
  };
  const asOwner = async (tx: SafeTx, signer: Signer = owner) => fork.send(encodeSafeExecution(safe, tx, await signer.signTypedData(safeTypedData(chainId, safe, tx))));
  const build = async (agent: Address, version: number, r: PolicyRules, removes: Parameters<typeof encodeInstallPolicy>[0]["removes"] = []) => {
    const state = await readSafe(c(), safe);
    if (!state.deployed) throw new Error("not deployed");
    const allowances = await readAllowances(c(), chainId, safe);
    const p = { chainId, safe, agent, version, policy: compilePolicy(chainId, r), allowances, removes, rolesDeployed: Boolean(await fork.client.getCode({ address: roles })), moduleEnabled: state.modules.length > 0 };
    const tx = encodeInstallPolicy(p, state.nonce);
    describeSafeTx(tx, { chainId, safe, owner: owner.address, allowances }); // what we build is always what the owner can review
    return { tx, p };
  };
  return {
    safe, roles, rules, asOwner, build,
    async install(agent: Address, version: number, r: PolicyRules, removes: Parameters<typeof build>[3] = []) {
      const { tx, p } = await build(agent, version, r, removes);
      const receipt = await asOwner(tx);
      expect(receipt.status).toBe("success");
      expect(policyMatchesLogs(receipt.logs, p)).toBe(true);
      expect(limitsMatch(p.policy, await readAllowances(c(), chainId, safe))).toBe(true);
      return { receipt, p };
    },
    balance: (of: Address = safe, token: "USDC" | "EURC" = "USDC") => readTokenBalance(c(), chainId, token, of),
    pay: (version: number, amount: number, to: Address = shop, token: "USDC" | "EURC" = "USDC") => encodePolicyCall(version, encodeTransfer(chainId, token, to, units(amount))),
    raw: (version: number, to: Address, signature: string, args: readonly unknown[], over: { value?: bigint; operation?: number } = {}) => encodeFunctionData({
      abi: rolesAbi, functionName: "execTransactionWithRole", args: [to, over.value ?? 0n, encode(signature, args), over.operation ?? 0, roleKey("policy", version), true],
    }),
    /** What the chain answers, without sending. */
    async ask(agent: Address, data: Hex): Promise<string> {
      try { await fork.client.call({ account: agent, to: roles, data }); return "allowed"; } catch (e) { return explainRevert(revertData(e)); }
    },
    /** Signs and sends for real, as an agent that ignores Wally would. */
    async send(agent: Signer, data: Hex, salt = keccak256(toHex(`${Math.random()}`))) {
      const call = attachAgentSignature(roles, data, salt, await agent.signTypedData(agentTypedData(chainId, roles, data, salt)));
      let reason = "allowed";
      try { await fork.client.call({ account: fork.relayer.address, ...call }); } catch (e) { reason = explainRevert(revertData(e)); }
      const receipt = await fork.send(call);
      expect(receipt.status).toBe(reason === "allowed" ? "success" : "reverted");
      return reason;
    },
  };
}
const encode = (signature: string, args: readonly unknown[]) => encodeFunctionData({ abi: parseAbi([signature] as never) as never, args: args as never } as never) as Hex;
const travel = async (timestamp: number) => { await fork.client.setNextBlockTimestamp({ timestamp: BigInt(timestamp) }); await fork.client.mine({ blocks: 1 }); };

beforeAll(async () => { fork = await startFork(); start = await now(); }, 60_000);
afterAll(() => fork?.stop());

describe("one owner signature puts a policy in force", () => {
  test("only the owner can, and it is exactly the policy that was signed", async () => {
    const w = await wallet("install"), agent = account();
    const { tx } = await w.build(agent.address, 1, w.rules());
    for (const signer of [agent, stranger, fork.relayer]) expect((await w.asOwner(tx, signer)).status).toBe("reverted");
    const { receipt, p } = await w.install(agent.address, 1, w.rules());
    expect(policyMatchesLogs(receipt.logs, { ...p, agent: stranger.address })).toBe(false);
    expect(policyMatchesLogs(receipt.logs, { ...p, policy: { ...p.policy, recipients: [stranger.address] } })).toBe(false);
    expect(policyMatchesLogs(receipt.logs, { ...p, policy: { ...p.policy, expiresAt: p.policy.expiresAt + 1 } })).toBe(false);
    expect(policyMatchesLogs([], p)).toBe(false);
    expect(limitsMatch(compilePolicy(chainId, w.rules({ tokens: [{ token: "USDC", perPayment: "5", daily: "11", weekly: "15", monthly: "20" }] })), await readAllowances(c(), chainId, w.safe))).toBe(false);
    const target = { chainId, safe: w.safe, owner: owner.address, roleNumber: 1, kind: "policy" as const, approved: { token: "USDC" as const, to: shop } };
    expect(await probeDelegation(c(), { ...target, agent: agent.address })).toEqual({ authorized: true });
    expect(await probeDelegation(c(), { ...target, agent: stranger.address })).toMatchObject({ authorized: false });
  });

  test("it replaces a link from Phase 1", async () => {
    const w = await wallet("from-link"), agent = account();
    await w.asOwner(encodeLinkAgent({ chainId, safe: w.safe, owner: owner.address, agent: agent.address, roleNumber: 1, expiresAt: start + DAY, rolesDeployed: false, moduleEnabled: false }, 0n));
    await w.install(agent.address, 1, w.rules(), [{ kind: "link", agent: agent.address, roleNumber: 1 }]);
    expect(await probeDelegation(c(), { chainId, safe: w.safe, owner: owner.address, agent: agent.address, roleNumber: 1 })).toEqual({ authorized: false, reason: "no_membership" });
    expect(await w.send(agent, w.pay(1, 1))).toBe("allowed");
  });
});

describe("limits, with an agent that never uses the API", () => {
  test("payment, daily, weekly and monthly limits hold to the last unit, and refill on time", async () => {
    const snapshot = await fork.client.snapshot();
    const w = await wallet("limits"), agent = account();
    await w.install(agent.address, 1, w.rules());
    const [begun, before] = [await now(), await w.balance(shop)];
    expect(await w.send(agent, w.pay(1, 5.000001))).toBe("over_payment_limit");
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");
    expect(await w.send(agent, w.pay(1, 4.999999))).toBe("allowed");
    expect(await w.send(agent, w.pay(1, 0.000002))).toBe("over_daily_limit");
    expect(await w.send(agent, w.pay(1, 0.000001))).toBe("allowed"); // exactly the limit
    expect(await w.send(agent, w.pay(1, 0.000001))).toBe("over_daily_limit");
    expect(await w.balance(shop) - before).toBe(units(10));

    await travel(begun + DAY - 60);
    expect(await w.ask(agent.address, w.pay(1, 0.000001))).toBe("over_daily_limit");
    await travel(begun + DAY + 1);
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");             // 15 this week
    expect(await w.send(agent, w.pay(1, 0.000001))).toBe("over_weekly_limit");
    await travel(begun + 7 * DAY + 60);
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");             // 20 this month
    expect(await w.send(agent, w.pay(1, 0.000001))).toBe("over_monthly_limit");
    await travel(begun + 30 * DAY + 60);
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");

    // Our own arithmetic for a passed window agrees with the contract's.
    const stored = (await readAllowances(c(), chainId, w.safe))[budgetKey("USDC", "daily")]!;
    expect(accrue(stored, await now()).balance).toBe(units(5));
    await fork.client.revert({ id: snapshot });
  });

  test("twenty payments sent together cannot exceed the daily limit", async () => {
    const w = await wallet("burst"), agent = account();
    await w.install(agent.address, 1, w.rules({ tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: null, monthly: null }] }));
    const before = await w.balance(shop);
    const calls = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const data = w.pay(1, 3), salt = keccak256(toHex(`burst ${i}`));
      return attachAgentSignature(w.roles, data, salt, await agent.signTypedData(agentTypedData(chainId, w.roles, data, salt)));
    }));
    // All of them land in one block, so none has seen another's result when it is sent.
    await fork.client.setAutomine(false);
    try {
      const nonce = await fork.client.getTransactionCount({ address: fork.relayer.address });
      const fees = await fork.client.estimateFeesPerGas();
      const hashes = await Promise.all(calls.map(async (call, i) => fork.client.sendRawTransaction({ serializedTransaction: await fork.relayer.signTransaction({ chainId, type: "eip1559", ...call, nonce: nonce + i, gas: 400_000n, maxFeePerGas: fees.maxFeePerGas * 4n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas }) })));
      await fork.client.mine({ blocks: 1 });
      const receipts = await Promise.all(hashes.map((hash) => fork.client.getTransactionReceipt({ hash })));
      expect(new Set(receipts.map((r) => r.blockNumber)).size).toBe(1);
      expect(receipts.filter((r) => r.status === "success")).toHaveLength(3);
    } finally { await fork.client.setAutomine(true); }
    expect(await w.balance(shop) - before).toBe(units(9));
  });

  test("a failed payment uses up nothing, and a signed payment runs once", async () => {
    const w = await wallet("failed", 2), agent = account();
    await w.install(agent.address, 1, w.rules());
    const left = async () => accrue((await readAllowances(c(), chainId, w.safe))[budgetKey("USDC", "daily")]!, await now()).balance;
    expect(await w.send(agent, w.pay(1, 3))).not.toBe("allowed"); // the wallet only holds 2
    expect(await left()).toBe(units(10));
    const salt = checkSalt("once");
    expect(await w.send(agent, w.pay(1, 1), salt)).toBe("allowed");
    expect(await w.send(agent, w.pay(1, 1), salt)).toBe("already_used");
    expect(await left()).toBe(units(9));
  });

  test("each token has its own limits", async () => {
    const w = await wallet("tokens"), agent = account();
    await w.install(agent.address, 1, w.rules({ tokens: [{ token: "USDC", perPayment: "5", daily: "5", weekly: null, monthly: null }, { token: "EURC", perPayment: "1", daily: "2", weekly: null, monthly: "3" }] }));
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");
    expect(await w.send(agent, w.pay(1, 1))).toBe("over_daily_limit");
    expect(await w.send(agent, w.pay(1, 1.5, shop, "EURC"))).toBe("over_payment_limit");
    expect(await w.send(agent, w.pay(1, 1, shop, "EURC"))).toBe("allowed");
    expect(await w.balance(shop, "EURC")).toBe(units(1));
  });
});

describe("what an agent cannot do", () => {
  const agent = account();
  let w: Awaited<ReturnType<typeof wallet>>;
  beforeAll(async () => {
    w = await wallet("forbidden");
    await w.install(agent.address, 1, w.rules({ contracts: [{ address: WETH, label: "", methods: ["balanceOf(address)", "name()"] }] }));
  });
  test.each<[string, () => Hex, string]>([
    ["pay itself", () => w.pay(1, 1, agent.address), "recipient_not_approved"],
    ["pay a stranger zero", () => w.pay(1, 0, stranger.address), "recipient_not_approved"],
    ["use a token that is supported but not approved", () => w.pay(1, 1, shop, "EURC"), "target_not_approved"],
    ["approve a spender", () => w.raw(1, tokens.USDC.address, "function approve(address,uint256)", [agent.address, 1n]), "method_not_approved"],
    ["raise a spender's allowance", () => w.raw(1, tokens.USDC.address, "function increaseAllowance(address,uint256)", [agent.address, 1n]), "method_not_approved"],
    ["use transferFrom", () => w.raw(1, tokens.USDC.address, "function transferFrom(address,address,uint256)", [w.safe, agent.address, 1n]), "method_not_approved"],
    ["call an unapproved contract", () => w.raw(1, contracts.safeProxyFactory.address, "function proxyCreationCode()", []), "target_not_approved"],
    ["call an unapproved method of an approved contract", () => w.raw(1, WETH, "function totalSupply()", []), "method_not_approved"],
    ["send ETH to an approved method", () => w.raw(1, WETH, "function name()", [], { value: 1n }), "unsupported_transaction"],
    ["delegatecall an approved method", () => w.raw(1, WETH, "function name()", [], { operation: 1 }), "unsupported_transaction"],
    ["delegatecall a transfer", () => w.raw(1, tokens.USDC.address, "function transfer(address,uint256)", [shop, 1n], { operation: 1 }), "unsupported_transaction"],
    ["batch calls through MultiSend", () => w.raw(1, contracts.multiSendCallOnly.address, "function multiSend(bytes)", ["0x"], { operation: 1 }), "target_not_approved"],
    ["add an owner to the Safe", () => w.raw(1, w.safe, "function addOwnerWithThreshold(address,uint256)", [agent.address, 1n]), "target_not_approved"],
    ["enable another module", () => w.raw(1, w.safe, "function enableModule(address)", [agent.address]), "target_not_approved"],
    ["raise its own budget", () => w.raw(1, w.roles, "function setAllowance(bytes32,uint128,uint128,uint128,uint64,uint64)", [budgetKey("USDC", "daily"), 10n ** 12n, 10n ** 12n, 10n ** 12n, 1n, 0n]), "target_not_approved"],
    ["give itself another role", () => w.raw(1, w.roles, "function assignRoles(address,bytes32[],bool[])", [agent.address, [roleKey("policy", 9)], [true]]), "target_not_approved"],
    ["use a version that does not exist", () => w.pay(2, 1), "no_access"],
  ])("%s", async (_, data, reason) => {
    const before = await w.balance();
    expect(await w.send(agent, data())).toBe(reason);
    expect(await w.balance()).toBe(before);
  });

  test("nobody but the wallet can change the rules, whoever asks", async () => {
    for (const who of [agent.address, stranger.address, owner.address, fork.relayer.address]) for (const [sig, args] of [
      ["function setAllowance(bytes32,uint128,uint128,uint128,uint64,uint64)", [budgetKey("USDC", "daily"), 1n, 1n, 1n, 1n, 0n]],
      ["function scopeFunction(bytes32,address,bytes4,(uint8,uint8,uint8,bytes)[],uint8)", [roleKey("policy", 1), WETH, "0x12345678", [], 0]],
      ["function allowTarget(bytes32,address,uint8)", [roleKey("policy", 1), WETH, 0]], ["function assignRoles(address,bytes32[],bool[])", [agent.address, [roleKey("policy", 1)], [true]]],
      ["function transferOwnership(address)", [agent.address]], ["function setTarget(address)", [agent.address]], ["function setTransactionUnwrapper(address,bytes4,address)", [WETH, "0x12345678", agent.address]],
    ] as const) await expect(fork.client.call({ account: who, to: w.roles, data: encode(sig, args as never) }), `${who} ${sig}`).rejects.toThrow();
  });

  test("a stranger cannot use the agent's role, and approved calls work", async () => {
    expect(await w.send(stranger, w.pay(1, 1))).toBe("no_access");
    expect(await w.send(agent, w.raw(1, WETH, "function name()", []))).toBe("allowed");
    expect(await w.send(agent, w.raw(1, WETH, "function balanceOf(address)", [w.safe]))).toBe("allowed");
  });
});

describe("changing and ending a policy", () => {
  const usdc = (perPayment: string, daily: string, weekly: string | null = null) => ({ tokens: [{ token: "USDC" as const, perPayment, daily, weekly, monthly: null }] });

  test("a new version applies at once, keeps what was spent, and kills payments signed under the old one", async () => {
    const w = await wallet("versions"), agent = account();
    await w.install(agent.address, 1, w.rules(usdc("5", "10")));
    expect(await w.send(agent, w.pay(1, 4))).toBe("allowed");
    const heldBack = w.pay(1, 1);
    const other = account().address;
    await w.install(agent.address, 2, w.rules({ ...usdc("6", "12"), recipients: [{ address: other, label: "" }] }), [{ kind: "policy", agent: agent.address, roleNumber: 1 }]);
    expect(await w.send(agent, heldBack)).toBe("no_access");
    expect(await w.send(agent, w.pay(2, 1))).toBe("recipient_not_approved");
    expect(await w.send(agent, w.pay(2, 6, other))).toBe("allowed");
    expect(await w.ask(agent.address, w.pay(2, 2.000001, other))).toBe("over_daily_limit"); // 12 - 4 - 6
    expect(await w.send(agent, w.pay(2, 2, other))).toBe("allowed");
    // Lowering below what was already spent leaves nothing until the window ends.
    await w.install(agent.address, 3, w.rules(usdc("1", "3")), [{ kind: "policy", agent: agent.address, roleNumber: 2 }]);
    expect(await w.ask(agent.address, w.pay(3, 0.000001))).toBe("over_daily_limit");
  });

  test("a payment that lands while the owner is signing makes the change fail instead of being forgotten", async () => {
    const w = await wallet("race"), agent = account();
    await w.install(agent.address, 1, w.rules(usdc("5", "10")));
    const removes = [{ kind: "policy" as const, agent: agent.address, roleNumber: 1 }];
    const { tx } = await w.build(agent.address, 2, w.rules(usdc("5", "11")), removes);
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");
    expect((await w.asOwner(tx)).status).toBe("reverted");
    expect(await w.ask(agent.address, w.pay(1, 5))).toBe("allowed"); // nothing changed: the old policy still applies
    expect(await w.ask(agent.address, w.pay(2, 1))).toBe("no_access");
    await w.install(agent.address, 2, w.rules(usdc("5", "11")), removes);
    expect(await w.send(agent, w.pay(2, 5))).toBe("allowed");
    expect(await w.ask(agent.address, w.pay(2, 1.000001))).toBe("over_daily_limit"); // 10 spent of 11
  });

  test("a change that leaves the limits alone is not disturbed by payments", async () => {
    const w = await wallet("no-race"), agent = account();
    await w.install(agent.address, 1, w.rules(usdc("5", "10")));
    const { tx } = await w.build(agent.address, 2, w.rules({ ...usdc("5", "10"), recipients: [{ address: shop, label: "" }, { address: stranger.address, label: "" }] }), [{ kind: "policy", agent: agent.address, roleNumber: 1 }]);
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");
    expect((await w.asOwner(tx)).status).toBe("success");
    expect(await w.send(agent, w.pay(2, 5, stranger.address))).toBe("allowed");
    expect(await w.ask(agent.address, w.pay(2, 0.000001))).toBe("over_daily_limit");
  });

  test("a change signed just before a window ends still refills to the new limit", async () => {
    const snapshot = await fork.client.snapshot();
    const w = await wallet("rollover"), agent = account();
    await w.install(agent.address, 1, w.rules(usdc("5", "10")));
    const begun = await now();
    expect(await w.send(agent, w.pay(1, 5))).toBe("allowed");
    const { tx } = await w.build(agent.address, 2, w.rules(usdc("8", "8")), [{ kind: "policy", agent: agent.address, roleNumber: 1 }]);
    await travel(begun + DAY + 60);
    expect((await w.asOwner(tx)).status).toBe("success");
    expect(await w.ask(agent.address, w.pay(2, 8))).toBe("allowed");
    expect(await w.ask(agent.address, w.pay(2, 8.000001))).toBe("over_payment_limit");
    await fork.client.revert({ id: snapshot });
  });

  test("a new agent inherits what the wallet already spent", async () => {
    const w = await wallet("successor"), [first, second] = [account(), account()];
    await w.install(first.address, 1, w.rules(usdc("5", "10")));
    await w.send(first, w.pay(1, 5)); await w.send(first, w.pay(1, 4));
    await w.install(second.address, 2, w.rules(usdc("5", "10")), [{ kind: "policy", agent: first.address, roleNumber: 1 }]);
    expect(await w.send(first, w.pay(1, 0.5))).toBe("no_access");
    expect(await w.send(first, w.pay(2, 0.5))).toBe("no_access");
    expect(await w.ask(second.address, w.pay(2, 1.000001))).toBe("over_daily_limit");
    expect(await w.send(second, w.pay(2, 1))).toBe("allowed");
  });

  test("an expired policy stops payments and contract calls at the exact second", async () => {
    const snapshot = await fork.client.snapshot();
    const w = await wallet("expiry"), agent = account();
    const expiresAt = (await now()) + 2 * HOUR;
    await w.install(agent.address, 1, w.rules({ contracts: [{ address: WETH, label: "", methods: ["name()", "balanceOf(address)"] }], expiresAt: new Date(expiresAt * 1000).toISOString() }));
    const all = [w.pay(1, 1), w.raw(1, WETH, "function name()", []), w.raw(1, WETH, "function balanceOf(address)", [shop])];
    await travel(expiresAt - 1);
    for (const data of all) expect(await w.ask(agent.address, data)).toBe("allowed");
    await travel(expiresAt);
    for (const data of all) expect(await w.ask(agent.address, data)).toBe("policy_expired");
    await fork.client.revert({ id: snapshot });
  });

  test("disabling needs the owner, cannot be blocked by payments, and ends signed payments too", async () => {
    const w = await wallet("disable"), agent = account();
    await w.install(agent.address, 1, w.rules());
    const state = await readSafe(c(), w.safe);
    const tx = encodeDisablePolicy({ chainId, safe: w.safe, agent: agent.address, version: 1 }, state.deployed ? state.nonce : 0n);
    expect((await w.asOwner(tx, agent)).status).toBe("reverted");
    expect(await w.send(agent, w.pay(1, 1))).toBe("allowed"); // spending after the owner prepared it changes nothing
    expect((await w.asOwner(tx)).status).toBe("success");
    expect(await w.send(agent, w.pay(1, 1))).toBe("no_access");
    // Money spent before is still remembered when a policy comes back.
    await w.install(agent.address, 2, w.rules());
    expect(accrue((await readAllowances(c(), chainId, w.safe))[budgetKey("USDC", "daily")]!, await now()).balance).toBe(units(9));
  });

  test("the owner can always move money and remove access without Wally", async () => {
    const w = await wallet("owner"), agent = account();
    await w.install(agent.address, 1, w.rules());
    const state = await readSafe(c(), w.safe);
    const nonce = state.deployed ? state.nonce : 0n;
    expect((await w.asOwner(buildSafeTx(encodeTransfer(chainId, "USDC", owner.address, units(500)), nonce))).status).toBe("success");
    expect(await w.balance(owner.address)).toBe(units(500));
    expect((await w.asOwner(buildSafeTx({ to: w.safe, data: encode("function disableModule(address,address)", [pad("0x01", { size: 20 }), w.roles]) }, nonce + 1n))).status).toBe("success");
    expect(await w.ask(agent.address, w.pay(1, 1))).toBe("no_access");
  });

  test("the largest policy fits: 2 tokens, 50 recipients, 10 methods", async () => {
    const w = await wallet("largest"), agent = account();
    const recipients = Array.from({ length: 50 }, () => ({ address: account().address, label: "" }));
    const { receipt } = await w.install(agent.address, 1, w.rules({
      tokens: (["USDC", "EURC"] as const).map((token) => ({ token, perPayment: "5", daily: "10", weekly: "15", monthly: "20" })), recipients,
      contracts: [{ address: WETH, label: "", methods: Array.from({ length: 10 }, (_, i) => `m${i}(uint256,bytes)`) }],
    }));
    console.log(`gas: installing the largest policy ${receipt.gasUsed}`);
    expect(receipt.gasUsed).toBeLessThan(8_000_000n);
    expect(await w.send(agent, w.pay(1, 1, recipients[49]!.address, "EURC"))).toBe("allowed");
    expect(await w.ask(agent.address, w.raw(1, WETH, "function m3(uint256,bytes)", [1n, "0x1234"]))).not.toBe("method_not_approved");
  });
});

/** The API explains; the chain decides. This is what keeps the explanation honest. */
describe("the evaluator and the contracts agree", () => {
  test("on every case in the table", async () => {
    const w = await wallet("agreement", 11), agent = account();
    const rules = w.rules({
      tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: "12", monthly: null }], recipients: [{ address: shop, label: "" }, { address: owner.address, label: "" }],
      contracts: [{ address: WETH, label: "", methods: ["name()", "balanceOf(address)"] }],
    });
    await w.install(agent.address, 1, rules);
    const amounts = ["0.000001", "1", "4.999999", "5", "5.000001", "9", "10", "10.000001", "11", "11.000001", "12.5", "1000000"];
    const requests = [
      ...amounts.flatMap((amount) => [shop, shop.toLowerCase() as Address, owner.address, stranger.address, agent.address].flatMap((to) => ["USDC", "EURC"].map((token) => ({ type: "transfer", token, to, amount })))),
      { type: "call", to: WETH, data: toFunctionSelector("name()") }, { type: "call", to: WETH, data: encode("function balanceOf(address)", [shop]) },
      { type: "call", to: WETH, data: toFunctionSelector("symbol()") }, { type: "call", to: contracts.safeProxyFactory.address, data: toFunctionSelector("proxyCreationCode()") },
      { type: "call", to: tokens.USDC.address, data: encode("function approve(address,uint256)", [shop, 1n]) },
    ];
    let compared = 0;
    const compare = async (where: string) => {
      const at = await now();
      const allowances = await readAllowances(c(), chainId, w.safe);
      const budgets = { USDC: Object.fromEntries(budgetKeys(compilePolicy(chainId, rules)).map((b) => [b.window, accrue(allowances[b.key]!, at).balance])) };
      const facts = { chainId, policy: rules, now: at, agentActive: true, walletReady: true, access: "ok" as const, budgets, balances: { USDC: await w.balance() } };
      await Promise.all(requests.map(async (r) => {
        const decision: Decision = evaluate(facts, r);
        const call = "amount" in r ? encodeTransfer(chainId, findToken(chainId, r.token)!, r.to as Address, units(Number(r.amount))) : { to: r.to as Address, data: r.data as Hex };
        const chain = await w.ask(agent.address, encodePolicyCall(1, call));
        const label = `${where}: ${JSON.stringify(r)} chain=${chain} ours=${decision.reasons.map((x) => x.code)}`;
        expect(decision.outcome === "ALLOWED", label).toBe(chain === "allowed");
        if (chain !== "allowed") {
          const same: Record<string, string[]> = { target_not_approved: ["token_not_approved", "contract_not_approved"], unknown_revert: ["insufficient_balance"], transfer_failed: ["insufficient_balance"], method_not_approved: ["method_not_approved", "contract_not_approved"] };
          expect((same[chain] ?? [chain]).some((code) => decision.reasons.some((x) => x.code === code)), label).toBe(true);
        }
        compared++;
      }));
    };
    const snapshot = await fork.client.snapshot();
    const begun = await now();
    await compare("untouched");
    await w.send(agent, w.pay(1, 5)); await w.send(agent, w.pay(1, 4));
    await compare("9 of 10 spent, 2 left in the wallet");
    await travel(begun + WINDOWS.daily + 60);
    await giveUsdc(fork.client, tokens.USDC.address, w.safe, units(100));
    await compare("the next day, 3 left this week");
    await travel(begun + WINDOWS.weekly + 60);
    await compare("the next week");
    await travel(start + 60 * DAY);
    await compare("expired");
    console.log(`agreement: ${compared} comparisons`);
    await fork.client.revert({ id: snapshot });
  }, 90_000);
});

test("money sent by the agent really arrives, in both tokens", async () => {
  const w = await wallet("arrives"), agent = account(), to = account().address;
  await w.install(agent.address, 1, w.rules({ tokens: (["USDC", "EURC"] as const).map((token) => ({ token, perPayment: "5", daily: "10", weekly: null, monthly: null })), recipients: [{ address: to, label: "" }] }));
  await w.send(agent, w.pay(1, 1.25, to)); await w.send(agent, w.pay(1, 2.5, to, "EURC"));
  expect([formatUnits(await w.balance(to), 6), formatUnits(await w.balance(to, "EURC"), 6)]).toEqual(["1.25", "2.5"]);
});
