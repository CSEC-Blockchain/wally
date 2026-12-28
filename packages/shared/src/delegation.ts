import {
  type Address, type Hex, concat, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256,
  hexToString, numberToHex, pad, recoverTypedDataAddress, stringToHex, toFunctionSelector, toHex,
} from "viem";
import { erc20Abi, rolesAbi, safeAbi } from "./abi";
import { type Call, type SafeTx, buildSafeTx, encodeMultiSend, encodeRolesDeployment, normalizeSignature, predictRoles } from "./account";
import { getNetwork } from "./chain";

/*
 * An agent's access to a wallet is one role in the wallet's Zodiac Roles contract. There are two kinds:
 *
 * - "link" permits exactly one call, a transfer of 0 USDC to the wallet's owner, until an expiry time.
 *   It proves the delegation works on-chain and can move no money.
 * - "policy" permits spending within limits (policy.ts).
 *
 * A policy with approvals has a second role that the wallet itself holds, so only the owner's signature can use it (approval.ts).
 */

export const TRANSFER = toFunctionSelector("transfer(address,uint256)");
export const Op = { And: 1, Or: 2, Matches: 5, EqualTo: 16, LessThan: 18, Custom: 22, WithinAllowance: 28 } as const;
export const Param = { None: 0, Static: 1, Calldata: 5 } as const;

export type Condition = { parent: number; paramType: number; operator: number; compValue: Hex };

export type RoleKind = "link" | "policy";
/** One agent's hold on one role. */
export type RoleRef = { kind: RoleKind; agent: Address; roleNumber: number };

const PREFIX = { link: "link-", policy: "agent-v" } as const;
/** A new number every time, because the key is part of what the agent signs: old signatures never fit a new role. */
export const roleKey = (kind: RoleKind, number: number): Hex => stringToHex(`${PREFIX[kind]}${number}`, { size: 32 });
/** The role an approved payment runs under. The Safe holds it, never the agent. */
export const approvalRoleKey = (version: number): Hex => stringToHex(`approved-v${version}`, { size: 32 });
export const linkRoleKey = (number: number): Hex => roleKey("link", number);

export function parseRoleKey(key: Hex): { kind: RoleKind; roleNumber: number } | null {
  const match = /^(link-|agent-v)([1-9]\d{0,8})$/.exec(hexToString(key, { size: 32 }));
  return match ? { kind: match[1] === "link-" ? "link" : "policy", roleNumber: Number(match[2]) } : null;
}

export const expiryCondition = (chainId: number, expiresAt: number, parent: number, paramType: number): Condition =>
  ({ parent, paramType, operator: Op.Custom, compValue: concat([getNetwork(chainId).contracts.expiryCondition.address, numberToHex(expiresAt, { size: 12 })]) });

export function linkConditions(chainId: number, owner: Address, expiresAt: number): Condition[] {
  return [
    { parent: 0, paramType: Param.Calldata, operator: Op.Matches, compValue: "0x" },
    { parent: 0, paramType: Param.None, operator: Op.And, compValue: "0x" },                        // recipient
    { parent: 0, paramType: Param.Static, operator: Op.EqualTo, compValue: numberToHex(0, { size: 32 }) }, // amount is zero
    { parent: 1, paramType: Param.Static, operator: Op.EqualTo, compValue: pad(owner) },
    expiryCondition(chainId, expiresAt, 1, Param.Static),
  ];
}

export type LinkParams = {
  chainId: number; safe: Address; owner: Address; agent: Address; roleNumber: number;
  /** Unix seconds */
  expiresAt: number;
  /** An earlier role to remove in the same transaction */
  replaces?: RoleRef;
  rolesDeployed: boolean; moduleEnabled: boolean;
};

export const encodeAssignment = (roles: Address, member: Address, key: Hex, on: boolean): Call =>
  ({ to: roles, data: encodeFunctionData({ abi: rolesAbi, functionName: "assignRoles", args: [member, [key], [on]] }) });

/**
 * Every role that must go for an agent's access to end. The approval role is always included for a policy, even one
 * without approvals, so that a removal can never leave it behind. Removing a role nobody holds does nothing.
 */
export const heldRoles = (safe: Address, r: RoleRef): { member: Address; key: Hex }[] => [
  { member: r.agent, key: roleKey(r.kind, r.roleNumber) },
  ...(r.kind === "policy" ? [{ member: safe, key: approvalRoleKey(r.roleNumber) }] : []),
];
export const encodeRemoval = (roles: Address, safe: Address, r: RoleRef): Call[] => heldRoles(safe, r).map((h) => encodeAssignment(roles, h.member, h.key, false));

