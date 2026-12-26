import {
  type Address, type Hex, concat, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256,
  numberToHex, pad, recoverTypedDataAddress, stringToHex, toFunctionSelector, toHex,
} from "viem";
import { erc20Abi, rolesAbi, safeAbi } from "./abi";
import { type Call, type SafeTx, buildSafeTx, encodeMultiSend, encodeRolesDeployment, normalizeSignature, predictRoles } from "./account";
import { getNetwork } from "./chain";

/*
 * Phase 1 delegation: "link only".
 *
 * The agent's role permits exactly one call, a transfer of 0 USDC to the wallet's owner, until an expiry time.
 * It proves the delegation works on-chain and can move no money. Phase 2 replaces it with a policy role.
 */

const TRANSFER = toFunctionSelector("transfer(address,uint256)");
const Op = { And: 1, Matches: 5, EqualTo: 16, Custom: 22 } as const;
const Param = { None: 0, Static: 1, Calldata: 5 } as const;

export type Condition = { parent: number; paramType: number; operator: number; compValue: Hex };

/** A new number for every link, because the key is part of what the agent signs. */
export const linkRoleKey = (number: number): Hex => stringToHex(`link-${number}`, { size: 32 });

export function linkConditions(chainId: number, owner: Address, expiresAt: number): Condition[] {
  const expiry = getNetwork(chainId).contracts.expiryCondition.address;
  return [
    { parent: 0, paramType: Param.Calldata, operator: Op.Matches, compValue: "0x" },
    { parent: 0, paramType: Param.None, operator: Op.And, compValue: "0x" },                        // recipient
    { parent: 0, paramType: Param.Static, operator: Op.EqualTo, compValue: numberToHex(0, { size: 32 }) }, // amount is zero
    { parent: 1, paramType: Param.Static, operator: Op.EqualTo, compValue: pad(owner) },
    { parent: 1, paramType: Param.Static, operator: Op.Custom, compValue: concat([expiry, numberToHex(expiresAt, { size: 12 })]) },
  ];
}

export type LinkParams = {
  chainId: number; safe: Address; owner: Address; agent: Address; roleNumber: number;
  /** Unix seconds */
  expiresAt: number;
  /** An earlier link to remove in the same transaction */
  replaces?: { agent: Address; roleNumber: number };
  rolesDeployed: boolean; moduleEnabled: boolean;
};

const assign = (roles: Address, agent: Address, roleNumber: number, member: boolean): Call => ({
  to: roles,
  data: encodeFunctionData({ abi: rolesAbi, functionName: "assignRoles", args: [agent, [linkRoleKey(roleNumber)], [member]] }),
});

/** One owner signature that installs Roles if needed and gives the agent its narrow role. */
export function encodeLinkAgent(p: LinkParams, nonce: bigint): SafeTx {
  const { contracts } = getNetwork(p.chainId);
  const roles = predictRoles(p.chainId, p.safe);
  const roleKey = linkRoleKey(p.roleNumber);
  const usdc = contracts.usdc.address;
  const calls: Call[] = [];
  if (!p.rolesDeployed) calls.push(encodeRolesDeployment(p.chainId, p.safe));
  if (!p.moduleEnabled) calls.push({ to: p.safe, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [roles] }) });
  if (p.replaces) calls.push(assign(roles, p.replaces.agent, p.replaces.roleNumber, false));
  calls.push(
    { to: roles, data: encodeFunctionData({ abi: rolesAbi, functionName: "scopeTarget", args: [roleKey, usdc] }) },
    { to: roles, data: encodeFunctionData({ abi: rolesAbi, functionName: "scopeFunction", args: [roleKey, usdc, TRANSFER, linkConditions(p.chainId, p.owner, p.expiresAt), 0] }) },
    assign(roles, p.agent, p.roleNumber, true),
  );
  return buildSafeTx({ to: contracts.multiSendCallOnly.address, data: encodeMultiSend(calls) }, nonce, 1);
}

export function encodeRevokeAgent(p: { chainId: number; safe: Address; agent: Address; roleNumber: number }, nonce: bigint): SafeTx {
  return buildSafeTx(assign(predictRoles(p.chainId, p.safe), p.agent, p.roleNumber, false), nonce);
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
