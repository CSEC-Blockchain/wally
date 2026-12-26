/**
 * Runs spending policies on the real Base Sepolia network, with real payments in USDC and EURC.
 * The relayer's account also holds the test tokens. It funds the wallet, is the approved recipient, and gets the rest
 * back at the end, so the same tokens can be used again. Forbidden calls are signed and simulated, never broadcast.
 * Needs RELAYER_PRIVATE_KEY, RPC_URL and a Postgres server in TEST_DATABASE_URL.
 */
import {
  type Call, agentTypedData, attachAgentSignature, buildSafeTx, checkSalt, compilePolicy, encodePolicyCall, encodeSafeExecution, encodeTransfer, explainRevert, getNetwork, limitsMatch,
  predictRoles, readAllowances, readSafe, readTokenBalance, revertData, safeTypedData,
} from "@wally/shared";
import { type Hex, createWalletClient, encodeFunctionData, formatEther, formatUnits, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyChain } from "../src/chain";
import { workerConfig } from "../src/config";
import { account, startHarness } from "../test/harness";

const config = workerConfig({ DATABASE_URL: "unused", APP_ORIGIN: "http://localhost:3000", ...process.env });
const chainId = config.CHAIN_ID, { explorer, chain, tokens } = getNetwork(chainId);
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
const held = (of: Hex, token: "USDC" | "EURC") => readTokenBalance(h.chain, chainId, token, of);
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  ${detail}`}`); };

const NEED = { USDC: units(4), EURC: units(2) };
const before = await h.chain.getBalance({ address: relayer.address });
for (const t of ["USDC", "EURC"] as const) if (await held(shop, t) < NEED[t]) throw new Error(`${shop} needs at least ${formatUnits(NEED[t], 6)} test ${t}`);
let drain = async () => {};

