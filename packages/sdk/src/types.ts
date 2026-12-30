import type { Budget, ChainId, Decision, PolicyRules, TokenSymbol } from "@wally/shared";
import type { Address, Hex, LocalAccount } from "viem";

/**
 * Any viem local account satisfies this interface, so keys can live in memory,
 * environment variables, or an external KMS/hardware signer.
 */
export type AgentSigner = Pick<LocalAccount, "address" | "signTypedData">;

/** Options for constructing a `Wally` client. */
export interface WallyOptions {
  /** Agent API key (`wly_agt_…`). */
  apiKey: string;
  /**
   * Base URL of the Wally API, including the `/v1` prefix (or `/api/wally` when calling via the dashboard proxy).
   * Example: `http://localhost:4000/v1` or `http://localhost:3000/api/wally`.
   */
  baseUrl: string;
  /**
   * Agent signer account. Required only for methods that sign (`transactions.request`, `delegations.verifyAccess`, etc.).
   * Never sent to Wally.
   */
  signer?: AgentSigner;
  /**
   * Pinned Safe wallet addresses keyed by wallet ID (`wal_…`).
   * Used to derive and verify the expected Zodiac Roles contract address locally before signing.
   * When omitted for a wallet, the SDK reads `GET /wallets/:id` once and pins that address for the client's lifetime.
   */
  walletAddresses?: Record<string, Address>;
  /** Expected chain ID (defaults to `84532`, Base Sepolia). */
  chainId?: ChainId;
  /** Custom `fetch` implementation for testing or non-standard runtimes. */
  fetch?: typeof globalThis.fetch;
  /** Per-request HTTP timeout in milliseconds (default: `30_000`). */
  timeoutMs?: number;
  /** Maximum retries on network failure, `429`, or `5xx` (default: `3`). */
  maxRetries?: number;
}

export type Page<T> = {
  data: T[];
  nextCursor: string | null;
};

export type WalletStatus = "undeployed" | "deploying" | "deployed" | "deploy_failed";

export interface Wallet {
  id: string;
  name: string;
  chainId: number;
  network: string;
  ownerAddress: Address;
  address: Address;
  rolesAddress: Address;
  status: WalletStatus;
  failureCode: string | null;
  deployTxHash: Hex | null;
  onChainProblem: string | null;
  onChainCheckedAt: string | null;
  delegation: {
    id: string;
    agentId: string;
    kind: "link" | "policy";
    status: string;
    expiresAt: string;
  } | null;
  createdAt: string;
}

export interface WalletBalance {
  usdc: string;
  blockNumber: string;
  asOf: string;
}

export type DelegationStatus =
  | "awaiting_signature"
  | "submitted"
  | "active"
  | "disabled"
  | "revoked"
  | "failed"
  | "cancelled";

export interface Delegation {
  id: string;
  walletId: string;
  agentId: string;
  agentName: string;
  agentAddress: Address;
  kind: "link" | "policy";
  roleNumber: number;
  status: DelegationStatus;
  failureCode: string | null;
  expiresAt: string;
  activatedAt: string | null;
  endedAt: string | null;
}

export interface DelegationState {
  current: (Delegation & {
    onChain: {
      authorized: boolean;
      reason?: string;
      blockNumber: string;
      asOf: string;
    } | null;
  }) | null;
  pending: Delegation | null;
  ownerActions: unknown[];
  history: Delegation[];
}

export interface DelegationCheck {
  id: string;
  delegationId: string;
  status: string;
  failureCode: string | null;
  txHash: Hex | null;
  expiresAt: string;
}

export interface BudgetWindow {
  window: Budget;
  limit: string;
  spent: string;
  reserved: string;
  available: string;
  resetsAt: string;
}

export interface TokenBudget {
  token: TokenSymbol;
  balance: string;
  windows: BudgetWindow[];
  withoutApproval: BudgetWindow | null;
}

export interface LivePolicy {
  id: string;
  walletId: string;
  version: number;
  rules: PolicyRules;
  agentId: string;
  agentName: string;
  agentAddress: Address;
  status: string;
  failureCode: string | null;
  changedOutsideWally: boolean;
  createdBy: string;
  createdAt: string;
  activatedAt: string | null;
  endedAt: string | null;
  blockNumber: string;
  asOf: string;
  budgets: TokenBudget[];
}

export type KnownTransactionStatus =
  | "rejected"
  | "awaiting_approval"
  | "cancelled"
  | "awaiting_signature"
  | "queued"
  | "submitted"
  | "confirmed"
  | "failed"
  | "expired";

