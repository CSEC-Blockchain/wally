import {
  type SafeTx, agentTypedData, approvalKey, attachAgentSignature, buildSafeTx, checkSalt, describeSafeTx, encodeApproval, encodeApprovedCall, encodePolicyCall, encodeSafeExecution, encodeTransfer,
  getNetwork, predictRoles, readSafe, readTokenBalance, safeTypedData,
} from "@wally/shared";
import { giveUsdc } from "@wally/shared/testing";
import { type Address, type Hex, encodeFunctionData, parseAbi } from "viem";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseSafeTx } from "../src/delegations";
import { type Harness, account, startHarness } from "./harness";

/* Real Postgres, the API, the worker and a local copy of Base Sepolia. */

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h?.stop(); });

const HOUR = 3_600_000;
const WETH: Address = "0x4200000000000000000000000000000000000006";
const shop = account().address;
const units = (n: number) => BigInt(Math.round(n * 1e6));
const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code];
const ago = "now() - interval '1 second'";
/** Alone: 5 a payment, 6 a day. With approval: 8 a payment. In total: 20 a day. */
const rules = (over: object = {}) => ({
  tokens: [{ token: "USDC", perPayment: "8", daily: "20", weekly: null, monthly: null, withoutApproval: { perPayment: "5", daily: "6" } }], recipients: [{ address: shop, label: "Shop" }],
  contracts: [{ address: WETH, label: "WETH", methods: ["withdraw(uint256)"], needsApproval: true }], expiresAt: new Date(Date.now() + 30 * 24 * HOUR).toISOString(), ...over,
});
const pay = (amount: string, over: object = {}) => ({ type: "transfer", token: "USDC", to: shop, amount, ...over });
const held = () => readTokenBalance(h.chain, 84532, "USDC", shop);

type Human = Awaited<ReturnType<Harness["signIn"]>>;
type Agent = Awaited<ReturnType<Human["agent"]>>;
async function setup(over: object = {}) {
  const human = await h.signIn();
  const wallet = await human.deployedWallet();
  await human.fund(wallet.address);
  const agent = await human.agent();
  expect((await human.publish(wallet.id, agent.id, rules(over))).body).toMatchObject({ status: "active", version: 1 });
  const ask = async (json: object = pay("8")) => {
    const res = await agent.request(wallet.id, json);
    expect(res, JSON.stringify(res.body)).toMatchObject({ status: 201, body: { status: "awaiting_approval" } });
    return res.body.approvalId as string;
  };
  const read = async (id: string) => (await human.as("GET", `/approvals/${id}`)).body;
  const events = async (id: string) => ((await human.as("GET", `/wallets/${wallet.id}/events`)).body.data as any[]).filter((e) => e.data.approvalId === id).reverse().map((e) => `${e.actor} ${e.type}`);
  const budget = async () => { const b = (await human.as("GET", `/wallets/${wallet.id}/policy`)).body.budgets[0]; return { today: b.windows[0], alone: b.withoutApproval }; };
  /** The owner's signature, taken out of the database as a thief could. */
  const stolen = async (id: string) => {
    const { rows: [o] } = await h.ownerDb.query("SELECT safe_tx, signature FROM owner_actions WHERE approval_id = $1", [id]);
    return encodeSafeExecution(wallet.address, parseSafeTx(o.safe_tx), `0x${o.signature.toString("hex")}`);
  };
  return { human, wallet, agent, ask, read, events, budget, stolen, safe: wallet.address as Address };
}
async function direct(agent: Agent, safe: Address, data: Hex) {
  const roles = predictRoles(84532, safe), salt = checkSalt(`direct-${Math.random()}`);
  return (await h.fork.send(attachAgentSignature(roles, data, salt, await agent.signer.signTypedData(agentTypedData(84532, roles, data, salt))))).status;
}
const directly = (agent: Agent, safe: Address, amount: number) => direct(agent, safe, encodePolicyCall(1, encodeTransfer(84532, "USDC", shop, units(amount))));
const nonceOf = async (safe: Address) => { const s = await readSafe(h.chain, safe); return s.deployed ? s.nonce : 0n; };
const asOwner = async (human: Human, safe: Address, tx: SafeTx) => (await h.fork.send(encodeSafeExecution(safe, tx, await human.owner.signTypedData(safeTypedData(84532, safe, tx))))).status;
const scan = async () => { while (await h.newWorker().scan()); await h.settle(); };
const atTime = async <T>(seconds: number, run: () => Promise<T>) => {
  const id = await h.fork.client.snapshot();
  await h.fork.client.setNextBlockTimestamp({ timestamp: BigInt(seconds) });
  await h.fork.client.mine({ blocks: 1 });
  try { return await run(); } finally { await h.fork.client.revert({ id }); }
};
const now = () => Math.floor(Date.now() / 1000);

