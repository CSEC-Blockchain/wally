import { readFileSync } from "node:fs";
import { getSafeL2SingletonDeployment, getProxyFactoryDeployment, getMultiSendCallOnlyDeployment, getCompatibilityFallbackHandlerDeployment } from "@safe-global/safe-deployments";
import { type Address, concat, encodeFunctionData, zeroHash } from "viem";
import { describe, expect, test } from "vitest";
import { UnsafeTransactionError, buildSafeTx, decodeRevert, describeSafeTx, encodeLinkAgent, encodeMultiSend, encodeRevokeAgent, getNetwork, normalizeSignature, predictRoles, safeAbi, type SafeTx } from "../src";
import { APPROVAL_CHECK_CREATION_CODE, BUDGET_CHECK_CREATION_CODE, EXPIRY_CONDITION_CREATION_CODE } from "../src/bytecode";
import { account } from "./fork";

const chainId = 84532;
const { contracts } = getNetwork(chainId);
const [safe, owner, agent, stranger] = [account(), account(), account(), account()].map((a) => a.address) as [Address, Address, Address, Address];
const wallet = { chainId, safe, owner };
const base = { ...wallet, agent, roleNumber: 1, expiresAt: 1_900_000_000, rolesDeployed: false, moduleEnabled: false };

describe("pinned addresses", () => {
  test("Safe contracts match Safe's own published list", () => {
    const o = { version: "1.4.1", network: "84532" };
    for (const [ours, theirs] of [
      [contracts.safeSingleton, getSafeL2SingletonDeployment(o)], [contracts.safeProxyFactory, getProxyFactoryDeployment(o)],
      [contracts.multiSendCallOnly, getMultiSendCallOnlyDeployment(o)], [contracts.fallbackHandler, getCompatibilityFallbackHandlerDeployment(o)],
    ] as const) {
      expect(ours.address).toBe(theirs!.deployments.canonical!.address);
      expect(ours.codeHash).toBe(theirs!.deployments.canonical!.codeHash);
    }
  });
  test.each([["ExpiryCondition", EXPIRY_CONDITION_CREATION_CODE], ["BudgetCheck", BUDGET_CHECK_CREATION_CODE], ["ApprovalCheck", APPROVAL_CHECK_CREATION_CODE]])("%s bytecode is the compiled contract", (name, code) => {
    const artifact = JSON.parse(readFileSync(new URL(`../../../contracts/out/${name}.sol/${name}.json`, import.meta.url), "utf8"));
    expect(code).toBe(artifact.bytecode.object);
  });
  test("other networks are refused", () => expect(() => getNetwork(1)).toThrow("Unsupported chain"));
});

describe("describing a transaction before signing", () => {
  test("first link, later link, replacement and revocation", () => {
    const first = describeSafeTx(encodeLinkAgent(base, 0n), wallet);
    expect(first).toMatchObject({ kind: "link", agent, roleNumber: 1, expiresAt: base.expiresAt, replaces: null, installsRoles: true });
    expect(first.steps.join("\n")).toContain(agent);
    const later = encodeLinkAgent({ ...base, roleNumber: 2, rolesDeployed: true, moduleEnabled: true, replaces: { kind: "link", agent: stranger, roleNumber: 1 } }, 5n);
    expect(describeSafeTx(later, wallet)).toMatchObject({ kind: "link", roleNumber: 2, installsRoles: false, replaces: { kind: "link", agent: stranger, roleNumber: 1 } });
    expect(describeSafeTx(encodeRevokeAgent({ ...base }, 1n), wallet)).toMatchObject({ kind: "revoke", agent, roleNumber: 1 });
  });

  const good = encodeLinkAgent(base, 0n);
  const inner = (calls: { to: Address; data: `0x${string}` }[]) => ({ ...good, data: encodeMultiSend(calls) });
  const addOwner = encodeFunctionData({ abi: [{ type: "function", name: "addOwnerWithThreshold", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] }] as const, args: [stranger, 1n] });
  const bad: [string, SafeTx][] = [
    ["adds an owner", buildSafeTx({ to: safe, data: addOwner }, 0n)],
    ["hides an owner change in the batch", inner([{ to: safe, data: addOwner }])],
    ["enables another module", buildSafeTx({ to: safe, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [stranger] }) }, 0n)],
    ["delegatecalls another contract", { ...good, to: stranger }],
    ["pays a refund", { ...good, gasPrice: 1n }],
    ["sends ETH", { ...good, value: 1n }],
    ["has a different refund receiver", { ...good, refundReceiver: stranger }],
    ["appends bytes", { ...good, data: concat([good.data, "0x00"]) }],
    ["lets the agent pay someone else", encodeLinkAgent({ ...base, owner: stranger }, 0n)],
    ["belongs to another wallet", encodeLinkAgent({ ...base, safe: stranger }, 0n)],
    ["turns a revocation into a delegatecall", { ...encodeRevokeAgent(base, 0n), operation: 1 }],
    ["revokes on another contract", { ...encodeRevokeAgent(base, 0n), to: stranger }],
    ["is empty", buildSafeTx({ to: safe, data: "0x" }, 0n)],
  ];
  test.each(bad)("refuses one that %s", (_, tx) => expect(() => describeSafeTx(tx, wallet)).toThrow(UnsafeTransactionError));

  test("any single changed byte is refused or changes the description", () => {
    const original = JSON.stringify(describeSafeTx(good, wallet));
    const hex = good.data.slice(2);
    for (let i = 0; i < hex.length; i += 2) {
      const flipped = (parseInt(hex.slice(i, i + 2), 16) ^ 1).toString(16).padStart(2, "0");
      let result = "refused";
      try { result = JSON.stringify(describeSafeTx({ ...good, data: `0x${hex.slice(0, i)}${flipped}${hex.slice(i + 2)}` }, wallet)); } catch { /* refused */ }
      expect(result, `byte ${i / 2}`).not.toBe(original);
    }
  });
});

test("signatures with a recovery value of 0 or 1 are normalised, others refused", () => {
  const rs = "11".repeat(64);
  expect(normalizeSignature(`0x${rs}00`)).toBe(`0x${rs}1b`);
  expect(normalizeSignature(`0x${rs}1c`)).toBe(`0x${rs}1c`);
  expect(() => normalizeSignature(`0x${rs}`)).toThrow();
});

test("unknown revert data is never mistaken for a known reason", () => {
  expect(decodeRevert(undefined)).toBe("unknown_revert");
  expect(decodeRevert("0x12345678")).toBe("unknown_revert");
  expect(decodeRevert(zeroHash)).toBe("unknown_revert");
  expect(predictRoles(chainId, safe)).not.toBe(predictRoles(chainId, owner));
});
