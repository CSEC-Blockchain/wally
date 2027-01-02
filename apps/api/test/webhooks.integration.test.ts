import { attachAgentSignature, agentTypedData, checkSalt, encodePolicyCall, encodeTransfer, predictRoles } from "@wally/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { LOW_GAS, recordGas } from "../src/monitoring";
import { RETRY_AFTER, signPayload } from "../src/webhooks";
import { type Harness, account, startHarness, startReceiver } from "./harness";

let h: Harness, receiver: Awaited<ReturnType<typeof startReceiver>>;
beforeAll(async () => { [h, receiver] = await Promise.all([startHarness(), startReceiver()]); });
afterAll(async () => { receiver?.stop(); await h?.stop(); });
beforeEach(async () => { receiver.state.answer = (res) => res.end(); receiver.state.got = []; await h.ownerDb.query("UPDATE webhook_deliveries SET status = 'cancelled' WHERE status = 'pending'"); });

const ALL = ["transaction.updated", "approval.created", "approval.decided", "wallet.updated", "policy.activated", "wallet.alert", "service.alert"];
const shop = account().address;
const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];
const pay = (amount: string) => ({ type: "transfer", token: "USDC", to: shop, amount });
type Human = Awaited<ReturnType<Harness["signIn"]>>;
const subscribe = async (human: Human, events = ALL) => (await human.as("POST", "/webhooks", { url: receiver.url, events })).body as { id: string; secret: string };
const worker = (over: { timeoutMs?: number } = {}) => h.newWorker(undefined, { ca: receiver.ca, ...over });
const deliver = async (w = worker()) => { while (await w.deliverOne!()); };
const deliveries = async (human: Human, id: string) => (await human.as("GET", `/webhooks/${id}/deliveries?limit=100`)).body.data;
const due = () => h.ownerDb.query("UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'");

