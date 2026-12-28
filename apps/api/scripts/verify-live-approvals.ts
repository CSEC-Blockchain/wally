/**
 * Runs human approvals on the real Base Sepolia network, with one approved payment in USDC.
 * The relayer's account also holds the test tokens. It funds the wallet, is the approved recipient, and gets the rest
 * back at the end, so the same tokens can be used again. Forbidden calls are signed and simulated, never broadcast.
 * Needs RELAYER_PRIVATE_KEY, RPC_URL and a Postgres server in TEST_DATABASE_URL.
 */
import {
  APPROVAL_SECONDS, type Call, type SafeTx, agentTypedData, approvalCheckAbi, approvalKey, attachAgentSignature, buildSafeTx, checkSalt, encodeApproval, encodeApprovedCall, encodePolicyCall, encodeSafeExecution,
  encodeTransfer, explainRevert, getNetwork, predictRoles, readSafe, readTokenBalance, revertData, safeTypedData,
} from "@wally/shared";
import { type Hex, createWalletClient, decodeErrorResult, encodeFunctionData, formatEther, formatUnits, http, isAddressEqual, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyChain } from "../src/chain";
import { workerConfig } from "../src/config";
import { startHarness } from "../test/harness";

const config = workerConfig({ DATABASE_URL: "unused", APP_ORIGIN: "http://localhost:3000", ...process.env });
const chainId = config.CHAIN_ID, { explorer, chain, contracts } = getNetwork(chainId);
await verifyChain(config);
const relayer = privateKeyToAccount(config.RELAYER_PRIVATE_KEY), shop = relayer.address;
const h = await startHarness({ url: config.RPC_URL, relayer });
const wallet = createWalletClient({ account: relayer, chain, transport: http(config.RPC_URL) });
const units = (n: number) => BigInt(Math.round(n * 1e6));
const pause = () => new Promise((r) => setTimeout(r, 2500)); // public nodes do not all see a new block at once
const send = async (call: Call) => {
  const hash = await wallet.sendTransaction(call);
  const receipt = await h.chain.waitForTransactionReceipt({ hash });
  await pause();
  return receipt;
};
const held = (of: Hex) => readTokenBalance(h.chain, chainId, "USDC", of);
const chainTime = async () => Number((await h.chain.getBlock()).timestamp);
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  ${detail}`}`); };

const NEED = units(4);
const before = await h.chain.getBalance({ address: relayer.address });
if (await held(shop) < NEED) throw new Error(`${shop} needs at least ${formatUnits(NEED, 6)} test USDC`);
let drain = async () => {};

