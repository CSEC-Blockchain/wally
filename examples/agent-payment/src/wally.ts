import { type AgentSigner, type Transaction, Wally, WallyError } from "@wally/sdk";
import { type TokenSymbol } from "@wally/shared";
import { type Address, getAddress } from "viem";

/*
 * Thin wrapper over `@wally/sdk` for the example CLI agent.
 */

export { WallyError };

export type Settings = {
  url: string;
  apiKey: string;
  walletId: string;
  /** Your own record of the wallet's address. The agent only ever signs payments for this wallet. */
  walletAddress: Address;
  /** Any viem local account, so the key can also live in a key management service. */
  signer: AgentSigner;
};
export type Payment = Transaction;
export type PaymentRequest = { to: string; amount: string; token: TokenSymbol; key: string; reason?: string };

export function createWally({ url, apiKey, walletId, walletAddress, signer }: Settings) {
  const client = new Wally({
    baseUrl: url,
    apiKey,
    signer,
    walletAddresses: { [walletId]: walletAddress },
  });

  const pay = ({ key, to, amount, token, reason }: PaymentRequest): Promise<Payment> =>
    client.transactions.request({
      walletId,
      type: "transfer",
      token,
      to: getAddress(to),
      amount,
      idempotencyKey: key,
      ...(reason !== undefined && { reason }),
    });

  const get = (id: string): Promise<Payment> => client.transactions.get(id);

  const wait = (
    id: string,
    { seconds = 60, onChange }: { seconds?: number; onChange?: (payment: Payment) => void } = {},
  ): Promise<Payment> => client.transactions.wait(id, { timeoutMs: seconds * 1000, onChange });

  const read = <T>(path = ""): Promise<T> => {
    if (path === "") return client.wallets.get(walletId) as Promise<T>;
    if (path === "/policy") return client.policies.getActive(walletId) as Promise<T>;
    if (path === "/balance") return client.wallets.getBalance(walletId) as Promise<T>;
    if (path === "/delegation") return client.wallets.getDelegation(walletId) as Promise<T>;
    throw new Error(`Unsupported wallet path: ${path}`);
  };

  return { pay, get, wait, read };
}