describe("asking", () => {
  test("request, inspect, sign, pay, and a full history", async () => {
    const w = await setup(), before = await held();
    await scan();
    const { status, body } = await w.agent.request(w.wallet.id, { ...pay("8"), reason: "Invoice 42" });
    expect([status, body]).toMatchObject([201, { status: "awaiting_approval", typedData: null, decision: { outcome: "REQUIRES_APPROVAL", reasons: [{ code: "over_alone_payment" }, { code: "over_alone_limit" }] } }]);
    const id = body.approvalId, call = encodeTransfer(84532, "USDC", shop, units(8));
    const shown = await w.read(id);
    expect(shown).toMatchObject({
      status: "PENDING", agentId: w.agent.id, agentAddress: w.agent.signer.address, policyVersion: 1, reason: "Invoice 42", request: { type: "transfer", token: "USDC", to: shop, amount: "8" },
      call: { ...call, value: "0" }, decision: { outcome: "REQUIRES_APPROVAL" }, signatureLive: false, safeTxHash: null, txHash: null,
    });
    expect(Date.parse(shown.expiresAt) - Date.now()).toBeGreaterThan(23.9 * HOUR);
    expect((await w.agent.as("GET", `/approvals/${id}`)).body).toEqual(shown);
    expect((await w.budget()).today.reserved).toBe("0"); // asking blocks nothing

    const prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    expect(describeSafeTx(parseSafeTx(prepared.safeTx), { chainId: 84532, safe: w.safe, owner: w.human.owner.address, allowances: {} }))
      .toMatchObject({ kind: "approval", agent: w.agent.signer.address, version: 1, request: approvalKey(id), call, transfer: { token: "USDC", to: shop, amount: units(8) }, deadline: Date.parse(prepared.validUntil) / 1000 });
    expect(Date.parse(prepared.validUntil) - Date.now()).toBeLessThanOrEqual(31 * 60_000);

    expect(await w.human.approve(id)).toMatchObject({ status: 202, body: { status: "APPROVED" } });
    expect(await w.budget()).toMatchObject({ today: { reserved: "8", available: "12" }, alone: { reserved: "0", available: "6" } });
    await h.settle();
    const done = await w.read(id);
    expect(done).toMatchObject({ status: "EXECUTED", failureCode: null, signatureLive: false, txHash: expect.stringMatching(/^0x/) });
    expect(await held() - before).toBe(units(8));
    expect(await w.budget()).toMatchObject({ today: { spent: "8", reserved: "0", available: "12" }, alone: { spent: "0", available: "6" } });
    expect((await w.agent.as("GET", `/transactions/${body.id}`)).body).toMatchObject({ status: "confirmed", txHash: done.txHash, approvalId: id });
    expect(await w.events(id)).toEqual(["agent approval.requested", "user approval.approved", "system approval.execution_attempted", "system approval.executed"]);
    await scan();
    expect((await w.human.as("GET", `/wallets/${w.wallet.id}/transactions`)).body.data).toHaveLength(1); // not also reported as made without asking
  });

  test("a contract call that needs approval is stored and run exactly as asked", async () => {
    const w = await setup(), data = encodeFunctionData({ abi: parseAbi(["function withdraw(uint256)"]), args: [0n] });
    const id = await w.ask({ type: "call", to: WETH.toLowerCase(), data });
    expect(await w.read(id)).toMatchObject({ call: { to: WETH, data, value: "0" }, decision: { reasons: [{ code: "contract_needs_approval" }] } });
    await w.human.approve(id);
    await h.settle();
    expect((await w.read(id)).status).toBe("EXECUTED");
  });

  test("an agent can ask for approval of a payment it could make alone", async () => {
    const w = await setup();
    expect((await w.agent.request(w.wallet.id, pay("1"))).body.status).toBe("awaiting_signature");
    const id = await w.ask({ ...pay("1"), requireApproval: true });
    expect((await w.read(id)).decision.reasons).toMatchObject([{ code: "approval_requested" }]);
    await w.human.approve(id);
    await h.settle();
    expect((await w.read(id)).status).toBe("EXECUTED");
  });

  test("the policy is not negotiable: what it refuses never reaches the owner", async () => {
    const w = await setup();
    for (const [json, reason] of [[pay("8.000001"), "over_payment_limit"], [pay("8", { to: account().address }), "recipient_not_approved"], [pay("8", { token: "EURC" }), "token_not_approved"],
      [{ type: "call", to: WETH, data: "0xd0e30db0" }, "method_not_approved"], [{ type: "call", to: w.safe, data: "0x610b5925" }, "contract_not_approved"]] as const) {
      const { body } = await w.agent.request(w.wallet.id, { ...json, requireApproval: true });
      expect([body.status, body.approvalId, body.decision.reasons.map((r: any) => r.code)]).toEqual(["rejected", null, expect.arrayContaining([reason])]);
    }
    expect((await w.human.as("GET", `/approvals?walletId=${w.wallet.id}`)).body.data).toEqual([]);
  });

  test("text and times are checked, and hidden characters are refused", async () => {
    const w = await setup(), at = (ms: number) => new Date(Date.now() + ms).toISOString();
    for (const reason of ["", "x".repeat(501), "two\nlines", "evil\u202Etxt", "zero\u200Bwidth", "nul\u0000"]) expect(code(await w.agent.request(w.wallet.id, { ...pay("8"), reason })), JSON.stringify(reason)).toEqual([400, "invalid_request"]);
    for (const wait of [-HOUR, HOUR / 12, 8 * 24 * HOUR]) expect(code(await w.agent.request(w.wallet.id, { ...pay("8"), approvalExpiresAt: at(wait) }))).toEqual([422, "invalid_expiry"]);
    expect(code(await w.agent.request(w.wallet.id, { ...pay("8"), status: "APPROVED" }))).toEqual([400, "invalid_request"]);
    const until = at(HOUR), id = await w.ask({ ...pay("8"), approvalExpiresAt: until });
    expect(Math.abs(Date.parse((await w.read(id)).expiresAt) - Date.parse(until))).toBeLessThan(2000);
  });

  test("duplicates: one key is one request, the same payment waits once, and five wait at most", async () => {
    const w = await setup();
    const same = await Promise.all(Array.from({ length: 6 }, () => w.agent.request(w.wallet.id, { ...pay("8"), reason: "a" }, "invoice-0042")));
    expect(new Set(same.map((r) => r.body.approvalId)).size).toBe(1);
    expect(code(await w.agent.request(w.wallet.id, { ...pay("8"), reason: "b" }, "invoice-0042"))).toEqual([409, "idempotency_conflict"]);
    const again = await w.agent.request(w.wallet.id, pay("8"));
    expect([code(again), again.body.error.details.approvalId]).toEqual([[409, "approval_exists"], same[0]!.body.approvalId]);
    const more = await Promise.all(["7", "7.1", "7.2", "7.3", "7.4", "7.5"].map((a) => w.agent.request(w.wallet.id, pay(a))));
    expect(more.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 409, 409]);
    expect(code(more.find((r) => r.status === 409)!)).toEqual([409, "too_many_approvals"]);
    await w.human.as("POST", `/approvals/${same[0]!.body.approvalId}/reject`, {});
    await w.ask(); // a decided request frees its place
  });
});

