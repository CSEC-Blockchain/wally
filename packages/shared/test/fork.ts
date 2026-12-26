import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { type Address, type Hex, createPublicClient, createTestClient, createWalletClient, http, publicActions, toHex, walletActions, TransactionReceiptNotFoundError } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { type Call, ownContracts } from "../src";

export const freePort = () => new Promise<number>((resolve) => {
  if (process.env.FORK_PORT) return resolve(Number(process.env.FORK_PORT));
  const s = createServer().listen(0, () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

export const anvilBin = createRequire(import.meta.url).resolve("@foundry-rs/anvil/package.json").replace(/package\.json$/, "") + "bin.mjs";

type Options = {
  forkUrl?: string;
  block?: string;
  /** How long one attempt may take. It normally needs about 2 seconds. Two attempts must fit in a 60 second hook. */
  patience?: number;
  /** Keep what was copied on disk, so the next run asks the network for less. */
  cache?: boolean;
};
const ATTEMPTS = 2;

/*
 * The public network answers 25 requests a second and refuses the rest. Several forks start at once, so a refusal is
 * normal: wait a second and ask again, up to 20 times. Anvil's own test accounts are left out, because copying them
 * takes 30 requests at once and no test uses them.
 */
const LIMITS = ["--accounts", "0", "--retries", "20", "--timeout", "2000", "--fork-retry-backoff", "1000", "--no-rate-limit"];

/** A recent block, rounded so that runs close together share anvil's on-disk cache. */
async function forkBlock(forkUrl: string) {
  if (process.env.FORK_BLOCK) return process.env.FORK_BLOCK;
  const latest = await createPublicClient({ transport: http(forkUrl, { retryCount: 7 }) }).getBlockNumber();
  return String((latest / 2000n) * 2000n);
}

/**
 * A local chain that runs the real contracts, copied on demand from Base Sepolia. The public network sometimes stops
 * answering, so a fork that is not ready in time is stopped and started once more. If that fails too, the error says why.
 */
export async function startFork({ forkUrl = process.env.FORK_RPC_URL ?? "https://sepolia.base.org", block, patience = 25_000, cache = true }: Options = {}) {
  const reasons: string[] = [];
  while (reasons.length < ATTEMPTS) {
    const anvil: Anvil = { said: "" };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`not ready after ${patience / 1000} s`)), patience); });
    try {
      return await Promise.race([launch(anvil, forkUrl, block, cache), late]);
    } catch (e) {
      anvil.abandoned = true;
      await anvil.kill?.();
      reasons.push(`${(e as Error).message}${anvil.said && `\nanvil said: ${anvil.said.trim()}`}`);
      console.warn(`Fork attempt ${reasons.length} failed: ${reasons.at(-1)}`);
    } finally { clearTimeout(timer); }
  }
  throw new Error(`No fork of Base Sepolia after ${ATTEMPTS} attempts.\n${reasons.join("\n")}`);
}

type Anvil = { said: string; abandoned?: boolean; kill?: () => Promise<void> };

async function launch(anvil: Anvil, forkUrl: string, fixedBlock: string | undefined, cache: boolean) {
  const [port, block] = await Promise.all([freePort(), fixedBlock ?? forkBlock(forkUrl)]);
  if (anvil.abandoned) throw new Error("abandoned");
  // Its own process group: the package is a wrapper, and only a signal to the group is sure to end a stuck anvil.
  const child = spawn(process.execPath, [anvilBin, "--fork-url", forkUrl, "--fork-block-number", block, "--port", String(port), "--chain-id", "84532", "--silent", ...LIMITS, ...(cache ? [] : ["--no-storage-caching"])], { stdio: ["ignore", "ignore", "pipe"], detached: true });
  const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name); } catch { /* already gone */ } };
  const onExit = () => signal("SIGKILL");
  process.once("exit", onExit);
  const ended = new Promise<void>((resolve) => child.once("close", () => { process.off("exit", onExit); resolve(); }));
  anvil.kill = async () => { signal("SIGKILL"); await ended; };
  child.stderr.on("data", (d) => { anvil.said = (anvil.said + d).slice(-2_000); });
  const url = `http://127.0.0.1:${port}`;
  const client = createTestClient({ mode: "anvil", chain: baseSepolia, transport: http(url), pollingInterval: 50 }).extend(publicActions).extend(walletActions);
  while (true) {
    if (child.exitCode !== null || child.signalCode) { await ended; throw new Error("anvil stopped"); }
    try { await client.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  const relayer = privateKeyToAccount(generatePrivateKey());
  await client.setBalance({ address: relayer.address, value: 10n ** 18n });
  const wallet = createWalletClient({ account: relayer, chain: baseSepolia, transport: http(url) });
  /** Sends for real, with a fixed gas limit so that failing calls are mined too. */
  const send = async (call: Call) => {
    const hash = await wallet.sendTransaction({ ...call, gas: 12_000_000n });
    // Polls directly. viem's waiter re-checks only when a new block arrives, and here none may ever come.
    for (let i = 0; i < 400; i++) {
      const receipt = await client.getTransactionReceipt({ hash }).catch((e) => { if (e instanceof TransactionReceiptNotFoundError) return null; throw e; });
      if (receipt) return receipt;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Not mined after 20 seconds: ${hash}`);
  };
  for (const own of Object.values(ownContracts)) if (!(await client.getCode({ address: own.address }))) await send(own.call);
  return { url, client, send, relayer, stop: () => signal("SIGINT") /* a clean exit saves the cache */ };
}

export const account = () => privateKeyToAccount(generatePrivateKey());

/** Gives an address test USDC or EURC by writing the token's balance slot on the local chain. */
export async function giveUsdc(client: Awaited<ReturnType<typeof startFork>>["client"], token: Address, to: Address, amount: bigint) {
  const { keccak256, encodeAbiParameters } = await import("viem");
  const index: Hex = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, 9n]));
  await client.setStorageAt({ address: token, index, value: toHex(amount, { size: 32 }) });
}
