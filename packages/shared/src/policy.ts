import {
  type AbiFunction, type Address, type Hex, encodeFunctionData, formatUnits, getAddress, isAddress, isAddressEqual, keccak256, numberToHex, pad, parseAbiItem,
  parseUnits, stringToHex, toFunctionSelector, toFunctionSignature, toHex, zeroAddress,
} from "viem";
import { z } from "zod";
import { budgetCheckAbi, erc20Abi, rolesAbi, safeAbi } from "./abi";
import { type Call, type SafeTx, buildSafeTx, encodeMultiSend, encodeRolesDeployment, predictRoles } from "./account";
import { type TokenSymbol, getNetwork } from "./chain";
import { type Condition, type RoleRef, Op, Param, TRANSFER, approvalRoleKey, encodeAssignment, encodeRemoval, encodeRevokeAgent, expiryCondition, roleKey } from "./delegation";

/*
 * Spending policies.
 *
 * Every rule here is installed in the wallet's Zodiac Roles contract, which checks it on each call the agent makes,
 * whether or not that call went through Wally. docs/POLICY-ENGINE.md lists where each rule is stored and enforced.
 */

export const WINDOWS = { daily: 86_400, weekly: 7 * 86_400, monthly: 30 * 86_400 } as const;
export type Window = keyof typeof WINDOWS;
export const windowNames = Object.keys(WINDOWS) as Window[];
/** "alone" is the part of a day's limit that the agent may spend without asking the owner. */
export type Budget = Window | "alone";
export const PERIODS: Record<Budget, number> = { ...WINDOWS, alone: WINDOWS.daily };
export const MAX_RECIPIENTS = 50;
export const MAX_METHODS = 10;

/** What an owner writes and what is stored. Amounts are exact decimal text, never floating point. */
export type PolicyRules = {
  tokens: {
    token: TokenSymbol; perPayment: string; daily: string; weekly: string | null; monthly: string | null;
    /** What the agent may pay by itself. Anything above it, up to the limits here, needs the owner's signature. Left out: the agent may use all of it. */
    withoutApproval?: { perPayment: string; daily: string };
  }[];
  recipients: { address: Address; label: string }[];
  contracts: { address: Address; label: string; methods: string[]; needsApproval?: true }[];
  expiresAt: string;
};

/** The same policy in the chain's terms. Names and labels are not on-chain, so they are not part of it. */
export type CompiledPolicy = {
  tokens: { token: TokenSymbol; perPayment: bigint; limits: Record<Window, bigint | null>; alone: { perPayment: bigint; daily: bigint } | null }[];
  recipients: Address[];
  contracts: { address: Address; selectors: Hex[]; needsApproval: boolean }[];
  /** Unix seconds */
  expiresAt: number;
};

/* ---- Validation ---- */

const amountText = z.string().regex(/^\d{1,45}(\.\d{1,18})?$/, "must be a plain number such as 25 or 2.50");
const addressText = z.string().refine((v) => isAddress(v), "must be an address, copied exactly").transform((v) => getAddress(v));
const label = z.string().trim().max(40);

/** Shape only. `parsePolicy` also applies the rules that depend on the wallet and on each other. */
export const policyInputSchema = z.strictObject({
  tokens: z.array(z.strictObject({ token: z.enum(["USDC", "EURC"]), perPayment: amountText, daily: amountText, weekly: amountText.nullable(), monthly: amountText.nullable(),
    withoutApproval: z.strictObject({ perPayment: amountText, daily: amountText }).optional() })).min(1).max(2),
  recipients: z.array(z.strictObject({ address: addressText, label })).min(1).max(MAX_RECIPIENTS),
  contracts: z.array(z.strictObject({ address: addressText, label, methods: z.array(z.string().max(200)).min(1), needsApproval: z.boolean().optional() })).max(MAX_METHODS),
  expiresAt: z.iso.datetime(),
});

/** Methods that move tokens or let someone else move them. They would bypass every spending limit, so no contract may use them. */
const REFUSED_METHODS = new Set([
  "transfer(address,uint256)", "transferFrom(address,address,uint256)", "approve(address,uint256)", "increaseAllowance(address,uint256)", "decreaseAllowance(address,uint256)",
  "increaseApproval(address,uint256)", "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)", "permit(address,address,uint256,uint256,bytes)",
  "permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)", "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)", "receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  "receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)", "setApprovalForAll(address,bool)", "safeTransferFrom(address,address,uint256)",
  "safeTransferFrom(address,address,uint256,bytes)", "safeTransferFrom(address,address,uint256,uint256,bytes)", "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)",
  "transferAndCall(address,uint256)", "transferAndCall(address,uint256,bytes)", "transferFromAndCall(address,address,uint256)", "transferFromAndCall(address,address,uint256,bytes)",
  "approveAndCall(address,uint256)", "approveAndCall(address,uint256,bytes)", "approve(address,address,uint160,uint48)", "transferFrom(address,address,uint160,address)",
  "send(address,uint256,bytes)", "operatorSend(address,address,uint256,bytes,bytes)", "authorizeOperator(address)", "setOperator(address,bool)",
].map((m) => toFunctionSelector(m)));

