import { type Address, type Hex, BaseError, decodeErrorResult, decodeFunctionData, getAddress, hexToNumber, isAddressEqual, size, slice } from "viem";
import { multiSendAbi, rolesAbi } from "./abi";
import { type SafeTx, encodeRolesDeployment, predictRoles } from "./account";
import { type TokenSymbol, getNetwork } from "./chain";
import { type RoleKind, type RoleRef, Op, TRANSFER, encodeLinkAgent, encodeRevokeAgent, parseRoleKey } from "./delegation";
import { type Allowances, type CompiledPolicy, type Window, budgetKey, encodeInstallPolicy, planBudgets, windowNames } from "./policy";

export class UnsafeTransactionError extends Error {
  constructor(reason: string) {
    super(`Refusing to describe this transaction: ${reason}`);
    this.name = "UnsafeTransactionError";
  }
}

export type SafeTxDescription =
  | { kind: "link"; agent: Address; roleNumber: number; expiresAt: number; replaces: RoleRef | null; installsRoles: boolean; steps: string[] }
  | { kind: "revoke"; role: RoleKind; agent: Address; roleNumber: number; steps: string[] }
  | { kind: "policy"; agent: Address; version: number; policy: CompiledPolicy; budgets: ReturnType<typeof planBudgets>; removes: RoleRef[]; installsRoles: boolean; steps: string[] };

/** `allowances` must come from the reader's own view of the chain. A policy cannot be checked without it. */
export type WalletContext = { chainId: number; safe: Address; owner: Address; allowances?: Allowances };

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

function roleFrom(key: Hex | undefined) {
  const role = key && parseRoleKey(key);
  if (!role) throw new UnsafeTransactionError("unknown role");
  return role;
}

type RolesCall = ReturnType<typeof decodeFunctionData<typeof rolesAbi>>;

/** Reads the variable parts of a policy back out of the calls that install it. The caller rebuilds and compares. */
function readPolicy(chainId: number, calls: RolesCall[], allowances: Allowances): CompiledPolicy {
  const { tokens } = getNetwork(chainId);
  const newLimits = new Map(calls.flatMap((c) => (c.functionName === "setAllowance" ? [[c.args[0], c.args[2]] as const] : [])));
  const policy: CompiledPolicy = { tokens: [], recipients: [], contracts: [], expiresAt: 0 };
  for (const c of calls) {
    if (c.functionName !== "scopeFunction") continue;
    const [, target, selector, conditions] = c.args;
    const only = (operator: number) => conditions.filter((n) => n.operator === operator).map((n) => n.compValue);
    policy.expiresAt = hexToNumber(slice(only(Op.Custom)[0]!, 20, 32));
    const token = (Object.keys(tokens) as TokenSymbol[]).find((t) => isAddressEqual(tokens[t].address, target));
    if (token && selector === TRANSFER) {
      const keys = only(Op.WithinAllowance);
      const limit = (window: Window) => {
        const key = budgetKey(token, window);
        if (!keys.includes(key)) return null;
        const value = newLimits.get(key) ?? allowances[key]?.maxRefill;
        if (value === undefined) throw new UnsafeTransactionError(`it relies on a ${window} limit that does not exist`);
        return value;
      };
      policy.tokens.push({ token, perPayment: BigInt(only(Op.LessThan)[0]!) - 1n, limits: { daily: limit("daily"), weekly: limit("weekly"), monthly: limit("monthly") } });
      policy.recipients = only(Op.EqualTo).map((v) => getAddress(slice(v, 12, 32)));
    } else {
      const last = policy.contracts.at(-1);
      if (last && isAddressEqual(last.address, target)) last.selectors.push(selector);
      else policy.contracts.push({ address: target, selectors: [selector] });
    }
  }
  return policy;
}

/**
 * Explains a Safe transaction before the owner signs it, from its bytes alone.
 *
 * It reads out the few values that may vary, rebuilds the transaction from them, and requires an exact match.
 * Anything Wally does not produce, such as an owner change or a second module, therefore throws.
 */
