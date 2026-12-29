import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { encodePolicyCall, encodeTransfer } from "@wally/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import { type Payment, type Settings, createWally } from "../../../examples/agent-payment/src/wally";
import { type Harness, account, startHarness } from "./harness";

/* The example agent is what developers copy, so it has to be right when Wally misbehaves too. */
let h: Harness, settings: Settings, stop: () => void;
const shop = account().address, stranger = account().address;
const pay = (key: string, amount = "1") => ({ to: shop, amount, token: "USDC" as const, key });
let signed = 0;
/** Changes replies on their way to the agent, or loses them. */
let tamper: null | ((path: string, body: any) => unknown) = null;

beforeAll(async () => {
  h = await startHarness();
  const human = await h.signIn(), wallet = await human.deployedWallet(), agent = await human.agent();
  await human.fund(wallet.address);
  await human.publish(wallet.id, agent.id, {
    tokens: [{ token: "USDC", perPayment: "5", daily: "20", weekly: null, monthly: null, withoutApproval: { perPayment: "2", daily: "10" } }],
    recipients: [{ address: shop, label: "Shop" }], contracts: [], expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const server = serve({ port: 0, hostname: "127.0.0.1", fetch: async (request: Request) => {
    const res = await h.app.fetch(request);
    if (!tamper) return res;
    const changed = tamper(new URL(request.url).pathname, await res.json());
    return changed === null ? new Response("lost", { status: 502 }) : Response.json(changed, { status: res.status });
  } });
  await new Promise((r) => server.once("listening", r));
  stop = () => server.close();
  settings = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: agent.secret, walletId: wallet.id, walletAddress: wallet.address,
    signer: { address: agent.signer.address, signTypedData: (async (d: never) => { signed++; return agent.signer.signTypedData(d); }) as Settings["signer"]["signTypedData"] },
  };
});
afterAll(async () => { stop?.(); await h?.stop(); });

test("pays, reports a refusal, and leaves the rest to the owner", async () => {
  const wally = createWally(settings);
  const paid = await wally.pay(pay("invoice-1"));
  expect(paid.status).toBe("queued");
  await h.settle();
  const seen: string[] = [];
  expect(await wally.wait(paid.id, { onChange: (p) => seen.push(p.status) })).toMatchObject({ status: "confirmed", txHash: expect.stringMatching(/^0x/) });
  expect(seen).toEqual(["confirmed"]);
  expect((await wally.pay(pay("invoice-1"))).id).toBe(paid.id);
  expect(await wally.pay(pay("invoice-2", "9"))).toMatchObject({ status: "rejected", decision: { reasons: [{ code: "over_payment_limit" }] } });
  expect(await wally.wait((await wally.pay(pay("invoice-3", "4"))).id, { seconds: 0 })).toMatchObject({ status: "awaiting_approval" });
  await expect(wally.pay(pay("invoice-1", "2"))).rejects.toMatchObject({ code: "idempotency_conflict" });
});

test("signs nothing but the payment it asked for", async () => {
  const wally = createWally(settings), before = signed;
  const lies: [string, (body: any) => void][] = [
    ["recipient", (b) => { b.typedData.message.data = encodePolicyCall(1, encodeTransfer(84532, "USDC", stranger, 1_000_000n)); }],
    ["amount", (b) => { b.typedData.message.data = encodePolicyCall(1, encodeTransfer(84532, "USDC", shop, 2_000_000n)); }],
    ["wallet", (b) => { b.typedData.domain.verifyingContract = stranger; }],
    ["network", (b) => { b.typedData.domain.chainId = 8453; }],
    ["salt", (b) => { b.typedData.message.salt = `0x${"1".repeat(64)}`; }],
    ["nothing", (b) => { b.typedData = null; }],
  ];
  for (const [what, change] of lies) {
    tamper = (path, body) => { if (path.endsWith("/transactions")) change(body); return body; };
    await expect(wally.pay(pay(`lie-about-${what}`)), what).rejects.toMatchObject({ code: "unexpected_payload" });
  }
  tamper = null;
  expect(signed).toBe(before);
});

test("a lost answer does not lose the payment or pay twice", async () => {
  const lost = new Set<string>();
  tamper = (path, body) => { const step = path.endsWith("/signature") ? "signature" : "request"; if (lost.has(step)) return body; lost.add(step); return null; };
  const paid: Payment = await createWally(settings).pay(pay("invoice-4"));
  tamper = null;
  expect([...lost]).toEqual(["request", "signature"]);
  await h.settle();
  expect((await createWally(settings).get(paid.id)).status).toBe("confirmed");
  expect((await h.db.query("SELECT FROM transactions WHERE idempotency_key = 'invoice-4'")).rowCount).toBe(1);
});
