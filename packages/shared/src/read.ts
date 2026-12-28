import { type Address, type Hex, type PublicClient, getAddress, isAddressEqual, keccak256, pad, parseEventLogs, toFunctionSelector, type Log } from "viem";
import { erc20Abi, rolesAbi, safeAbi } from "./abi";
import { predictRoles } from "./account";
import { type Contracts, type TokenSymbol, getNetwork } from "./chain";
import { type LinkParams, type RoleKind, type RoleRef, encodeConditions, encodeRoleCall, heldRoles, linkConditions, linkRoleKey } from "./delegation";
import { type Call } from "./account";
import { encodeApprovedCall } from "./approval";
import { type Allowances, type CompiledPolicy, PERIODS, budgetKey, budgetKeys, encodePolicyCall, encodeTransfer, policyRoles, windowNames } from "./policy";
import { type RevertExplanation, type RevertReason, decodeRevert, explainRevert, revertData } from "./decode";

/** Pins reads to the block a receipt came from. A node that does not have it yet errors instead of answering from the past. */
export type At = { blockNumber?: bigint };

const SENTINEL: Address = "0x0000000000000000000000000000000000000001";

/** Confirms the RPC serves the expected chain and that every pinned contract has the expected code. */
export async function verifyNetwork(client: PublicClient, chainId: number) {
  const actual = await client.getChainId();
  if (actual !== chainId) throw new Error(`RPC is on chain ${actual}, expected ${chainId}`);
  const entries = Object.entries(getNetwork(chainId).contracts) as [keyof Contracts, Contracts[keyof Contracts]][];
  const codes = await Promise.all(entries.map(([, c]) => client.getCode({ address: c.address })));
  const missing: string[] = [];
  entries.forEach(([name, c], i) => {
    const code = codes[i];
    if (!code) missing.push(name);
    else if (keccak256(code) !== c.codeHash) throw new Error(`Unexpected code at ${name} ${c.address}`);
  });
  return { missing };
}

export type SafeState =
  | { deployed: false }
  | { deployed: true; implementation: Address; owners: readonly Address[]; threshold: number; modules: readonly Address[]; nonce: bigint };

export async function readSafe(client: PublicClient, address: Address, at: At = {}): Promise<SafeState> {
  if (!(await client.getCode({ address, ...at }))) return { deployed: false };
  const read = { address, abi: safeAbi, ...at } as const;
  const [slot, owners, threshold, [modules], nonce] = await Promise.all([
    client.getStorageAt({ address, slot: "0x0", ...at }), // a Safe proxy keeps its implementation in slot 0
    client.readContract({ ...read, functionName: "getOwners" }),
    client.readContract({ ...read, functionName: "getThreshold" }),
    client.readContract({ ...read, functionName: "getModulesPaginated", args: [SENTINEL, 10n] }),
    client.readContract({ ...read, functionName: "nonce" }),
  ]);
  return { deployed: true, implementation: getAddress(`0x${pad(slot ?? "0x0").slice(-40)}`), owners, threshold: Number(threshold), modules, nonce };
}

export type SafeProblem = "not_deployed" | "wrong_implementation" | "wrong_owner" | "wrong_threshold" | "unexpected_module";

/** Everything that would make this Safe something other than "owned only by this human". */
export function safeProblems(chainId: number, safe: Address, owner: Address, state: SafeState): SafeProblem[] {
  if (!state.deployed) return ["not_deployed"];
  const roles = predictRoles(chainId, safe);
  const problems: SafeProblem[] = [];
  if (!isAddressEqual(state.implementation, getNetwork(chainId).contracts.safeSingleton.address)) problems.push("wrong_implementation");
  if (state.owners.length !== 1 || !isAddressEqual(state.owners[0]!, owner)) problems.push("wrong_owner");
  if (state.threshold !== 1) problems.push("wrong_threshold");
  if (state.modules.some((m) => !isAddressEqual(m, roles))) problems.push("unexpected_module");
  return problems;
}

/** Roles must belong to the Safe and act on nothing else. */
export async function readRoles(client: PublicClient, chainId: number, safe: Address, at: At = {}) {
  const address = predictRoles(chainId, safe);
  if (!(await client.getCode({ address, ...at }))) return { address, deployed: false, controlledBySafe: false };
  const read = { address, abi: rolesAbi, ...at } as const;
  const all = await Promise.all((["owner", "avatar", "target"] as const).map((functionName) => client.readContract({ ...read, functionName })));
  return { address, deployed: true, controlledBySafe: all.every((a) => isAddressEqual(a, safe)) };
}

