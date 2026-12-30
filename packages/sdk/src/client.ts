import { DEFAULT_CHAIN_ID, type ChainId } from "@wally/shared";
import { type Address, type Hex, getAddress, isAddressEqual } from "viem";
import { WallyError, WallySigningError, WallyValidationError } from "./errors";
import { HttpClient } from "./http";
import { verifyDelegationCheckPayload, verifyPaymentPayload } from "./signing";
import type {
  AgentSigner,
  Approval,
  DelegationCheck,
  DelegationState,
  EvaluateTransactionInput,
  EvaluationResult,
  ListApprovalsOptions,
  ListTransactionsOptions,
  LivePolicy,
  ModuleTxTypedData,
  Page,
  RequestTransactionInput,
  Transaction,
  WaitOptions,
  Wallet,
  WalletBalance,
  WallyOptions,
} from "./types";

const IDEMPOTENCY_KEY_RE = /^[\w-]{8,100}$/;
const PENDING_STATUSES = new Set(["awaiting_approval", "awaiting_signature", "queued", "submitted"]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type TransactionWithTypedData = Transaction & { typedData: ModuleTxTypedData | null };
type CheckWithTypedData = DelegationCheck & { typedData: ModuleTxTypedData };

/**
 * TypeScript SDK for Wally's agent `/v1` API.
 *
 * The agent's signer key never leaves this process. Before signing any payment or check,
 * the SDK rebuilds the EIP-712 payload locally from your own arguments and throws
 * `WallySigningError` if the server's payload differs in any way.
 */
export class Wally {
  private readonly http: HttpClient;
  private readonly signer?: AgentSigner;
  private readonly chainId: ChainId;
  private readonly pinnedWallets = new Map<string, Address>();
  private readonly sleepFn: (ms: number) => Promise<void>;

  /** Wallet reads (owner-only actions like pause/revoke are intentionally omitted). */
  readonly wallets: {
    get: (walletId: string) => Promise<Wallet>;
    getBalance: (walletId: string) => Promise<WalletBalance>;
    getDelegation: (walletId: string) => Promise<DelegationState>;
  };

  /** Active policy and live budget reads. */
  readonly policies: {
    getActive: (walletId: string) => Promise<LivePolicy>;
  };

  /** On-chain delegation checks for link roles. */
  readonly delegations: {
    get: (walletId: string) => Promise<DelegationState>;
    requestCheck: (walletId: string) => Promise<CheckWithTypedData>;
    getCheck: (checkId: string) => Promise<DelegationCheck>;
    submitCheckSignature: (checkId: string, signature: Hex) => Promise<DelegationCheck>;
    verifyAccess: (walletId: string) => Promise<DelegationCheck>;
  };

  /** Payment evaluation, requesting (with local verification & signing), listing, and waiting. */
  readonly transactions: {
    evaluate: (walletId: string, request: EvaluateTransactionInput) => Promise<EvaluationResult>;
    request: (input: RequestTransactionInput) => Promise<Transaction>;
    get: (transactionId: string) => Promise<Transaction>;
    list: (walletId: string, options?: ListTransactionsOptions) => Promise<Page<Transaction>>;
    wait: (transactionId: string, options?: WaitOptions) => Promise<Transaction>;
  };

  /** Agent-safe approval operations (agents can inspect and cancel their own pending requests, never approve or reject). */
  readonly approvals: {
    list: (options?: ListApprovalsOptions) => Promise<Page<Approval>>;
    get: (approvalId: string) => Promise<Approval>;
    cancel: (approvalId: string) => Promise<Approval>;
  };

  constructor(options: WallyOptions & { sleep?: (ms: number) => Promise<void> }) {
    this.sleepFn = options.sleep ?? sleep;
    this.http = new HttpClient({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      sleep: this.sleepFn,
    });
    this.signer = options.signer;
    this.chainId = options.chainId ?? DEFAULT_CHAIN_ID;
    if (options.walletAddresses) {
      for (const [walletId, address] of Object.entries(options.walletAddresses)) {
        this.pinnedWallets.set(walletId, getAddress(address));
      }
    }

    this.wallets = {
      get: async (walletId) => {
        const wallet = await this.http.request<Wallet>("GET", `/wallets/${encodeURIComponent(walletId)}`);
        this.pinOrVerifyWallet(walletId, wallet.address);
        return wallet;
      },
      getBalance: (walletId) =>
        this.http.request<WalletBalance>("GET", `/wallets/${encodeURIComponent(walletId)}/balance`),
      getDelegation: (walletId) =>
        this.http.request<DelegationState>("GET", `/wallets/${encodeURIComponent(walletId)}/delegation`),
    };

    this.policies = {
      getActive: (walletId) =>
        this.http.request<LivePolicy>("GET", `/wallets/${encodeURIComponent(walletId)}/policy`),
    };

    this.delegations = {
      get: (walletId) => this.wallets.getDelegation(walletId),
      requestCheck: (walletId) =>
        this.http.request<CheckWithTypedData>("POST", `/wallets/${encodeURIComponent(walletId)}/delegation/check`),
      getCheck: (checkId) =>
        this.http.request<DelegationCheck>("GET", `/delegation-checks/${encodeURIComponent(checkId)}`),
      submitCheckSignature: (checkId, signature) =>
        this.http.request<DelegationCheck>("POST", `/delegation-checks/${encodeURIComponent(checkId)}/signature`, {
          body: { signature },
        }),
      verifyAccess: async (walletId) => {
        const signer = this.requireSigner();
        const [wallet, state] = await Promise.all([this.wallets.get(walletId), this.wallets.getDelegation(walletId)]);
        if (!state.current || state.current.kind !== "link") {
          throw new WallyValidationError("not_a_link", "This wallet has no active link delegation to check.");
        }
        if (!isAddressEqual(state.current.agentAddress, signer.address)) {
          throw new WallySigningError("Configured signer does not match the agent linked to this wallet.", "signer_mismatch");
        }
        const check = await this.delegations.requestCheck(walletId);
        const payload = verifyDelegationCheckPayload({
          chainId: this.chainId,
          walletAddress: getAddress(wallet.address),
          ownerAddress: getAddress(wallet.ownerAddress),
          roleNumber: state.current.roleNumber,
          checkId: check.id,
          serverTypedData: check.typedData,
        });
        const signature = await signer.signTypedData(payload);
        try {
          return await this.delegations.submitCheckSignature(check.id, signature);
        } catch (err) {
          if (err instanceof WallyError && err.code === "check_wrong_status") {
            return this.delegations.getCheck(check.id);
          }
          throw err;
        }
      },
    };

    this.transactions = {
      evaluate: (walletId, request) =>
        this.http.request<EvaluationResult>("POST", `/wallets/${encodeURIComponent(walletId)}/transactions/evaluate`, {
          body: request,
        }),
      request: (input) => this.requestTransaction(input),
      get: (transactionId) =>
        this.http.request<Transaction>("GET", `/transactions/${encodeURIComponent(transactionId)}`),
      list: (walletId, opts = {}) =>
        this.http.request<Page<Transaction>>("GET", `/wallets/${encodeURIComponent(walletId)}/transactions`, {
          query: {
            limit: opts.limit,
            cursor: opts.cursor,
            status: opts.status?.length ? opts.status.join(",") : undefined,
            search: opts.search?.length ? opts.search.join(",") : undefined,
          },
        }),
      wait: (transactionId, opts = {}) => this.waitForTransaction(transactionId, opts),
    };

    this.approvals = {
      list: (opts = {}) =>
        this.http.request<Page<Approval>>("GET", "/approvals", {
          query: {
            walletId: opts.walletId,
            open: opts.open,
            limit: opts.limit,
            cursor: opts.cursor,
          },
        }),
      get: (approvalId) =>
        this.http.request<Approval>("GET", `/approvals/${encodeURIComponent(approvalId)}`),
      cancel: (approvalId) =>
        this.http.request<Approval>("POST", `/approvals/${encodeURIComponent(approvalId)}/cancel`),
    };
  }

  private requireSigner(): AgentSigner {
    if (!this.signer) {
      throw new WallyValidationError("signer_required", "A signer is required in Wally options to sign requests.");
    }
    return this.signer;
  }

  private pinOrVerifyWallet(walletId: string, address: Address): Address {
    const normalized = getAddress(address);
    const existing = this.pinnedWallets.get(walletId);
    if (existing && !isAddressEqual(existing, normalized)) {
      throw new WallySigningError(
        `Wallet address for ${walletId} changed unexpectedly. Nothing was signed.`,
        "wallet_address_mismatch",
      );
    }
    if (!existing) this.pinnedWallets.set(walletId, normalized);
    return normalized;
  }

  private async resolveWalletAddress(walletId: string): Promise<Address> {
    const pinned = this.pinnedWallets.get(walletId);
    if (pinned) return pinned;
    const wallet = await this.wallets.get(walletId);
    return getAddress(wallet.address);
  }

  private async requestTransaction(input: RequestTransactionInput): Promise<Transaction> {
    if (!input.idempotencyKey || !IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw new WallyValidationError(
        "idempotency_key_required",
        "idempotencyKey must be 8 to 100 letters, digits, hyphens, or underscores.",
      );
    }
    if (input.type !== "call" && typeof input.amount !== "string") {
      throw new WallyValidationError("invalid_amount", "amount must be a decimal string, never a number.");
    }

    const body = input.type === "call"
      ? {
          type: "call" as const,
          to: input.to,
          data: input.data,
          ...(input.requireApproval !== undefined && { requireApproval: input.requireApproval }),
          ...(input.reason !== undefined && { reason: input.reason }),
          ...(input.approvalExpiresAt !== undefined && { approvalExpiresAt: input.approvalExpiresAt }),
        }
      : {
          type: "transfer" as const,
          token: input.token,
          to: input.to,
          amount: input.amount,
          ...(input.requireApproval !== undefined && { requireApproval: input.requireApproval }),
          ...(input.reason !== undefined && { reason: input.reason }),
          ...(input.approvalExpiresAt !== undefined && { approvalExpiresAt: input.approvalExpiresAt }),
        };

    const asked = await this.http.request<TransactionWithTypedData>(
      "POST",
      `/wallets/${encodeURIComponent(input.walletId)}/transactions`,
      { body, idempotencyKey: input.idempotencyKey },
    );
    if (asked.status !== "awaiting_signature") {
      return stripTypedData(asked);
    }

    const signer = this.requireSigner();
    const walletAddress = await this.resolveWalletAddress(input.walletId);
    const payload = verifyPaymentPayload({
      chainId: this.chainId,
      walletAddress,
      transactionId: asked.id,
      policyVersion: asked.policyVersion,
      request: input,
      serverTypedData: asked.typedData,
    });

    const signature = await signer.signTypedData(payload);
    try {
      return await this.http.request<Transaction>(
        "POST",
        `/transactions/${encodeURIComponent(asked.id)}/signature`,
        { body: { signature } },
      );
    } catch (err) {
      // A previous attempt reached the server even though its response was lost.
      if (err instanceof WallyError && err.code === "transaction_wrong_status") {
        return this.transactions.get(asked.id);
      }
      throw err;
    }
  }

  private async waitForTransaction(transactionId: string, options: WaitOptions): Promise<Transaction> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    let lastStatus = "";
    for (;;) {
      const tx = await this.transactions.get(transactionId);
      if (tx.status !== lastStatus) {
        options.onChange?.(tx);
        lastStatus = tx.status;
      }
      if (!PENDING_STATUSES.has(tx.status) || Date.now() >= deadline) {
        return tx;
      }
      const interval = options.pollIntervalMs ?? (tx.status === "awaiting_approval" ? 5_000 : 2_000);
      await this.sleepFn(interval);
    }
  }
}

function stripTypedData({ typedData: _, ...tx }: TransactionWithTypedData): Transaction {
  return tx;
}
