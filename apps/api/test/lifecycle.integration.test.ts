import { describeSafeTx, probeDelegation, readSafe, encodeSafeDeployment, encodeRevokeAgent, encodeSafeExecution, safeTypedData, getNetwork, agentTypedData } from "@wally/shared";
import { giveUsdc } from "@wally/shared/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseSafeTx } from "../src/delegations";
import { type Harness, account, startHarness } from "./harness";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h?.stop(); });
const usdc = getNetwork(84532).contracts.usdc.address;
const agentSigns = (agent: { signer: ReturnType<typeof account> }, t: any) =>
  agent.signer.signTypedData(agentTypedData(t.domain.chainId, t.domain.verifyingContract, t.message.data, t.message.salt));

test("create, deploy, link, prove, revoke: the whole flow with real signatures and contracts", async () => {
  const human = await h.signIn();
  const created = await human.createWallet();
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ status: "undeployed", ownerAddress: human.owner.address, network: "Base Sepolia", delegation: null, deployTxHash: null });
  const { id, address: safe } = created.body;
  expect(await h.chain.getCode({ address: safe })).toBeUndefined();

  // The address can hold money before the wallet exists on-chain.
  await giveUsdc(h.fork.client, usdc, safe, 12_345_678n);
  expect((await human.as("GET", `/wallets/${id}/balance`)).body).toMatchObject({ usdc: "12.345678" });

  expect((await human.as("POST", `/wallets/${id}/deploy`)).body.status).toBe("deploying");
  await h.settle();
  const deployed = (await human.as("GET", `/wallets/${id}`)).body;
  expect(deployed).toMatchObject({ status: "deployed", failureCode: null, onChainProblem: null });
  expect(deployed.deployTxHash).toMatch(/^0x[0-9a-f]{64}$/);
  expect(await readSafe(h.chain, safe)).toMatchObject({ deployed: true, owners: [human.owner.address], threshold: 1, modules: [] });

  const agent = await human.agent();
  expect((await agent.as("GET", `/wallets/${id}`)).status).toBe(404); // not linked yet
  const request = await human.as("POST", `/wallets/${id}/delegation`, { agentId: agent.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  expect(request.body.delegation.status).toBe("awaiting_signature");
  const prepared = (await human.as("POST", `/owner-actions/${request.body.ownerAction.id}/prepare`)).body;
  expect(describeSafeTx(parseSafeTx(prepared.safeTx), { chainId: 84532, safe, owner: human.owner.address })).toMatchObject({ kind: "link", agent: agent.signer.address, installsRoles: true });

  // Neither the agent nor a stranger can sign on the owner's behalf.
  for (const signer of [agent.signer, account()]) expect(await human.sign(request.body.ownerAction.id, signer)).toMatchObject({ status: 422, body: { error: { code: "invalid_signature" } } });
  expect((await human.sign(request.body.ownerAction.id)).body.status).toBe("queued");
  await h.settle();
  const linked = (await human.as("GET", `/wallets/${id}/delegation`)).body;
  expect(linked.current).toMatchObject({ status: "active", agentId: agent.id, onChain: { authorized: true } });

  const check = (await agent.as("POST", `/wallets/${id}/delegation/check`)).body;
  expect((await agent.as("POST", `/delegation-checks/${check.id}/signature`, { signature: await agentSigns({ signer: account() }, check.typedData) })).body.error.code).toBe("invalid_signature");
  const signature = await agentSigns(agent, check.typedData);
  expect((await agent.as("POST", `/delegation-checks/${check.id}/signature`, { signature })).status).toBe(202);
  expect((await agent.as("POST", `/delegation-checks/${check.id}/signature`, { signature })).status).toBe(409);
  await h.settle();
  expect((await agent.as("GET", `/delegation-checks/${check.id}`)).body).toMatchObject({ status: "confirmed", failureCode: null });
  expect((await human.as("GET", `/wallets/${id}/balance`)).body.usdc).toBe("12.345678"); // proving access moved nothing

  expect((await human.revoke(id)).body.status).toBe("confirmed");
  expect((await agent.as("GET", `/wallets/${id}`)).status).toBe(404);
  expect((await agent.as("POST", `/wallets/${id}/delegation/check`)).status).toBe(404);
  expect(await probeDelegation(h.chain, { chainId: 84532, safe, owner: human.owner.address, agent: agent.signer.address, roleNumber: 1 })).toEqual({ authorized: false, reason: "no_membership" });
  expect((await human.as("POST", `/wallets/${id}/delegation/revoke`)).body.error.code).toBe("nothing_to_revoke");
  const events = (await human.as("GET", `/wallets/${id}/events`)).body.data.map((e: any) => e.type);
  for (const type of ["wallet.created", "wallet.deployed", "owner_action.signed", "delegation.active", "delegation.check_confirmed", "delegation.revoked"]) expect(events).toContain(type);
});

