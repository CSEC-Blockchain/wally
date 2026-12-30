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
import { describe, expect, test } from "vitest";
import { WallySigningError } from "../src/errors";
import { verifyDelegationCheckPayload, verifyPaymentPayload } from "../src/signing";

const WALLET = getAddress("0x1111111111111111111111111111111111111111");
const OWNER = getAddress("0x2222222222222222222222222222222222222222");
const SHOP = getAddress("0x3333333333333333333333333333333333333333");
const STRANGER = getAddress("0x4444444444444444444444444444444444444444");
const TARGET = getAddress("0x5555555555555555555555555555555555555555");
const ROLES = predictRoles(DEFAULT_CHAIN_ID, WALLET);
const TX_ID = "txn_0123456789abcdef01234567";

const makeTransferTypedData = (over: {
  chainId?: number;
  roles?: `0x${string}`;
  to?: `0x${string}`;
  amount?: bigint;
  token?: "USDC" | "EURC";
  version?: number;
  salt?: `0x${string}`;
} = {}) =>
  agentTypedData(
    over.chainId ?? DEFAULT_CHAIN_ID,
    over.roles ?? ROLES,
    encodePolicyCall(
      over.version ?? 1,
      encodeTransfer(DEFAULT_CHAIN_ID, over.token ?? "USDC", over.to ?? SHOP, over.amount ?? 1_500_000n),
    ),
    over.salt ?? transactionSalt(TX_ID),
  );

describe("verifyPaymentPayload", () => {
  test("accepts an exact matching USDC transfer payload", () => {
    const serverTypedData = makeTransferTypedData();
    const verified = verifyPaymentPayload({
      chainId: DEFAULT_CHAIN_ID,
      walletAddress: WALLET,
      transactionId: TX_ID,
      policyVersion: 1,
      request: {
        walletId: "wal_0123456789abcdef01234567",
        token: "USDC",
        to: SHOP,
        amount: "1.50",
        idempotencyKey: "invoice-1001",
      },
      serverTypedData,
    });
    expect(verified).toEqual(serverTypedData);
  });

  test("accepts an exact matching contract call payload", () => {
    const data = encodeFunctionData({ abi: parseAbi(["function claim(uint256 id)"]), functionName: "claim", args: [42n] });
    const serverTypedData = agentTypedData(
      DEFAULT_CHAIN_ID,
      ROLES,
      encodePolicyCall(2, { to: TARGET, data }),
      transactionSalt(TX_ID),
    );
    const verified = verifyPaymentPayload({
      chainId: DEFAULT_CHAIN_ID,
      walletAddress: WALLET,
      transactionId: TX_ID,
      policyVersion: 2,
      request: {
        walletId: "wal_0123456789abcdef01234567",
        type: "call",
        to: TARGET,
        data,
        idempotencyKey: "claim-job-42",
      },
      serverTypedData,
    });
    expect(verified).toEqual(serverTypedData);
  });

  test.each([
    ["wrong recipient", makeTransferTypedData({ to: STRANGER })],
    ["wrong amount", makeTransferTypedData({ amount: 2_500_000n })],
    ["wrong token", makeTransferTypedData({ token: "EURC" })],
    ["wrong policy version", makeTransferTypedData({ version: 2 })],
    ["wrong chainId", makeTransferTypedData({ chainId: 8453 })],
    ["wrong roles contract", makeTransferTypedData({ roles: STRANGER })],
    ["wrong salt", makeTransferTypedData({ salt: `0x${"1".repeat(64)}` })],
    ["null payload", null],
    ["malformed payload", { domain: { chainId: DEFAULT_CHAIN_ID } }],
  ])("rejects %s with WallySigningError", (_label, tampered) => {
    expect(() =>
      verifyPaymentPayload({
        chainId: DEFAULT_CHAIN_ID,
        walletAddress: WALLET,
        transactionId: TX_ID,
        policyVersion: 1,
        request: {
          walletId: "wal_0123456789abcdef01234567",
          token: "USDC",
          to: SHOP,
          amount: "1.50",
          idempotencyKey: "invoice-1001",
        },
        serverTypedData: tampered,
      }),
    ).toThrow(WallySigningError);
  });

  test("rejects missing policy version", () => {
    expect(() =>
      verifyPaymentPayload({
        chainId: DEFAULT_CHAIN_ID,
        walletAddress: WALLET,
        transactionId: TX_ID,
        policyVersion: null,
        request: {
          walletId: "wal_0123456789abcdef01234567",
          token: "USDC",
          to: SHOP,
          amount: "1.50",
          idempotencyKey: "invoice-1001",
        },
        serverTypedData: makeTransferTypedData(),
      }),
    ).toThrow(WallySigningError);
  });
});

describe("verifyDelegationCheckPayload", () => {
  test("accepts matching delegation check and rejects tampered salt", () => {
    const check = buildDelegationCheck({
      chainId: DEFAULT_CHAIN_ID,
      safe: WALLET,
      owner: OWNER,
      roleNumber: 1,
      checkId: "chk_0123456789abcdef01234567",
    });
    expect(
      verifyDelegationCheckPayload({
        chainId: DEFAULT_CHAIN_ID,
        walletAddress: WALLET,
        ownerAddress: OWNER,
        roleNumber: 1,
        checkId: "chk_0123456789abcdef01234567",
        serverTypedData: check.typedData,
      }),
    ).toEqual(check.typedData);

    expect(() =>
      verifyDelegationCheckPayload({
        chainId: DEFAULT_CHAIN_ID,
        walletAddress: WALLET,
        ownerAddress: OWNER,
        roleNumber: 1,
        checkId: "chk_0123456789abcdef01234567",
        serverTypedData: {
          ...check.typedData,
          message: { ...check.typedData.message, salt: `0x${"f".repeat(64)}` },
        },
      }),
    ).toThrow(WallySigningError);
  });
});