describe("who decides", () => {
  test("an agent cannot approve, reject or prepare, by any route", async () => {
    const w = await setup(), id = await w.ask();
    const prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    const forged = await w.agent.signer.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    const input = { safeTxHash: prepared.safeTxHash, signature: forged };
    for (const [path, json] of [["prepare"], ["approve", input], ["reject", {}]] as [string, object?][]) expect([path, ...code(await w.agent.as("POST", `/approvals/${id}/${path}`, json))]).toEqual([path, 403, "insufficient_scope"]);
    // The agent's signature sent through the owner's own session, and one from anyone else.
    for (const signature of [forged, await account().signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)))]) expect(code(await w.human.as("POST", `/approvals/${id}/approve`, { ...input, signature }))).toEqual([422, "invalid_signature"]);
    const { rows: [action] } = await h.db.query("SELECT id FROM owner_actions WHERE approval_id = $1", [id]);
    for (const path of ["prepare", "cancel"]) expect(code(await w.human.as("POST", `/owner-actions/${action.id}/${path}`))).toEqual([409, "use_approval"]);
    expect(code(await w.human.as("POST", `/owner-actions/${action.id}/signature`, input))).toEqual([409, "use_approval"]);
    expect((await w.read(id)).status).toBe("PENDING");
  });

  test("other people and other agents cannot see or touch a request", async () => {
    const w = await setup(), other = await setup(), id = await w.ask();
    const colleague = await w.human.agent();
    for (const who of [other.human, other.agent, colleague]) expect(code(await who.as("GET", `/approvals/${id}`))).toEqual([404, "not_found"]);
    for (const [path, json] of [["prepare"], ["approve", { safeTxHash: `0x${"11".repeat(32)}`, signature: `0x${"11".repeat(65)}` }], ["reject", {}], ["cancel"]] as [string, object?][]) expect([path, ...code(await other.human.as("POST", `/approvals/${id}/${path}`, json))]).toEqual([path, 404, "not_found"]);
    for (const who of [other.agent, colleague]) expect((await who.as("POST", `/approvals/${id}/cancel`)).status).toBe(404);
    expect((await other.human.as("GET", "/approvals")).body.data).toEqual([]);
    expect(code(await other.human.as("GET", `/approvals?walletId=${w.wallet.id}`))).toEqual([404, "not_found"]);
    expect((await h.call("GET", `/approvals/${id}`)).status).toBe(401);
  });

  test("a rejected request is final and leaves nothing to run", async () => {
    const w = await setup(), id = await w.ask(), prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    expect((await w.human.as("POST", `/approvals/${id}/reject`, { note: "Too much" })).body).toMatchObject({ status: "REJECTED", note: "Too much", signatureLive: false });
    const signature = await w.human.owner.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    for (const [path, json] of [["prepare"], ["approve", { safeTxHash: prepared.safeTxHash, signature }], ["reject", {}], ["cancel"]] as [string, object?][]) expect([path, ...code(await w.human.as("POST", `/approvals/${id}/${path}`, json))]).toEqual([path, 409, "approval_wrong_status"]);
    expect((await w.agent.as("GET", `/transactions/${(await w.read(id)).transactionId}`)).body.status).toBe("rejected");
    expect(await directly(w.agent, w.safe, 8)).toBe("reverted");
    expect(await w.events(id)).toEqual(["agent approval.requested", "user approval.rejected"]);
  });

  test("the agent can withdraw only what is undecided, and the owner can stop what is not sent", async () => {
    const w = await setup(), a = await w.ask(), before = await held();
    expect((await w.agent.as("POST", `/approvals/${a}/cancel`)).body).toMatchObject({ status: "CANCELLED", failureCode: "withdrawn_by_agent" });
    const b = await w.ask();
    await w.human.approve(b);
    expect(code(await w.agent.as("POST", `/approvals/${b}/cancel`))).toEqual([409, "approval_wrong_status"]);
    expect((await w.human.as("POST", `/approvals/${b}/cancel`)).body).toMatchObject({ status: "CANCELLED", failureCode: "cancelled_by_owner", signatureLive: true });
    await h.settle();
    expect(await held()).toBe(before);
    const { rows: [action] } = await h.db.query("SELECT status, signature FROM owner_actions WHERE approval_id = $1", [b]);
    expect(action).toEqual({ status: "cancelled", signature: null }); // Wally's copy is gone
    expect((await w.budget()).today).toMatchObject({ reserved: "0", available: "20" });
  });
});

