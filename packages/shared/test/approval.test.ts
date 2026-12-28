import { type Address, type Hex, encodeFunctionData, parseAbi, toFunctionSelector } from "viem";
import { describe, expect, test } from "vitest";
import {
  type ApprovalTerms, type PolicyRules, type SafeTx, type TransactionRequest, UnsafeTransactionError, approvalKey, budgetKey, budgetKeys, buildSafeTx, compilePolicy, describeSafeTx,
  encodeApproval, encodeDisablePolicy, encodeInstallPolicy, encodeMultiSend, encodeRevokeAgent, encodeTransfer, evaluate, getNetwork, hasApprovals, parsePolicy, predictRoles, rolesAbi,
  roleKey, safeAbi, sameRules,
} from "../src";
import { account } from "./fork";

const chainId = 84532;
const { contracts, tokens } = getNetwork(chainId);
const [safe, owner, agent, shop, other, target, open] = Array.from({ length: 7 }, () => account().address) as [Address, Address, Address, Address, Address, Address, Address];
const now = 1_800_000_000, DAY = 86_400;
const usdc = (over: object = {}) => ({ token: "USDC", perPayment: "8", daily: "20", weekly: null, monthly: null, withoutApproval: { perPayment: "5", daily: "6" }, ...over });
const input = (over: object = {}) => ({ tokens: [usdc()], recipients: [{ address: shop, label: "Shop" }], contracts: [], expiresAt: new Date((now + 30 * DAY) * 1000).toISOString(), ...over });
const parse = (over: object = {}) => parsePolicy(input(over), { chainId, safe, now });
const rules = (over: object = {}): PolicyRules => { const r = parse(over); if (!r.ok) throw new Error(JSON.stringify(r.problems)); return r.rules; };
const gated = { address: target, label: "", methods: ["claim(uint256)"], needsApproval: true }, free = { address: open, label: "", methods: ["ping()"] };

