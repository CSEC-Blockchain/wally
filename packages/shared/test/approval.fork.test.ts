import { type Address, type Hex, concat, encodeAbiParameters, encodeFunctionData, keccak256, numberToHex, pad, parseAbi, parseEventLogs, toFunctionSelector, toHex } from "viem";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type ApprovalTerms, type Call, type PolicyRules, type RoleRef, type SafeTx, accrue, agentTypedData, approvalCheckAbi, approvalKey, approvalRoleKey, attachAgentSignature, budgetKey,
  budgetKeys, buildSafeTx, compilePolicy, describeSafeTx, encodeApproval, encodeApprovedCall, encodeDisablePolicy, encodeInstallPolicy, encodeMultiSend, encodePolicyCall,
  encodeSafeDeployment, encodeSafeExecution, encodeTransfer, evaluate, explainRevert, getNetwork, holdsApprovalRole, limitsMatch, parsePolicy, policyMatchesLogs, predictRoles, predictSafe,
  probeApproval, readAllowances, readSafe, readTokenBalance, revertData, rolesAbi, safeSaltNonce, safeTypedData,
} from "../src";
import { account, giveUsdc, startFork } from "./fork";

/*
 * Approvals against the real Safe, Roles and token contracts, on a local copy of Base Sepolia. Wally's API is not
 * involved: whatever is refused here is refused by the chain, even if every part of Wally is compromised or skipped.
 */

const chainId = 84532, DAY = 86_400;
const { contracts, tokens } = getNetwork(chainId);
const WETH: Address = "0x4200000000000000000000000000000000000006";
const owner = account(), shop = account().address, stranger = account();
const units = (n: number) => BigInt(Math.round(n * 1e6));
let fork: Awaited<ReturnType<typeof startFork>>;
const c = () => fork.client as never;
const now = async () => Number((await fork.client.getBlock()).timestamp);
const travel = async (timestamp: number) => { await fork.client.setNextBlockTimestamp({ timestamp: BigInt(timestamp) }); await fork.client.mine({ blocks: 1 }); };
const encode = (signature: string, args: readonly unknown[]) => encodeFunctionData({ abi: parseAbi([signature] as never) as never, args: args as never } as never) as Hex;
type Signer = ReturnType<typeof account>;

beforeAll(async () => { fork = await startFork(); }, 60_000);
afterAll(() => fork?.stop());

