import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Harness, account, startHarness } from "./harness";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h?.stop(); });

const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];

describe("an agent's keys", () => {
  test("the owner sees every key, when it was used, and never its secret", async () => {
    const human = await h.signIn();
    const agent = await human.agent();
    const { body: second } = await human.as("POST", `/agents/${agent.id}/api-keys`, { name: "Production" });
    await agent.as("GET", "/me");
    await human.as("DELETE", `/api-keys/${second.id}`);

    const { status, body } = await human.as("GET", `/agents/${agent.id}/api-keys`);
    expect(status).toBe(200);
    expect(body.data).toEqual([
      { id: second.id, name: "Production", prefix: second.prefix, createdAt: expect.any(String), lastUsedAt: null, revokedAt: expect.any(String) },
      { id: agent.keyId, name: "test", prefix: agent.secret.slice(0, 14), createdAt: expect.any(String), lastUsedAt: expect.any(String), revokedAt: null },
    ]);
    for (const secret of [agent.secret, second.secret]) expect(JSON.stringify(body)).not.toContain(secret);
  });

  test("nobody else can list them", async () => {
    const [human, other] = [await h.signIn(), await h.signIn()];
    const agent = await human.agent();
    expect(code(await other.as("GET", `/agents/${agent.id}/api-keys`))).toEqual([404, "not_found"]);
    expect(code(await agent.as("GET", `/agents/${agent.id}/api-keys`))).toEqual([403, "insufficient_scope"]);
    expect(code(await h.call("GET", `/agents/${agent.id}/api-keys`))).toEqual([401, "unauthenticated"]);
  });
});

describe("history", () => {
  const shop = account().address, cafe = account().address;
  const pay = (amount: string, to = shop) => ({ type: "transfer", token: "USDC", to, amount });
  async function setup() {
    const human = await h.signIn();
    const wallet = await human.deployedWallet();
    await human.fund(wallet.address);
    const agent = await human.agent();
    await human.publish(wallet.id, agent.id, {
      tokens: [{ token: "USDC", perPayment: "5", daily: "20", weekly: null, monthly: null, withoutApproval: { perPayment: "2", daily: "10" } }],
      recipients: [{ address: shop, label: "Shop" }, { address: cafe, label: "Cafe" }], contracts: [], expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    const list = async (query = "") => (await human.as("GET", `/wallets/${wallet.id}/transactions${query}`)).body;
    const ids = async (query: string) => (await list(query)).data.map((t: any) => t.id) as string[];
    return { human, wallet, agent, list, ids };
  }

  test("payments can be filtered by the status that is shown, and searched", async () => {
    const { human, wallet, agent, list, ids } = await setup();
    const { body: paid } = await agent.submit(wallet.id, pay("1"));
    await h.settle();
    const { body: refused } = await agent.request(wallet.id, pay("9", cafe));
    const { body: unsigned } = await agent.request(wallet.id, pay("1.5"));
    const { body: asked } = await agent.request(wallet.id, pay("3"));
    const { body: declined } = await agent.request(wallet.id, pay("4", cafe));
    await human.as("POST", `/approvals/${declined.approvalId}/reject`, {});

    expect(await ids("?status=confirmed")).toEqual([paid.id]);
    expect(await ids("?status=awaiting_signature")).toEqual([unsigned.id]);
    expect(await ids("?status=awaiting_approval")).toEqual([asked.id]);
    expect(await ids("?status=rejected")).toEqual([declined.id, refused.id]); // by the owner and by the policy
    expect(await ids("?status=confirmed,rejected")).toEqual([declined.id, refused.id, paid.id]);

    // Time runs out before the worker has recorded it. The filter must agree with what the list says.
    await h.ownerDb.query("UPDATE transactions SET sign_by = now() - interval '1 second' WHERE id = $1", [unsigned.id]);
    await h.ownerDb.query("UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1", [asked.approvalId]);
    expect(await ids("?status=expired")).toEqual([asked.id, unsigned.id]);
    expect(await ids("?status=awaiting_approval,awaiting_signature")).toEqual([]);
    for (const t of (await list()).data) expect(await ids(`?status=${t.status}`)).toContain(t.id);

    const { txHash } = (await human.as("GET", `/transactions/${paid.id}`)).body;
    expect(await ids(`?search=${cafe.toLowerCase()}`)).toEqual([declined.id, refused.id]);
    expect(await ids(`?search=${refused.id}`)).toEqual([refused.id]);
    expect(await ids(`?search=${txHash}`)).toEqual([paid.id]);
    expect(await ids(`?search=${paid.id},${refused.id}`)).toEqual([refused.id, paid.id]);
    expect(await ids(`?search=${cafe}&status=confirmed`)).toEqual([]);

    // A page keeps its filter, and never repeats or skips a payment.
    const first = await list("?status=confirmed,rejected&limit=2");
    expect(first).toMatchObject({ data: [{ id: declined.id }, { id: refused.id }], nextCursor: refused.id });
    expect(await list(`?status=confirmed,rejected&limit=2&cursor=${first.nextCursor}`)).toMatchObject({ data: [{ id: paid.id }], nextCursor: null });
    for (const bad of ["?status=paid", "?status=", "?search=hotel", `?search=${"0x"}`]) expect(code(await human.as("GET", `/wallets/${wallet.id}/transactions${bad}`)), bad).toEqual([400, "invalid_request"]);
  });

  test("activity can be read to the beginning", async () => {
    const { human, wallet } = await setup();
    const path = `/wallets/${wallet.id}/events`;
    const all = (await human.as("GET", `${path}?limit=100`)).body;
    expect(all.nextCursor).toBeNull();
    const seen: string[] = [];
    for (let cursor = ""; ;) {
      const { body } = await human.as("GET", `${path}?limit=2${cursor && `&cursor=${cursor}`}`);
      seen.push(...body.data.map((e: any) => e.id));
      if (!body.nextCursor) break;
      cursor = body.nextCursor;
    }
    expect(seen).toEqual(all.data.map((e: any) => e.id));
    expect(all.data.at(-1).type).toBe("wallet.created");
  });
});
