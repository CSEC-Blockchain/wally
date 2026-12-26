import { type Address, type Hex, encodeFunctionData, getAddress, parseAbi, toFunctionSelector } from "viem";
import { describe, expect, test } from "vitest";
import {
  type AllowanceState, type PolicyRules, type SafeTx, type TransactionRequest, UnsafeTransactionError, accrue, budgetKey, carryOver, compilePolicy, describeSafeTx, encodeDisablePolicy,
  encodeInstallPolicy, encodeMultiSend, erc20Abi, evaluate, explainRevert, getNetwork, parsePolicy, policyMethods, predictRoles, rolesAbi, sameRules,
} from "../src";
import { account } from "./fork";

const chainId = 84532;
const { contracts, tokens } = getNetwork(chainId);
const [safe, owner, agent, shop, other, target] = Array.from({ length: 6 }, () => account().address) as [Address, Address, Address, Address, Address, Address];
const now = 1_800_000_000;
const DAY = 86_400;
const input = (over: object = {}) => ({
  tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: "15.5", monthly: "20" }],
  recipients: [{ address: shop, label: "Shop" }], contracts: [], expiresAt: new Date((now + 30 * DAY) * 1000).toISOString(), ...over,
});
const ctx = { chainId, safe, now };
const token = (over: object) => input({ tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: null, monthly: null, ...over }] });
const parse = (i: unknown) => parsePolicy(i, ctx);
const rules = (over: object = {}): PolicyRules => { const r = parse(input(over)); if (!r.ok) throw new Error(JSON.stringify(r.problems)); return r.rules; };

