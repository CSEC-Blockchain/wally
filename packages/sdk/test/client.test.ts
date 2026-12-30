import {
  DEFAULT_CHAIN_ID,
  agentTypedData,
  buildDelegationCheck,
  encodePolicyCall,
  encodeTransfer,
  predictRoles,
  transactionSalt,
} from "@wally/shared";
import { encodeFunctionData, getAddress, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, test, vi } from "vitest";
import { Wally, WallySigningError, WallyValidationError, createPayTool } from "../src";
import type { Transaction } from "../src/types";

const API_KEY = `wly_agt_${"B".repeat(43)}`;
const BASE_URL = "http://localhost:4000/v1";
const WALLET_ID = "wal_0123456789abcdef01234567";
const TX_ID = "txn_0123456789abcdef01234567";
const CHECK_ID = "chk_0123456789abcdef01234567";
const WALLET_ADDRESS = getAddress("0x1111111111111111111111111111111111111111");
const OWNER_ADDRESS = getAddress("0x2222222222222222222222222222222222222222");
const SHOP = getAddress("0x3333333333333333333333333333333333333333");
const STRANGER = getAddress("0x4444444444444444444444444444444444444444");
const TARGET = getAddress("0x5555555555555555555555555555555555555555");
const ROLES = predictRoles(DEFAULT_CHAIN_ID, WALLET_ADDRESS);
const SIGNER = privateKeyToAccount(`0x${"1".repeat(64)}`);

const ok = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const baseTx = (over: Partial<Transaction> = {}): Transaction => ({
  id: TX_ID,
  walletId: WALLET_ID,
  agentId: "agt_0123456789abcdef01234567",
  policyVersion: 1,
  source: "api",
  type: "transfer",
  token: "USDC",
  to: SHOP,
  amount: "1.50",
  data: null,
  status: "awaiting_signature",
  decision: { outcome: "ALLOWED", reasons: [] },
  approvalId: null,
  approvalExpiresAt: null,
  failureCode: null,
  txHash: null,
  signatureLive: false,
  signBy: "2026-12-30T12:00:00.000Z",
  createdAt: "2026-12-30T11:55:00.000Z",
  settledAt: null,
  ...over,
});

