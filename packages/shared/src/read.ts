import { type Address, type PublicClient, getAddress, isAddressEqual, keccak256, pad, parseEventLogs, toFunctionSelector, type Log } from "viem";
import { erc20Abi, rolesAbi, safeAbi } from "./abi";
import { predictRoles } from "./account";
import { type Contracts, getNetwork } from "./chain";
import { type LinkParams, encodeConditions, encodeRoleCall, linkConditions, linkRoleKey } from "./delegation";
import { type RevertReason, decodeRevert, revertData } from "./decode";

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
export async function probeDelegation(client: PublicClient, p: { chainId: number; safe: Address; owner: Address; agent: Address; roleNumber: number }, at: At = {}): Promise<DelegationProbe> {
  const roles = predictRoles(p.chainId, p.safe);
  // A call to an address without code succeeds and does nothing, so check first.
  if (!(await client.getCode({ address: roles, ...at }))) return { authorized: false, reason: "roles_not_deployed" };
  try {
    const { data } = await client.call({ account: p.agent, to: roles, data: encodeRoleCall(p.chainId, p.owner, p.roleNumber), ...at });
    if (data !== pad("0x1")) throw new Error("Unexpected answer from the Roles contract");
    return { authorized: true };
  } catch (error) {
    const data = revertData(error);
    if (data === undefined) throw error;
    return { authorized: false, reason: decodeRevert(data) };
  }
}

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

export const readUsdcBalance = (client: PublicClient, chainId: number, account: Address, at: At = {}): Promise<bigint> =>
  client.readContract({ address: getNetwork(chainId).contracts.usdc.address, abi: erc20Abi, functionName: "balanceOf", args: [account], ...at });