describe("policy validation", () => {
  test("a valid policy is accepted and normalised", () => {
    const r = rules({ recipients: [{ address: shop.toLowerCase(), label: " Shop " }], tokens: [{ token: "USDC", perPayment: "5.10", daily: "010", weekly: null, monthly: null }] });
    expect(r.recipients).toEqual([{ address: getAddress(shop), label: "Shop" }]);
    expect(r.tokens).toEqual([{ token: "USDC", perPayment: "5.1", daily: "10", weekly: null, monthly: null }]);
  });

  test.each<[string, unknown, string]>([
    ["a zero limit", token({ perPayment: "0" }), "tokens.0.perPayment"],
    ["a negative limit", token({ perPayment: "-1" }), "tokens.0.perPayment"],
    ["scientific notation", token({ daily: "1e3" }), "tokens.0.daily"],
    ["a number instead of text", token({ daily: 10 }), "tokens.0.daily"],
    ["seven decimals", token({ perPayment: "1.0000001" }), "tokens.0.perPayment"],
    ["an amount beyond uint128", token({ daily: "9".repeat(39) }), "tokens.0.daily"],
    ["a daily limit below the payment limit", token({ perPayment: "11" }), "tokens.0.daily"],
    ["a weekly limit below the daily limit", token({ weekly: "9" }), "tokens.0.weekly"],
    ["a monthly limit below the weekly limit", token({ weekly: "30", monthly: "29" }), "tokens.0.monthly"],
    ["a monthly limit below the daily limit when there is no weekly one", token({ monthly: "9" }), "tokens.0.monthly"],
    ["an unsupported token", token({ token: "DAI" }), "tokens.0.token"],
    ["the same token twice", input({ tokens: [input().tokens[0], input().tokens[0]] }), "tokens.1.token"],
    ["no tokens", input({ tokens: [] }), "tokens"],
    ["no recipients", input({ recipients: [] }), "recipients"],
    ["51 recipients", input({ recipients: Array.from({ length: 51 }, () => ({ address: account().address, label: "" })) }), "recipients"],
    ["the same recipient in another letter case", input({ recipients: [{ address: shop, label: "" }, { address: shop.toLowerCase(), label: "" }] }), "recipients.1.address"],
    ["a bad address", input({ recipients: [{ address: "0x123", label: "" }] }), "recipients.0.address"],
    ["a mistyped checksum", input({ recipients: [{ address: shop.replace(/[a-f]|[A-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())), label: "" }] }), "recipients.0.address"],
    ["the zero address", input({ recipients: [{ address: `0x${"0".repeat(40)}`, label: "" }] }), "recipients.0.address"],
    ["the wallet itself", input({ recipients: [{ address: safe, label: "" }] }), "recipients.0.address"],
    ["the wallet's permission contract", input({ recipients: [{ address: predictRoles(chainId, safe), label: "" }] }), "recipients.0.address"],
    ["a token contract as recipient", input({ recipients: [{ address: tokens.EURC.address, label: "" }] }), "recipients.0.address"],
    ["an expiry within the hour", input({ expiresAt: new Date((now + 3599) * 1000).toISOString() }), "expiresAt"],
    ["an expiry after a year", input({ expiresAt: new Date((now + 366 * DAY) * 1000).toISOString() }), "expiresAt"],
    ["an unknown field", { ...input(), allowEverything: true }, ""],
  ])("refuses %s", (_, value, path) => {
    const r = parse(value);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.map((p) => p.path)).toContain(path);
  });

  const withContract = (address: Address, methods: unknown[]) => input({ contracts: [{ address, label: "", methods }] });
  test.each<[string, unknown, string]>([
    ["the wallet", withContract(safe, ["ping()"]), "contracts.0.address"],
    ["its permission contract", withContract(predictRoles(chainId, safe), ["ping()"]), "contracts.0.address"],
    ["a supported token", withContract(tokens.USDC.address, ["ping()"]), "contracts.0.address"],
    ["MultiSend", withContract(contracts.multiSendCallOnly.address, ["ping()"]), "contracts.0.address"],
    ["Permit2", withContract("0x000000000022D473030F116dDEE9F6B43aC78BA3", ["ping()"]), "contracts.0.address"],
    ["no methods", withContract(target, []), "contracts.0.methods"],
    ["something that is not a method", withContract(target, ["claim"]), "contracts.0.methods.0"],
    ["a method listed twice under different spellings", withContract(target, ["claim(uint256)", "claim(uint)"]), "contracts.0.methods.1"],
    ["the same contract twice", input({ contracts: [{ address: target, label: "", methods: ["a()"] }, { address: target.toLowerCase(), label: "", methods: ["b()"] }] }), "contracts.1.address"],
    ["more than ten methods", withContract(target, Array.from({ length: 11 }, (_, i) => `m${i}()`)), "contracts"],
    ...["transfer(address,uint256)", "transferFrom(address,address,uint256)", "approve(address,uint256)", "increaseAllowance(address,uint256)",
      "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)", "setApprovalForAll(address,bool)", "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
      "safeTransferFrom(address,address,uint256)", "transferAndCall(address,uint256,bytes)", "approve(address,address,uint160,uint48)",
    ].map((m): [string, unknown, string] => [m, withContract(target, [m]), "contracts.0.methods.0"]),
  ])("an approved contract cannot be or use %s", (_, value, path) => {
    const r = parse(value);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.map((p) => p.path)).toContain(path);
  });

  test("method names are normalised to what the chain compares", () => {
    const r = rules({ contracts: [{ address: target, label: "", methods: ["claim(uint id, address  to)"] }] });
    expect(r.contracts[0]!.methods).toEqual(["claim(uint256,address)"]);
    expect(compilePolicy(chainId, r).contracts[0]!.selectors).toEqual([toFunctionSelector("claim(uint256,address)")]);
    expect(policyMethods(r)).toHaveLength(1);
  });
});

const allowance = (limit: bigint, balance: bigint, timestamp: number, period = DAY): AllowanceState => ({ refill: limit, maxRefill: limit, period, balance, timestamp });
const none: AllowanceState = { refill: 0n, maxRefill: 0n, period: 0, balance: 0n, timestamp: 0 };