test("replacing an agent ends the old one's access; renewing keeps one role", async () => {
  const human = await h.signIn();
  const wallet = await human.deployedWallet();
  const [first, second] = [await human.agent(), await human.agent()];
  expect((await human.link(wallet.id, first.id)).body.current.agentId).toBe(first.id);
  const after = (await human.link(wallet.id, second.id)).body;
  expect(after.current).toMatchObject({ agentId: second.id, status: "active", onChain: { authorized: true } });
  expect(after.history[0]).toMatchObject({ agentId: first.id, status: "revoked", failureCode: "replaced" });
  expect((await first.as("GET", `/wallets/${wallet.id}`)).status).toBe(404);
  const renewed = (await human.link(wallet.id, second.id)).body;
  expect(renewed.current).toMatchObject({ agentId: second.id, roleNumber: 3, onChain: { authorized: true } });
});

test("parallel duplicates create one wallet and send one deployment", async () => {
  const human = await h.signIn();
  const same = await Promise.all(Array.from({ length: 8 }, () => human.createWallet("Same", "same-key-123")));
  expect(new Set(same.map((r) => r.body.id)).size).toBe(1);
  expect(same.filter((r) => r.status === 201)).toHaveLength(1);
  expect((await human.createWallet("Different", "same-key-123")).body.error.code).toBe("idempotency_conflict");
  const id = same[0]!.body.id;
  await Promise.all(Array.from({ length: 6 }, () => human.as("POST", `/wallets/${id}/deploy`)));
  await Promise.all([h.settle(), h.settle(), h.settle()]);
  await h.settle();
  expect((await human.as("GET", `/wallets/${id}`)).body.status).toBe("deployed");
  expect((await h.db.query("SELECT FROM chain_submissions WHERE subject_id = $1", [id])).rowCount).toBe(1);
});

test("someone else deploying the same Safe first still counts, after checking its owner", async () => {
  const human = await h.signIn();
  const { body: w } = await human.createWallet();
  const { rows: [row] } = await h.db.query("SELECT salt_nonce FROM wallets WHERE id = $1", [w.id]);
  await h.fork.send(encodeSafeDeployment(84532, human.owner.address, BigInt(row.salt_nonce)));
  await human.as("POST", `/wallets/${w.id}/deploy`);
  await h.settle();
  expect((await human.as("GET", `/wallets/${w.id}`)).body).toMatchObject({ status: "deployed", deployTxHash: null });
});

test("a worker that dies around broadcasting never sends a second transaction", async () => {
  for (const fault of ["send-fails", "send-lands-but-reply-lost"] as const) {
    const human = await h.signIn();
    const { body: w } = await human.createWallet();
    await human.as("POST", `/wallets/${w.id}/deploy`);
    h.rpc.sends.length = 0;
    h.rpc.fault = fault;
    expect(await h.newWorker().runOne()).toBe(true);
    // Pretend the first worker died holding the job: its lock must lapse before another may continue.
    await h.db.query("UPDATE jobs SET locked_until = now() + interval '1 hour', run_at = now() WHERE subject_id = $1", [w.id]);
    h.rpc.fault = "none";
    expect(await h.newWorker().runOne()).toBe(false);
    await h.db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE subject_id = $1", [w.id]);
    await h.settle();
    expect((await human.as("GET", `/wallets/${w.id}`)).body.status, fault).toBe("deployed");
    expect(new Set(h.rpc.sends).size, fault).toBe(1);
  }
});