describe("the exact transaction", () => {
  test("a signature for anything else is refused", async () => {
    const w = await setup(), [a, b] = [await w.ask(), await w.ask(pay("7"))];
    const first = (await w.human.as("POST", `/approvals/${a}/prepare`)).body, second = (await w.human.as("POST", `/approvals/${b}/prepare`)).body;
    const sign = (tx: SafeTx) => w.human.owner.signTypedData(safeTypedData(84532, w.safe, tx));
    const forB = await sign(parseSafeTx(second.safeTx));
    expect(code(await w.human.as("POST", `/approvals/${a}/approve`, { safeTxHash: second.safeTxHash, signature: forB }))).toEqual([409, "approval_changed"]);
    expect(code(await w.human.as("POST", `/approvals/${a}/approve`, { safeTxHash: first.safeTxHash, signature: forB }))).toEqual([422, "invalid_signature"]);
    const larger = encodeApproval({ chainId: 84532, safe: w.safe, agent: w.agent.signer.address, version: 1, request: approvalKey(a), deadline: Date.parse(first.validUntil) / 1000, call: encodeTransfer(84532, "USDC", shop, units(7.5)) }, 1n);
    expect(code(await w.human.as("POST", `/approvals/${a}/approve`, { safeTxHash: first.safeTxHash, signature: await sign(larger) }))).toEqual([422, "invalid_signature"]);
  });

  test("a changed database cannot change what runs, and APPROVED there is not permission", async () => {
    const w = await setup(), before = await held(), id = await w.ask();
    // The application's own role cannot edit a request, skip a step or undo a decision.
    for (const set of ["call_data = '\\x00'", "expires_at = now() + interval '1 year'", "agent_id = 'x'", "reason = 'x'"]) await expect(h.db.query(`UPDATE approvals SET ${set} WHERE id = $1`, [id]), set).rejects.toThrow(/permission denied/);
    await expect(h.db.query("DELETE FROM approvals")).rejects.toThrow(/permission denied/);
    await expect(h.db.query("UPDATE transactions SET request = '{}', amount = 1")).rejects.toThrow(/permission denied/);
    await expect(h.db.query("UPDATE approvals SET status = 'EXECUTED' WHERE id = $1", [id])).rejects.toThrow(/cannot go from PENDING to EXECUTED/);
    await expect(h.db.query("UPDATE approvals SET status = 'APPROVED' WHERE id = $1", [id])).rejects.toThrow(/check constraint/);

    // Someone who controls the whole database writes a complete approval, with a signature that is not the owner's.
    const prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    const fake = await account().signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    await h.ownerDb.query("UPDATE approvals a SET status = 'APPROVED', decided_by = (SELECT id FROM users LIMIT 1), decided_at = now(), signed_until = o.valid_until, safe_tx_hash = o.safe_tx_hash FROM owner_actions o WHERE o.approval_id = a.id AND a.id = $1", [id]);
    const { rows: [o] } = await h.ownerDb.query("UPDATE owner_actions SET status = 'queued', signature = $2 WHERE approval_id = $1 RETURNING id", [id, Buffer.from(fake.slice(2), "hex")]);
    await h.db.query("INSERT INTO jobs (kind, subject_id) VALUES ('owner_action', $1)", [o.id]);
    await h.settle();
    expect(await w.read(id)).toMatchObject({ status: "FAILED", failureCode: "transaction_reverted" });
    await expect(h.db.query("UPDATE approvals SET status = 'PENDING' WHERE id = $1", [id])).rejects.toThrow(/cannot go from FAILED/);

    // The call is swapped after the owner signed.
    const next = await w.ask(pay("7"));
    await w.human.approve(next);
    const swapped = encodeTransfer(84532, "USDC", account().address, units(7)).data;
    await h.ownerDb.query("UPDATE approvals SET call_data = $2 WHERE id = $1", [next, Buffer.from(swapped.slice(2), "hex")]);
    await h.settle();
    expect(await w.read(next)).toMatchObject({ status: "FAILED", failureCode: "approval_mismatch" });
    expect(await held()).toBe(before);
    await expect(h.db.query("UPDATE approvals SET safe_tx_hash = $2 WHERE id = $1", [next, Buffer.alloc(32)])).rejects.toThrow(/a decision cannot be changed/);
  });

  test("the audit trail cannot be rewritten", async () => {
    const w = await setup();
    await w.ask();
    await expect(h.db.query("UPDATE audit_events SET data = '{}'")).rejects.toThrow(/permission denied/);
    await expect(h.db.query("DELETE FROM audit_events")).rejects.toThrow(/permission denied/);
    await expect(h.db.query("TRUNCATE audit_events")).rejects.toThrow(/permission denied/);
  });
});

