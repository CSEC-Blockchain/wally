import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { type Address, type Hex, createPublicClient, createTestClient, createWalletClient, http, publicActions, toHex, walletActions, TransactionReceiptNotFoundError } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { type Call, expiryConditionDeployment } from "../src";

const freePort = () => new Promise<number>((resolve) => {
  if (process.env.FORK_PORT) return resolve(Number(process.env.FORK_PORT));
  const s = createServer().listen(0, () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

const forkUrl = process.env.FORK_RPC_URL ?? "https://sepolia.base.org";

/** A recent block, rounded so that runs close together share anvil's on-disk cache. */
async function forkBlock() {
  if (process.env.FORK_BLOCK) return process.env.FORK_BLOCK;
  const latest = await createPublicClient({ transport: http(forkUrl) }).getBlockNumber();
  return String((latest / 2000n) * 2000n);
}

/** A local chain that runs the real contracts, copied on demand from Base Sepolia. */
export async function startFork() {
  const [port, block] = await Promise.all([freePort(), forkBlock()]);
  const bin = createRequire(import.meta.url).resolve("@foundry-rs/anvil/package.json").replace(/package\.json$/, "") + "bin.mjs";
  const child: ChildProcess = spawn(process.execPath, [bin, "--fork-url", forkUrl, "--fork-block-number", block, "--port", String(port), "--chain-id", "84532", "--silent", "--retries", "20", "--timeout", "2000", "--fork-retry-backoff", "100", "--no-rate-limit"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const client = createTestClient({ mode: "anvil", chain: baseSepolia, transport: http(url), pollingInterval: 50 }).extend(publicActions).extend(walletActions);
  for (let i = 0; ; i++) {
    try { await client.getBlockNumber(); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 200)); }
  }
  const relayer = privateKeyToAccount(generatePrivateKey());
  await client.setBalance({ address: relayer.address, value: 10n ** 18n });
  const wallet = createWalletClient({ account: relayer, chain: baseSepolia, transport: http(url) });
  /** Sends for real, with a fixed gas limit so that failing calls are mined too. */
  const send = async (call: Call) => {
    const hash = await wallet.sendTransaction({ ...call, gas: 3_000_000n });
    // Polls directly. viem's waiter re-checks only when a new block arrives, and here none may ever come.
    for (let i = 0; i < 400; i++) {
      const receipt = await client.getTransactionReceipt({ hash }).catch((e) => { if (e instanceof TransactionReceiptNotFoundError) return null; throw e; });
      if (receipt) return receipt;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Not mined after 20 seconds: ${hash}`);
  };
  if (!(await client.getCode({ address: (await import("../src")).expiryConditionAddress }))) await send(expiryConditionDeployment);
  return { url, client, send, relayer, stop: () => { child.kill("SIGINT"); /* a clean exit saves the cache */ } };
}

export const account = () => privateKeyToAccount(generatePrivateKey());

/** Gives an address test USDC by writing the token's balance slot on the local chain. */
export async function giveUsdc(client: Awaited<ReturnType<typeof startFork>>["client"], usdc: Address, to: Address, amount: bigint) {
  const { keccak256, encodeAbiParameters } = await import("viem");
  const index: Hex = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, 9n]));
  await client.setStorageAt({ address: usdc, index, value: toHex(amount, { size: 32 }) });
}