/** Preserves unknown future statuses unchanged (per docs/SDK.md §8). */
export type TransactionStatus = KnownTransactionStatus | (string & {});

export interface Transaction {
  id: string;
  walletId: string;
  agentId: string | null;
  policyVersion: number | null;
  source: "api" | "direct";
  type: string;
  token: string | null;
  to: Address | string | null;
  /** Exact decimal string (never a JS number). */
  amount: string | null;
  data: Hex | string | null;
  status: TransactionStatus;
  decision: Decision | null;
  approvalId: string | null;
  approvalExpiresAt: string | null;
  failureCode: string | null;
  txHash: Hex | null;
  /**
   * When `true` on a failed payment, the signed payload could still execute on-chain
   * while the policy version (or approval deadline) remains active. Do not re-request under a new key.
   */
  signatureLive: boolean;
  signBy: string | null;
  createdAt: string;
  settledAt: string | null;
}

export type ApprovalOptions = {
  /** Ask the owner to approve even if the agent could execute this alone. */
  requireApproval?: boolean;
  /** One line of context shown to the owner (max 500 visible characters). Untrusted text. */
  reason?: string;
  /** ISO 8601 UTC timestamp, 10 minutes to 7 days in the future. */
  approvalExpiresAt?: string;
};

export type TransferEvaluationInput = {
  type: "transfer";
  token: TokenSymbol | Address;
  to: Address;
  /** Exact decimal string, e.g. `"3.50"`. Numbers are rejected at compile time. */
  amount: string;
  requireApproval?: boolean;
};

export type CallEvaluationInput = {
  type: "call";
  to: Address;
  data: Hex;
  requireApproval?: boolean;
};

export type EvaluateTransactionInput = TransferEvaluationInput | CallEvaluationInput;

export interface EvaluationResult extends Decision {
  policyVersion: number | null;
}

export type RequestTransactionInput = {
  walletId: string;
  /**
   * Required caller-chosen idempotency key (8–100 letters, digits, hyphens, or underscores).
   * Tie this to the task (e.g. invoice ID or tool-call ID) so retries never pay twice.
   */
  idempotencyKey: string;
} & (
  | ({
      type?: "transfer";
      token: TokenSymbol;
      to: Address;
      /** Exact decimal string, e.g. `"3.50"`. Numbers are rejected at compile time. */
      amount: string;
    } & ApprovalOptions)
  | ({
      type: "call";
      to: Address;
      data: Hex;
    } & ApprovalOptions)
);

export interface ListTransactionsOptions {
  limit?: number;
  cursor?: string;
  status?: KnownTransactionStatus[];
  /** Up to 50 payment IDs, addresses, or transaction hashes. */
  search?: string[];
}

export interface WaitOptions {
  /** Maximum time to wait in milliseconds (default: `30_000`). Returns latest status when elapsed. */
  timeoutMs?: number;
  /** Called whenever the observed transaction status changes. */
  onChange?: (transaction: Transaction) => void;
  /** Optional override for polling interval in ms (defaults: 2s active, 5s awaiting_approval). */
  pollIntervalMs?: number;
}

export type ApprovalStatus =
  | "PENDING"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "EXECUTING"
  | "EXECUTED"
  | "FAILED"
  | "CANCELLED";

export interface Approval {
  id: string;
  walletId: string;
  walletName: string;
  transactionId: string;
  agentId: string;
  agentName: string;
  agentAddress: Address;
  policyVersion: number;
  request: {
    type: string;
    token: string | null;
    to: string | null;
    amount: string | null;
  };
  call: {
    to: Address;
    data: Hex;
    value: string;
  };
  decision: Decision;
  reason: string | null;
  status: ApprovalStatus | (string & {});
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  note: string | null;
  signedUntil: string | null;
  safeTxHash: Hex | null;
  failureCode: string | null;
  txHash: Hex | null;
  settledAt: string | null;
  signatureLive: boolean;
}

export interface ListApprovalsOptions {
  walletId?: string;
  open?: boolean;
  limit?: number;
  cursor?: string;
}

/** Raw EIP-712 payload returned by Wally for `ModuleTx` signing. */
export interface ModuleTxTypedData {
  domain: { chainId: number; verifyingContract: Address };
  types: {
    ModuleTx: readonly [
      { readonly name: "data"; readonly type: "bytes" },
      { readonly name: "salt"; readonly type: "bytes32" },
    ];
  };
  primaryType: "ModuleTx";
  message: { data: Hex; salt: Hex };
}