try {
  const human = await h.signIn();
  const { id, address: safe } = await human.deployedWallet();
  await pause();
  if (!(await readSafe(h.chain, safe)).deployed) throw new Error("The wallet was not deployed, so it gets no money"); // its owner's key is gone when this ends
  const roles = predictRoles(chainId, safe);
  const ownerSigned = async (tx: SafeTx, signer = human.owner) => encodeSafeExecution(safe, tx, await signer.signTypedData(safeTypedData(chainId, safe, tx)));
  const nonce = async () => { const s = await readSafe(h.chain, safe); if (!s.deployed) throw new Error("The wallet is not deployed"); return s.nonce; };
  drain = async () => {
    const rest = await held(safe);
    if (rest) await send(await ownerSigned(buildSafeTx(encodeTransfer(chainId, "USDC", shop, rest), await nonce())));
    check("the rest of the tokens went back", await held(safe) === 0n);
  };
  await send(encodeTransfer(chainId, "USDC", safe, NEED));
  check("wallet deployed and funded", await held(safe) === NEED, safe);

  const agent = await human.agent();
  const policy = {
    tokens: [{ token: "USDC", perPayment: "2", daily: "3", weekly: null, monthly: null, withoutApproval: { perPayment: "0.5", daily: "1" } }],
    recipients: [{ address: shop, label: "Shop" }], contracts: [], expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const published = (await human.publish(id, agent.id, policy)).body;
  check("policy with approvals in force, read back from the chain", published.status === "active", published.failureCode ?? "");
  if (published.status !== "active") throw new Error("Nothing to test without a policy");
  await pause();

  const ask = async (amount: string) => (await agent.request(id, { type: "transfer", token: "USDC", to: shop, amount, reason: "Live test" })).body;
  const read = async (approvalId: string) => (await human.as("GET", `/approvals/${approvalId}`)).body;
  /** What the live contracts answer, without broadcasting. */
  const attempt = async (call: Call) => {
    try { await h.chain.call({ account: relayer.address, ...call }); return "allowed"; }
    catch (e) { const d = revertData(e); if (d === undefined) throw e; return explainRevert(d); }
  };
  const refused = async (name: string, call: Call) => { const got = await attempt(call); check(name, got !== "allowed", got); };
  const byAgent = async (data: Hex) => { const salt = checkSalt(`live-${Math.random()}`); return attachAgentSignature(roles, data, salt, await agent.signer.signTypedData(agentTypedData(chainId, roles, data, salt))); };
  const transfer = (amount: number, to: Hex = shop) => encodeTransfer(chainId, "USDC", to, units(amount));
  const approval = (call: Call, deadline: number, version = 1) => ({ chainId, safe, agent: agent.signer.address, version, request: approvalKey("live-test"), deadline, call });
  const soon = async () => await chainTime() + APPROVAL_SECONDS;

  // 1. The agent asks, and cannot get around the owner.
  const asked = await ask("2");
  check("2 USDC waits for the owner", asked.status === "awaiting_approval" && asked.typedData === null, asked.decision.reasons.map((r: { code: string }) => r.code));
  check("control: the agent may pay 0.5 USDC alone", await attempt(await byAgent(encodePolicyCall(1, transfer(0.5)))) === "allowed");
  await refused("bypass: the agent signs the 2 USDC itself", await byAgent(encodePolicyCall(1, transfer(2))));
  await refused("bypass: the agent uses the approval role", await byAgent(encodeApprovedCall(1, transfer(2))));
  await refused("bypass: the agent signs the approval in the owner's place", await ownerSigned(encodeApproval(approval(transfer(2), await soon()), await nonce()), agent.signer));
  // Now, while the balance and the daily limit would allow it, so that only the limit per payment can refuse.
  check("control: an owner-signed approval of 2 USDC would pass", await attempt(await ownerSigned(encodeApproval(approval(transfer(2), await soon()), await nonce()))) === "allowed");
  await refused("owner-signed, but over the limit per payment", await ownerSigned(encodeApproval(approval(transfer(2.1), await soon()), await nonce())));
  const self = await agent.as("POST", `/approvals/${asked.approvalId}/prepare`);
  check("the API refuses an agent that tries to approve", self.status >= 400, `${self.status} ${self.body.error.code}`);
  check("nothing moved without the owner", await held(safe) === NEED);

  // 2. The owner approves. The payment runs once, exactly as signed.
  const signed = await human.approve(asked.approvalId);
  check("the owner's signature is accepted", signed.status === 202, signed.body.error?.code ?? "");
  await h.settle(); await pause();
  const done = await read(asked.approvalId);
  check("approved payment confirmed", done.status === "EXECUTED", done.failureCode ?? `${explorer}/tx/${done.txHash}`);
  check("exactly 2 USDC left the wallet", await held(safe) === NEED - units(2));
  const receipt = await h.chain.getTransactionReceipt({ hash: done.txHash });
  const [used] = parseEventLogs({ abi: approvalCheckAbi, eventName: "ApprovalUsed", logs: receipt.logs.filter((l) => isAddressEqual(l.address, contracts.approvalCheck.address)) });
  check("the chain recorded which request, wallet and agent", used?.args.request === approvalKey(asked.approvalId) && isAddressEqual(used.args.wallet, safe) && isAddressEqual(used.args.agent, agent.signer.address));
  const budget = (await human.as("GET", `/wallets/${id}/policy`)).body.budgets[0];
  check("it used the shared daily limit, not the agent's own", budget.windows[0].spent === "2" && budget.withoutApproval.spent === "0", `${budget.windows[0].available} USDC left today`);
  await refused("replay: the same signed approval again", { to: safe, data: (await h.chain.getTransaction({ hash: done.txHash })).input });
  await h.newWorker().scan();
  const history = (await human.as("GET", `/wallets/${id}/transactions`)).body.data;
  check("history shows it once, as requested through Wally", history.length === 1 && history[0].source === "api" && history[0].status === "confirmed");

  // 3. An approval stays inside the policy.
  const tooMuch = await ask("2.1");
  check("the API refuses 2.1 USDC outright", tooMuch.status === "rejected", tooMuch.decision.reasons.map((r: { code: string }) => r.code));
  const at = await nonce();
  const good = encodeApproval(approval(transfer(1), await soon()), at);
  const goodCall = await ownerSigned(good);
  check("control: an owner-signed approval of 1 USDC would pass", await attempt(goodCall) === "allowed");
  await refused("owner-signed, but over what is left today", await ownerSigned(encodeApproval(approval(transfer(1.1), await soon()), at)));
  await refused("owner-signed, but to another recipient", await ownerSigned(encodeApproval(approval(transfer(1, agent.signer.address), await soon()), at)));
  const signature = await human.owner.signTypedData(safeTypedData(chainId, safe, good));
  await refused("changed from 1 to 0.9 USDC after signing", encodeSafeExecution(safe, encodeApproval(approval(transfer(0.9), await soon()), at), signature));

  // 4. The owner says no.
  const unwanted = await ask("1");
  await human.as("POST", `/approvals/${unwanted.approvalId}/reject`, {});
  check("rejected request ends there", (await agent.as("GET", `/transactions/${unwanted.id}`)).body.status === "rejected" && (await human.approve(unwanted.approvalId)).status === 409);

  // 5. A signed approval ends by itself.
  const deadline = await chainTime() + 25, terms = approval(transfer(1), deadline);
  const expiring = await ownerSigned(encodeApproval(terms, at));
  check("signed approval works before its deadline", await attempt(expiring) === "allowed");
  while (await chainTime() <= deadline + 4) await pause();
  await refused("the same signed approval after its deadline", expiring);
  const why = await h.chain.call({ account: safe, to: contracts.approvalCheck.address, data: encodeFunctionData({ abi: approvalCheckAbi, functionName: "check", args: [terms.request, terms.agent, 1n, BigInt(deadline)] }) })
    .then(() => "allowed", (e) => decodeErrorResult({ abi: approvalCheckAbi, data: revertData(e)! }).errorName);
  check("and the deadline is the reason", why === "ApprovalExpired", why);

  // 6. Removing the agent ends approvals signed before it.
  check("control: the unused approval of 1 USDC still works", await attempt(goodCall) === "allowed");
  const revoked = (await human.revoke(id)).body;
  await pause();
  check("agent removed by the owner", revoked.status === "confirmed", revoked.failureCode ?? "");
  await refused("the approval signed before the removal", goodCall);
  await refused("a new approval under the removed policy", await ownerSigned(encodeApproval(approval(transfer(1), await soon()), await nonce())));
  console.log(`\nWallet ${explorer}/address/${safe}`);
} finally {
  await drain().catch((e) => { failures++; console.error("Could not return the tokens", e); });
  for (const t of (await h.db.query("SELECT purpose, encode(tx_hash, 'hex') AS hash, status, gas_used FROM chain_submissions ORDER BY created_at")).rows) console.log(`${t.purpose.padEnd(14)} ${t.status.padEnd(10)} gas ${String(t.gas_used).padStart(8)}  ${explorer}/tx/0x${t.hash}`);
  console.log(`Relayer spent ${formatEther(before - await h.chain.getBalance({ address: relayer.address }))} test ETH`);
  await h.stop();
}
console.log(failures ? `${failures} FAILED` : "All live checks passed");
process.exit(failures ? 1 : 0);