describe("time", () => {
  test("a request nobody decides on expires", async () => {
    const w = await setup(), id = await w.ask(), prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    await h.ownerDb.query(`UPDATE approvals SET expires_at = ${ago} WHERE id = $1`, [id]);
    const signature = await w.human.owner.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    for (const [path, json] of [["prepare"], ["approve", { safeTxHash: prepared.safeTxHash, signature }], ["reject", {}]] as [string, object?][]) expect(code(await w.human.as("POST", `/approvals/${id}/${path}`, json))).toEqual([409, "approval_expired"]);
    expect((await w.read(id)).status).toBe("EXPIRED"); // before the worker has recorded it
    await h.newWorker().expireOverdue();
    await h.newWorker().expireOverdue();
    expect(await w.read(id)).toMatchObject({ status: "EXPIRED", failureCode: "not_decided_in_time", signatureLive: false });
    expect(await w.events(id)).toEqual(["agent approval.requested", "system approval.expired"]);
    await w.ask(); // the same payment can be asked for again
  });

  test("a signed approval that is not sent in time never runs, whoever sends it", async () => {
    const w = await setup(), before = await held(), id = await w.ask();
    await w.human.approve(id);
    const call = await w.stolen(id);
    await atTime(Date.parse((await w.read(id)).signedUntil) / 1000, async () => {
      expect((await h.fork.send(call)).status).toBe("reverted");
      await h.settle();
    });
    expect(await w.read(id)).toMatchObject({ status: "EXPIRED", failureCode: "approval_expired", txHash: null });
    expect(await held()).toBe(before);
  });
});

