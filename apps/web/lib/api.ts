import type { Budget as Limit, Decision, PolicyProblem, PolicyRules, SafeTx, TokenSymbol } from "@wally/shared";
import type { Address, Hex } from "viem";

export type Delegation = {
  id: string; walletId: string; agentId: string; agentName: string; agentAddress: Address; kind: "link" | "policy"; roleNumber: number;
  status: "awaiting_signature" | "submitted" | "active" | "disabled" | "revoked" | "failed" | "cancelled";
  failureCode: string | null; expiresAt: string; activatedAt: string | null; endedAt: string | null;
};
export type OwnerAction = {
  id: string; walletId: string; delegationId: string; kind: "link_agent" | "revoke_agent" | "install_policy" | "disable_policy";
  status: "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "cancelled";
  failureCode: string | null; txHash: Hex | null;
};
export type DelegationState = {
  current: (Delegation & { onChain: { authorized: boolean; reason?: string; asOf: string } }) | null;
  pending: Delegation | null; ownerActions: OwnerAction[]; history: Delegation[];
};
export type Policy = {
  id: string; version: number; rules: PolicyRules; agentId: string; agentName: string; agentAddress: Address;
  status: "awaiting_signature" | "submitted" | "active" | "disabled" | "superseded" | "revoked" | "failed" | "cancelled";
  failureCode: string | null; changedOutsideWally: boolean; createdAt: string; activatedAt: string | null; endedAt: string | null;
};
export type Budget = { window: Limit; limit: string; spent: string; reserved: string; available: string; resetsAt: string };
export type LivePolicy = Policy & { budgets: { token: TokenSymbol; balance: string; windows: Budget[]; withoutApproval: Budget | null }[] };
export type Transaction = {
  id: string; agentId: string | null; approvalId: string | null; policyVersion: number | null; source: "api" | "direct"; type: string; token: string | null; to: string | null; amount: string | null; data: string | null;
  status: "rejected" | "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "expired" | "awaiting_approval" | "cancelled";
  decision: Decision | null; failureCode: string | null; signatureLive: boolean; txHash: Hex | null; createdAt: string;
};
export type Approval = {
  id: string; walletId: string; transactionId: string; agentId: string; agentName: string; agentAddress: Address; policyVersion: number;
  call: { to: Address; data: Hex; value: string }; decision: Decision; reason: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "EXECUTING" | "EXECUTED" | "FAILED" | "CANCELLED";
  expiresAt: string; createdAt: string; signedUntil: string | null; failureCode: string | null; txHash: Hex | null; signatureLive: boolean;
};
export type Wallet = {
  id: string; name: string; chainId: number; network: string; ownerAddress: Address; address: Address; rolesAddress: Address;
  status: "undeployed" | "deploying" | "deployed" | "deploy_failed"; failureCode: string | null; deployTxHash: Hex | null;
  onChainProblem: string | null; createdAt: string;
};
export type Agent = { id: string; slug: string; name: string; signerAddress: Address; status: "active" | "disabled"; walletId: string | null; createdAt: string };
export type AgentKey = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };
export type User = { id: string; address: Address };
export type Prepared = { safeTx: Record<string, string | number>; safeTxHash: Hex };
const BIGINTS = ["value", "safeTxGas", "baseGas", "gasPrice", "nonce"];
/** JSON has no large integers, so the API sends them as text. */
export const parseSafeTx = (json: Prepared["safeTx"]) => Object.fromEntries(Object.entries(json).map(([k, v]) => [k, BIGINTS.includes(k) ? BigInt(v) : v])) as SafeTx;
export type WalletEvent = { id: string; type: string; createdAt: string };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly fields: PolicyProblem[] = []) { super(message); }
}

export async function api<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/wally${path}`, {
      method, headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "offline", "Wally could not be reached. Check your connection.");
  }
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? "unknown", json?.error?.message ?? "Wally could not be reached. Try again shortly.", json?.error?.details?.fields);
  return json;
}

/** The newest `count` items of a list, read again from the start each time so that every item shown is current. */
export async function listUpTo<T>(path: string, count: number, query: Record<string, string> = {}): Promise<{ data: T[]; more: boolean }> {
  const data: T[] = [];
  let cursor: string | null = null;
  do {
    const search = new URLSearchParams({ ...query, limit: String(Math.min(100, count - data.length)), ...(cursor && { cursor }) });
    const page: { data: T[]; nextCursor: string | null } = await api("GET", `${path}?${search}`);
    data.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor && data.length < count);
  return { data, more: cursor !== null };
}

export type WebhookEvent = "transaction.updated" | "approval.created" | "approval.decided" | "wallet.updated" | "policy.activated" | "wallet.alert" | "service.alert";
export type Webhook = { id: string; url: string; events: WebhookEvent[]; createdAt: string };
export type Delivery = {
  id: string; eventId: string; type: string; status: "pending" | "delivered" | "failed" | "cancelled"; attempts: number; nextAttemptAt: string | null;
  responseCode: number | null; error: string | null; deliveredAt: string | null; createdAt: string;
};
export type Alert = { id: string; code: string; walletId: string; walletName: string; txHash: Hex | null; createdAt: string };
export type ServiceStatus = {
  worker: { running: boolean; seenAt: string | null }; chain: { blocksBehind: number | null; readAt: string | null }; gas: { balance: string | null; low: boolean };
  stuckPayments: number; webhooks: { on: boolean; waiting: number; failed: number };
};
