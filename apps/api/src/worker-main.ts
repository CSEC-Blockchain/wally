import { privateKeyToAccount } from "viem/accounts";
import { createChain, verifyChain } from "./chain";
import { workerConfig } from "./config";
import { createPool } from "./db";
import { createWorker } from "./worker";

const config = workerConfig();
await verifyChain(config);
const db = createPool(config.DATABASE_URL);
const relayer = privateKeyToAccount(config.RELAYER_PRIVATE_KEY);
const worker = createWorker({ db, chain: createChain(config), chainId: config.CHAIN_ID, relayer, webhooks: config.WEBHOOK_KEY && { key: config.WEBHOOK_KEY } });
if (!config.WEBHOOK_KEY) console.warn("WEBHOOK_KEY is not set, so no webhooks are sent.");
await worker.start();
console.log(`Wally worker on chain ${config.CHAIN_ID}, relayer ${relayer.address}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, async () => { await worker.stop(); await db.end(); });