/** Uniswap's Permit2. It exists to move other people's tokens. */
const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

function normalizeMethod(text: string): string | null {
  if (!/^\s*[A-Za-z_$][\w$]*\s*\([^{};]*\)\s*$/.test(text)) return null;
  try { return toFunctionSignature(parseAbiItem(`function ${text.trim().replace(/\s+/g, " ")}`) as AbiFunction); } catch { return null; }
}

export type PolicyProblem = { path: string; message: string };
export type PolicyContext = { chainId: number; safe: Address; /** Unix seconds */ now: number };

/** Checks everything that can be checked without reading the chain, and returns the policy in one canonical form. */
export function parsePolicy(value: unknown, ctx: PolicyContext): { ok: true; rules: PolicyRules } | { ok: false; problems: PolicyProblem[] } {
  const shape = policyInputSchema.safeParse(value);
  if (!shape.success) return { ok: false, problems: shape.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
  const input = shape.data;
  const { contracts, tokens } = getNetwork(ctx.chainId);
  const problems: PolicyProblem[] = [];
  const bad = (path: string, message: string) => { problems.push({ path, message }); };

  const tokenRules = input.tokens.map((t, i) => {
    const { decimals } = tokens[t.token];
    if (input.tokens.findIndex((o) => o.token === t.token) !== i) bad(`tokens.${i}.token`, "is listed twice");
    let floor: { name: string; units: bigint } | null = null;
    const unitsOf = (path: string, text: string) => {
      if ((text.split(".")[1]?.length ?? 0) <= decimals) return parseUnits(text, decimals);
      bad(path, `can have at most ${decimals} decimals`);
      return null;
    };
    const read = (name: "perPayment" | Window, text: string | null) => {
      if (text === null) return null;
      const path = `tokens.${i}.${name}`;
      const units = unitsOf(path, text);
      if (units === null) return text;
      if (units === 0n) bad(path, "must be more than zero");
      else if (units >= 2n ** 128n) bad(path, "is too large");
      else if (floor && units < floor.units) bad(path, `must be at least the ${floor.name} limit`);
      floor = { name: name === "perPayment" ? "per-payment" : name, units };
      return formatUnits(units, decimals);
    };
    const limits = { token: t.token, perPayment: read("perPayment", t.perPayment)!, daily: read("daily", t.daily)!, weekly: read("weekly", t.weekly), monthly: read("monthly", t.monthly) };
    if (!t.withoutApproval) return limits;
    // Zero for each payment is allowed here: it means that every payment needs approval, so the day's limit is zero too.
    const path = `tokens.${i}.withoutApproval`;
    const [each, day] = [unitsOf(`${path}.perPayment`, t.withoutApproval.perPayment), unitsOf(`${path}.daily`, t.withoutApproval.daily)];
    const max = (text: string) => ((text.split(".")[1]?.length ?? 0) > decimals ? null : parseUnits(text, decimals));
    const [maxEach, maxDay] = [max(t.perPayment), max(t.daily)];
    if (each === null || day === null) return limits;
    if (maxEach !== null && each > maxEach) bad(`${path}.perPayment`, "must be at most the per-payment limit");
    if (day < each) bad(`${path}.daily`, "must be at least the limit for each payment without approval");
    else if (maxDay !== null && day > maxDay) bad(`${path}.daily`, "must be at most the daily limit");
    return { ...limits, withoutApproval: { perPayment: formatUnits(each, decimals), daily: formatUnits(each && day, decimals) } };
  });

  const own = [ctx.safe, predictRoles(ctx.chainId, ctx.safe)];
  const isOneOf = (address: Address, list: readonly Address[]) => list.some((a) => isAddressEqual(a, address));
  input.recipients.forEach((r, i) => {
    const path = `recipients.${i}.address`;
    if (isAddressEqual(r.address, zeroAddress)) bad(path, "is the zero address, so money sent there is lost");
    else if (isOneOf(r.address, own)) bad(path, "belongs to this wallet");
    else if (isOneOf(r.address, Object.values(tokens).map((t) => t.address))) bad(path, "is a token contract, so money sent there is lost");
    if (input.recipients.findIndex((o) => o.address === r.address) !== i) bad(path, "is listed twice");
  });

  const infrastructure = [...own, zeroAddress, PERMIT2, ...Object.values(contracts).map((c) => c.address)];
  const contractRules = input.contracts.map((c, i) => {
    if (isOneOf(c.address, infrastructure)) bad(`contracts.${i}.address`, "can move this wallet's money or change its rules, so agents may never call it");
    if (input.contracts.findIndex((o) => o.address === c.address) !== i) bad(`contracts.${i}.address`, "is listed twice");
    const methods = c.methods.map((m, j) => {
      const path = `contracts.${i}.methods.${j}`;
      const signature = normalizeMethod(m);
      if (!signature) bad(path, "must look like claim(uint256)");
      else if (REFUSED_METHODS.has(toFunctionSelector(signature))) bad(path, "can move tokens or let others move them, which would bypass the limits");
      return signature ?? m;
    });
    const selectors = methods.map((m) => (normalizeMethod(m) ? toFunctionSelector(m) : m));
    selectors.forEach((s, j) => { if (selectors.indexOf(s) !== j) bad(`contracts.${i}.methods.${j}`, "is listed twice"); });
    return { address: c.address, label: c.label, methods, ...(c.needsApproval ? { needsApproval: true as const } : {}) };
  });
  if (contractRules.reduce((n, c) => n + c.methods.length, 0) > MAX_METHODS) bad("contracts", `can have at most ${MAX_METHODS} methods in total`);

  const expiresAt = Math.floor(Date.parse(input.expiresAt) / 1000); // the chain counts whole seconds
  if (expiresAt < ctx.now + 3600 || expiresAt > ctx.now + 365 * 86_400) bad("expiresAt", "must be between 1 hour and 365 days from now");

  if (problems.length) return { ok: false, problems };
  return { ok: true, rules: { tokens: tokenRules, recipients: input.recipients, contracts: contractRules, expiresAt: new Date(expiresAt * 1000).toISOString() } };
}

export const policyMethods = (rules: PolicyRules) =>
  rules.contracts.flatMap((c) => c.methods.map((method) => ({ address: c.address, method, selector: toFunctionSelector(method) })));

export function compilePolicy(chainId: number, rules: PolicyRules): CompiledPolicy {
  const { tokens } = getNetwork(chainId);
  return {
    tokens: rules.tokens.map((t) => {
      const units = (text: string) => parseUnits(text, tokens[t.token].decimals);
      return { token: t.token, perPayment: units(t.perPayment), limits: { daily: units(t.daily), weekly: t.weekly === null ? null : units(t.weekly), monthly: t.monthly === null ? null : units(t.monthly) },
        alone: t.withoutApproval ? { perPayment: units(t.withoutApproval.perPayment), daily: units(t.withoutApproval.daily) } : null };
    }),
    recipients: rules.recipients.map((r) => r.address),
    // Those that need approval come last, because they are installed in the other role.
    contracts: [...rules.contracts].sort((a, b) => Number(a.needsApproval ?? false) - Number(b.needsApproval ?? false))
      .map((c) => ({ address: c.address, selectors: c.methods.map((m) => toFunctionSelector(m)), needsApproval: c.needsApproval === true })),
    expiresAt: Math.floor(Date.parse(rules.expiresAt) / 1000),
  };
}

const plain = (p: CompiledPolicy) => JSON.stringify(p, (_, v) => (typeof v === "bigint" ? v.toString() : v)).toLowerCase();
export const sameRules = (a: CompiledPolicy, b: CompiledPolicy) => plain(a) === plain(b);

/** Whether the owner can approve anything under this policy. Without approvals, the agent's own role has every limit. */
export const hasApprovals = (policy: CompiledPolicy) => policy.tokens.some((t) => t.alone) || policy.contracts.some((c) => c.needsApproval);

/* ---- Budgets ---- */

/** Budgets belong to the wallet, not to a policy version, so publishing a new version does not reset them. */
export const budgetKey = (token: TokenSymbol, window: Budget): Hex => stringToHex(`${token}-${window}`, { size: 32 });
export const budgetKeys = (policy: CompiledPolicy) => policy.tokens.flatMap((t) => ([...windowNames, "alone"] as const).flatMap((window: Budget) => {
  // Roles reads a limit of zero as no limit, so zero alone is enforced by the per-payment condition and needs no budget.
  const limit = window === "alone" ? t.alone?.daily || null : t.limits[window];
  return limit === null ? [] : [{ token: t.token, window, limit, key: budgetKey(t.token, window) }];
}));

/** An allowance exactly as the Roles contract stores it. The balance is only brought up to date when it is next used. */
export type AllowanceState = { refill: bigint; maxRefill: bigint; period: number; balance: bigint; timestamp: number };
export type Allowances = Record<Hex, AllowanceState>;

/** The balance and window start that apply at `now`. The same arithmetic as `_accruedAllowance` in Roles v2. */
export function accrue(a: AllowanceState, now: number): { balance: bigint; timestamp: number } {
  if (a.period === 0 || now < a.timestamp + a.period) return { balance: a.balance, timestamp: a.timestamp };
  const windows = Math.floor((now - a.timestamp) / a.period);
  const refilled = a.balance + a.refill * BigInt(windows);
  return { balance: a.balance < a.maxRefill ? (refilled < a.maxRefill ? refilled : a.maxRefill) : a.balance, timestamp: a.timestamp + windows * a.period };
}

export type BudgetChange =
  | { kind: "keep" }
  | { kind: "new" }
  | { kind: "carry"; balance: bigint; timestamp: number; was: { balance: bigint; timestamp: number } };

/**
 * How to move an allowance to a new limit without forgetting what was already spent in this window.
 *
 * It works on the stored values and keeps their timestamp, so the result does not depend on when the owner's
 * transaction lands: if the window ends first, Roles refills to the new limit as usual.
 */
export function carryOver(current: AllowanceState | undefined, limit: bigint, period: number): BudgetChange {
  if (!current || current.timestamp === 0) return { kind: "new" };
  if (current.maxRefill === limit && current.refill === limit && current.period === period) return { kind: "keep" };
  const spent = current.balance < current.maxRefill ? current.maxRefill - current.balance : 0n;
  return { kind: "carry", balance: limit > spent ? limit - spent : 0n, timestamp: current.timestamp, was: { balance: current.balance, timestamp: current.timestamp } };
}

export const planBudgets = (policy: CompiledPolicy, allowances: Allowances) =>
  budgetKeys(policy).map((b) => ({ ...b, change: carryOver(allowances[b.key], b.limit, PERIODS[b.window]) }));

/* ---- Encoding ---- */

/** Who acts under a role: the agent by itself, or the wallet with its owner's approval. */
export type Actor = "agent" | "owner";

/** Conditions for `transfer(to, amount)`. Every limit sits under one `And`, so Roles checks and counts all of them together. */
export function transferConditions(chainId: number, policy: CompiledPolicy, token: CompiledPolicy["tokens"][number], actor: Actor = "agent"): Condition[] {
  const alone = actor === "agent" ? token.alone : null;
  return [
    { parent: 0, paramType: Param.Calldata, operator: Op.Matches, compValue: "0x" },
    { parent: 0, paramType: Param.None, operator: Op.And, compValue: "0x" },                       // recipient
    { parent: 0, paramType: Param.None, operator: Op.And, compValue: "0x" },                       // amount
    { parent: 1, paramType: Param.None, operator: Op.Or, compValue: "0x" },
    expiryCondition(chainId, policy.expiresAt, 1, Param.Static),
    { parent: 2, paramType: Param.Static, operator: Op.LessThan, compValue: numberToHex((alone ?? token).perPayment + 1n, { size: 32 }) },
    ...windowNames.filter((w) => token.limits[w] !== null).map((w) => ({ parent: 2, paramType: Param.Static, operator: Op.WithinAllowance, compValue: budgetKey(token.token, w) })),
    ...(alone?.daily ? [{ parent: 2, paramType: Param.Static, operator: Op.WithinAllowance, compValue: budgetKey(token.token, "alone") }] : []),
    ...policy.recipients.map((r) => ({ parent: 3, paramType: Param.Static, operator: Op.EqualTo, compValue: pad(r) })),
  ];
}

/** Any arguments, but only until the policy expires. Roles' own "allow function" has no expiry, so it is never used. */
export const callConditions = (chainId: number, policy: CompiledPolicy): Condition[] => [
  { parent: 0, paramType: Param.Calldata, operator: Op.Matches, compValue: "0x" },
  expiryCondition(chainId, policy.expiresAt, 0, Param.None),
];

/** Every function a role may call, in the order it is installed. */
const policyFunctions = (chainId: number, policy: CompiledPolicy, actor: Actor): { target: Address; selector: Hex; conditions: Condition[] }[] => [
  ...policy.tokens.map((t) => ({ target: getNetwork(chainId).tokens[t.token].address, selector: TRANSFER, conditions: transferConditions(chainId, policy, t, actor) })),
  ...policy.contracts.filter((c) => c.needsApproval === (actor === "owner")).flatMap((c) => c.selectors.map((selector) => ({ target: c.address, selector, conditions: callConditions(chainId, policy) }))),
];

/**
 * The roles that make up one policy version. The agent's covers what it may do alone. The owner's covers payments up to
 * the full limits and the contracts that need approval. Both use the same daily, weekly and monthly budgets, so an
 * approved payment counts like any other.
 */
export const policyRoles = (p: { chainId: number; safe: Address; agent: Address; version: number; policy: CompiledPolicy }) => [
  { key: roleKey("policy", p.version), member: p.agent, functions: policyFunctions(p.chainId, p.policy, "agent") },
  ...(hasApprovals(p.policy) ? [{ key: approvalRoleKey(p.version), member: p.safe, functions: policyFunctions(p.chainId, p.policy, "owner") }] : []),
];

export type InstallPolicy = {
  chainId: number; safe: Address; agent: Address; version: number; policy: CompiledPolicy;
  /** The stored allowances the owner's transaction assumes. If one that must change has moved, the transaction reverts. */
  allowances: Allowances;
  /** Earlier roles to remove in the same transaction. This also ends every payment signed under them. */
  removes: RoleRef[];
  rolesDeployed: boolean; moduleEnabled: boolean;
};

/** One owner signature that puts a policy in force and removes whatever came before it. */
export function encodeInstallPolicy(p: InstallPolicy, nonce: bigint): SafeTx {
  const { contracts } = getNetwork(p.chainId);
  const roles = predictRoles(p.chainId, p.safe);
  const onRoles = (data: Hex): Call => ({ to: roles, data });
  const calls: Call[] = [];
  if (!p.rolesDeployed) calls.push(encodeRolesDeployment(p.chainId, p.safe));
  if (!p.moduleEnabled) calls.push({ to: p.safe, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [roles] }) });
  for (const r of p.removes) calls.push(...encodeRemoval(roles, p.safe, r));
  for (const b of planBudgets(p.policy, p.allowances)) {
    if (b.change.kind === "keep") continue;
    const carry = b.change.kind === "carry" ? b.change : null;
    if (carry) calls.push({ to: contracts.budgetCheck.address, data: encodeFunctionData({ abi: budgetCheckAbi, functionName: "check", args: [roles, b.key, carry.was.balance, BigInt(carry.was.timestamp)] }) });
    // A timestamp of 0 means "this block" to Roles.
    calls.push(onRoles(encodeFunctionData({ abi: rolesAbi, functionName: "setAllowance", args: [b.key, carry?.balance ?? b.limit, b.limit, b.limit, BigInt(PERIODS[b.window]), BigInt(carry?.timestamp ?? 0)] })));
  }
  for (const { key, member, functions } of policyRoles(p)) {
    for (const target of new Set(functions.map((f) => f.target))) calls.push(onRoles(encodeFunctionData({ abi: rolesAbi, functionName: "scopeTarget", args: [key, target] })));
    for (const f of functions) calls.push(onRoles(encodeFunctionData({ abi: rolesAbi, functionName: "scopeFunction", args: [key, f.target, f.selector, f.conditions, 0] })));
    calls.push(encodeAssignment(roles, member, key, true));
  }
  return buildSafeTx({ to: contracts.multiSendCallOnly.address, data: encodeMultiSend(calls) }, nonce, 1);
}

/** Removes the agent's role and the owner's approval role for that version. */
export const encodeDisablePolicy = (p: { chainId: number; safe: Address; agent: Address; version: number }, nonce: bigint): SafeTx =>
  encodeRevokeAgent({ ...p, roleNumber: p.version, kind: "policy" }, nonce);

export const encodeTransfer = (chainId: number, token: TokenSymbol, to: Address, amount: bigint): Call =>
  ({ to: getNetwork(chainId).tokens[token].address, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) });

/** What the agent signs, or sends itself, to act under a policy version. */
/** Ties an agent's signature to one request, so that it can run only once. */
export const transactionSalt = (transactionId: string): Hex => keccak256(toHex(`wally:transaction:${transactionId}`));

export const encodePolicyCall = (version: number, call: Call): Hex => encodeFunctionData({
  abi: rolesAbi, functionName: "execTransactionWithRole", args: [call.to, 0n, call.data, 0, roleKey("policy", version), true],
});

