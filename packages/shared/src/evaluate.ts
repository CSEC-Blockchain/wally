import { type Address, formatUnits, isAddress, isAddressEqual, isHex, parseUnits, size, slice } from "viem";
import { type TokenSymbol, getNetwork } from "./chain";
import { type Budget, type PolicyRules, type Window, compilePolicy, hasApprovals, windowNames } from "./policy";

/*
 * Explains whether a request fits a policy, before anyone signs it.
 *
 * This is not what protects the money. The Roles contract makes the real decision with the same rules, and
 * test/policy.fork.test.ts runs one table of cases through both and fails if they ever disagree.
 */

export type TransactionRequest = {
  type: string; token?: string; to?: string; amount?: string; data?: string;
  /** The agent wants the owner to decide, even if it could do this alone. */
  requireApproval?: boolean;
};

/**
 * `ok`: the chain accepts this agent's role now. `none`: it does not. `ending`: the owner asked to remove it.
 * `changed`: the rules on-chain were changed outside Wally, so what we would explain may be wrong.
 */
export type Access = "ok" | "none" | "ending" | "changed";

export type EvaluationFacts = {
  chainId: number; policy: PolicyRules | null;
  /** Unix seconds. Callers can add a margin so that a payment does not expire on its way to the chain. */
  now: number;
  agentActive: boolean; walletReady: boolean; access: Access;
  /** What is left in each window, in token units, after subtracting payments still on their way. */
  budgets: Partial<Record<TokenSymbol, Partial<Record<Budget, bigint>>>>;
  balances: Partial<Record<TokenSymbol, bigint>>;
};

/** `REQUIRES_APPROVAL`: the policy permits it, but only with the owner's signature. */
export type Outcome = "ALLOWED" | "REQUIRES_APPROVAL" | "REJECTED" | "POLICY_EXPIRED" | "INSUFFICIENT_PERMISSION";
export type ReasonCode =
  | "agent_disabled" | "wallet_not_ready" | "no_policy" | "no_access" | "access_ending" | "rules_changed" | "policy_expired" | "unsupported_transaction"
  | "token_not_approved" | "contract_not_approved" | "method_not_approved" | "recipient_not_approved" | "invalid_amount" | "over_payment_limit"
  | `over_${Window}_limit` | "insufficient_balance" | "approvals_not_enabled"
  | "over_alone_payment" | "over_alone_limit" | "contract_needs_approval" | "approval_requested";
export type Reason = { code: ReasonCode; message: string };
export type Decision = { outcome: Outcome; reasons: Reason[] };

/** Reasons to ask the owner. They only count when nothing refuses the request outright. */
const ASK: ReasonCode[] = ["over_alone_payment", "over_alone_limit", "contract_needs_approval", "approval_requested"];
const PERMISSION: ReasonCode[] = ["agent_disabled", "wallet_not_ready", "no_policy", "no_access", "access_ending", "rules_changed"];