describe("Wally client", () => {
  test("requests, locally verifies, signs, and submits a USDC transfer", async () => {
    const typedData = agentTypedData(
      DEFAULT_CHAIN_ID,
      ROLES,
      encodePolicyCall(1, encodeTransfer(DEFAULT_CHAIN_ID, "USDC", SHOP, 1_500_000n)),
      transactionSalt(TX_ID),
    );
    const signSpy = vi.spyOn(SIGNER, "signTypedData");
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ ...baseTx(), typedData }, 201))
      .mockResolvedValueOnce(ok(baseTx({ status: "queued" }), 202));

    const wally = new Wally({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      signer: SIGNER,
      walletAddresses: { [WALLET_ID]: WALLET_ADDRESS },
      fetch: fetchMock,
      sleep: async () => {},
    });

    const result = await wally.transactions.request({
      walletId: WALLET_ID,
      token: "USDC",
      to: SHOP,
      amount: "1.50",
      idempotencyKey: "invoice-1042",
    });

    expect(result.status).toBe("queued");
    expect(signSpy).toHaveBeenCalledTimes(1);
    const [sigUrl, sigInit] = fetchMock.mock.calls[1]!;
    expect(sigUrl).toBe(`${BASE_URL}/transactions/${TX_ID}/signature`);
    expect(JSON.parse(sigInit?.body as string).signature).toMatch(/^0x[0-9a-f]{130}$/i);
    signSpy.mockRestore();
  });

  test("requests and verifies a contract call transaction", async () => {
    const data = encodeFunctionData({ abi: parseAbi(["function ping(uint256 n)"]), functionName: "ping", args: [7n] });
    const typedData = agentTypedData(
      DEFAULT_CHAIN_ID,
      ROLES,
      encodePolicyCall(1, { to: TARGET, data }),
      transactionSalt(TX_ID),
    );
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ ...baseTx({ type: "call", token: null, to: TARGET, amount: null, data }), typedData }, 201))
      .mockResolvedValueOnce(ok(baseTx({ type: "call", token: null, to: TARGET, amount: null, data, status: "queued" }), 202));

    const wally = new Wally({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      signer: SIGNER,
      walletAddresses: { [WALLET_ID]: WALLET_ADDRESS },
      fetch: fetchMock,
      sleep: async () => {},
    });

    const result = await wally.transactions.request({
      walletId: WALLET_ID,
      type: "call",
      to: TARGET,
      data,
      idempotencyKey: "call-ping-7",
    });
    expect(result.status).toBe("queued");
  });

  test("refuses to sign when server tampers with typedData and never calls signer", async () => {
    const tampered = agentTypedData(
      DEFAULT_CHAIN_ID,
      ROLES,
      encodePolicyCall(1, encodeTransfer(DEFAULT_CHAIN_ID, "USDC", STRANGER, 1_500_000n)),
      transactionSalt(TX_ID),
    );
    const signSpy = vi.fn();
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ ...baseTx(), typedData: tampered }, 201));

    const wally = new Wally({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      signer: { address: SIGNER.address, signTypedData: signSpy },
      walletAddresses: { [WALLET_ID]: WALLET_ADDRESS },
      fetch: fetchMock,
      sleep: async () => {},
    });

    await expect(
      wally.transactions.request({
        walletId: WALLET_ID,
        token: "USDC",
        to: SHOP,
        amount: "1.50",
        idempotencyKey: "invoice-tamper",
      }),
    ).rejects.toBeInstanceOf(WallySigningError);
    expect(signSpy).not.toHaveBeenCalled();
  });

  test("returns rejected and awaiting_approval as values (never throws)", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({
        ...baseTx({ status: "rejected", decision: { outcome: "REJECTED", reasons: [{ code: "over_payment_limit", message: "Too big" }] } }),
        typedData: null,
      }, 201))
      .mockResolvedValueOnce(ok({
        ...baseTx({ status: "awaiting_approval", approvalId: "apr_0123456789abcdef01234567", decision: { outcome: "REQUIRES_APPROVAL", reasons: [{ code: "over_alone_payment", message: "Ask owner" }] } }),
        typedData: null,
      }, 201));

    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, signer: SIGNER, fetch: fetchMock });

    const rejected = await wally.transactions.request({
      walletId: WALLET_ID,
      token: "USDC",
      to: SHOP,
      amount: "99",
      idempotencyKey: "invoice-reject",
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.decision?.reasons[0]?.code).toBe("over_payment_limit");

    const pending = await wally.transactions.request({
      walletId: WALLET_ID,
      token: "USDC",
      to: SHOP,
      amount: "4",
      reason: "Stock photos",
      idempotencyKey: "invoice-approve",
    });
    expect(pending.status).toBe("awaiting_approval");
    expect(pending.approvalId).toBe("apr_0123456789abcdef01234567");
  });

  test("validates idempotencyKey format and string-only amounts", async () => {
    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, signer: SIGNER });
    await expect(
      wally.transactions.request({
        walletId: WALLET_ID,
        token: "USDC",
        to: SHOP,
        amount: "1",
        idempotencyKey: "short",
      }),
    ).rejects.toBeInstanceOf(WallyValidationError);

    await expect(
      wally.transactions.request({
        walletId: WALLET_ID,
        token: "USDC",
        to: SHOP,
        amount: 1 as unknown as string,
        idempotencyKey: "invoice-number-bad",
      }),
    ).rejects.toBeInstanceOf(WallyValidationError);
  });

  test("recovers via GET when signature submission returns transaction_wrong_status", async () => {
    const typedData = agentTypedData(
      DEFAULT_CHAIN_ID,
      ROLES,
      encodePolicyCall(1, encodeTransfer(DEFAULT_CHAIN_ID, "USDC", SHOP, 1_000_000n)),
      transactionSalt(TX_ID),
    );
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ ...baseTx({ amount: "1" }), typedData }, 201))
      .mockResolvedValueOnce(ok({ error: { code: "transaction_wrong_status", message: "already signed" } }, 409))
      .mockResolvedValueOnce(ok(baseTx({ amount: "1", status: "confirmed", txHash: `0x${"2".repeat(64)}` })));

    const wally = new Wally({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      signer: SIGNER,
      walletAddresses: { [WALLET_ID]: WALLET_ADDRESS },
      fetch: fetchMock,
      sleep: async () => {},
    });

    const tx = await wally.transactions.request({
      walletId: WALLET_ID,
      token: "USDC",
      to: SHOP,
      amount: "1",
      idempotencyKey: "invoice-recovered",
    });
    expect(tx.status).toBe("confirmed");
  });

  test("pins wallet address on first read and detects address mismatch", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ id: WALLET_ID, address: WALLET_ADDRESS, ownerAddress: OWNER_ADDRESS }))
      .mockResolvedValueOnce(ok({ id: WALLET_ID, address: STRANGER, ownerAddress: OWNER_ADDRESS }));

    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchMock });
    await wally.wallets.get(WALLET_ID);
    await expect(wally.wallets.get(WALLET_ID)).rejects.toMatchObject({ code: "wallet_address_mismatch" });
  });

  test("wait polls with onChange and returns latest status on timeout without throwing", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok(baseTx({ status: "queued" })))
      .mockResolvedValueOnce(ok(baseTx({ status: "submitted" })))
      .mockResolvedValueOnce(ok(baseTx({ status: "confirmed", txHash: `0x${"3".repeat(64)}` })));

    const seen: string[] = [];
    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchMock, sleep: async () => {} });
    const done = await wally.transactions.wait(TX_ID, {
      timeoutMs: 10_000,
      pollIntervalMs: 1,
      onChange: (tx) => seen.push(tx.status),
    });
    expect(done.status).toBe("confirmed");
    expect(seen).toEqual(["queued", "submitted", "confirmed"]);

    const fetchTimeout = vi.fn<typeof globalThis.fetch>().mockResolvedValue(ok(baseTx({ status: "awaiting_approval" })));
    const wally2 = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchTimeout, sleep: async () => {} });
    const stillWaiting = await wally2.transactions.wait(TX_ID, { timeoutMs: 0 });
    expect(stillWaiting.status).toBe("awaiting_approval");
  });

  test("surfaces signatureLive on failed transactions", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      ok(baseTx({ status: "failed", failureCode: "reverted", signatureLive: true })),
    );
    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchMock });
    const tx = await wally.transactions.get(TX_ID);
    expect(tx.status).toBe("failed");
    expect(tx.signatureLive).toBe(true);
  });

  test("delegations.verifyAccess verifies check payload before signing", async () => {
    const check = buildDelegationCheck({
      chainId: DEFAULT_CHAIN_ID,
      safe: WALLET_ADDRESS,
      owner: OWNER_ADDRESS,
      roleNumber: 1,
      checkId: CHECK_ID,
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ id: WALLET_ID, address: WALLET_ADDRESS, ownerAddress: OWNER_ADDRESS }))
      .mockResolvedValueOnce(ok({ current: { kind: "link", roleNumber: 1, agentAddress: SIGNER.address }, pending: null, ownerActions: [], history: [] }))
      .mockResolvedValueOnce(ok({ id: CHECK_ID, delegationId: "dlg_1", status: "awaiting_signature", failureCode: null, txHash: null, expiresAt: "", typedData: check.typedData }, 201))
      .mockResolvedValueOnce(ok({ id: CHECK_ID, delegationId: "dlg_1", status: "queued", failureCode: null, txHash: null, expiresAt: "" }, 202));

    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, signer: SIGNER, fetch: fetchMock, sleep: async () => {} });
    const result = await wally.delegations.verifyAccess(WALLET_ID);
    expect(result.status).toBe("queued");
  });

  test("listTransactions and approvals pass query params cleanly", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({ data: [], nextCursor: null }))
      .mockResolvedValueOnce(ok({ data: [], nextCursor: null }))
      .mockResolvedValueOnce(ok({ id: "apr_1", status: "CANCELLED" }));

    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchMock });
    await wally.transactions.list(WALLET_ID, { limit: 10, status: ["confirmed", "failed"], search: [TX_ID] });
    await wally.approvals.list({ walletId: WALLET_ID, open: true, limit: 5 });
    const cancelled = await wally.approvals.cancel("apr_1");

    expect(fetchMock.mock.calls[0]![0]).toBe(`${BASE_URL}/wallets/${WALLET_ID}/transactions?limit=10&status=confirmed%2Cfailed&search=${TX_ID}`);
    expect(fetchMock.mock.calls[1]![0]).toBe(`${BASE_URL}/approvals?walletId=${WALLET_ID}&open=true&limit=5`);
    expect(cancelled.status).toBe("CANCELLED");
  });

  test("createPayTool uses toolCallId as idempotencyKey and handles invalid address", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(ok({
        ...baseTx({ status: "awaiting_approval", approvalId: "apr_1", decision: { outcome: "REQUIRES_APPROVAL", reasons: [{ code: "approval_requested", message: "Asked" }] } }),
        typedData: null,
      }, 201));
    const wally = new Wally({ apiKey: API_KEY, baseUrl: BASE_URL, signer: SIGNER, fetch: fetchMock });
    const tool = createPayTool({ wally, walletId: WALLET_ID, waitMs: 0 });

    const bad = await tool.execute({ to: "not-an-address", amount: "1" }, { toolCallId: "toolcall-1" });
    expect(bad.status).toBe("rejected");

    const res = await tool.execute({ to: SHOP, amount: "1", reason: "Coffee" }, { toolCallId: "toolcall-2" });
    expect(res).toEqual({
      id: TX_ID,
      status: "awaiting_approval",
      reasons: [{ code: "approval_requested", message: "Asked" }],
      approvalId: "apr_1",
      txHash: null,
      signatureLive: false,
    });
  });
});
