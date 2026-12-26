import { privateKeyToAccount } from "viem/accounts";
import { createChain, verifyChain } from "./chain";
import { workerConfig } from "./config";
import { createPool } from "./db";
import { createWorker } from "./worker";

const config = workerConfig();
await verifyChain(config);
const db = createPool(config.DATABASE_URL);
const relayer = privateKeyToAccount(config.RELAYER_PRIVATE_KEY);
const worker = createWorker({ db, chain: createChain(config), chainId: config.CHAIN_ID, relayer });
await worker.start();
console.log(`Wally worker on chain ${config.CHAIN_ID}, relayer ${relayer.address}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, async () => { await worker.stop(); await db.end(); });
