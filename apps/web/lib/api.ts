import type { Address, Hex } from "viem";

export type Delegation = {
  id: string; walletId: string; agentId: string; agentName: string; agentAddress: Address; roleNumber: number;
  status: "awaiting_signature" | "submitted" | "active" | "revoked" | "failed" | "cancelled";
  failureCode: string | null; expiresAt: string; activatedAt: string | null; endedAt: string | null;
};
export type OwnerAction = {
  id: string; walletId: string; delegationId: string; kind: "link_agent" | "revoke_agent";
  status: "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "cancelled";
  failureCode: string | null; txHash: Hex | null;
};
export type DelegationState = {
  current: (Delegation & { onChain: { authorized: boolean; reason?: string; asOf: string } }) | null;
  pending: Delegation | null; ownerActions: OwnerAction[]; history: Delegation[];
};
export type Wallet = {
  id: string; name: string; chainId: number; network: string; ownerAddress: Address; address: Address; rolesAddress: Address;
  status: "undeployed" | "deploying" | "deployed" | "deploy_failed"; failureCode: string | null; deployTxHash: Hex | null;
  onChainProblem: string | null; createdAt: string;
};
export type Agent = { id: string; slug: string; name: string; signerAddress: Address; status: "active" | "disabled"; walletId: string | null };
export type User = { id: string; address: Address };
export type Prepared = { safeTx: Record<string, string | number>; safeTxHash: Hex };
export type WalletEvent = { id: string; type: string; createdAt: string };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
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
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? "unknown", json?.error?.message ?? "Wally could not be reached. Try again shortly.");
  return json;
}
