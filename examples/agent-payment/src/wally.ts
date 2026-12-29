import { DEFAULT_CHAIN_ID, type Decision, type TokenSymbol, agentTypedData, encodePolicyCall, encodeTransfer, parseAmount, predictRoles, transactionSalt } from "@wally/shared";
import { type Address, type LocalAccount, getAddress, hashTypedData } from "viem";

/*
 * Everything an agent needs to pay through Wally. Copy it into your own agent and change what you like.
 */

export type Settings = {
  url: string; apiKey: string; walletId: string;
  /** Your own record of the wallet's address. The agent only ever signs payments for this wallet. */
  walletAddress: Address;
  /** Any viem local account, so the key can also live in a key management service. */
  signer: Pick<LocalAccount, "address" | "signTypedData">;
};
export type Payment = {
  id: string; status: "rejected" | "awaiting_approval" | "cancelled" | "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "expired";
  policyVersion: number | null; decision: Decision | null; approvalId: string | null; failureCode: string | null; txHash: string | null;
  /** The payment failed, but its signature could still be used. Do not ask for the same payment again under a new key. */
  signatureLive: boolean;
};
export type PaymentRequest = { to: string; amount: string; token: TokenSymbol; key: string; reason?: string };

export class WallyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly requestId?: string) { super(message); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRIES = 3;

export function createWally({ url, apiKey, walletId, walletAddress, signer }: Settings) {
  /** Repeating a call is safe: a payment is tied to its key, and a signature to its payment. */
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${url}${path}`, {
        method, signal: AbortSignal.timeout(30_000), body: body === undefined ? undefined : JSON.stringify(body),
        headers: { authorization: `Bearer ${apiKey}`, ...(body !== undefined && { "content-type": "application/json" }), ...(key && { "idempotency-key": key }) },
      }).catch((e: unknown) => { if (attempt === RETRIES) throw new WallyError(0, "unreachable", `Wally did not answer: ${e instanceof Error ? e.message : e}`); return null; });
      const json = await res?.json().catch(() => null);
      if (res?.ok) return json as T;
      if (attempt === RETRIES || (res && res.status !== 429 && res.status < 500)) {
        throw new WallyError(res?.status ?? 0, json?.error?.code ?? "unknown", json?.error?.message ?? "Wally gave an unexpected answer.", json?.error?.requestId);
      }
      await sleep(Math.min(30, json?.error?.details?.retryAfterSeconds ?? 2 ** attempt) * 1000);
    }
  }

  /** Asks for a payment and signs it if the policy allows it. Never throws for a refusal: read `status` and `decision.reasons`. */
  async function pay({ key, ...payment }: PaymentRequest): Promise<Payment> {
    const asked = await call<Payment & { typedData: Parameters<typeof hashTypedData>[0] | null }>("POST", `/wallets/${walletId}/transactions`, { type: "transfer", ...payment }, key);
    if (asked.status !== "awaiting_signature") return asked;

    // Built here from what this agent wants to pay, not from Wally's answer. If the two differ, nothing is signed.
    const amount = parseAmount(DEFAULT_CHAIN_ID, payment.token, payment.amount);
    if (amount === null || asked.policyVersion === null || !asked.typedData) throw new WallyError(0, "unexpected_payload", "Wally's answer does not fit this payment. Nothing was signed.");
    const payload = agentTypedData(DEFAULT_CHAIN_ID, predictRoles(DEFAULT_CHAIN_ID, walletAddress),
      encodePolicyCall(asked.policyVersion, encodeTransfer(DEFAULT_CHAIN_ID, payment.token, getAddress(payment.to), amount)), transactionSalt(asked.id));
    if (hashTypedData(payload) !== hashTypedData(asked.typedData)) throw new WallyError(0, "unexpected_payload", "Wally asked for a signature on a different payment. Nothing was signed.");

    try {
      return await call<Payment>("POST", `/transactions/${asked.id}/signature`, { signature: await signer.signTypedData(payload) });
    } catch (e) {
      // An earlier attempt arrived although its answer was lost.
      if (e instanceof WallyError && e.code === "transaction_wrong_status") return get(asked.id);
      throw e;
    }
  }

  const get = (id: string) => call<Payment>("GET", `/transactions/${id}`);

  /** Follows a payment until it is settled, or until the time is up. A person may take hours to approve one. */
  async function wait(id: string, { seconds = 60, onChange }: { seconds?: number; onChange?: (payment: Payment) => void } = {}): Promise<Payment> {
    const end = Date.now() + seconds * 1000;
    for (let last = ""; ;) {
      const payment = await get(id);
      if (payment.status !== last) onChange?.(payment);
      last = payment.status;
      if (!["awaiting_approval", "awaiting_signature", "queued", "submitted"].includes(last) || Date.now() > end) return payment;
      await sleep(last === "awaiting_approval" ? 5_000 : 2_000);
    }
  }

  return { pay, get, wait, read: <T>(path = "") => call<T>("GET", `/wallets/${walletId}${path}`) };
}
