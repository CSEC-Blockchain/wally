import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { anvilBin, freePort, startFork } from "./fork";

/*
 * The setup that every fork test depends on, against a network that misbehaves.
 * That network is a local chain, so these tests ask nothing of the public one.
 */

const open: (() => void)[] = [];
let upstream: string;
let chain: ChildProcess | undefined;
beforeAll(async () => {
  const port = await freePort();
  chain = spawn(process.execPath, [anvilBin, "--port", String(port), "--chain-id", "84532", "--silent"], { stdio: "ignore" });
  upstream = `http://127.0.0.1:${port}`;
  await vi.waitFor(() => ask('{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}'), { timeout: 10_000 });
});
afterAll(() => { chain?.kill("SIGINT"); });
afterEach(() => { for (const close of open.splice(0)) close(); });

const ask = (body: string) => fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });

/** Stands between a fork and that chain. "wait" accepts a request and never answers it, "refuse" is what a rate limit does. */
async function network(rule: () => "answer" | "wait" | "refuse") {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const what = rule();
    if (what === "wait") return;
    if (what === "refuse") return void res.writeHead(429, { "content-type": "application/json" }).end('{"code":-32007,"message":"25/second request limit reached"}');
    const reply = await ask(body);
    res.writeHead(reply.status, { "content-type": "application/json" }).end(await reply.text());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  open.push(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("three forks starting together get through a limit of 25 requests a second, without a restart", async () => {
  let second = 0, count = 0;
  const forkUrl = await network(() => {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) { second = now; count = 0; }
    return ++count <= 25 ? "answer" : "refuse";
  });
  const warnings = vi.spyOn(console, "warn");
  const forks = await Promise.allSettled([1, 2, 3].map(() => startFork({ forkUrl, cache: false })));
  for (const fork of forks) if (fork.status === "fulfilled") fork.value.stop(); // even when another one failed
  expect(forks.map((f) => f.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
  expect(warnings).not.toHaveBeenCalled();
  warnings.mockRestore();
}, 60_000);

test("a network that refuses everything for 8 seconds is waited for, not given up on", async () => {
  const began = Date.now();
  const forkUrl = await network(() => Date.now() - began < 8_000 ? "refuse" : "answer");
  const warnings = vi.spyOn(console, "warn");
  (await startFork({ forkUrl, cache: false })).stop();
  expect(warnings).not.toHaveBeenCalled();
  warnings.mockRestore();
}, 60_000);

test("a network that stalls once is tried again, and the second fork works", async () => {
  const began = Date.now();
  const forkUrl = await network(() => Date.now() - began < 6_000 ? "wait" : "answer");
  const fork = await startFork({ forkUrl, patience: 6_000, cache: false });
  try { expect(await fork.client.getChainId()).toBe(84532); } finally { fork.stop(); }
});

test("a network that never answers fails with a reason, not a silent timeout", async () => {
  const forkUrl = await network(() => "wait");
  await expect(startFork({ forkUrl, patience: 1_500 })).rejects.toThrow(/No fork of Base Sepolia after 2 attempts.*not ready after 1\.5 s/s);
});

test("a fork that cannot start reports what anvil said", async () => {
  await expect(startFork({ forkUrl: "http://127.0.0.1:9", block: "1000", patience: 10_000 })).rejects.toThrow(/Connection refused/);
});