async function setup() {
  const human = await h.signIn();
  const wallet = await human.deployedWallet();
  await human.fund(wallet.address);
  const agent = await human.agent();
  await human.publish(wallet.id, agent.id, {
    tokens: [{ token: "USDC", perPayment: "5", daily: "20", weekly: null, monthly: null, withoutApproval: { perPayment: "2", daily: "10" } }],
    recipients: [{ address: shop, label: "Shop" }], contracts: [], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
  return { human, wallet, agent };
}

describe("managing webhooks", () => {
  test("the secret is shown once and stored encrypted", async () => {
    const human = await h.signIn();
    const made = await human.as("POST", "/webhooks", { url: `${receiver.url}#part`, events: ["wallet.alert", "wallet.alert"] });
    expect(made).toMatchObject({ status: 201, body: { url: receiver.url, events: ["wallet.alert"], secret: expect.stringMatching(/^whsec_[\w-]{43}$/) } });
    const { secret, ...rest } = made.body;
    expect((await human.as("GET", "/webhooks")).body).toEqual({ data: [rest] });
    const { rows: [row] } = await h.ownerDb.query("SELECT * FROM webhooks WHERE id = $1", [rest.id]);
    expect(row.secret_encrypted.toString("latin1")).not.toContain(secret.slice(6));
  });

  test("bad addresses and events are refused", async () => {
    const human = await h.signIn();
    const add = (url: string, events: unknown = ["wallet.alert"]) => human.as("POST", "/webhooks", { url, events });
    for (const url of ["http://localhost/", "ftp://localhost/", "nonsense", "https://me:pass@localhost/", "https://10.0.0.1/", "https://169.254.169.254/latest", "https://[fd00::1]/", "https://does-not-exist.invalid/"]) {
      expect(code(await add(url)), url).toEqual([422, "invalid_url"]);
    }
    for (const events of [[], ["payment.made"], "wallet.alert"]) expect(code(await add(receiver.url, events))).toEqual([400, "invalid_request"]);
    for (let i = 0; i < 10; i++) expect((await add(receiver.url)).status).toBe(201);
    expect(code(await add(receiver.url))).toEqual([409, "too_many_webhooks"]);
  });

  test("only its owner can use a webhook, and never an agent", async () => {
    const [human, other] = [await h.signIn(), await h.signIn()];
    const agent = await human.agent();
    const { id } = await subscribe(human);
    await human.as("POST", `/webhooks/${id}/test`);
    const [delivery] = await deliveries(human, id);
    const requests = [["DELETE", `/webhooks/${id}`], ["POST", `/webhooks/${id}/test`], ["GET", `/webhooks/${id}/deliveries`], ["POST", `/webhook-deliveries/${delivery.id}/resend`]] as const;
    for (const [method, path] of requests) {
      expect(code(await other.as(method, path)), path).toEqual([404, "not_found"]);
      expect(code(await agent.as(method, path)), path).toEqual([403, "insufficient_scope"]);
      expect(code(await h.call(method, path)), path).toEqual([401, "unauthenticated"]);
    }
    for (const path of ["/webhooks", "/status", "/alerts"]) expect(code(await agent.as("GET", path)), path).toEqual([403, "insufficient_scope"]);
    expect((await other.as("GET", "/webhooks")).body.data).toEqual([]);
  });

  test("a deleted webhook gets nothing more, and its secret is gone", async () => {
    const human = await h.signIn();
    const { id } = await subscribe(human);
    await human.as("POST", `/webhooks/${id}/test`);
    expect((await human.as("DELETE", `/webhooks/${id}`)).status).toBe(204);
    await human.createWallet();
    await deliver();
    expect(receiver.state.got).toEqual([]);
    expect((await h.ownerDb.query("SELECT secret_encrypted FROM webhooks WHERE id = $1", [id])).rows[0].secret_encrypted).toBeNull();
    expect(code(await human.as("DELETE", `/webhooks/${id}`))).toEqual([404, "not_found"]);
  });

  test("without a key on the server, webhooks are off and everything else works", async () => {
    const human = await h.signIn(), key = h.config.WEBHOOK_KEY;
    h.config.WEBHOOK_KEY = undefined;
    try {
      expect(code(await human.as("POST", "/webhooks", { url: receiver.url, events: ALL }))).toEqual([503, "webhooks_off"]);
      expect((await human.as("GET", "/status")).body.webhooks.on).toBe(false);
      expect((await human.createWallet()).status).toBe(201);
    } finally { h.config.WEBHOOK_KEY = key; }
  });
});

describe("what is sent", () => {
  test("each step of a payment, signed, and only to those who asked", async () => {
    const { human, wallet, agent } = await setup();
    const { id, secret } = await subscribe(human);
    const quiet = await subscribe(human, ["policy.activated"]);
    const stranger = await h.signIn(), theirs = await subscribe(stranger);

    const { body: paid } = await agent.submit(wallet.id, pay("1"));
    await h.settle();
    const { body: refused } = await agent.request(wallet.id, pay("9"));
    const { body: unsigned } = await agent.request(wallet.id, pay("1"));
    await h.ownerDb.query("UPDATE transactions SET sign_by = now() WHERE id = $1", [unsigned.id]);
    await worker().expireUnsigned();
    await deliver();

    expect(await deliveries(human, quiet.id)).toEqual([]);
    expect(await deliveries(stranger, theirs.id)).toEqual([]);
    const steps = (payment: string) => receiver.state.got.filter((r) => r.event.data.transaction?.id === payment).map((r) => r.event.data.transaction.status).sort();
    expect(steps(paid.id)).toEqual(["awaiting_signature", "confirmed", "queued", "submitted"]);
    expect(steps(refused.id)).toEqual(["rejected"]);
    expect(steps(unsigned.id)).toEqual(["awaiting_signature", "expired"]);
    const last = receiver.state.got.find((r) => r.event.data.transaction?.status === "confirmed")!;
    expect(last.event).toEqual({
      id: expect.stringMatching(/^evt_/), type: "transaction.updated", createdAt: expect.any(String),
      data: { transaction: { id: paid.id, walletId: wallet.id, approvalId: null, status: "confirmed", source: "api", failureCode: null, reasons: [], txHash: expect.stringMatching(/^0x/) } },
    });
    for (const { headers, body } of receiver.state.got) {
      const at = Number(/^t=(\d+),/.exec(headers["wally-signature"] as string)![1]);
      expect(Math.abs(at - Date.now() / 1000)).toBeLessThan(60);
      expect(headers["wally-signature"]).toBe(signPayload(secret, at, body));
    }
    expect((await deliveries(human, id)).every((d: any) => d.status === "delivered" && d.responseCode === 200 && d.attempts === 1)).toBe(true);
  });

  test("a request for approval, the decision, and a new policy", async () => {
    const { human, wallet, agent } = await setup();
    await subscribe(human);
    const { body: asked } = await agent.request(wallet.id, pay("4"));
    await human.approve(asked.approvalId);
    await h.settle();
    const { body: declined } = await agent.request(wallet.id, pay("3"));
    await human.as("POST", `/approvals/${declined.approvalId}/reject`, {});
    await human.publish(wallet.id, agent.id, { tokens: [{ token: "USDC", perPayment: "5", daily: "20", weekly: null, monthly: null }], recipients: [{ address: shop, label: "" }], contracts: [], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    await deliver();
    const of = (type: string) => receiver.state.got.filter((r) => r.event.type === type).map((r) => r.event.data);
    expect(of("approval.created")).toMatchObject([{ approval: { id: asked.approvalId, status: "PENDING" } }, { approval: { id: declined.approvalId } }]);
    expect(of("approval.decided").map((d) => d.approval.status).sort()).toEqual(["APPROVED", "REJECTED"]);
    expect(of("transaction.updated").filter((d) => d.transaction.id === asked.id).map((d) => d.transaction.status).sort()).toEqual(["awaiting_approval", "confirmed", "queued", "submitted"]);
    expect(of("policy.activated")).toMatchObject([{ policy: { walletId: wallet.id, version: 2 } }]);
    expect(of("wallet.alert")).toEqual([]);
  });

  test("a payment made without Wally raises an alert that the owner can dismiss", async () => {
    const { human, wallet, agent } = await setup();
    await subscribe(human, ["wallet.alert"]);
    while (await worker().scan());
    const roles = predictRoles(84532, wallet.address), data = encodePolicyCall(1, encodeTransfer(84532, "USDC", shop, 1_000_000n)), salt = checkSalt("direct");
    await h.fork.send(attachAgentSignature(roles, data, salt, await agent.signer.signTypedData(agentTypedData(84532, roles, data, salt))));
    while (await worker().scan());
    while (await worker().scan()); // reading the same blocks again must not repeat it
    await deliver();
    expect(receiver.state.got.map((r) => r.event.data)).toEqual([{ alert: { code: "paid_without_wally", walletId: wallet.id, transactionId: expect.stringMatching(/^txn_/), approvalId: null, txHash: expect.any(String) } }]);
    const { body: { data: [alert, ...more] } } = await human.as("GET", "/alerts");
    expect(more).toEqual([]);
    expect(alert).toMatchObject({ code: "paid_without_wally", walletId: wallet.id, walletName: "Travel agent" });
    const other = await h.signIn();
    expect((await other.as("GET", "/alerts")).body.data).toEqual([]);
    expect(code(await other.as("POST", `/alerts/${alert.id}/dismiss`))).toEqual([404, "not_found"]);
    expect((await human.as("POST", `/alerts/${alert.id}/dismiss`)).status).toBe(204);
    expect((await human.as("GET", "/alerts")).body.data).toEqual([]);
  });

  test("a change that is undone sends nothing", async () => {
    const human = await h.signIn();
    const { id } = await subscribe(human);
    const key = "same-key-123";
    await human.createWallet("One", key);
    expect((await human.createWallet("Two", key)).status).toBe(409);
    expect(await deliveries(human, id)).toHaveLength(1);
  });
});

describe("delivery", () => {
  test("a broken receiver is tried again with the same message, then given up on, and can be sent again", async () => {
    const human = await h.signIn();
    const { id } = await subscribe(human);
    receiver.state.answer = (res) => { res.statusCode = 500; res.end(); };
    await human.as("POST", `/webhooks/${id}/test`);
    for (const [i, wait] of RETRY_AFTER.entries()) {
      await deliver();
      const [d] = await deliveries(human, id);
      expect(d).toMatchObject({ status: "pending", attempts: i + 1, responseCode: 500, error: "unexpected_status" });
      const seconds = (Date.parse(d.nextAttemptAt) - Date.now()) / 1000;
      expect(seconds).toBeGreaterThan(wait - 5); expect(seconds).toBeLessThanOrEqual(wait + 1);
      await due();
    }
    await deliver();
    const [failed] = await deliveries(human, id);
    expect(failed).toMatchObject({ status: "failed", attempts: RETRY_AFTER.length + 1, nextAttemptAt: null });
    expect((await human.as("GET", "/status")).body.webhooks).toEqual({ on: true, waiting: 0, failed: 1 });
    expect(new Set(receiver.state.got.map((r) => r.body)).size).toBe(1);

    receiver.state.answer = (res) => res.end();
    expect(await human.as("POST", `/webhook-deliveries/${failed.id}/resend`)).toMatchObject({ status: 202, body: { status: "pending" } });
    expect(code(await human.as("POST", `/webhook-deliveries/${failed.id}/resend`))).toEqual([409, "delivery_pending"]);
    await deliver();
    expect(await deliveries(human, id)).toMatchObject([{ status: "delivered", eventId: failed.eventId }]);
  });

  test("redirects are not followed, and slow or unsafe receivers fail", async () => {
    const human = await h.signIn();
    const { id } = await subscribe(human);
    const attempt = async (w = worker()) => { await human.as("POST", `/webhooks/${id}/test`); await deliver(w); return (await deliveries(human, id))[0]; };
    receiver.state.answer = (res) => { res.writeHead(302, { location: receiver.url }); res.end(); };
    expect(await attempt()).toMatchObject({ status: "pending", responseCode: 302 });
    expect(receiver.state.got).toHaveLength(1);
    receiver.state.answer = () => {}; // never answers
    expect(await attempt(worker({ timeoutMs: 300 }))).toMatchObject({ status: "pending", responseCode: null, error: "timeout" });
    expect(await attempt(h.newWorker())).toMatchObject({ error: "connection_failed" }); // a certificate nobody vouches for
    // The name led somewhere allowed when it was added, and does not any more.
    await h.ownerDb.query("UPDATE webhooks SET url = 'https://127.0.0.2/' WHERE id = $1", [id]);
    expect(await attempt()).toMatchObject({ error: "address_not_allowed" });
  });

  test("a worker that stops halfway loses nothing, and two never send the same message", async () => {
    const human = await h.signIn();
    const { id } = await subscribe(human);
    for (let i = 0; i < 6; i++) await human.as("POST", `/webhooks/${id}/test`);
    await h.ownerDb.query("UPDATE webhook_deliveries SET attempts = 1, locked_until = now() + interval '20 seconds' WHERE id = (SELECT id FROM webhook_deliveries WHERE webhook_id = $1 LIMIT 1)", [id]);
    await Promise.all([deliver(), deliver(), deliver()]);
    expect(receiver.state.got).toHaveLength(5); // the sixth belongs to the worker that stopped
    await h.ownerDb.query("UPDATE webhook_deliveries SET locked_until = now() - interval '1 second' WHERE locked_until IS NOT NULL");
    await deliver();
    expect(new Set(receiver.state.got.map((r) => r.event.id)).size).toBe(6);
    expect(receiver.state.got).toHaveLength(6);
  });

  test("a receiver that never answers does not hold up a payment, and the worker stops at once", async () => {
    const { human, wallet, agent } = await setup();
    const { id } = await subscribe(human);
    receiver.state.answer = () => {};
    for (let i = 0; i < 4; i++) await human.as("POST", `/webhooks/${id}/test`);
    const running = worker({ timeoutMs: 3_000 });
    await running.start();
    while (receiver.state.got.length < 3) await new Promise((r) => setTimeout(r, 50));
    const { body: paid } = await agent.submit(wallet.id, pay("1"));
    let status = "";
    for (let i = 0; i < 40 && status !== "confirmed"; i++) { await new Promise((r) => setTimeout(r, 100)); status = (await agent.as("GET", `/transactions/${paid.id}`)).body.status; }
    expect(status).toBe("confirmed");
    expect((await human.as("GET", "/status")).body).toMatchObject({ worker: { running: true }, chain: { blocksBehind: 0 }, gas: { low: false }, stuckPayments: 0 });
    const start = Date.now();
    await running.stop();
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});

describe("service status", () => {
  test("low gas is announced once to everyone, and again after a refill", async () => {
    const [a, b] = [await h.signIn(), await h.signIn()];
    const [one, two] = [await subscribe(a, ["service.alert"]), await subscribe(b, ["service.alert"])];
    await worker().heartbeat();
    for (const balance of [LOW_GAS, LOW_GAS - 1n, 0n]) await recordGas(h.db, 84532, balance);
    expect((await a.as("GET", "/status")).body.gas).toEqual({ balance: "0", low: true });
    expect(await deliveries(a, one.id)).toHaveLength(1);
    expect(await deliveries(b, two.id)).toHaveLength(1);
    await recordGas(h.db, 84532, LOW_GAS * 2n); await recordGas(h.db, 84532, 0n);
    expect(await deliveries(a, one.id)).toHaveLength(2);
    await worker().checkGas();
  });

  test("a stopped worker and a stuck payment are reported", async () => {
    const { human, wallet, agent } = await setup();
    await agent.submit(wallet.id, pay("1"));
    await h.ownerDb.query("UPDATE transactions SET updated_at = now() - interval '5 minutes' WHERE wallet_id = $1", [wallet.id]);
    await h.ownerDb.query("UPDATE service_status SET worker_seen_at = now() - interval '5 minutes'");
    expect((await human.as("GET", "/status")).body).toMatchObject({ worker: { running: false }, stuckPayments: 1 });
    await h.settle();
  });
});
