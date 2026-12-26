import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createApp } from "./app";
import { createChain, verifyChain } from "./chain";
import { apiConfig } from "./config";
import { createPool } from "./db";

const config = apiConfig();
if (process.env.RELAYER_PRIVATE_KEY) console.warn("RELAYER_PRIVATE_KEY is set but the API does not use it. Give it to the worker only.");
await verifyChain(config);
const db = createPool(config.DATABASE_URL);
const app = createApp({
  db, chain: createChain(config), config,
  clientIp: (c) => (config.TRUST_PROXY && c.req.header("x-forwarded-for")?.split(",")[0]?.trim()) || getConnInfo(c).remote.address || "unknown",
});
const server = serve({ fetch: app.fetch, port: config.PORT }, ({ port }) => console.log(`Wally API on port ${port}, chain ${config.CHAIN_ID}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close(() => void db.end()));