function known<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Cannot evaluate without ${what}`);
  return value;
}

/** The registered token a request names, by symbol or by address in any letter case. */
export function findToken(chainId: number, name: string | undefined): TokenSymbol | null {
  const entries = Object.entries(getNetwork(chainId).tokens) as [TokenSymbol, { address: Address }][];
  return entries.find(([symbol, t]) => symbol === name || (name && isAddress(name, { strict: false }) && isAddressEqual(name, t.address)))?.[0] ?? null;
}

/** The exact amount in token units, or null if the text is not a positive amount this token can represent. */
export function parseAmount(chainId: number, token: TokenSymbol, text: string | undefined): bigint | null {
  const { decimals } = getNetwork(chainId).tokens[token];
  if (!text || !/^\d{1,45}(\.\d+)?$/.test(text) || (text.split(".")[1]?.length ?? 0) > decimals) return null;
  const units = parseUnits(text, decimals);
  return units > 0n && units < 2n ** 128n ? units : null;
}

/** Runs every check, so the answer lists every reason and not just the first. */
export function evaluate(f: EvaluationFacts, request: TransactionRequest): Decision {
  const found: Reason[] = [];
  const no = (code: ReasonCode, message: string) => { found.push({ code, message }); };

  if (!f.agentActive) no("agent_disabled", "This agent is disabled.");
  if (!f.walletReady) no("wallet_not_ready", "This wallet is not deployed, or is not in the state Wally expects.");
  if (f.policy) {
    if (f.access === "none") no("no_access", "The wallet does not accept this agent.");
    if (f.access === "ending") no("access_ending", "The owner is removing this agent's access.");
    if (f.access === "changed") no("rules_changed", "This wallet's rules were changed outside Wally. The owner needs to publish a new policy.");
    checkRules(f, f.policy, request, no);
  } else if (f.walletReady) no("no_policy", "This agent has no spending policy in force.");

  const refusals = found.filter((r) => !ASK.includes(r.code));
  const reasons = refusals.length ? refusals : found;
  const has = (codes: ReasonCode[]) => reasons.some((r) => codes.includes(r.code));
  const outcome = has(PERMISSION) ? "INSUFFICIENT_PERMISSION" : has(["policy_expired"]) ? "POLICY_EXPIRED" : refusals.length ? "REJECTED" : reasons.length ? "REQUIRES_APPROVAL" : "ALLOWED";
  return { outcome, reasons };
}

function checkRules(f: EvaluationFacts, rules: PolicyRules, request: TransactionRequest, no: (code: ReasonCode, message: string) => void) {
  const policy = compilePolicy(f.chainId, rules);
  if (f.now >= policy.expiresAt) no("policy_expired", `The policy ended at ${new Date(policy.expiresAt * 1000).toUTCString()}.`);
  const to = request.to && isAddress(request.to, { strict: false }) ? request.to : null;
  if (request.requireApproval && !hasApprovals(policy)) no("approvals_not_enabled", "This policy has no approvals. The owner can add them in a new version.");
  else if (request.requireApproval) no("approval_requested", "The agent asked for the owner's approval.");

  if (request.type === "call") {
    const contract = to && policy.contracts.find((c) => isAddressEqual(c.address, to));
    if (!contract) return no("contract_not_approved", "The policy does not approve that contract.");
    const selector = isHex(request.data) && size(request.data) >= 4 ? slice(request.data, 0, 4).toLowerCase() : null;
    if (!contract.selectors.some((s) => s === selector)) no("method_not_approved", "The policy approves that contract, but not that method.");
    else if (contract.needsApproval) no("contract_needs_approval", "Calls to that contract need the owner's approval.");
    else if (request.requireApproval && hasApprovals(policy)) no("approvals_not_enabled", "The policy lets the agent call that contract by itself, so there is nothing to approve.");
    return;
  }
  if (request.type !== "transfer") {
    return no("unsupported_transaction", "Agents can only make a \"transfer\" of an approved token or a \"call\" to an approved contract method.");
  }

  const token = findToken(f.chainId, request.token);
  const limits = policy.tokens.find((t) => t.token === token);
  if (!token || !limits) no("token_not_approved", "The policy does not approve that token.");
  if (!to || !policy.recipients.some((r) => isAddressEqual(r, to))) no("recipient_not_approved", "The policy does not approve that recipient.");
  if (!token || !limits) return;

  const amount = parseAmount(f.chainId, token, request.amount);
  const { decimals } = getNetwork(f.chainId).tokens[token];
  if (amount === null) return no("invalid_amount", `The amount must be more than zero, with at most ${decimals} decimals.`);
  const show = (units: bigint) => `${formatUnits(units, decimals)} ${token}`;
  if (amount > limits.perPayment) no("over_payment_limit", `${show(amount)} is over the limit of ${show(limits.perPayment)} per payment.`);
  for (const window of windowNames) {
    const limit = limits.limits[window];
    if (limit === null) continue;
    const left = known(f.budgets[token]?.[window], `the ${window} budget`);
    if (amount > left) no(`over_${window}_limit`, `Only ${show(left > 0n ? left : 0n)} is left of the ${window} limit of ${show(limit)}.`);
  }
  if (limits.alone) {
    const left = limits.alone.daily === 0n ? 0n : known(f.budgets[token]?.alone, "the budget without approval");
    if (amount > limits.alone.perPayment) no("over_alone_payment", `${show(amount)} is over the ${show(limits.alone.perPayment)} per payment that the agent may pay without approval.`);
    if (amount > left) no("over_alone_limit", `Only ${show(left > 0n ? left : 0n)} is left of the ${show(limits.alone.daily)} a day that the agent may pay without approval.`);
  }
  if (amount > known(f.balances[token], "the balance")) no("insufficient_balance", `The wallet does not hold ${show(amount)}.`);
}