export function describeSafeTx(tx: SafeTx, wallet: WalletContext): SafeTxDescription {
  try {
    const roles = predictRoles(wallet.chainId, wallet.safe);
    const same = (a: SafeTx) => (Object.keys(a) as (keyof SafeTx)[]).every((k) => String(a[k]).toLowerCase() === String(tx[k]).toLowerCase())
      && Object.keys(tx).length === Object.keys(a).length;

    if (tx.operation === 0) {
      const call = decodeFunctionData({ abi: rolesAbi, data: tx.data });
      if (call.functionName !== "assignRoles") throw new UnsafeTransactionError("unknown call");
      const [agent, [key]] = call.args;
      const { kind, roleNumber } = roleFrom(key);
      if (!same(encodeRevokeAgent({ ...wallet, agent, roleNumber, kind }, tx.nonce))) throw new UnsafeTransactionError("not a plain revocation");
      return { kind: "revoke", role: kind, agent, roleNumber, steps: [`Remove all access that ${agent} has to this wallet`] };
    }

    const calls = splitMultiSend(tx.data);
    const setup = encodeRolesDeployment(wallet.chainId, wallet.safe);
    const rolesDeployed = !calls.some((c) => isAddressEqual(c.to, setup.to));
    const moduleEnabled = !calls.some((c) => isAddressEqual(c.to, wallet.safe));
    const onRoles = calls.filter((c) => isAddressEqual(c.to, roles)).map((c) => decodeFunctionData({ abi: rolesAbi, data: c.data }));

    const assigned = onRoles.flatMap((c) => (c.functionName === "assignRoles" ? [{ agent: c.args[0], ...roleFrom(c.args[1][0]), member: c.args[2][0] }] : []));
    const added = assigned.find((a) => a.member);
    const removes = assigned.filter((a) => !a.member).map(({ kind, agent, roleNumber }) => ({ kind, agent, roleNumber }));
    const scope = onRoles.find((c) => c.functionName === "scopeFunction");
    if (!added || !scope) throw new UnsafeTransactionError("incomplete setup");
    const setupSteps = [
      ...(rolesDeployed ? [] : ["Create this wallet's permission contract (Zodiac Roles 2.1.1), controlled only by this wallet"]),
      ...(moduleEnabled ? [] : ["Let that permission contract act on this wallet, within the roles you set"]),
      ...removes.map((r) => (added.kind === "policy" && isAddressEqual(r.agent, added.agent) ? "Replace this agent's earlier rules" : `Remove all access that ${r.agent} has to this wallet`)),
    ];

    if (added.kind === "policy") {
      if (!wallet.allowances) throw new UnsafeTransactionError("this wallet's current budgets were not read");
      const { allowances } = wallet;
      const policy = readPolicy(wallet.chainId, onRoles, allowances);
      const rebuilt = encodeInstallPolicy({ ...wallet, agent: added.agent, version: added.roleNumber, policy, allowances, removes, rolesDeployed, moduleEnabled }, tx.nonce);
      if (!same(rebuilt)) throw new UnsafeTransactionError("it does not match this wallet's budgets, or it does more than set a policy");
      return {
        kind: "policy", agent: added.agent, version: added.roleNumber, policy, budgets: planBudgets(policy, allowances), removes, installsRoles: !moduleEnabled,
        steps: [...setupSteps, `Let ${added.agent} spend within the rules shown here, and nothing else`, `End that access automatically at ${new Date(policy.expiresAt * 1000).toUTCString()}`],
      };
    }

    const expiresAt = hexToNumber(slice(scope.args[3].at(-1)!.compValue, 20, 32));
    const replaces = removes[0];
    if (!same(encodeLinkAgent({ ...wallet, agent: added.agent, roleNumber: added.roleNumber, expiresAt, replaces, rolesDeployed, moduleEnabled }, tx.nonce))) {
      throw new UnsafeTransactionError("it does more than link an agent");
    }
    return {
      kind: "link", agent: added.agent, roleNumber: added.roleNumber, expiresAt, replaces: replaces ?? null, installsRoles: !moduleEnabled,
      steps: [
        ...setupSteps,
        `Let ${added.agent} make one kind of call: a transfer of 0 USDC to you, ${wallet.owner}`,
        `End that access automatically at ${new Date(expiresAt * 1000).toUTCString()}`,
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

/** Why the Roles contract refused a call, in the evaluator's words where both know the reason. */
export type RevertExplanation =
  | "policy_expired" | "target_not_approved" | "method_not_approved" | "recipient_not_approved" | "over_payment_limit" | `over_${Window}_limit`
  | "unsupported_transaction" | "no_access" | "already_used" | "transfer_failed" | "unknown_revert";

export function explainRevert(data: Hex | undefined): RevertExplanation {
  if (!data || data === "0x") return "unknown_revert";
  let e;
  try { e = decodeErrorResult({ abi: rolesAbi, data }); } catch { return "unknown_revert"; }
  switch (e.errorName) {
    case "NoMembership": case "NotAuthorized": return "no_access";
    case "HashAlreadyConsumed": return "already_used";
    case "ModuleTransactionFailed": return "transfer_failed";
    case "Error": return e.args[0] === "GS104" ? "no_access" : "unknown_revert";
    case "ConditionViolation": break;
    default: return "unknown_revert";
  }
  const [status, info] = e.args;
  switch (status) { // `Status` in Roles v2's PermissionChecker
    case 1: case 4: return "unsupported_transaction"; // a delegatecall, or ETH
    case 2: return "target_not_approved";
    case 3: return "method_not_approved";
    case 5: return "recipient_not_approved";
    case 9: return "over_payment_limit";
    case 16: return "policy_expired";
    case 17: { // `info` is the allowance that ran out
      const window = windowNames.find((w) => (["USDC", "EURC"] as const).some((t) => budgetKey(t, w) === info));
      return window ? `over_${window}_limit` : "unknown_revert";
    }
    default: return "unknown_revert";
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
