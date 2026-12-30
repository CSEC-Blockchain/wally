import type { TokenSymbol } from "@wally/shared";
import { type Address, isAddress } from "viem";
import type { Wally } from "./client";
import type { TransactionStatus } from "./types";

export interface PayToolInput {
  to: string;
  amount: string;
  reason?: string;
  token?: TokenSymbol;
}

export interface PayToolResult {
  id: string;
  status: TransactionStatus;
  reasons: { code: string; message: string }[];
  approvalId: string | null;
  txHash: string | null;
  signatureLive: boolean;
}

export interface CreatePayToolOptions {
  wally: Wally;
  walletId: string;
  defaultToken?: TokenSymbol;
  /** Optional time to wait for confirmation before returning the latest status. */
  waitMs?: number;
}

/**
 * Plain tool-calling helper following docs/SDK.md §7.
 * The model supplies arguments; code supplies authority (API key + signer stay out of the prompt).
 */
export function createPayTool({ wally, walletId, defaultToken = "USDC", waitMs = 30_000 }: CreatePayToolOptions) {
  return {
    name: "pay_stablecoin",
    description:
      "Pay an approved recipient in test USDC or EURC within the wallet's spending policy. " +
      "A status of awaiting_approval means a human must review it — it is not a failure.",
    async execute(
      input: PayToolInput,
      context: { toolCallId: string },
    ): Promise<PayToolResult> {
      if (!isAddress(input.to, { strict: false })) {
        return {
          id: "",
          status: "rejected",
          reasons: [{ code: "invalid_recipient", message: "Recipient must be a valid EVM address." }],
          approvalId: null,
          txHash: null,
          signatureLive: false,
        };
      }
      const tx = await wally.transactions.request({
        walletId,
        type: "transfer",
        token: input.token ?? defaultToken,
        to: input.to as Address,
        amount: input.amount,
        ...(input.reason && { reason: input.reason }),
        idempotencyKey: context.toolCallId,
      });
      const finalTx = waitMs > 0 && (tx.status === "queued" || tx.status === "submitted")
        ? await wally.transactions.wait(tx.id, { timeoutMs: waitMs })
        : tx;

      return {
        id: finalTx.id,
        status: finalTx.status,
        reasons: finalTx.decision?.reasons ?? [],
        approvalId: finalTx.approvalId,
        txHash: finalTx.txHash,
        signatureLive: finalTx.signatureLive,
      };
    },
  };
}
