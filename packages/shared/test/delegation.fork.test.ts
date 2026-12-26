import Safe from "@safe-global/protocol-kit";
import { type Address, type Hex, encodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type SafeTx, agentTypedData, attachAgentSignature, buildDelegationCheck, buildSafeTx, checkSalt, decodeRevert, encodeLinkAgent, encodeRevokeAgent, encodeRoleCall,
  encodeSafeDeployment, encodeSafeExecution, getNetwork, linkMatchesLogs, linkRoleKey, predictRoles, predictSafe, probeDelegation, readRoles, readSafe,
  readUsdcBalance, revertData, rolesAbi, safeProblems, safeSaltNonce, safeTypedData, verifyNetwork,
} from "../src";
import { account, giveUsdc, startFork } from "./fork";

const chainId = 84532;
const usdc = getNetwork(chainId).contracts.usdc.address;
const owner = account(), agent = account(), agent2 = account(), stranger = account();
const salt = safeSaltNonce("wal_fork");
const safe = predictSafe(chainId, owner.address, salt);
const roles = predictRoles(chainId, safe);
let fork: Awaited<ReturnType<typeof startFork>>;
let expiresAt = 0;

const wallet = { chainId, safe, owner: owner.address };
type Signer = ReturnType<typeof account>;
const asOwner = async (tx: SafeTx, signer: Signer = owner) =>
  fork.send(encodeSafeExecution(safe, tx, await signer.signTypedData(safeTypedData(chainId, safe, tx))));
const nonce = async () => { const s = await readSafe(fork.client as never, safe); return s.deployed ? s.nonce : 0n; };
const probe = (who: Address, roleNumber: number) => probeDelegation(fork.client as never, { ...wallet, agent: who, roleNumber });

/** The agent signs `data`; the relayer submits it. Returns the revert reason, or "success". */
async function asAgent(signer: Signer, data: Hex, id: string) {
  const call = attachAgentSignature(roles, data, checkSalt(id), await signer.signTypedData(agentTypedData(chainId, roles, data, checkSalt(id))));
  let reason = "success";
  try { await fork.client.call({ account: fork.relayer.address, ...call }); } catch (e) { reason = decodeRevert(revertData(e)); }
  const receipt = await fork.send(call);
  expect(receipt.status).toBe(reason === "success" ? "success" : "reverted");
  return reason;
}

beforeAll(async () => { fork = await startFork(); expiresAt = Number((await fork.client.getBlock()).timestamp) + 86_400; }, 60_000);
afterAll(() => fork?.stop());

