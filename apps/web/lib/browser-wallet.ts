import { DEFAULT_CHAIN_ID, getNetwork } from "@wally/shared";
import { type Address, type EIP1193Provider, UserRejectedRequestError, BaseError, createPublicClient, createWalletClient, custom, getAddress, http } from "viem";
import { createSiweMessage } from "viem/siwe";
import { ApiError, api, type User } from "./api";

export const network = getNetwork(DEFAULT_CHAIN_ID);

/** The dashboard's own view of the chain, so it does not have to take the API's word. */
export const chain = createPublicClient({ chain: network.chain, transport: http(process.env.NEXT_PUBLIC_RPC_URL || "https://sepolia.base.org") });

export type BrowserWallet = { info: { uuid: string; name: string; icon: string; rdns: string }; provider: EIP1193Provider };

/** Finds installed wallet apps through EIP-6963. */
export function watchWallets(onFound: (wallet: BrowserWallet) => void) {
  const listener = (event: Event) => onFound((event as CustomEvent<BrowserWallet>).detail);
  window.addEventListener("eip6963:announceProvider", listener);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => window.removeEventListener("eip6963:announceProvider", listener);
}

export const clientFor = (wallet: BrowserWallet) => createWalletClient({ chain: network.chain, transport: custom(wallet.provider) });

export async function connect(wallet: BrowserWallet): Promise<Address> {
  const client = clientFor(wallet);
  const [address] = await client.requestAddresses();
  if (!address) throw new Error("No account was shared.");
  if ((await client.getChainId()) !== network.chain.id) {
    await client.switchChain({ id: network.chain.id }).catch(async (error) => {
      if (isRejection(error)) throw error;
      await client.addChain({ chain: network.chain }); // the wallet app does not know Base Sepolia yet
    });
  }
  return getAddress(address);
}

export async function signIn(wallet: BrowserWallet): Promise<User> {
  const address = await connect(wallet);
  const { nonce } = await api<{ nonce: string }>("POST", "/auth/nonce", {});
  const message = createSiweMessage({
    address, nonce, chainId: network.chain.id, domain: window.location.host, uri: window.location.origin, version: "1", issuedAt: new Date(),
    statement: "Sign in to Wally. This does not send a transaction or give access to your funds.",
  });
  const signature = await clientFor(wallet).signMessage({ account: address, message });
  return (await api<{ user: User }>("POST", "/auth/verify", { message, signature })).user;
}

export const isRejection = (error: unknown) => error instanceof BaseError && error.walk((e) => e instanceof UserRejectedRequestError) !== null;

export function explain(error: unknown): string {
  if (isRejection(error)) return "You declined the request in your wallet app.";
  if (error instanceof ApiError) return error.message;
  if (error instanceof BaseError) return error.shortMessage;
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}