/** Alone: 5 a payment, 6 a day. With approval: 8 a payment. In total: 20 a day. */
async function setup(name: string, over: object = {}) {
  const agent = account(), salt = safeSaltNonce(`approval ${name}`);
  const safe = predictSafe(chainId, owner.address, salt), roles = predictRoles(chainId, safe);
  await fork.send(encodeSafeDeployment(chainId, owner.address, salt));
  await giveUsdc(fork.client, tokens.USDC.address, safe, units(1000));
  const start = await now();
  const rules = (more: object = {}): PolicyRules => {
    const r = parsePolicy({
      tokens: [{ token: "USDC", perPayment: "8", daily: "20", weekly: null, monthly: null, withoutApproval: { perPayment: "5", daily: "6" } }], recipients: [{ address: shop, label: "" }],
      contracts: [{ address: WETH, label: "", methods: ["withdraw(uint256)"], needsApproval: true }], expiresAt: new Date((start + 30 * DAY) * 1000).toISOString(), ...over, ...more,
    }, { chainId, safe, now: start });
    if (!r.ok) throw new Error(JSON.stringify(r.problems));
    return r.rules;
  };
  const nonce = async () => { const s = await readSafe(c(), safe); return s.deployed ? s.nonce : 0n; };
  const signed = async (tx: SafeTx, signer: Signer = owner) => encodeSafeExecution(safe, tx, await signer.signTypedData(safeTypedData(chainId, safe, tx)));
  const asOwner = async (tx: SafeTx, signer?: Signer) => (await fork.send(await signed(tx, signer))).status;
  const install = async (version: number, more: object = {}, removes: RoleRef[] = []) => {
    const allowances = await readAllowances(c(), chainId, safe), state = await readSafe(c(), safe);
    const p = { chainId, safe, agent: agent.address, version, policy: compilePolicy(chainId, rules(more)), allowances, removes, rolesDeployed: Boolean(await fork.client.getCode({ address: roles })), moduleEnabled: state.deployed && state.modules.length > 0 };
    const tx = encodeInstallPolicy(p, await nonce());
    describeSafeTx(tx, { chainId, safe, owner: owner.address, allowances });
    const receipt = await fork.send(await signed(tx));
    expect(receipt.status).toBe("success");
    expect(policyMatchesLogs(receipt.logs, p)).toBe(true);
    expect(limitsMatch(p.policy, await readAllowances(c(), chainId, safe))).toBe(true);
    return { receipt, p };
  };
  const terms = async (o: Partial<ApprovalTerms> = {}): Promise<ApprovalTerms> =>
    ({ chainId, safe, agent: agent.address, version: 1, request: approvalKey("apr_1"), deadline: await now() + 1800, call: encodeTransfer(chainId, "USDC", shop, units(8)), ...o });
  /** The agent, ignoring Wally: its own key straight to the contracts. */
  const act = async (data: Hex, signer: Signer = agent) => {
    const s = keccak256(toHex(`${Math.random()}`));
    const call = attachAgentSignature(roles, data, s, await signer.signTypedData(agentTypedData(chainId, roles, data, s)));
    let reason = "allowed";
    try { await fork.client.call({ account: fork.relayer.address, ...call }); } catch (e) { reason = explainRevert(revertData(e)); }
    expect((await fork.send(call)).status).toBe(reason === "allowed" ? "success" : "reverted");
    return reason;
  };
  const first = await install(1);
  return {
    agent, safe, roles, start, rules, nonce, signed, asOwner, install, terms, act, first,
    pay: (n: number, version = 1, to: Address = shop) => encodePolicyCall(version, encodeTransfer(chainId, "USDC", to, units(n))),
    sum: (n: number, to: Address = shop) => encodeTransfer(chainId, "USDC", to, units(n)),
    approval: async (o: Partial<ApprovalTerms> = {}) => encodeApproval(await terms(o), await nonce()),
    left: async (window: "daily" | "alone") => accrue((await readAllowances(c(), chainId, safe))[budgetKey("USDC", window)]!, await now()).balance,
    paid: (to: Address = shop) => readTokenBalance(c(), chainId, "USDC", to),
    target: (version = 1) => ({ chainId, safe, owner: owner.address, agent: agent.address, roleNumber: version, kind: "policy" as const, approved: { token: "USDC" as const, to: shop } }),
  };
}

describe("an approved payment", () => {
  test("pays exactly what was signed, once, and counts toward the shared limit only", async () => {
    const w = await setup("happy"), before = await w.paid();
    const call = await w.signed(await w.approval());
    const receipt = await fork.send(call);
    expect(receipt.status).toBe("success");
    expect(await w.paid() - before).toBe(units(8));
    expect([await w.left("daily"), await w.left("alone")]).toEqual([units(12), units(6)]);
    const [used] = parseEventLogs({ abi: approvalCheckAbi, eventName: "ApprovalUsed", logs: receipt.logs });
    expect(used).toMatchObject({ address: contracts.approvalCheck.address.toLowerCase(), args: { wallet: w.safe, request: approvalKey("apr_1"), agent: w.agent.address, policyVersion: 1n } });
    for (let i = 0; i < 2; i++) expect((await fork.send(call)).status).toBe("reverted");
    expect(await w.paid() - before).toBe(units(8));
    console.log(`gas: approved payment ${receipt.gasUsed}`);
  });

  test("a contract call runs with the approved data, and the agent cannot make it alone", async () => {
    const w = await setup("call");
    const call: Call = { to: WETH, data: encode("function withdraw(uint256)", [0n]) };
    expect(await w.act(encodePolicyCall(1, call))).toBe("target_not_approved");
    expect(await w.asOwner(await w.approval({ call }))).toBe("success");
    for (const other of [{ to: WETH, data: encode("function approve(address,uint256)", [shop, 1n]) }, { to: contracts.safeProxyFactory.address, data: toFunctionSelector("proxyCreationCode()") }]) expect(await w.asOwner(await w.approval({ call: other }))).toBe("reverted");
  });

  test("the policy still applies: maximum, daily total, recipient and version", async () => {
    const w = await setup("within"), before = await w.paid();
    for (const [o, why] of [[{ call: w.sum(8.000001) }, "over_payment_limit"], [{ call: w.sum(1, stranger.address) }, "recipient_not_approved"], [{ version: 2 }, "no_access"],
      [{ call: { to: tokens.USDC.address, data: encode("function approve(address,uint256)", [shop, 1n]) } }, "method_not_approved"], [{ call: { to: w.safe, data: encode("function enableModule(address)", [shop]) } }, "target_not_approved"]] as const) {
      expect(await probeApproval(c(), await w.terms(o))).toBe(why);
      expect(await w.asOwner(await w.approval(o))).toBe("reverted");
    }
    for (const request of ["a", "b"]) expect(await w.asOwner(await w.approval({ request: approvalKey(request) }))).toBe("success");
    expect(await probeApproval(c(), await w.terms())).toBe("over_daily_limit");
    expect(await w.asOwner(await w.approval())).toBe("reverted");
    expect(await w.asOwner(await w.approval({ call: w.sum(4) }))).toBe("success"); // exactly the last of the 20
    expect(await w.paid() - before).toBe(units(20));
    expect(await w.act(w.pay(0.000001))).toBe("over_daily_limit"); // approved payments used up the agent's share too
  });

  test("a call the wallet cannot make fails, spends no budget, and pays once when sent again", async () => {
    const w = await setup("retry"), before = await w.paid(), call = await w.signed(await w.approval());
    await giveUsdc(fork.client, tokens.USDC.address, w.safe, 0n);
    expect((await fork.send(call)).status).toBe("reverted");
    expect(await w.left("daily")).toBe(units(20));
    await giveUsdc(fork.client, tokens.USDC.address, w.safe, units(100));
    expect(await w.act(w.pay(5))).toBe("allowed"); // the agent's own payments do not disturb a signed approval
    expect([(await fork.send(call)).status, (await fork.send(call)).status]).toEqual(["success", "reverted"]);
    expect(await w.paid() - before).toBe(units(13));
  });
});