export type DelegationProbe = { authorized: true } | { authorized: false; reason: RevertReason | "roles_not_deployed" };

/**
 * Asks the chain whether the agent may act right now, by running its call without sending it.
 * Roles v2 has no function that lists members, so the contract's own decision is the only direct answer.
 * RPC failures throw: "could not check" must never look like an answer.
 */
export type ProbeTarget = {
  chainId: number; safe: Address; owner: Address; agent: Address; roleNumber: number;
  /** For a policy role: any payment it approves. The probe sends 0 of that token there. */
  kind?: RoleKind; approved?: { token: TokenSymbol; to: Address };
};
/** A call the role permits that moves nothing. */
export function harmlessCall(p: ProbeTarget): Hex {
  if (p.kind !== "policy") return encodeRoleCall(p.chainId, p.owner, p.roleNumber);
  // Without a known approved payment, an unapproved one still shows whether the agent holds the role.
  const { token, to } = p.approved ?? { token: "USDC" as const, to: p.owner };
  return encodePolicyCall(p.roleNumber, encodeTransfer(p.chainId, token, to, 0n));
}

export async function probeDelegation(client: PublicClient, p: ProbeTarget, at: At = {}): Promise<DelegationProbe> {
  const roles = predictRoles(p.chainId, p.safe);
  // A call to an address without code succeeds and does nothing, so check first.
  if (!(await client.getCode({ address: roles, ...at }))) return { authorized: false, reason: "roles_not_deployed" };
  try {
    const { data } = await client.call({ account: p.agent, to: roles, data: harmlessCall(p), ...at });
    if (data !== pad("0x1")) throw new Error("Unexpected answer from the Roles contract");
    return { authorized: true };
  } catch (error) {
    const data = revertData(error);
    if (data === undefined) throw error;
    return { authorized: false, reason: decodeRevert(data) };
  }
}

/** Asks the chain whether the policy lets the owner approve this call now. The Safe holds the role, so the question comes from its address. */
export async function probeApproval(client: PublicClient, p: { chainId: number; safe: Address; version: number; call: Call }, at: At = {}): Promise<"allowed" | RevertExplanation> {
  try {
    const { data } = await client.call({ account: p.safe, to: predictRoles(p.chainId, p.safe), data: encodeApprovedCall(p.version, p.call), ...at });
    // A call to an address without code also succeeds, but answers nothing.
    if (data !== pad("0x1")) return "no_access";
    return "allowed";
  } catch (error) {
    const data = revertData(error);
    if (data === undefined) throw error;
    return explainRevert(data);
  }
}

/** Whether the wallet still holds the approval role of a policy version. */
export const holdsApprovalRole = async (client: PublicClient, p: ProbeTarget, at: At = {}) =>
  p.kind === "policy" && (await probeApproval(client, { ...p, version: p.roleNumber, call: encodeTransfer(p.chainId, p.approved?.token ?? "USDC", p.approved?.to ?? p.owner, 0n) }, at)) !== "no_access";

/** Checks from its events that a transaction installed exactly the link we expected and no other permission. */
export function linkMatchesLogs(logs: Log[], p: Pick<LinkParams, "chainId" | "safe" | "owner" | "agent" | "roleNumber" | "expiresAt">): boolean {
  const roles = predictRoles(p.chainId, p.safe);
  const own = parseEventLogs({ abi: rolesAbi, logs: logs.filter((l) => isAddressEqual(l.address, roles)) });
  const usdc = getNetwork(p.chainId).contracts.usdc.address;
  const key = linkRoleKey(p.roleNumber);
  const scoped = own.filter((e) => e.eventName === "ScopeFunction");
  const targets = own.filter((e) => e.eventName === "ScopeTarget");
  const added = own.filter((e) => e.eventName === "AssignRoles" && e.args.memberOf.some(Boolean));
  const [s, t, a] = [scoped[0], targets[0], added[0]];
  return scoped.length === 1 && targets.length === 1 && added.length === 1
    && s?.eventName === "ScopeFunction" && t?.eventName === "ScopeTarget" && a?.eventName === "AssignRoles"
    && s.args.roleKey === key && isAddressEqual(s.args.targetAddress, usdc) && s.args.options === 0
    && s.args.selector === toFunctionSelector("transfer(address,uint256)")
    && encodeConditions(s.args.conditions) === encodeConditions(linkConditions(p.chainId, p.owner, p.expiresAt))
    && t.args.roleKey === key && isAddressEqual(t.args.targetAddress, usdc)
    && a.args.roleKeys.length === 1 && a.args.roleKeys[0] === key && isAddressEqual(a.args.module, p.agent);
}