try {
  const human = await h.signIn();
  const { id, address: safe } = await human.deployedWallet();
  const roles = predictRoles(chainId, safe);
  drain = async () => {
    for (const t of ["USDC", "EURC"] as const) {
      const rest = await held(safe, t), state = await readSafe(h.chain, safe);
      if (!rest || !state.deployed) continue;
      const tx = buildSafeTx(encodeTransfer(chainId, t, shop, rest), state.nonce);
      await send(encodeSafeExecution(safe, tx, await human.owner.signTypedData(safeTypedData(chainId, safe, tx))));
    }
    check("the rest of the tokens went back", await held(safe, "USDC") + await held(safe, "EURC") === 0n);
  };
  for (const t of ["USDC", "EURC"] as const) await send(encodeTransfer(chainId, t, safe, NEED[t]));
  check("wallet deployed and funded", await held(safe, "USDC") === NEED.USDC && await held(safe, "EURC") === NEED.EURC, safe);

  const agent = await human.agent();
  const rules = (daily: string) => ({
    tokens: [{ token: "USDC", perPayment: "1", daily, weekly: "3", monthly: "4" }, { token: "EURC", perPayment: "0.5", daily: "1", weekly: null, monthly: null }],
    recipients: [{ address: shop, label: "Shop" }], contracts: [], expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const first = (await human.publish(id, agent.id, rules("2"))).body;
  check("policy in force, read back from the chain", first.status === "active" && limitsMatch(compilePolicy(chainId, first.rules), await readAllowances(h.chain, chainId, safe)), first.failureCode ?? "");

  const pay = async (token: "USDC" | "EURC", amount: string) => {
    const { body } = await agent.submit(id, { type: "transfer", token, to: shop, amount });
    await h.settle(); await pause();
    return (await agent.as("GET", `/transactions/${body.id}`)).body;
  };
  for (const [token, amount] of [["USDC", "1"], ["EURC", "0.5"]] as const) { const t = await pay(token, amount); check(`the agent paid ${amount} ${token}`, t.status === "confirmed", t.failureCode ?? t.decision.reasons.map((r: { code: string }) => r.code)); }
  check("balances moved by exactly that", await held(safe, "USDC") === NEED.USDC - units(1) && await held(safe, "EURC") === NEED.EURC - units(0.5));

  /** Straight to the live contracts, as an agent that ignores Wally. */
  const signed = async (data: Hex, signer = agent.signer) => { const salt = checkSalt(`live-${Math.random()}`); return attachAgentSignature(roles, data, salt, await signer.signTypedData(agentTypedData(chainId, roles, data, salt))); };
  const attempt = async (data: Hex, signer = agent.signer) => {
    try { await h.chain.call({ account: relayer.address, ...await signed(data, signer) }); return "allowed"; }
    catch (e) { const d = revertData(e); if (d === undefined) throw e; return explainRevert(d); }
  };
  const transfer = (amount: bigint, to: Hex = shop, version = 1, token: "USDC" | "EURC" = "USDC") => encodePolicyCall(version, encodeTransfer(chainId, token, to, amount));
  const raw = (to: Hex, text: string, args: readonly unknown[]) => encodePolicyCall(1, { to, data: encodeFunctionData({ abi: parseAbi([text] as never) as never, args: args as never } as never) });
  const expect = async (name: string, data: Hex, want: string, signer = agent.signer) => { const got = await attempt(data, signer); check(name, got === want, got); };
  await expect("control: 1 USDC, exactly the limit, is allowed", transfer(units(1)), "allowed");
  await expect("0.000001 USDC over the payment limit is refused", transfer(units(1) + 1n), "over_payment_limit");
  await expect("another recipient is refused", transfer(1n, agent.signer.address), "recipient_not_approved");
  for (const [name, data] of [["approve", raw(tokens.USDC.address, "function approve(address,uint256)", [shop, 1n])], ["making itself an owner", raw(safe, "function addOwnerWithThreshold(address,uint256)", [agent.signer.address, 1n])],
    ["changing its own rules", raw(roles, "function setAllowance(bytes32,uint128,uint128,uint128,uint64,uint64)", [`0x${"0".repeat(64)}`, 1n, 1n, 1n, 1n, 1n])]] as const) { const got = await attempt(data); check(`${name} is refused`, got !== "allowed", got); }
  const stranger = await attempt(transfer(1n), account());
  check("another key is refused", stranger !== "allowed", stranger);

  // A real payment that never touched the API, then the daily limit.
  await h.newWorker().scan();
  check("a payment made without Wally succeeds within the limits", (await send(await signed(transfer(units(1))))).status === "success");
  await expect("the day's 2 USDC are used up, so 0.000001 more is refused", transfer(1n), "over_daily_limit");
  const refused = await pay("USDC", "0.1");
  check("the API gives the same answer, with the reason", refused.status === undefined || refused.status === "rejected", (await agent.request(id, { type: "transfer", token: "USDC", to: shop, amount: "0.1" })).body.decision.reasons[0]?.message);
  let direct = null;
  for (let i = 0; i < 10 && !direct; i++) { await h.newWorker().scan(); direct = (await human.as("GET", `/wallets/${id}/transactions`)).body.data.find((t: { source: string }) => t.source === "direct"); if (!direct) await pause(); }
  check("the scanner found it", direct?.amount === "1");

  const second = (await human.publish(id, agent.id, rules("2.5"))).body;
  await pause();
  check("a higher daily limit keeps what was spent", second.status === "active", second.failureCode ?? "");
  await expect("0.5 USDC of the new limit is left", transfer(units(0.5), shop, 2), "allowed");
  await expect("and not a unit more", transfer(units(0.5) + 1n, shop, 2), "over_daily_limit");
  check("the old version no longer works", await attempt(transfer(1n)) !== "allowed");

  await human.sign((await human.as("POST", `/wallets/${id}/policy/disable`)).body.id);
  await h.settle(); await pause();
  check("switched off", (await human.as("GET", `/wallets/${id}/policy`)).body.status === "disabled" && await attempt(transfer(1n, shop, 2)) !== "allowed");
  await human.publish(id, agent.id, rules("2.5"));
  const revoked = (await human.revoke(id)).body;
  await pause();
  check("revoked by the owner", revoked.status === "confirmed" && await attempt(transfer(1n, shop, 3)) !== "allowed", revoked.failureCode ?? "");
  const end = await readSafe(h.chain, safe);
  check("the human is still the only owner", end.deployed && end.owners.length === 1 && end.owners[0] === human.owner.address);
  console.log(`\nWallet ${explorer}/address/${safe}`);
} finally {
  await drain().catch((e) => { failures++; console.error("Could not return the tokens", e); });
  for (const t of (await h.db.query("SELECT purpose, encode(tx_hash, 'hex') AS hash, status, gas_used FROM chain_submissions ORDER BY created_at")).rows) console.log(`${t.purpose.padEnd(14)} ${t.status.padEnd(10)} gas ${String(t.gas_used).padStart(8)}  ${explorer}/tx/0x${t.hash}`);
  console.log(`Relayer spent ${formatEther(before - await h.chain.getBalance({ address: relayer.address }))} test ETH`);
  await h.stop();
}
console.log(failures ? `${failures} FAILED` : "All live checks passed");
process.exit(failures ? 1 : 0);