describe("an agent that never talks to Wally", () => {
  test("cannot pay more than its own limits, by any split, or use the approval role", async () => {
    const w = await setup("bypass"), before = await w.paid();
    expect(await w.act(w.pay(8))).toBe("over_payment_limit");
    expect(await w.act(w.pay(5.000001))).toBe("over_payment_limit");
    for (const signer of [w.agent, stranger, fork.relayer]) expect(await w.act(encodeApprovedCall(1, w.sum(8)), signer)).toBe("no_access");
    expect(await w.act(w.pay(4))).toBe("allowed");
    expect(await w.act(w.pay(4))).toBe("over_alone_limit"); // 8 as 4 + 4
    expect(await w.act(w.pay(2))).toBe("allowed");
    expect(await w.act(w.pay(0.000001))).toBe("over_alone_limit");
    expect(await w.paid() - before).toBe(units(6));
  });
  test("cannot approve itself, whoever sends it", async () => {
    const w = await setup("self"), before = await w.paid(), tx = await w.approval();
    for (const signer of [w.agent, stranger, fork.relayer]) expect(await w.asOwner(tx, signer)).toBe("reverted");
    // Running the two steps itself proves nothing: anyone may emit the event, but only the wallet holds the role.
    const t = await w.terms();
    expect((await fork.send({ to: contracts.approvalCheck.address, data: encodeFunctionData({ abi: approvalCheckAbi, functionName: "check", args: [t.request, t.agent, 1n, BigInt(t.deadline)] }) })).status).toBe("success");
    expect(await w.act(encodeApprovedCall(1, t.call))).toBe("no_access");
    expect(await w.paid()).toBe(before);
  });
  test("cannot forge the wallet's own contract signature", async () => {
    const w = await setup("forged"), before = await w.paid(), data = encodeApprovedCall(1, w.sum(8)), salt = pad("0x7");
    const own = await w.agent.signTypedData(agentTypedData(chainId, w.roles, data, salt));
    const at = numberToHex((data.length - 2) / 2, { size: 32 });
    for (const inner of ["0x" as Hex, own, pad("0x1626ba7e", { dir: "right" }), concat([pad(owner.address), pad("0x0"), "0x01"]), concat([pad(owner.address), pad("0x0"), "0x00"])]) {
      expect((await fork.send({ to: w.roles, data: concat([data, inner, salt, pad(w.safe), at, "0x00"]) })).status).toBe("reverted");
    }
    expect(await w.paid()).toBe(before);
    // Known limit, documented in SECURITY.md: the owner's key can also approve with a Safe message, which has no deadline.
    // Wally never asks for one. It still cannot go beyond the policy.
    const hash = await fork.client.readContract({ address: w.roles, abi: parseAbi(["function moduleTxHash(bytes, bytes32) view returns (bytes32)"]), functionName: "moduleTxHash", args: [data, salt] });
    const byOwner = await owner.signTypedData({ domain: { chainId, verifyingContract: w.safe }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: encodeAbiParameters([{ type: "bytes32" }], [hash]) } });
    expect((await fork.send({ to: w.roles, data: concat([data, byOwner, salt, pad(w.safe), at, "0x00"]) })).status).toBe("success");
    expect(await w.left("daily")).toBe(units(12));
  });
});