describe("budget arithmetic", () => {
  test("a window refills once it has fully passed, and stays on its own schedule", () => {
    const a = allowance(10n, 3n, now);
    expect(accrue(a, now + DAY - 1)).toEqual({ balance: 3n, timestamp: now });
    expect(accrue(a, now + DAY)).toEqual({ balance: 10n, timestamp: now + DAY });
    expect(accrue(a, now + 5 * DAY + 7)).toEqual({ balance: 10n, timestamp: now + 5 * DAY });
    expect(accrue(none, now)).toEqual({ balance: 0n, timestamp: 0 });
  });
  test.each<[string, bigint, bigint]>([["raising keeps what was spent", 20n, 13n], ["lowering keeps what was spent", 8n, 1n], ["lowering below what was spent leaves nothing", 5n, 0n]])("%s", (_, limit, left) => {
    expect(carryOver(allowance(10n, 3n, now), limit, DAY)).toEqual({ kind: "carry", balance: left, timestamp: now, was: { balance: 3n, timestamp: now } });
  });
  test("an unchanged limit is left alone, and a new one starts full", () => {
    expect(carryOver(allowance(10n, 3n, now), 10n, DAY)).toEqual({ kind: "keep" });
    expect(carryOver(none, 10n, DAY)).toEqual({ kind: "new" });
  });
});

describe("evaluation", () => {
  const policy = rules({ tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: "15", monthly: "20" }], contracts: [{ address: target, label: "", methods: ["claim(uint256)"] }] });
  const budgets = { USDC: { daily: 10_000_000n, weekly: 15_000_000n, monthly: 20_000_000n } };
  const facts = { chainId, policy, now, agentActive: true, walletReady: true, access: "ok" as const, budgets, balances: { USDC: 100_000_000n } };
  const pay = (over: object = {}) => ({ type: "transfer", token: "USDC", to: shop, amount: "5", ...over });
  const codes = (f: object, request: object = pay()) => { const d = evaluate({ ...facts, ...f }, request as TransactionRequest); return [d.outcome, ...d.reasons.map((r) => r.code)]; };

  test("an allowed payment and an allowed contract call", () => {
    expect(codes({})).toEqual(["ALLOWED"]);
    expect(codes({}, pay({ to: shop.toLowerCase(), token: tokens.USDC.address.toLowerCase() }))).toEqual(["ALLOWED"]);
    expect(codes({}, { type: "call", to: target, data: `${toFunctionSelector("claim(uint256)")}${"0".repeat(64)}` })).toEqual(["ALLOWED"]);
  });
  test.each<[string, object, object, string[]]>([
    ["a disabled agent", { agentActive: false }, pay(), ["INSUFFICIENT_PERMISSION", "agent_disabled"]],
    ["a wallet that is not ready", { walletReady: false }, pay(), ["INSUFFICIENT_PERMISSION", "wallet_not_ready"]],
    ["no policy at all", { policy: null }, pay(), ["INSUFFICIENT_PERMISSION", "no_policy"]],
    ["access removed on-chain", { access: "none" }, pay(), ["INSUFFICIENT_PERMISSION", "no_access"]],
    ["access about to be removed", { access: "ending" }, pay(), ["INSUFFICIENT_PERMISSION", "access_ending"]],
    ["rules changed outside Wally", { access: "changed" }, pay(), ["INSUFFICIENT_PERMISSION", "rules_changed"]],
    ["an expired policy", { now: now + 30 * DAY }, pay(), ["POLICY_EXPIRED", "policy_expired"]],
    ["an unsupported token", {}, pay({ token: "DAI" }), ["REJECTED", "token_not_approved"]],
    ["a supported token this policy lacks", {}, pay({ token: "EURC" }), ["REJECTED", "token_not_approved"]],
    ["an unapproved recipient", {}, pay({ to: other }), ["REJECTED", "recipient_not_approved"]],
    ["one unit over the payment limit", {}, pay({ amount: "5.000001" }), ["REJECTED", "over_payment_limit"]],
    ["a zero amount", {}, pay({ amount: "0" }), ["REJECTED", "invalid_amount"]],
    ["too many decimals", {}, pay({ amount: "1.0000001" }), ["REJECTED", "invalid_amount"]],
    ["the daily limit", { budgets: { USDC: { ...budgets.USDC, daily: 4_999_999n } } }, pay(), ["REJECTED", "over_daily_limit"]],
    ["the weekly limit", { budgets: { USDC: { ...budgets.USDC, weekly: 1n } } }, pay(), ["REJECTED", "over_weekly_limit"]],
    ["the monthly limit", { budgets: { USDC: { ...budgets.USDC, monthly: 0n } } }, pay(), ["REJECTED", "over_monthly_limit"]],
    ["too little money", { balances: { USDC: 4_999_999n } }, pay(), ["REJECTED", "insufficient_balance"]],
    ["several reasons at once", {}, pay({ to: other, amount: "50" }), ["REJECTED", "recipient_not_approved", "over_payment_limit", "over_daily_limit", "over_weekly_limit", "over_monthly_limit"]],
    ["an unapproved contract", {}, { type: "call", to: other, data: "0x12345678" }, ["REJECTED", "contract_not_approved"]],
    ["an unapproved method", {}, { type: "call", to: target, data: "0x12345678" }, ["REJECTED", "method_not_approved"]],
    ["a call without a method", {}, { type: "call", to: target, data: "0x" }, ["REJECTED", "method_not_approved"]],
    ["a token call disguised as a contract call", {}, { type: "call", to: tokens.USDC.address, data: "0xa9059cbb" }, ["REJECTED", "contract_not_approved"]],
    ["a transaction type that does not exist", {}, { type: "swap", to: target }, ["REJECTED", "unsupported_transaction"]],
    ["an ETH transfer", {}, { type: "eth_transfer", to: shop, amount: "1" }, ["REJECTED", "unsupported_transaction"]],
  ])("refuses %s", (_, f, request, expected) => expect(codes(f, request)).toEqual(expected));

  test("missing budget or balance facts are an error, never a yes", () => {
    expect(() => evaluate({ ...facts, budgets: {} }, pay())).toThrow();
    expect(() => evaluate({ ...facts, balances: {} }, pay())).toThrow();
  });
});

