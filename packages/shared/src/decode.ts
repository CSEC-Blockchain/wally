import { type Address, type Hex, BaseError, decodeErrorResult, decodeFunctionData, hexToNumber, hexToString, isAddressEqual, size, slice } from "viem";
import { multiSendAbi, rolesAbi } from "./abi";
import { type SafeTx, encodeRolesDeployment, predictRoles } from "./account";
import { type LinkParams, encodeLinkAgent, encodeRevokeAgent } from "./delegation";

export class UnsafeTransactionError extends Error {
  constructor(reason: string) {
    super(`Refusing to describe this transaction: ${reason}`);
    this.name = "UnsafeTransactionError";
  }
}

export type SafeTxDescription =
  | { kind: "link"; agent: Address; roleNumber: number; expiresAt: number; replaces: LinkParams["replaces"] | null; installsRoles: boolean; steps: string[] }
  | { kind: "revoke"; agent: Address; roleNumber: number; steps: string[] };

function splitMultiSend(data: Hex) {
  const { args: [packed] } = decodeFunctionData({ abi: multiSendAbi, data });
  const calls: { to: Address; data: Hex }[] = [];
  for (let i = 0; i < size(packed);) {
    const length = Number(BigInt(slice(packed, i + 53, i + 85)));
    calls.push({ to: slice(packed, i + 1, i + 21), data: length ? slice(packed, i + 85, i + 85 + length) : "0x" });
    i += 85 + length;
  }
  return calls;
}

function roleNumberFrom(key: Hex) {
  const match = /^link-([1-9]\d{0,8})$/.exec(hexToString(key, { size: 32 }));
  if (!match) throw new UnsafeTransactionError("unknown role");
  return Number(match[1]);
}

/**
 * Explains a Safe transaction before the owner signs it, from its bytes alone.
 *
 * It reads out the few values that may vary, rebuilds the transaction from them, and requires an exact match.
 * Anything Wally does not produce, such as an owner change or a second module, therefore throws.
 */
export function describeSafeTx(tx: SafeTx, wallet: { chainId: number; safe: Address; owner: Address }): SafeTxDescription {
  try {
    const roles = predictRoles(wallet.chainId, wallet.safe);
    const same = (a: SafeTx) => (Object.keys(a) as (keyof SafeTx)[]).every((k) => String(a[k]).toLowerCase() === String(tx[k]).toLowerCase())
      && Object.keys(tx).length === Object.keys(a).length;

    if (tx.operation === 0) {
      const call = decodeFunctionData({ abi: rolesAbi, data: tx.data });
      if (call.functionName !== "assignRoles") throw new UnsafeTransactionError("unknown call");
      const [agent, [key], ] = call.args;
      const roleNumber = roleNumberFrom(key!);
      if (!same(encodeRevokeAgent({ ...wallet, agent, roleNumber }, tx.nonce))) throw new UnsafeTransactionError("not a plain revocation");
      return { kind: "revoke", agent, roleNumber, steps: [`Remove all access that ${agent} has to this wallet`] };
    }

    const calls = splitMultiSend(tx.data);
    const setup = encodeRolesDeployment(wallet.chainId, wallet.safe);
    const rolesDeployed = !calls.some((c) => isAddressEqual(c.to, setup.to));
    const moduleEnabled = !calls.some((c) => isAddressEqual(c.to, wallet.safe));
    const onRoles = calls.filter((c) => isAddressEqual(c.to, roles)).map((c) => decodeFunctionData({ abi: rolesAbi, data: c.data }));

    const assigned = onRoles.flatMap((c) => (c.functionName === "assignRoles" ? [{ agent: c.args[0], roleNumber: roleNumberFrom(c.args[1][0]!), member: c.args[2][0] }] : []));
    const added = assigned.find((a) => a.member);
    const removed = assigned.find((a) => !a.member);
    const scope = onRoles.find((c) => c.functionName === "scopeFunction");
    if (!added || !scope || scope.functionName !== "scopeFunction") throw new UnsafeTransactionError("incomplete setup");
    const expiry = scope.args[3].at(-1)!.compValue;
    const expiresAt = hexToNumber(slice(expiry, 20, 32));
    const replaces = removed ? { agent: removed.agent, roleNumber: removed.roleNumber } : undefined;

    if (!same(encodeLinkAgent({ ...wallet, agent: added.agent, roleNumber: added.roleNumber, expiresAt, replaces, rolesDeployed, moduleEnabled }, tx.nonce))) {
      throw new UnsafeTransactionError("it does more than link an agent");
    }
    return {
      kind: "link", agent: added.agent, roleNumber: added.roleNumber, expiresAt, replaces: replaces ?? null, installsRoles: !moduleEnabled,
      steps: [
        ...(rolesDeployed ? [] : ["Create this wallet's permission contract (Zodiac Roles 2.1.1), controlled only by this wallet"]),
        ...(moduleEnabled ? [] : ["Let that permission contract act on this wallet, within the roles you set"]),
        ...(replaces ? [`Remove all access that ${replaces.agent} has to this wallet`] : []),
        `Let ${added.agent} make one kind of call: a transfer of 0 USDC to you, ${wallet.owner}`,
        `End that access automatically at ${new Date(expiresAt * 1000).toISOString()}`,
      ],
    };
  } catch (error) {
    if (error instanceof UnsafeTransactionError) throw error;
    throw new UnsafeTransactionError("it could not be decoded");
  }
}

export type RevertReason =
  | "expired" | "not_permitted" | "no_membership" | "signer_not_authorized" | "already_used" | "module_disabled" | "unknown_revert";

/** Turns revert data from Roles or the Safe into a reason. */
export function decodeRevert(data: Hex | undefined): RevertReason {
  if (!data || data === "0x") return "unknown_revert";
  try {
    const e = decodeErrorResult({ abi: rolesAbi, data });
    switch (e.errorName) {
      case "ConditionViolation": return e.args[0] === 16 ? "expired" : "not_permitted"; // 16: the custom condition
      case "NoMembership": return "no_membership";
      case "NotAuthorized": return "signer_not_authorized";
      case "HashAlreadyConsumed": return "already_used";
      case "Error": return e.args[0] === "GS104" ? "module_disabled" : "unknown_revert"; // Safe: caller is not an enabled module
      default: return "unknown_revert";
    }
  } catch {
    return "unknown_revert";
  }
}

/** Revert data when the chain itself rejected a call. Undefined when the call never got an answer. */
export function revertData(error: unknown): Hex | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const found = error.walk((e) => {
    const data = (e as { data?: unknown }).data;
    return typeof data === "string" && data.startsWith("0x");
  }) as { data?: Hex } | null;
  if (found?.data) return found.data;
  return error.walk((e) => (e as Error).name === "ExecutionRevertedError") ? "0x" : undefined;
}
