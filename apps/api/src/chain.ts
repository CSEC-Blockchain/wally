import { getNetwork, verifyNetwork } from "@wally/shared";
import { type PublicClient, BaseError, createPublicClient, fallback, http } from "viem";
import type { Config } from "./config";
import { ApiError } from "./errors";

const transport = (url: string) => http(url, { timeout: 8_000, retryCount: 2 });

export function createChain(config: Pick<Config, "CHAIN_ID" | "RPC_URL" | "RPC_URL_FALLBACK">): PublicClient {
  const urls = [config.RPC_URL, config.RPC_URL_FALLBACK].filter((u) => u !== undefined);
  return createPublicClient({ chain: getNetwork(config.CHAIN_ID).chain, transport: fallback(urls.map(transport)), pollingInterval: 500 }) as PublicClient;
}

/** Refuses to start against the wrong chain or unexpected contract code. Checks every configured RPC, not just the first. */
export async function verifyChain(config: Pick<Config, "CHAIN_ID" | "RPC_URL" | "RPC_URL_FALLBACK">) {
  for (const url of [config.RPC_URL, config.RPC_URL_FALLBACK]) {
    if (!url) continue;
    const { missing } = await verifyNetwork(createPublicClient({ transport: transport(url) }) as PublicClient, config.CHAIN_ID);
    if (missing.length) throw new Error(`Not deployed on chain ${config.CHAIN_ID}: ${missing.join(", ")}`);
  }
}

/** An RPC problem becomes a 503. It must never look like an answer about funds or permissions. */
export async function fromChain<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof BaseError)) throw error;
    console.error("chain read failed:", error.name);
    throw new ApiError(503, "chain_unavailable", "Base Sepolia could not be read. Try again shortly.");
  }
}

/** viem's full messages include the RPC URL, which can contain an API key. */
export const safeMessage = (error: unknown) =>
  (error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "unknown error").replace(/https?:\/\/\S+/g, "[url]").slice(0, 300);