describe("reviewing a policy transaction before signing", () => {
  const wallet = { chainId, safe, owner };
  const two = compilePolicy(chainId, rules({
    tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: "15", monthly: null }, { token: "EURC", perPayment: "1", daily: "2", weekly: null, monthly: "9" }],
    recipients: [{ address: shop, label: "" }, { address: other, label: "" }], contracts: [{ address: target, label: "", methods: ["claim(uint256)", "ping()"] }],
  }));
  const fresh = encodeInstallPolicy({ chainId, safe, agent, version: 1, policy: two, allowances: {}, removes: [], rolesDeployed: false, moduleEnabled: false }, 0n);

  test("the first policy is described from its bytes", () => {
    const d = describeSafeTx(fresh, { ...wallet, allowances: {} });
    if (d.kind !== "policy") throw new Error(d.kind);
    expect(d).toMatchObject({ kind: "policy", agent, version: 1, installsRoles: true, removes: [] });
    expect(sameRules(d.policy, two)).toBe(true);
    expect(sameRules(d.policy, { ...two, expiresAt: two.expiresAt + 1 })).toBe(false);
  });

  const allowances = {
    [budgetKey("USDC", "daily")]: allowance(8_000_000n, 1_000_000n, now), [budgetKey("USDC", "weekly")]: allowance(15_000_000n, 9_000_000n, now, 7 * DAY),
    [budgetKey("EURC", "daily")]: allowance(1_000_000n, 0n, now),
  };
  const removes = [{ kind: "policy" as const, agent, roleNumber: 1 }];
  const later = encodeInstallPolicy({ chainId, safe, agent, version: 2, policy: two, allowances, removes, rolesDeployed: true, moduleEnabled: true }, 4n);
  test("a later version shows which budgets carry over, and checks them on-chain", () => {
    const d = describeSafeTx(later, { ...wallet, allowances });
    if (d.kind !== "policy") throw new Error(d.kind);
    expect(d).toMatchObject({ version: 2, removes, installsRoles: false });
    expect(d.budgets.map((b) => [b.token, b.window, b.change.kind])).toEqual([["USDC", "daily", "carry"], ["USDC", "weekly", "keep"], ["EURC", "daily", "carry"], ["EURC", "monthly", "new"]]);
    expect(later.data).toContain(contracts.budgetCheck.address.slice(2).toLowerCase());
  });
  test("it is refused when the chain shows different budgets from the ones it assumes", () => {
    expect(() => describeSafeTx(later, { ...wallet, allowances: { ...allowances, [budgetKey("USDC", "daily")]: allowance(8_000_000n, 500_000n, now) } })).toThrow(UnsafeTransactionError);
    expect(() => describeSafeTx(later, { ...wallet, allowances: {} })).toThrow(UnsafeTransactionError);
    expect(() => describeSafeTx(later, wallet)).toThrow(UnsafeTransactionError);
  });
  test("disabling is described as removing access", () => {
    expect(describeSafeTx(encodeDisablePolicy({ chainId, safe, agent, version: 2 }, 5n), wallet)).toMatchObject({ kind: "revoke", role: "policy", agent, roleNumber: 2 });
  });

  const roles = predictRoles(chainId, safe);
  const adminAbi = [...rolesAbi, ...parseAbi(["function allowTarget(bytes32,address,uint8)", "function allowFunction(bytes32,address,bytes4,uint8)", "function transferOwnership(address)"])];
  const call = (functionName: string, args: unknown[]) => ({ to: roles, data: encodeFunctionData({ abi: adminAbi, functionName, args } as never) as Hex });
  const inside = (tx: SafeTx, extra: { to: Address; data: Hex }): SafeTx => {
    // Rebuild the batch with one more step at the end.
    const packed = tx.data.slice(2 + 8 + 128); // selector, offset and length
    const length = Number(BigInt(`0x${tx.data.slice(2 + 8 + 64, 2 + 8 + 128)}`));
    const one = encodeMultiSend([extra]);
    const oneLength = Number(BigInt(`0x${one.slice(2 + 8 + 64, 2 + 8 + 128)}`));
    const all = packed.slice(0, length * 2) + one.slice(2 + 8 + 128, 2 + 8 + 128 + oneLength * 2);
    return { ...tx, data: encodeFunctionData({ abi: [{ type: "function", name: "multiSend", stateMutability: "payable", inputs: [{ type: "bytes" }], outputs: [] }] as const, args: [`0x${all}`] }) };
  };
  const key = `0x${Buffer.from("agent-v1").toString("hex").padEnd(64, "0")}` as Hex;
  test.each<[string, SafeTx]>([
    ["allows a whole contract", inside(fresh, call("allowTarget", [key, target, 0]))],
    ["allows any use of a method", inside(fresh, call("allowFunction", [key, target, "0x12345678", 0]))],
    ["gives a second agent the role", inside(fresh, call("assignRoles", [other, [key], [true]]))],
    ["raises a budget afterwards", inside(fresh, call("setAllowance", [budgetKey("USDC", "daily"), 10n ** 12n, 10n ** 12n, 10n ** 12n, 60n, 0n]))],
    ["hands the permission contract to someone else", inside(fresh, call("transferOwnership", [other]))],
    ["moves money straight away", inside(fresh, { to: tokens.USDC.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [other, 1n] }) })],
    ["changes a budget without the check", later.data ? { ...later, data: later.data.replaceAll(contracts.budgetCheck.address.slice(2).toLowerCase(), contracts.usdc.address.slice(2).toLowerCase()) as Hex } : later],
    ["runs as a delegatecall elsewhere", { ...fresh, to: other }],
  ])("refuses one that %s", (_, tx) => expect(() => describeSafeTx(tx, { ...wallet, allowances: tx.nonce === 4n ? allowances : {} })).toThrow(UnsafeTransactionError));

  test("any single changed byte is refused or changes the description", () => {
    const text = (tx: SafeTx) => JSON.stringify(describeSafeTx(tx, { ...wallet, allowances }), (_, v) => (typeof v === "bigint" ? `${v}` : v));
    const original = text(later);
    const hex = later.data.slice(2);
    for (let i = 0; i < hex.length; i += 2) {
      const flipped = (parseInt(hex.slice(i, i + 2), 16) ^ 1).toString(16).padStart(2, "0");
      let result = "refused";
      try { result = text({ ...later, data: `0x${hex.slice(0, i)}${flipped}${hex.slice(i + 2)}` }); } catch { /* refused */ }
      expect(result, `byte ${i / 2}`).not.toBe(original);
    }
  }, 60_000);
});

test("unknown revert data has no invented explanation", () => {
  expect(explainRevert(undefined)).toBe("unknown_revert");
  expect(explainRevert("0x12345678")).toBe("unknown_revert");
});