describe("a signed approval", () => {
  test("is void if anything in it changes", async () => {
    const w = await setup("tampered"), before = await w.paid(), t = await w.terms(), n = await w.nonce(), tx = encodeApproval(t, n);
    const signature = await owner.signTypedData(safeTypedData(chainId, w.safe, tx));
    const batchWith = (calls: Call[]) => buildSafeTx({ to: contracts.multiSendCallOnly.address, data: encodeMultiSend(calls) }, n, 1);
    const altered: SafeTx[] = [
      encodeApproval({ ...t, call: w.sum(7) }, n), encodeApproval({ ...t, call: w.sum(8, stranger.address) }, n), encodeApproval({ ...t, deadline: t.deadline + 1 }, n), encodeApproval({ ...t, agent: stranger.address }, n),
      encodeApproval({ ...t, version: 2 }, n), encodeApproval({ ...t, request: approvalKey("apr_2") }, n), { ...tx, value: 1n }, { ...tx, operation: 0 }, { ...tx, to: w.roles }, { ...tx, gasPrice: 1n },
      batchWith([{ to: w.roles, data: encodeApprovedCall(1, t.call) }]), batchWith([t.call]),
    ];
    for (const other of altered) expect((await fork.send(encodeSafeExecution(w.safe, other, signature))).status).toBe("reverted");
    expect(await w.paid()).toBe(before);
    expect((await fork.send(encodeSafeExecution(w.safe, tx, signature))).status).toBe("success");
  });
  test("does not work on another wallet of the same owner", async () => {
    const [a, b] = [await setup("one"), await setup("two")], tx = await a.approval();
    const signature = await owner.signTypedData(safeTypedData(chainId, a.safe, tx));
    expect((await fork.send(encodeSafeExecution(b.safe, tx, signature))).status).toBe("reverted");
  });
  test("ends at its deadline, to the second", async () => {
    const snapshot = await fork.client.snapshot();
    const w = await setup("deadline"), deadline = await now() + 1000, call = await w.signed(await w.approval({ deadline }));
    const works = () => fork.client.call({ account: fork.relayer.address, ...call }).then(() => true, () => false);
    await travel(deadline - 1);
    expect(await works()).toBe(true);
    await travel(deadline);
    expect(await works()).toBe(false);
    expect((await fork.send(call)).status).toBe("reverted");
    await fork.client.revert({ id: snapshot });
  });
  test("ends with the policy", async () => {
    const snapshot = await fork.client.snapshot();
    const w = await setup("policy-end");
    await travel(w.start + 30 * DAY);
    expect(await probeApproval(c(), await w.terms())).toBe("policy_expired");
    expect(await w.asOwner(await w.approval())).toBe("reverted");
    await fork.client.revert({ id: snapshot });
  });
  test("is void once the agent is removed, and no new one can be made", async () => {
    const w = await setup("removed"), before = await w.paid(), stale = await w.signed(await w.approval());
    expect(await holdsApprovalRole(c(), w.target())).toBe(true);
    expect(await w.asOwner(encodeDisablePolicy({ chainId, safe: w.safe, agent: w.agent.address, version: 1 }, await w.nonce()))).toBe("success");
    expect((await fork.send(stale)).status).toBe("reverted");
    expect(await holdsApprovalRole(c(), w.target())).toBe(false);
    expect(await w.asOwner(await w.approval())).toBe("reverted"); // freshly signed by the owner
    expect(await w.act(w.pay(1))).toBe("no_access");
    expect(await w.paid()).toBe(before);
  });
  test("is void once a new policy version is in force", async () => {
    const w = await setup("versions"), removes: RoleRef[] = [{ kind: "policy", agent: w.agent.address, roleNumber: 1 }], stale = await w.signed(await w.approval());
    expect(await w.act(w.pay(4))).toBe("allowed");
    await w.install(2, {}, removes);
    expect((await fork.send(stale)).status).toBe("reverted");
    expect(await w.asOwner(await w.approval())).toBe("reverted"); // version 1 again, freshly signed
    expect(await w.asOwner(await w.approval({ version: 2 }))).toBe("success");
    expect([await w.left("daily"), await w.left("alone")]).toEqual([units(8), units(2)]); // 4 alone and 8 approved carried over
    // Back to a policy without approvals: the approval role must not survive.
    await w.install(3, { tokens: [{ token: "USDC", perPayment: "8", daily: "20", weekly: null, monthly: null }], contracts: [] }, [{ ...removes[0]!, roleNumber: 2 }]);
    for (const version of [2, 3]) expect(await w.asOwner(await w.approval({ version, call: w.sum(1) }))).toBe("reverted");
    expect(await w.act(w.pay(8, 3))).toBe("allowed"); // the agent may now use all of it alone
  });
});