describe("rules for approvals", () => {
  test("they are optional, and kept in one canonical form", () => {
    const plain = rules({ tokens: [usdc({ withoutApproval: undefined })], contracts: [free] });
    expect(plain.tokens[0]).not.toHaveProperty("withoutApproval");
    expect(plain.contracts[0]).not.toHaveProperty("needsApproval");
    expect(hasApprovals(compilePolicy(chainId, plain))).toBe(false);
    const both = rules({ tokens: [usdc({ withoutApproval: { perPayment: "5.10", daily: "06" } })], contracts: [gated, { ...free, needsApproval: false }] });
    expect(both.tokens[0]!.withoutApproval).toEqual({ perPayment: "5.1", daily: "6" });
    expect(both.contracts.map((c) => c.needsApproval)).toEqual([true, undefined]);
    expect(hasApprovals(compilePolicy(chainId, both))).toBe(true);
    expect(hasApprovals(compilePolicy(chainId, rules({ tokens: [usdc({ withoutApproval: undefined })], contracts: [gated] })))).toBe(true);
  });
  test("zero means that every payment needs approval", () => {
    expect(rules({ tokens: [usdc({ withoutApproval: { perPayment: "0", daily: "4" } })] }).tokens[0]!.withoutApproval).toEqual({ perPayment: "0", daily: "0" });
  });
  test.each<[string, object, string]>([
    ["more alone than with approval", { perPayment: "8.000001", daily: "9" }, "tokens.0.withoutApproval.perPayment"],
    ["more a day alone than in total", { perPayment: "5", daily: "20.000001" }, "tokens.0.withoutApproval.daily"],
    ["less a day than a payment", { perPayment: "5", daily: "4" }, "tokens.0.withoutApproval.daily"],
    ["too many decimals", { perPayment: "1.0000001", daily: "6" }, "tokens.0.withoutApproval.perPayment"],
    ["a missing daily limit", { perPayment: "5" }, "tokens.0.withoutApproval.daily"],
    ["a negative limit", { perPayment: "-1", daily: "6" }, "tokens.0.withoutApproval.perPayment"],
    ["an unknown field", { perPayment: "5", daily: "6", weekly: "9" }, "tokens.0.withoutApproval"],
  ])("refuses %s", (_, withoutApproval, path) => {
    const r = parse({ tokens: [usdc({ withoutApproval })] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.map((p) => p.path)).toContain(path);
  });
});

describe("deciding what needs approval", () => {
  const policy = rules({ contracts: [gated, free] });
  const facts = { chainId, policy, now, agentActive: true, walletReady: true, access: "ok" as const, budgets: { USDC: { daily: 20_000_000n, alone: 6_000_000n } }, balances: { USDC: 100_000_000n } };
  const pay = (amount: string, over: object = {}): TransactionRequest => ({ type: "transfer", token: "USDC", to: shop, amount, ...over });
  const codes = (request: TransactionRequest, f: object = {}) => { const d = evaluate({ ...facts, ...f }, request); return [d.outcome, ...d.reasons.map((r) => r.code)]; };
  const call = (to: Address, signature: string): TransactionRequest => ({ type: "call", to, data: toFunctionSelector(signature) });

  test.each<[string, TransactionRequest, object, string[]]>([
    ["a small payment is allowed", pay("5"), {}, ["ALLOWED"]],
    ["one unit over the limit alone", pay("5.000001"), {}, ["REQUIRES_APPROVAL", "over_alone_payment"]],
    ["the maximum", pay("8"), {}, ["REQUIRES_APPROVAL", "over_alone_payment", "over_alone_limit"]],
    ["the last of the day's limit alone", pay("5"), { budgets: { USDC: { daily: 20_000_000n, alone: 4_999_999n } } }, ["REQUIRES_APPROVAL", "over_alone_limit"]],
    ["one unit over the maximum is refused, not sent for approval", pay("8.000001"), {}, ["REJECTED", "over_payment_limit"]],
    ["over the day's total is refused", pay("8"), { budgets: { USDC: { daily: 7_999_999n, alone: 0n } } }, ["REJECTED", "over_daily_limit"]],
    ["an unapproved recipient is refused", pay("8", { to: other }), {}, ["REJECTED", "recipient_not_approved"]],
    ["too little money is refused", pay("8"), { balances: { USDC: 1n } }, ["REJECTED", "insufficient_balance"]],
    ["an expired policy", pay("8"), { now: now + 30 * DAY }, ["POLICY_EXPIRED", "policy_expired"]],
    ["an agent without access", pay("8"), { access: "none" }, ["INSUFFICIENT_PERMISSION", "no_access"]],
    ["a disabled agent", pay("8"), { agentActive: false }, ["INSUFFICIENT_PERMISSION", "agent_disabled"]],
    ["the agent asks for approval itself", pay("1", { requireApproval: true }), {}, ["REQUIRES_APPROVAL", "approval_requested"]],
    ["a contract that needs approval", call(target, "claim(uint256)"), {}, ["REQUIRES_APPROVAL", "contract_needs_approval"]],
    ["a contract that does not", call(open, "ping()"), {}, ["ALLOWED"]],
    ["the agent asks about a contract it may call alone", { ...call(open, "ping()"), requireApproval: true }, {}, ["REJECTED", "approvals_not_enabled"]],
    ["another method of a contract that needs approval", call(target, "drain()"), {}, ["REJECTED", "method_not_approved"]],
  ])("%s", (_, request, f, expected) => expect(codes(request, f)).toEqual(expected));

  test("a policy without approvals has nobody to ask", () => {
    const old = rules({ tokens: [usdc({ withoutApproval: undefined })] });
    expect(codes(pay("8"), { policy: old })).toEqual(["ALLOWED"]);
    expect(codes(pay("9"), { policy: old })).toEqual(["REJECTED", "over_payment_limit"]);
    expect(codes(pay("1", { requireApproval: true }), { policy: old })).toEqual(["REJECTED", "approvals_not_enabled"]);
  });
  test("a missing budget is an error, never a yes", () => expect(() => evaluate({ ...facts, budgets: { USDC: { daily: 20_000_000n } } }, pay("1"))).toThrow());
});

const text = (d: unknown) => JSON.stringify(d, (_, v) => (typeof v === "bigint" ? `${v}` : v));
/** Flips one bit in every byte. Nothing may still read the same. */
function everyByteMatters(tx: SafeTx, describe: (tx: SafeTx) => unknown) {
  const original = text(describe(tx)), hex = tx.data.slice(2);
  for (let i = 0; i < hex.length; i += 2) {
    const flipped = (parseInt(hex.slice(i, i + 2), 16) ^ 1).toString(16).padStart(2, "0");
    let result = "refused";
    try { result = text(describe({ ...tx, data: `0x${hex.slice(0, i)}${flipped}${hex.slice(i + 2)}` })); } catch { /* refused */ }
    expect(result, `byte ${i / 2}`).not.toBe(original);
  }
}

describe("reviewing a policy with approvals", () => {
  const policy = compilePolicy(chainId, rules({ tokens: [usdc(), usdc({ token: "EURC", withoutApproval: undefined })], contracts: [gated, free] }));
  const p = { chainId, safe, agent, version: 1, policy, allowances: {}, removes: [], rolesDeployed: false, moduleEnabled: false };
  const describePolicy = (tx: SafeTx) => describeSafeTx(tx, { chainId, safe, owner, allowances: {} });

  test("both sets of limits are read back from its bytes", () => {
    const d = describePolicy(encodeInstallPolicy(p, 0n));
    if (d.kind !== "policy") throw new Error(d.kind);
    expect(sameRules(d.policy, policy)).toBe(true);
    expect(budgetKeys(d.policy).map((b) => [b.token, b.window, b.limit])).toEqual([["USDC", "daily", 20_000_000n], ["USDC", "alone", 6_000_000n], ["EURC", "daily", 20_000_000n]]);
    expect(d.steps.join("\n")).toMatch(/with your signature each time/);
  });
  test("a zero limit alone is read back too, and uses no budget, because Roles reads zero as no limit", () => {
    const zero = compilePolicy(chainId, rules({ tokens: [usdc({ withoutApproval: { perPayment: "0", daily: "0" } })], contracts: [gated, free] }));
    const d = describePolicy(encodeInstallPolicy({ ...p, policy: zero }, 0n));
    expect(d.kind === "policy" && sameRules(d.policy, zero)).toBe(true);
    expect(budgetKeys(zero).map((b) => b.window)).toEqual(["daily"]);
  });
  test("a policy without approvals installs one role, exactly as before", () => {
    const plain = encodeInstallPolicy({ ...p, policy: compilePolicy(chainId, rules({ tokens: [usdc({ withoutApproval: undefined })] })) }, 0n);
    expect(plain.data).not.toContain(Buffer.from("approved-v").toString("hex"));
    expect(encodeInstallPolicy(p, 0n).data).toContain(Buffer.from("approved-v1").toString("hex"));
  });
  test("any single changed byte is refused or changes the description", () => everyByteMatters(encodeInstallPolicy(p, 0n), describePolicy), 60_000);

  const roles = predictRoles(chainId, safe), approved = `0x${Buffer.from("approved-v1").toString("hex").padEnd(64, "0")}` as Hex;
  test("giving the agent the approval role is refused", () => {
    const tx = encodeInstallPolicy(p, 0n);
    const grant = (who: Address) => encodeFunctionData({ abi: rolesAbi, functionName: "assignRoles", args: [who, [approved], [true]] }).slice(2);
    expect(tx.data).toContain(grant(safe));
    expect(() => describePolicy({ ...tx, data: tx.data.replace(grant(safe), grant(agent)) as Hex })).toThrow(UnsafeTransactionError);
  });
  test("removal takes away the agent's role and the approval role together, whatever the policy", () => {
    for (const tx of [encodeDisablePolicy({ chainId, safe, agent, version: 1 }, 4n), encodeRevokeAgent({ chainId, safe, agent, roleNumber: 1, kind: "policy" }, 4n)]) {
      expect(describeSafeTx(tx, { chainId, safe, owner })).toMatchObject({ kind: "revoke", role: "policy", agent, roleNumber: 1 });
      for (const key of [approved, roleKey("policy", 1)]) expect(tx.data).toContain(key.slice(2));
    }
    // Half a removal would leave the owner able to approve payments for an agent they believe is gone.
    const half = encodeFunctionData({ abi: rolesAbi, functionName: "assignRoles", args: [agent, [roleKey("policy", 1)], [false]] });
    expect(() => describeSafeTx(buildSafeTx({ to: roles, data: half }, 4n), { chainId, safe, owner })).toThrow(UnsafeTransactionError);
    everyByteMatters(encodeDisablePolicy({ chainId, safe, agent, version: 1 }, 4n), (tx) => describeSafeTx(tx, { chainId, safe, owner }));
  });
});

describe("reviewing an approval", () => {
  const terms: ApprovalTerms = { chainId, safe, agent, version: 3, request: approvalKey("apr_1"), deadline: now + 1800, call: encodeTransfer(chainId, "USDC", shop, 8_000_000n) };
  const wallet = { chainId, safe, owner };
  const read = (tx: SafeTx) => describeSafeTx(tx, wallet);
  const good = encodeApproval(terms, 9n);

  test("a payment is described from its bytes", () => {
    expect(read(good)).toMatchObject({ kind: "approval", agent, version: 3, request: approvalKey("apr_1"), deadline: now + 1800, call: terms.call, transfer: { token: "USDC", to: shop, amount: 8_000_000n } });
    expect((read(good) as { steps: string[] }).steps.join("\n")).toContain(`Send 8 USDC to ${shop}`);
  });
  test("a contract call is shown with its full data and never as a payment", () => {
    const call = { to: target, data: encodeFunctionData({ abi: parseAbi(["function claim(uint256)"]), args: [7n] }) };
    expect(read(encodeApproval({ ...terms, call }, 9n))).toMatchObject({ kind: "approval", transfer: null, call });
  });
  test("any single changed byte is refused or changes the description", () => everyByteMatters(good, read));

  const roles = predictRoles(chainId, safe);
  const batch = (calls: { to: Address; data: Hex }[]) => buildSafeTx({ to: contracts.multiSendCallOnly.address, data: encodeMultiSend(calls) }, 9n, 1);
  const check = encodeFunctionData({ abi: parseAbi(["function check(bytes32,address,uint256,uint256)"]), args: [terms.request, agent, 3n, BigInt(terms.deadline)] });
  const run = (over: { value?: bigint; operation?: number; key?: Hex; shouldRevert?: boolean } = {}) => encodeFunctionData({ abi: rolesAbi, functionName: "execTransactionWithRole",
    args: [terms.call.to, over.value ?? 0n, terms.call.data, over.operation ?? 0, over.key ?? `0x${Buffer.from("approved-v3").toString("hex").padEnd(64, "0")}`, over.shouldRevert ?? true] });
  const step = { to: contracts.approvalCheck.address, data: check };
  test("the hand-built batch used below is the real one", () => expect(batch([step, { to: roles, data: run() }])).toEqual(good));
  test.each<[string, SafeTx]>([
    ["has no deadline", batch([{ to: roles, data: run() }])],
    ["pays without the policy, straight from the wallet", batch([step, terms.call])],
    ["also pays without the policy", batch([step, { to: roles, data: run() }, terms.call])],
    ["pays twice", batch([step, { to: roles, data: run() }, { to: roles, data: run() }])],
    ["checks the deadline last", batch([{ to: roles, data: run() }, step])],
    ["sends ETH too", batch([step, { to: roles, data: run({ value: 1n }) }])],
    ["runs the call as a delegatecall", batch([step, { to: roles, data: run({ operation: 1 }) }])],
    ["ignores a refusal by the rules", batch([step, { to: roles, data: run({ shouldRevert: false }) }])],
    ["uses the agent's role", batch([step, { to: roles, data: run({ key: roleKey("policy", 3) }) }])],
    ["uses another version's role", batch([step, { to: roles, data: run({ key: `0x${Buffer.from("approved-v4").toString("hex").padEnd(64, "0")}` }) }])],
    ["adds an owner as well", batch([step, { to: roles, data: run() }, { to: safe, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [other] }) }])],
    ["belongs to another wallet", encodeApproval({ ...terms, safe: other }, 9n)],
    ["pays a refund", { ...good, gasPrice: 1n }],
    ["moves money straight from the wallet", buildSafeTx({ to: tokens.USDC.address, data: terms.call.data }, 9n)],
  ])("refuses one that %s", (_, tx) => expect(() => read(tx)).toThrow(UnsafeTransactionError));

  test("one allowance key exists for payments made alone", () => expect(budgetKey("USDC", "alone")).not.toBe(budgetKey("USDC", "daily")));
});
