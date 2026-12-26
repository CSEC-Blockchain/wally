import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { startFork } from "./fork";

/* The setup that every fork test depends on, against a network that does not answer. */

let server: Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); });

/** Stands between the fork and the real network. While `answer` returns false, requests are accepted and then left waiting. */
async function network(answer: () => boolean) {
  const real = process.env.FORK_RPC_URL ?? "https://sepolia.base.org";
  server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (!answer()) return;
    const reply = await fetch(real, { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => null);
    res.writeHead(reply?.status ?? 502, { "content-type": "application/json" }).end(reply ? await reply.text() : "");
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("a network that stalls once is tried again, and the second fork works", async () => {
  const began = Date.now();
  const forkUrl = await network(() => Date.now() - began > 7_000);
  const fork = await startFork({ forkUrl, patience: 7_000 });
  try { expect(await fork.client.getChainId()).toBe(84532); } finally { fork.stop(); }
});

test("a network that never answers fails with a reason, not a silent timeout", async () => {
  const forkUrl = await network(() => false);
  await expect(startFork({ forkUrl, patience: 1_500 })).rejects.toThrow(/No fork of Base Sepolia after 2 attempts.*not ready after 1\.5 s/s);
});

test("a fork that cannot start reports what anvil said", async () => {
  await expect(startFork({ forkUrl: "http://127.0.0.1:9", block: "1000", patience: 10_000 })).rejects.toThrow(/Connection refused/);
});