test("zero alone means that nothing goes out without the owner, and the agent still holds its role", async () => {
  const w = await setup("always", { tokens: [{ token: "USDC", perPayment: "8", daily: "20", weekly: "20", monthly: null, withoutApproval: { perPayment: "0", daily: "0" } }] });
  expect(await w.act(w.pay(0.000001))).toBe("over_payment_limit");
  expect(await w.act(w.pay(0))).toBe("allowed");
  expect(await w.asOwner(await w.approval())).toBe("success");
});

test("the largest policy with approvals fits the relayer's gas limit", async () => {
  const w = await setup("largest", {
    tokens: ["USDC", "EURC"].map((token) => ({ token, perPayment: "5", daily: "10", weekly: "15", monthly: "20", withoutApproval: { perPayment: "1", daily: "2" } })),
    recipients: Array.from({ length: 50 }, () => ({ address: account().address, label: "" })),
    contracts: [{ address: WETH, label: "", methods: Array.from({ length: 10 }, (_, i) => `m${i}(uint256,bytes)`), needsApproval: true }],
  });
  console.log(`gas: installing the largest policy with approvals ${w.first.receipt.gasUsed}`);
  expect(w.first.receipt.gasUsed).toBeLessThan(7_500_000n);
});

describe("the evaluator and the contracts agree about approvals", () => {
  test("on every case in the table", async () => {
    const w = await setup("agreement"), rules = w.rules(), policy = compilePolicy(chainId, rules);
    const amounts = ["0.000001", "4.999999", "5", "5.000001", "6", "7.999999", "8", "8.000001", "12", "20.000001"];
    const requests = [
      ...amounts.flatMap((amount) => [shop, stranger.address, w.agent.address].map((to) => ({ type: "transfer", token: "USDC", to, amount }))),
      { type: "call", to: WETH, data: encode("function withdraw(uint256)", [0n]) }, { type: "call", to: WETH, data: toFunctionSelector("deposit()") }, { type: "call", to: contracts.usdc.address, data: "0xa9059cbb" as Hex },
    ];
    let compared = 0;
    const compare = async (where: string) => {
      const at = await now(), allowances = await readAllowances(c(), chainId, w.safe);
      const budgets = { USDC: Object.fromEntries(budgetKeys(policy).map((b) => [b.window, accrue(allowances[b.key]!, at).balance])) };
      const facts = { chainId, policy: rules, now: at, agentActive: true, walletReady: true, access: "ok" as const, budgets, balances: { USDC: await readTokenBalance(c(), chainId, "USDC", w.safe) } };
      await Promise.all(requests.map(async (r) => {
        const { outcome } = evaluate(facts, r);
        const call = "amount" in r ? encodeTransfer(chainId, "USDC", r.to as Address, units(Number(r.amount))) : { to: r.to as Address, data: r.data as Hex };
        const alone = await fork.client.call({ account: w.agent.address, to: w.roles, data: encodePolicyCall(1, call) }).then(() => true, () => false);
        const approved = await probeApproval(c(), { chainId, safe: w.safe, version: 1, call }) === "allowed";
        expect([alone, approved], `${where}: ${JSON.stringify(r)} ${outcome}`).toEqual([outcome === "ALLOWED", outcome === "ALLOWED" || outcome === "REQUIRES_APPROVAL"]);
        compared++;
      }));
    };
    await compare("untouched");
    await w.act(w.pay(4));
    await compare("4 spent alone");
    await w.asOwner(await w.approval());
    await compare("8 more with approval");
    await w.asOwner(await w.approval({ call: w.sum(7.5) }));
    await compare("half a dollar left today");
    console.log(`agreement on approvals: ${compared} comparisons`);
  }, 60_000);
});