const PERMISSION_EVENTS = ["AssignRoles", "ScopeTarget", "ScopeFunction", "SetAllowance", "AllowTarget", "RevokeTarget", "AllowFunction", "RevokeFunction"] as const;

/** Every event in which the wallet's permission contract had its rules changed. */
export const permissionEvents = (chainId: number, safe: Address, logs: Log[]) =>
  parseEventLogs({ abi: rolesAbi, eventName: [...PERMISSION_EVENTS], logs: logs.filter((l) => isAddressEqual(l.address, predictRoles(chainId, safe))) });

/** Checks from its events that a transaction installed exactly this policy, removed exactly these roles, and changed nothing else. */
export function policyMatchesLogs(logs: Log[], p: { chainId: number; safe: Address; agent: Address; version: number; policy: CompiledPolicy; removes: RoleRef[] }): boolean {
  const installed = policyRoles(p);
  const budgets = budgetKeys(p.policy);
  const text = (...parts: unknown[]) => parts.join("|").toLowerCase();
  const expected = [
    ...p.removes.flatMap((r) => heldRoles(p.safe, r)).map((h) => text("assign", h.member, h.key, false)),
    ...installed.flatMap(({ key, member, functions }) => [
      text("assign", member, key, true),
      ...[...new Set(functions.map((f) => f.target))].map((t) => text("target", key, t)),
      ...functions.map((f) => text("function", key, f.target, f.selector, encodeConditions(f.conditions), 0)),
    ]),
  ];
  const actual: string[] = [];
  for (const e of permissionEvents(p.chainId, p.safe, logs)) {
    switch (e.eventName) {
      case "AssignRoles": e.args.roleKeys.forEach((k, i) => actual.push(text("assign", e.args.module, k, e.args.memberOf[i]))); break;
      case "ScopeTarget": actual.push(text("target", e.args.roleKey, e.args.targetAddress)); break;
      case "ScopeFunction": actual.push(text("function", e.args.roleKey, e.args.targetAddress, e.args.selector, encodeConditions(e.args.conditions), e.args.options)); break;
      case "SetAllowance": {
        const b = budgets.find((x) => x.key === e.args.allowanceKey);
        if (!b || e.args.maxRefill !== b.limit || e.args.refill !== b.limit || e.args.balance > b.limit || e.args.period !== BigInt(PERIODS[b.window])) return false;
        break;
      }
      default: return false;
    }
  }
  return expected.sort().join("\n") === actual.sort().join("\n");
}

/** The stored allowances for every budget a wallet can have, whether or not a policy uses it now. */
export async function readAllowances(client: PublicClient, chainId: number, safe: Address, at: At = {}): Promise<Allowances> {
  const roles = predictRoles(chainId, safe);
  if (!(await client.getCode({ address: roles, ...at }))) return {};
  const keys = (Object.keys(getNetwork(chainId).tokens) as TokenSymbol[]).flatMap((t) => ([...windowNames, "alone"] as const).map((w) => budgetKey(t, w)));
  const rows = await Promise.all(keys.map((key) => client.readContract({ address: roles, abi: rolesAbi, functionName: "allowances", args: [key], ...at })));
  return Object.fromEntries(rows.map(([refill, maxRefill, period, balance, timestamp], i) => [keys[i], { refill, maxRefill, period: Number(period), balance, timestamp: Number(timestamp) }]));
}

/** Whether every limit in the policy is the one the chain now enforces. */
export const limitsMatch = (policy: CompiledPolicy, allowances: Allowances) => budgetKeys(policy).every((b) => {
  const a = allowances[b.key];
  return a !== undefined && a.maxRefill === b.limit && a.refill === b.limit && a.period === PERIODS[b.window];
});

export const readTokenBalance = (client: PublicClient, chainId: number, token: TokenSymbol, account: Address, at: At = {}): Promise<bigint> =>
  client.readContract({ address: getNetwork(chainId).tokens[token].address, abi: erc20Abi, functionName: "balanceOf", args: [account], ...at });
export const readUsdcBalance = (client: PublicClient, chainId: number, account: Address, at: At = {}): Promise<bigint> =>
  readTokenBalance(client, chainId, "USDC", account, at);