describe("changes and removals", () => {
  test("a new policy version cancels what was asked under the old one", async () => {
    const w = await setup(), id = await w.ask();
    const change = (await w.human.as("POST", `/wallets/${w.wallet.id}/policies`, { agentId: w.agent.id, policy: rules() })).body.ownerAction.id;
    const kept = await w.ask(pay("7"));
    await w.human.approve(kept); // still under version 1, and before the owner signs the change
    expect(code(await w.human.sign(change))).toEqual([409, "owner_action_in_progress"]);
    await h.settle();
    expect((await w.read(kept)).status).toBe("EXECUTED");
    await w.human.sign(change);
    expect(code(await w.human.approve(id))).toEqual([409, "owner_action_in_progress"]);
    await h.settle();
    expect(await w.read(id)).toMatchObject({ status: "CANCELLED", failureCode: "policy_changed" });
    const next = await w.ask();
    expect((await w.read(next)).policyVersion).toBe(2);
    expect(await w.budget()).toMatchObject({ today: { spent: "7" }, alone: { spent: "0" } });
  });

  test("removing the agent beats an approval that was signed but not sent", async () => {
    const w = await setup(), before = await held(), [signed, waiting] = [await w.ask(), await w.ask(pay("7"))];
    await w.human.approve(signed);
    const call = await w.stolen(signed);
    const removal = (await w.human.as("POST", `/wallets/${w.wallet.id}/delegation/revoke`)).body;
    for (const id of [signed, waiting]) expect(await w.read(id)).toMatchObject({ status: "CANCELLED", failureCode: "access_ending" });
    expect((await w.read(signed)).signatureLive).toBe(true); // the page says so until the removal is on-chain
    expect((await w.agent.request(w.wallet.id, pay("8"))).body.decision.outcome).toBe("INSUFFICIENT_PERMISSION");
    expect((await w.human.sign(removal.id)).status).toBe(202);
    await h.settle();
    expect((await w.human.as("GET", `/owner-actions/${removal.id}`)).body.status).toBe("confirmed");
    expect((await h.fork.send(call)).status).toBe("reverted");
    // Not even a fresh signature from the owner works under the removed policy.
    const terms = { chainId: 84532, safe: w.safe, agent: w.agent.signer.address, version: 1, request: approvalKey("x"), deadline: now() + 1000, call: encodeTransfer(84532, "USDC", shop, units(1)) };
    expect(await asOwner(w.human, w.safe, encodeApproval(terms, await nonceOf(w.safe)))).toBe("reverted");
    expect(await held()).toBe(before);
  });

  test("disabling the agent cancels its requests", async () => {
    const w = await setup(), before = await held(), [a, b] = [await w.ask(), await w.ask(pay("7"))];
    await w.human.approve(a);
    await w.human.as("POST", `/agents/${w.agent.id}/disable`);
    for (const id of [a, b]) expect(await w.read(id)).toMatchObject({ status: "CANCELLED", failureCode: "agent_disabled" });
    await h.settle();
    expect(await held()).toBe(before);
  });

  test("rules changed or access removed outside Wally cancel requests too", async () => {
    const w = await setup(), id = await w.ask();
    await scan();
    const member = encodeFunctionData({ abi: parseAbi(["function assignRoles(address,bytes32[],bool[])"]), args: [account().address, [], []] });
    expect(await asOwner(w.human, w.safe, buildSafeTx({ to: predictRoles(84532, w.safe), data: member }, await nonceOf(w.safe)))).toBe("success");
    await scan();
    expect(await w.read(id)).toMatchObject({ status: "CANCELLED", failureCode: "rules_changed" });
    expect((await w.agent.request(w.wallet.id, pay("8"))).body.decision.outcome).toBe("INSUFFICIENT_PERMISSION");
  });

  test("a policy without approvals has no way to ask, and the owner's role is not installed", async () => {
    const w = await setup({ tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: null, monthly: null }], contracts: [] });
    expect((await w.agent.request(w.wallet.id, pay("8"))).body).toMatchObject({ status: "rejected", decision: { reasons: [{ code: "over_payment_limit" }] } });
    expect((await w.agent.request(w.wallet.id, { ...pay("1"), requireApproval: true })).body.decision.reasons).toMatchObject([{ code: "approvals_not_enabled" }]);
    const terms = { chainId: 84532, safe: w.safe, agent: w.agent.signer.address, version: 1, request: approvalKey("x"), deadline: now() + 1000, call: encodeTransfer(84532, "USDC", shop, units(1)) };
    expect(await asOwner(w.human, w.safe, encodeApproval(terms, await nonceOf(w.safe)))).toBe("reverted");
  });
});