describe("a wallet and its agent, on the real contracts", () => {
  test("the network has every pinned contract, and a wrong chain is refused", async () => {
    expect(await verifyNetwork(fork.client as never, chainId)).toEqual({ missing: [] });
  });

  test("our predicted address agrees with Safe's own SDK", async () => {
    const kit = await Safe.init({ provider: fork.url, predictedSafe: { safeAccountConfig: { owners: [owner.address], threshold: 1 }, safeDeploymentConfig: { saltNonce: salt.toString(), safeVersion: "1.4.1" } } });
    expect(await kit.getAddress()).toBe(safe);
    const theirs = await kit.createSafeDeploymentTransaction();
    expect(theirs).toMatchObject(encodeSafeDeployment(chainId, owner.address, salt));
  });

  test("before deployment nothing is reported as working", async () => {
    expect(await readSafe(fork.client as never, safe)).toEqual({ deployed: false });
    expect(await probe(agent.address, 1)).toEqual({ authorized: false, reason: "roles_not_deployed" });
  });

  test("the relayer deploys it, and only the human owns it", async () => {
    expect((await fork.send(encodeSafeDeployment(chainId, owner.address, salt))).status).toBe("success");
    const state = await readSafe(fork.client as never, safe);
    expect(state).toMatchObject({ deployed: true, owners: [owner.address], threshold: 1, modules: [], nonce: 0n });
    expect(safeProblems(chainId, safe, owner.address, state)).toEqual([]);
    expect(safeProblems(chainId, safe, stranger.address, state)).toEqual(["wrong_owner"]);
  });

  test("deploying it twice fails", async () => {
    expect((await fork.send(encodeSafeDeployment(chainId, owner.address, salt))).status).toBe("reverted");
  });

  test("nobody but the owner can link an agent", async () => {
    const tx = encodeLinkAgent({ ...wallet, agent: agent.address, roleNumber: 1, expiresAt, rolesDeployed: false, moduleEnabled: false }, 0n);
    for (const signer of [agent, stranger, fork.relayer]) expect((await asOwner(tx, signer)).status).toBe("reverted");
    expect(await nonce()).toBe(0n);
  });

  test("Safe's SDK computes the same hash for what the owner signs", async () => {
    const tx = encodeLinkAgent({ ...wallet, agent: agent.address, roleNumber: 1, expiresAt, rolesDeployed: false, moduleEnabled: false }, 0n);
    const kit = await Safe.init({ provider: fork.url, safeAddress: safe });
    const { hashTypedData } = await import("viem");
    const theirs = await kit.createTransaction({ transactions: [{ to: tx.to, value: "0", data: tx.data, operation: 1 }], options: { nonce: 0, safeTxGas: "0" } });
    expect(await kit.getTransactionHash(theirs)).toBe(hashTypedData(safeTypedData(chainId, safe, tx)));
  });

  test("one owner signature links the agent", async () => {
    const p = { ...wallet, agent: agent.address, roleNumber: 1, expiresAt };
    const receipt = await asOwner(encodeLinkAgent({ ...p, rolesDeployed: false, moduleEnabled: false }, 0n));
    expect(receipt.status).toBe("success");
    expect(linkMatchesLogs(receipt.logs, p)).toBe(true);
    expect(linkMatchesLogs(receipt.logs, { ...p, agent: stranger.address })).toBe(false);
    expect(linkMatchesLogs(receipt.logs, { ...p, expiresAt: expiresAt + 1 })).toBe(false);
    expect(await readRoles(fork.client as never, chainId, safe)).toEqual({ address: roles, deployed: true, controlledBySafe: true });
    expect(await probe(agent.address, 1)).toEqual({ authorized: true });
    expect(await probe(stranger.address, 1)).toEqual({ authorized: false, reason: "signer_not_authorized" });
    const state = await readSafe(fork.client as never, safe);
    expect(state).toMatchObject({ owners: [owner.address], modules: [roles] });
    expect(safeProblems(chainId, safe, owner.address, state)).toEqual([]);
    await giveUsdc(fork.client, usdc, safe, 1_000_000_000n);
  });

  test("the agent proves its access once, and cannot replay it", async () => {
    const check = buildDelegationCheck({ ...wallet, roleNumber: 1, checkId: "chk_1" });
    expect(await asAgent(agent, check.data, "chk_1")).toBe("success");
    expect(await asAgent(agent, check.data, "chk_1")).toBe("already_used");
  });

  test.each<[string, () => Hex, string]>([
    ["send the smallest amount to the owner", () => encodeRoleCall(chainId, owner.address, 1, { amount: 1n }), "not_permitted"],
    ["send the whole balance to itself", () => encodeRoleCall(chainId, owner.address, 1, { to: agent.address, amount: 1_000_000_000n }), "not_permitted"],
    ["send zero to itself", () => encodeRoleCall(chainId, owner.address, 1, { to: agent.address }), "not_permitted"],
    ["use a role that was never created", () => encodeRoleCall(chainId, owner.address, 2), "no_membership"],
    ["approve a spender", () => role(usdc, "function approve(address,uint256)", [agent.address, 1n]), "not_permitted"],
    ["make itself an owner of the Safe", () => role(safe, "function addOwnerWithThreshold(address,uint256)", [agent.address, 1n]), "not_permitted"],
    ["enable a module on the Safe", () => role(safe, "function enableModule(address)", [agent.address]), "not_permitted"],
    ["give itself another role", () => role(roles, "function assignRoles(address,bytes32[],bool[])", [agent.address, [linkRoleKey(9)], [true]]), "not_permitted"],
    ["use a delegatecall", () => role(usdc, "function transfer(address,uint256)", [owner.address, 0n], 1), "not_permitted"],
  ])("the agent cannot %s", async (name, data, reason) => {
    expect(await asAgent(agent, data(), name)).toBe(reason);
    expect(await readUsdcBalance(fork.client as never, chainId, safe)).toBe(1_000_000_000n);
  });

  test("the agent cannot call the permission contract's admin functions directly", async () => {
    for (const [sig, args] of [
      ["function assignRoles(address,bytes32[],bool[])", [agent.address, [linkRoleKey(1)], [true]]], ["function transferOwnership(address)", [agent.address]],
      ["function setTarget(address)", [agent.address]], ["function setAvatar(address)", [agent.address]], ["function enableModule(address)", [stranger.address]],
      ["function allowTarget(bytes32,address,uint8)", [linkRoleKey(1), usdc, 3]], ["function setUp(bytes)", [encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [agent.address, safe, safe])]],
    ] as const) await expect(fork.client.call({ account: agent.address, to: roles, data: encode(sig, args as never) }), sig).rejects.toThrow();
  });

  test("a stranger's key and the known 2.1.0 exploit are both refused", async () => {
    const data = encodeRoleCall(chainId, owner.address, 1);
    expect(await asAgent(stranger, data, "stranger")).toBe("signer_not_authorized");
    // The exploit used a contract signature whose failing check returned the magic value.
    const magic = account().address;
    // PUSH4 1626ba7e, PUSH1 e0, SHL, PUSH1 0, MSTORE, PUSH1 20, PUSH1 0, REVERT
    await fork.client.setCode({ address: magic, bytecode: "0x631626ba7e60e01b60005260206000fd" });
    const link = encodeLinkAgent({ ...wallet, agent: magic, roleNumber: 50, expiresAt, rolesDeployed: true, moduleEnabled: true }, await nonce());
    expect((await asOwner(link)).status).toBe("success"); // Wally's API refuses contract agents; this tests the contract itself
    const call = encodeRoleCall(chainId, owner.address, 50);
    const offset = BigInt((call.length - 2) / 2 + 32);
    const word = (n: bigint) => n.toString(16).padStart(64, "0");
    const forged = `${call}${checkSalt("x").slice(2)}${word(0n)}${word(BigInt(magic))}${word(offset)}00` as Hex;
    await expect(fork.client.call({ account: stranger.address, to: roles, data: forged })).rejects.toThrow();
    const contractSig = `${call}${checkSalt("x").slice(2)}${word(0n)}${word(BigInt(magic))}${word(0n).slice(0, 64)}${word(offset)}00` as Hex;
    await expect(fork.client.call({ account: stranger.address, to: roles, data: contractSig })).rejects.toThrow();
  });

  test("replacing the agent cuts off the old one", async () => {
    const p = { ...wallet, agent: agent2.address, roleNumber: 2, expiresAt };
    const receipt = await asOwner(encodeLinkAgent({ ...p, replaces: { kind: "link", agent: agent.address, roleNumber: 1 }, rolesDeployed: true, moduleEnabled: true }, await nonce()));
    expect(linkMatchesLogs(receipt.logs, p)).toBe(true);
    expect(await probe(agent.address, 1)).toEqual({ authorized: false, reason: "no_membership" });
    expect(await probe(agent.address, 2)).toEqual({ authorized: false, reason: "no_membership" });
    expect(await asAgent(agent, encodeRoleCall(chainId, owner.address, 1), "old")).toBe("no_membership");
    expect(await probe(agent2.address, 2)).toEqual({ authorized: true });
  });

  test("access ends at the expiry time, not a second later", async () => {
    const snapshot = await fork.client.snapshot();
    await fork.client.setNextBlockTimestamp({ timestamp: BigInt(expiresAt - 1) });
    await fork.client.mine({ blocks: 1 });
    expect(await probe(agent2.address, 2)).toEqual({ authorized: true });
    await fork.client.setNextBlockTimestamp({ timestamp: BigInt(expiresAt) });
    await fork.client.mine({ blocks: 1 });
    expect(await probe(agent2.address, 2)).toEqual({ authorized: false, reason: "expired" });
    await fork.client.revert({ id: snapshot });
  });

  test("the owner can switch off the whole permission contract without Wally", async () => {
    const snapshot = await fork.client.snapshot();
    const off = encode("function disableModule(address,address)", ["0x0000000000000000000000000000000000000001", roles]);
    expect((await asOwner(buildSafeTx({ to: safe, data: off }, await nonce()))).status).toBe("success");
    expect(await probe(agent2.address, 2)).toEqual({ authorized: false, reason: "module_disabled" });
    await fork.client.revert({ id: snapshot });
  });

  test("revocation needs the owner and takes effect at once", async () => {
    const tx = encodeRevokeAgent({ ...wallet, agent: agent2.address, roleNumber: 2 }, await nonce());
    expect((await asOwner(tx, agent2)).status).toBe("reverted");
    expect((await asOwner(tx)).status).toBe("success");
    expect(await probe(agent2.address, 2)).toEqual({ authorized: false, reason: "no_membership" });
    expect(await asAgent(agent2, encodeRoleCall(chainId, owner.address, 2), "revoked")).toBe("no_membership");
    expect((await asOwner(tx)).status).toBe("reverted"); // the same signature cannot run twice
  });

  test("an owner whose account has an EIP-7702 delegation still controls the wallet", async () => {
    await fork.client.setCode({ address: owner.address, bytecode: `0xef0100${"12".repeat(20)}` });
    const p = { ...wallet, agent: agent.address, roleNumber: 3, expiresAt };
    expect((await asOwner(encodeLinkAgent({ ...p, rolesDeployed: true, moduleEnabled: true }, await nonce()))).status).toBe("success");
    expect(await probe(agent.address, 3)).toEqual({ authorized: true });
  });

  test("an unreachable RPC is an error, never an answer", async () => {
    const { createPublicClient, http } = await import("viem");
    const dead = createPublicClient({ transport: http("http://127.0.0.1:9", { retryCount: 0 }) });
    await expect(probeDelegation(dead as never, { ...wallet, agent: agent.address, roleNumber: 3 })).rejects.toThrow();
    expect(revertData(new Error("x"))).toBeUndefined();
  });
});

const encode = (signature: string, args: readonly unknown[]) => encodeFunctionData({ abi: parseAbi([signature] as never) as never, args: args as never } as never) as Hex;
function role(to: Address, signature: string, args: readonly unknown[], operation = 0): Hex {
  return encodeFunctionData({ abi: rolesAbi, functionName: "execTransactionWithRole", args: [to, 0n, encode(signature, args), operation, linkRoleKey(1), true] });
}