/** One owner signature that installs Roles if needed and gives the agent its narrow role. */
export function encodeLinkAgent(p: LinkParams, nonce: bigint): SafeTx {
  const { contracts } = getNetwork(p.chainId);
  const roles = predictRoles(p.chainId, p.safe);
  const roleKey = linkRoleKey(p.roleNumber);
  const usdc = contracts.usdc.address;
  const calls: Call[] = [];
  if (!p.rolesDeployed) calls.push(encodeRolesDeployment(p.chainId, p.safe));
  if (!p.moduleEnabled) calls.push({ to: p.safe, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [roles] }) });
  if (p.replaces) calls.push(...encodeRemoval(roles, p.safe, p.replaces));
  calls.push(
    { to: roles, data: encodeFunctionData({ abi: rolesAbi, functionName: "scopeTarget", args: [roleKey, usdc] }) },
    { to: roles, data: encodeFunctionData({ abi: rolesAbi, functionName: "scopeFunction", args: [roleKey, usdc, TRANSFER, linkConditions(p.chainId, p.owner, p.expiresAt), 0] }) },
    encodeAssignment(roles, p.agent, roleKey, true),
  );
  return buildSafeTx({ to: contracts.multiSendCallOnly.address, data: encodeMultiSend(calls) }, nonce, 1);
}

/** Works for either kind of role. It depends on nothing else, so it always works. */
export function encodeRevokeAgent(p: { chainId: number; safe: Address; agent: Address; roleNumber: number; kind?: RoleKind }, nonce: bigint): SafeTx {
  const calls = encodeRemoval(predictRoles(p.chainId, p.safe), p.safe, { kind: p.kind ?? "link", agent: p.agent, roleNumber: p.roleNumber });
  if (calls.length === 1) return buildSafeTx(calls[0]!, nonce);
  return buildSafeTx({ to: getNetwork(p.chainId).contracts.multiSendCallOnly.address, data: encodeMultiSend(calls) }, nonce, 1);
}

/** The call an agent is allowed to make. `amount` and `to` exist only so tests and probes can try forbidden values. */
export function encodeRoleCall(chainId: number, owner: Address, roleNumber: number, over: { to?: Address; amount?: bigint } = {}): Hex {
  return encodeFunctionData({
    abi: rolesAbi, functionName: "execTransactionWithRole",
    args: [
      getNetwork(chainId).contracts.usdc.address, 0n,
      encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [over.to ?? owner, over.amount ?? 0n] }),
      0, linkRoleKey(roleNumber), true,
    ],
  });
}

/** One check, one salt: Roles records the hash, so a signed check can run only once. */
export const checkSalt = (checkId: string) => keccak256(toHex(`wally:check:${checkId}`));

export function agentTypedData(chainId: number, roles: Address, data: Hex, salt: Hex) {
  return {
    domain: { chainId, verifyingContract: roles },
    types: { ModuleTx: [{ name: "data", type: "bytes" }, { name: "salt", type: "bytes32" }] },
    primaryType: "ModuleTx",
    message: { data, salt },
  } as const;
}

/** What the agent signs to prove it holds the delegated key. */
export function buildDelegationCheck(p: { chainId: number; safe: Address; owner: Address; roleNumber: number; checkId: string }) {
  const roles = predictRoles(p.chainId, p.safe);
  const data = encodeRoleCall(p.chainId, p.owner, p.roleNumber);
  const salt = checkSalt(p.checkId);
  const typedData = agentTypedData(p.chainId, roles, data, salt);
  return { roles, data, salt, typedData, hash: hashTypedData(typedData) };
}

export async function recoverAgentSigner(typedData: ReturnType<typeof agentTypedData>, signature: Hex) {
  return getAddress(await recoverTypedDataAddress({ ...typedData, signature: normalizeSignature(signature) }));
}

/** Roles reads the salt and signature from the end of the calldata. */
export const attachAgentSignature = (roles: Address, data: Hex, salt: Hex, signature: Hex): Call =>
  ({ to: roles, data: concat([data, salt, normalizeSignature(signature)]) });

/** Encoded conditions, for comparing an event with what we expected to install. */
export const encodeConditions = (conditions: readonly Condition[]) => encodeAbiParameters(
  [{ type: "tuple[]", components: [{ type: "uint8", name: "parent" }, { type: "uint8", name: "paramType" }, { type: "uint8", name: "operator" }, { type: "bytes", name: "compValue" }] }],
  [conditions as Condition[]],
).toLowerCase(); // checksummed addresses keep their capitals inside bytes