describe("races and failures", () => {
  test("two tabs approve the same request, and an owner approves two at once: each pays at most once", async () => {
    const w = await setup(), before = await held(), [a, b] = [await w.ask(), await w.ask(pay("7"))];
    const prepared = (await w.human.as("POST", `/approvals/${a}/prepare`)).body;
    const signature = await w.human.owner.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    const tabs = await Promise.all(Array.from({ length: 5 }, () => w.human.as("POST", `/approvals/${a}/approve`, { safeTxHash: prepared.safeTxHash, signature })));
    expect(tabs.map((r) => r.status).sort()).toEqual([202, 409, 409, 409, 409]);
    expect(code(await w.human.approve(b))).toEqual([409, "owner_action_in_progress"]);
    await Promise.all([h.settle(), h.settle(), h.settle()]);
    await h.settle();
    expect(await held() - before).toBe(units(8));
    await w.human.approve(b);
    await h.settle();
    expect(await held() - before).toBe(units(15));
    expect(code(await w.human.as("POST", `/approvals/${a}/approve`, { safeTxHash: prepared.safeTxHash, signature }))).toEqual([409, "approval_wrong_status"]);
  });

  test("approve, reject and removal at the same moment have one winner, without a deadlock", async () => {
    for (let i = 0; i < 3; i++) {
      const w = await setup(), id = await w.ask(), before = await held();
      const prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
      const signature = await w.human.owner.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
      const all = await Promise.all([w.human.as("POST", `/approvals/${id}/approve`, { safeTxHash: prepared.safeTxHash, signature }), w.human.as("POST", `/approvals/${id}/reject`, {}), w.agent.as("POST", `/approvals/${id}/cancel`), w.human.as("POST", `/wallets/${w.wallet.id}/policy/disable`), h.newWorker().expireOverdue()]);
      expect(all.slice(0, 4).map((r) => (r as any).status).filter((s) => s >= 500)).toEqual([]);
      await h.settle();
      expect(["REJECTED", "CANCELLED"]).toContain((await w.read(id)).status); // the removal also stops an approval that won
      expect(await held()).toBe(before);
    }
  });

  test("budget is counted again when the owner signs, and an approval and a payment cannot use the same money", async () => {
    const w = await setup(), [a, b, c] = [await w.ask(), await w.ask(pay("7")), await w.ask(pay("6.5"))];
    for (const id of [a, b]) { await w.human.approve(id); await h.settle(); }
    const refused = await w.human.approve(c); // 15 of 20 spent
    expect([code(refused), refused.body.error.details.reasons]).toMatchObject([[409, "approval_not_possible"], [{ code: "over_daily_limit" }]]);
    const d = await w.ask(pay("5", { requireApproval: true }));
    await w.human.approve(d);
    expect((await w.agent.request(w.wallet.id, pay("1"))).body.decision.reasons).toMatchObject([{ code: "over_daily_limit" }]); // reserved by the approval
    expect(await directly(w.agent, w.safe, 1)).toBe("success"); // but the agent skips the API and takes it
    await h.settle();
    expect(await w.read(d)).toMatchObject({ status: "FAILED", failureCode: "over_daily_limit", txHash: null, signatureLive: true });
    expect((await w.budget()).today).toMatchObject({ spent: "16", reserved: "0", available: "4" });
  });

  test("a failed approval is final, but if its signature is used before the deadline the history says so", async () => {
    const w = await setup(), before = await held(), id = await w.ask();
    await scan();
    await w.human.approve(id);
    const call = await w.stolen(id);
    await giveUsdc(h.fork.client, getNetwork(84532).tokens.USDC.address, w.safe, 0n);
    await h.settle();
    expect((await w.read(id)).status).toBe("FAILED");
    for (const path of ["prepare", "cancel"]) expect(code(await w.human.as("POST", `/approvals/${id}/${path}`))).toEqual([409, "approval_wrong_status"]);
    await w.human.fund(w.safe);
    await h.settle();
    expect(await held()).toBe(before); // Wally never tries again by itself
    expect((await h.fork.send(call)).status).toBe("success");
    expect((await h.fork.send(call)).status).toBe("reverted");
    await scan(); await scan();
    expect(await w.read(id)).toMatchObject({ status: "EXECUTED", failureCode: null, txHash: expect.stringMatching(/^0x/), signatureLive: false });
    expect((await w.events(id)).filter((e) => e.endsWith("approval.executed"))).toHaveLength(1);
    expect((await w.human.as("GET", `/wallets/${w.wallet.id}/transactions`)).body.data).toHaveLength(1);
    expect(await held() - before).toBe(units(8));
  });

  test("someone else sends the owner's signature first: it pays once and is recorded once", async () => {
    const w = await setup(), before = await held(), id = await w.ask();
    await scan();
    await w.human.approve(id);
    expect((await h.fork.send(await w.stolen(id))).status).toBe("success");
    await h.settle();
    await scan();
    expect((await w.read(id)).status).toBe("EXECUTED");
    expect(await held() - before).toBe(units(8));
  });

  test("the wallet's nonce is used elsewhere before Wally sends", async () => {
    const w = await setup(), before = await held(), id = await w.ask();
    await w.human.approve(id);
    expect(await asOwner(w.human, w.safe, buildSafeTx({ to: shop, data: "0x" }, await nonceOf(w.safe)))).toBe("success");
    await h.settle();
    expect(await w.read(id)).toMatchObject({ status: "CANCELLED", failureCode: "nonce_used", signatureLive: false });
    expect(await held()).toBe(before);
  });

  test("a prepared transaction goes stale when the wallet moves on", async () => {
    const w = await setup(), id = await w.ask(), prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    await asOwner(w.human, w.safe, buildSafeTx({ to: shop, data: "0x" }, await nonceOf(w.safe)));
    const signature = await w.human.owner.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    expect(code(await w.human.as("POST", `/approvals/${id}/approve`, { safeTxHash: prepared.safeTxHash, signature }))).toEqual([409, "safe_nonce_stale"]);
    expect((await w.human.approve(id)).status).toBe(202);
  });

  test("a worker that dies around sending pays exactly once", async () => {
    for (const fault of ["send-fails", "send-lands-but-reply-lost"] as const) {
      const w = await setup(), before = await held(), id = await w.ask();
      await w.human.approve(id);
      h.rpc.sends.length = 0; h.rpc.fault = fault;
      try { await h.newWorker().runOne(); } finally { h.rpc.fault = "none"; }
      expect((await w.read(id)).status, fault).toBe("EXECUTING");
      expect(code(await w.human.as("POST", `/approvals/${id}/cancel`)), fault).toEqual([409, "approval_wrong_status"]); // too late to stop
      await h.db.query("UPDATE jobs SET locked_until = NULL");
      await h.settle();
      expect((await w.read(id)).status, fault).toBe("EXECUTED");
      expect(await held() - before, fault).toBe(units(8));
      expect(new Set(h.rpc.sends).size, fault).toBe(1);
      expect((await w.events(id)).filter((e) => e.endsWith("execution_attempted")), fault).toHaveLength(1);
    }
  });

  test("an approval stopped while the worker is about to send it is not sent", async () => {
    const w = await setup(), before = await held(), id = await w.ask();
    await w.human.approve(id);
    // The last thing the worker reads before it signs the relay transaction.
    h.rpc.before = async (body) => {
      if (!body.includes("eth_getTransactionCount")) return;
      h.rpc.before = null;
      expect((await w.human.as("POST", `/approvals/${id}/cancel`)).body.status).toBe("CANCELLED");
    };
    h.rpc.sends.length = 0;
    await h.settle();
    expect(h.rpc.before).toBeNull();
    expect(h.rpc.sends).toEqual([]);
    expect((await w.read(id)).status).toBe("CANCELLED");
    expect(await held()).toBe(before);
  });

  test("an unreadable chain never leads to an approval", async () => {
    const w = await setup(), id = await w.ask(), prepared = (await w.human.as("POST", `/approvals/${id}/prepare`)).body;
    const signature = await w.human.owner.signTypedData(safeTypedData(84532, w.safe, parseSafeTx(prepared.safeTx)));
    h.rpc.fault = "down";
    try {
      expect(code(await w.human.as("POST", `/approvals/${id}/prepare`))).toEqual([503, "chain_unavailable"]);
      expect(code(await w.human.as("POST", `/approvals/${id}/approve`, { safeTxHash: prepared.safeTxHash, signature }))).toEqual([503, "chain_unavailable"]);
      expect((await w.human.as("POST", `/approvals/${id}/reject`, {})).status).toBe(200); // saying no needs no chain
    } finally { h.rpc.fault = "none"; }
  });

  test("going around the API gains nothing", async () => {
    const w = await setup(), before = await held();
    await scan();
    expect(await directly(w.agent, w.safe, 8)).toBe("reverted");
    expect(await direct(w.agent, w.safe, encodeApprovedCall(1, encodeTransfer(84532, "USDC", shop, units(8))))).toBe("reverted");
    expect([await directly(w.agent, w.safe, 4), await directly(w.agent, w.safe, 4)]).toEqual(["success", "reverted"]); // 8 as 4 + 4
    expect(await held() - before).toBe(units(4));
    // An owner transaction Wally did not prepare is not blamed on the agent.
    const terms = { chainId: 84532, safe: w.safe, agent: w.agent.signer.address, version: 1, request: approvalKey("elsewhere"), deadline: now() + 1000, call: encodeTransfer(84532, "USDC", shop, units(8)) };
    expect(await asOwner(w.human, w.safe, encodeApproval(terms, await nonceOf(w.safe)))).toBe("success");
    await scan();
    const { data } = (await w.human.as("GET", `/wallets/${w.wallet.id}/transactions`)).body;
    expect(data.map((t: any) => [t.source, t.amount, t.agentId])).toEqual(expect.arrayContaining([["direct", "4", w.agent.id], ["direct", "8", null]]));
    expect(data).toHaveLength(2);
  });
});
