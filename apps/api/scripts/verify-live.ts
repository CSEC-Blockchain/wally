/**
 * Runs the whole flow on the real Base Sepolia network, with real transactions.
 * The owner and agent are throwaway keys that exist only while this runs. Only the relayer needs test ETH.
 * Needs RELAYER_PRIVATE_KEY, RPC_URL and a Postgres server in TEST_DATABASE_URL.
 */
import { agentTypedData, buildDelegationCheck, describeSafeTx, encodeRoleCall, getNetwork, probeDelegation, readRoles, readSafe, revertData, decodeRevert, attachAgentSignature, checkSalt } from "@wally/shared";
import { formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyChain } from "../src/chain";
import { workerConfig } from "../src/config";
import { parseSafeTx } from "../src/delegations";
import { account, startHarness } from "../test/harness";

const config = workerConfig({ DATABASE_URL: "unused", APP_ORIGIN: "http://localhost:3000", ...process.env });
const { explorer } = getNetwork(config.CHAIN_ID);
await verifyChain(config);
const relayer = privateKeyToAccount(config.RELAYER_PRIVATE_KEY);
const h = await startHarness({ url: config.RPC_URL, relayer });
const before = await h.chain.getBalance({ address: relayer.address });
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && `  ${detail}`}`); };
const txs = async () => (await h.db.query("SELECT purpose, encode(tx_hash, 'hex') AS hash, status, gas_used FROM chain_submissions ORDER BY created_at")).rows;

try {
  const human = await h.signIn();
  const { body: created } = await human.createWallet("Live verification");
  check("wallet address reserved, nothing deployed", created.status === "undeployed" && !(await h.chain.getCode({ address: created.address })), created.address);
  await human.as("POST", `/wallets/${created.id}/deploy`);
  await h.settle();
  const wallet = (await human.as("GET", `/wallets/${created.id}`)).body;
  check("Safe deployed", wallet.status === "deployed", wallet.failureCode ?? "");
  const safe = await readSafe(h.chain, wallet.address);
  check("the human is the only owner, threshold 1, no modules", safe.deployed && safe.owners.length === 1 && safe.owners[0] === human.owner.address && safe.threshold === 1 && !safe.modules.length);
  const balance = await human.as("GET", `/wallets/${wallet.id}/balance`);
  check("USDC balance read from the chain", balance.status === 200, `${balance.body.usdc} at block ${balance.body.blockNumber}`);

  const [agent, second] = [await human.agent(), await human.agent()];
  const request = (await human.as("POST", `/wallets/${wallet.id}/delegation`, { agentId: agent.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() })).body;
  const prepared = (await human.as("POST", `/owner-actions/${request.ownerAction.id}/prepare`)).body;
  check("the transaction to sign decodes to exactly this link", describeSafeTx(parseSafeTx(prepared.safeTx), { chainId: config.CHAIN_ID, safe: wallet.address, owner: human.owner.address }).kind === "link");
  check("the agent cannot sign it for the owner", (await human.sign(request.ownerAction.id, agent.signer)).status === 422);
  await human.sign(request.ownerAction.id);
  await h.settle();
  const linked = (await human.as("GET", `/wallets/${wallet.id}/delegation`)).body;
  check("agent linked and authorised on-chain", linked.current?.status === "active" && linked.current.onChain.authorized, linked.history?.[0]?.failureCode ?? "");
  check("permission contract is controlled by the Safe", (await readRoles(h.chain, config.CHAIN_ID, wallet.address)).controlledBySafe, wallet.rolesAddress);

  const started = (await agent.as("POST", `/wallets/${wallet.id}/delegation/check`)).body;
  const t = started.typedData;
  await agent.as("POST", `/delegation-checks/${started.id}/signature`, { signature: await agent.signer.signTypedData(agentTypedData(t.domain.chainId, t.domain.verifyingContract, t.message.data, t.message.salt)) });
  await h.settle();
  check("the agent proved its access in a real transaction", (await agent.as("GET", `/delegation-checks/${started.id}`)).body.status === "confirmed");

  // Forbidden calls, signed for real and run against the live contracts without being broadcast.
  const { roles } = buildDelegationCheck({ chainId: config.CHAIN_ID, safe: wallet.address, owner: human.owner.address, roleNumber: 1, checkId: "x" });
  const attempt = async (over: Parameters<typeof encodeRoleCall>[3], signer = agent.signer) => {
    const data = encodeRoleCall(config.CHAIN_ID, human.owner.address, 1, over), salt = checkSalt(Math.random().toString());
    try { await h.chain.call({ account: relayer.address, ...attachAgentSignature(roles, data, salt, await signer.signTypedData(agentTypedData(config.CHAIN_ID, roles, data, salt))) }); return "allowed"; }
    catch (e) { const d = revertData(e); if (d === undefined) throw e; return decodeRevert(d); }
  };
  check("control: the permitted call is allowed", await attempt({}) === "allowed");
  check("the agent cannot send even 0.000001 USDC", await attempt({ amount: 1n }) === "not_permitted");
  check("the agent cannot choose another recipient", await attempt({ to: agent.signer.address }) === "not_permitted");
  check("another key is refused", await attempt({}, account()) === "signer_not_authorized");

  await human.link(wallet.id, second.id);
  const probe = (who: typeof agent, roleNumber: number) => probeDelegation(h.chain, { chainId: config.CHAIN_ID, safe: wallet.address, owner: human.owner.address, agent: who.signer.address, roleNumber });
  check("replacing the agent cut off the first one", !(await probe(agent, 1)).authorized && (await probe(second, 2)).authorized);
  const revoked = (await human.revoke(wallet.id)).body;
  const after = await probe(second, 2);
  check("revoked by the owner, access gone on-chain", revoked.status === "confirmed" && !after.authorized && after.reason === "no_membership", JSON.stringify(after));
  const end = await readSafe(h.chain, wallet.address);
  check("the human is still the only owner", end.deployed && end.owners.length === 1 && end.owners[0] === human.owner.address);

  console.log(`\nWallet ${explorer}/address/${wallet.address}`);
} finally {
  for (const t of await txs()) console.log(`${t.purpose.padEnd(17)} ${t.status.padEnd(10)} gas ${String(t.gas_used).padStart(7)}  ${explorer}/tx/0x${t.hash}`);
  console.log(`Relayer spent ${formatEther(before - await h.chain.getBalance({ address: relayer.address }))} test ETH`);
  await h.stop();
}
console.log(failures ? `${failures} FAILED` : "All live checks passed");
process.exit(failures ? 1 : 0);