test("when the RPC is down, reads say so and work resumes afterwards", async () => {
  const human = await h.signIn();
  const { body: w } = await human.createWallet();
  await human.as("POST", `/wallets/${w.id}/deploy`);
  h.rpc.fault = "down";
  try {
    const balance = await human.as("GET", `/wallets/${w.id}/balance`);
    expect(balance).toMatchObject({ status: 503, body: { error: { code: "chain_unavailable" } } });
    expect(JSON.stringify(balance.body)).not.toContain("127.0.0.1");
    await h.newWorker().runOne();
    expect((await human.as("GET", `/wallets/${w.id}`)).body.status).toBe("deploying");
    const { rows: [job] } = await h.db.query("SELECT attempts, last_error FROM jobs WHERE subject_id = $1", [w.id]);
    expect(job.attempts).toBe(1);
    expect(job.last_error).not.toContain("127.0.0.1");
  } finally { h.rpc.fault = "none"; }
  await h.settle();
  expect((await human.as("GET", `/wallets/${w.id}`)).body.status).toBe("deployed");
});

test("a relayer without gas fails clearly, and the owner can retry", async () => {
  const human = await h.signIn();
  const { body: w } = await human.createWallet();
  await human.as("POST", `/wallets/${w.id}/deploy`);
  const balance = await h.fork.client.getBalance({ address: h.fork.relayer.address });
  await h.fork.client.setBalance({ address: h.fork.relayer.address, value: 0n });
  await h.settle();
  expect((await human.as("GET", `/wallets/${w.id}`)).body).toMatchObject({ status: "deploy_failed", failureCode: "relay_unavailable" });
  await h.fork.client.setBalance({ address: h.fork.relayer.address, value: balance });
  await human.as("POST", `/wallets/${w.id}/deploy`);
  await h.settle();
  expect((await human.as("GET", `/wallets/${w.id}`)).body).toMatchObject({ status: "deployed", failureCode: null });
});

test("changes made outside Wally are noticed", async () => {
  const human = await h.signIn();
  const wallet = await human.deployedWallet();
  const agent = await human.agent();
  await human.link(wallet.id, agent.id);
  const refresh = async () => { await h.db.query("INSERT INTO jobs (kind, subject_id) VALUES ('refresh_wallet', $1)", [wallet.id]); await h.settle(); };
  await refresh();
  expect((await human.as("GET", `/wallets/${wallet.id}`)).body).toMatchObject({ onChainProblem: null, delegation: { status: "active" } });
  const outside = async (tx: any) => h.fork.send(encodeSafeExecution(wallet.address, tx, await human.owner.signTypedData(safeTypedData(84532, wallet.address, tx))));

  // A pending revocation prepared at the old nonce becomes stale.
  const action = (await human.as("POST", `/wallets/${wallet.id}/delegation/revoke`)).body;
  const prepared = (await human.as("POST", `/owner-actions/${action.id}/prepare`)).body;
  const tx = parseSafeTx(prepared.safeTx);
  const signature = await human.owner.signTypedData(safeTypedData(84532, wallet.address, tx));
  expect((await outside(encodeRevokeAgent({ chainId: 84532, safe: wallet.address, agent: agent.signer.address, roleNumber: 1 }, tx.nonce))).status).toBe("success");
  expect((await human.as("POST", `/owner-actions/${action.id}/signature`, { safeTxHash: prepared.safeTxHash, signature })).body.error.code).toBe("safe_nonce_stale");
  await refresh();
  expect((await human.as("GET", `/wallets/${wallet.id}/delegation`)).body.history[0]).toMatchObject({ status: "revoked", failureCode: "revoked_outside_wally" });
});

test("access that has expired on-chain is reported and refused", async () => {
  const human = await h.signIn();
  const wallet = await human.deployedWallet();
  const agent = await human.agent();
  await human.link(wallet.id, agent.id, new Date(Date.now() + 3600_000));
  const snapshot = await h.fork.client.snapshot();
  await h.fork.client.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000) + 3601) });
  await h.fork.client.mine({ blocks: 1 });
  expect((await human.as("GET", `/wallets/${wallet.id}/delegation`)).body.current.onChain).toMatchObject({ authorized: false, reason: "expired" });
  expect((await agent.as("POST", `/wallets/${wallet.id}/delegation/check`)).body.error.code).toBe("delegation_expired");
  await h.fork.client.revert({ id: snapshot });
});
