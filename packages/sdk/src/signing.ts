import {
  agentTypedData,
  buildDelegationCheck,
  encodePolicyCall,
  encodeTransfer,
  parseAmount,
  predictRoles,
  transactionSalt,
} from "@wally/shared";
import { type Address, type Hex, getAddress, hashTypedData, isAddress, isAddressEqual, isHex } from "viem";
import { WallySigningError } from "./errors";
import type { ModuleTxTypedData, RequestTransactionInput } from "./types";

function assertValidTypedData(value: unknown): asserts value is ModuleTxTypedData {
  if (!value || typeof value !== "object") {
    throw new WallySigningError("Wally did not return a signing payload. Nothing was signed.");
  }
  const td = value as Partial<ModuleTxTypedData>;
  if (
    !td.domain ||
    typeof td.domain.chainId !== "number" ||
    !td.domain.verifyingContract ||
    !isAddress(td.domain.verifyingContract, { strict: false }) ||
    !td.message ||
    !isHex(td.message.data) ||
    !isHex(td.message.salt)
  ) {
    throw new WallySigningError("Wally returned a malformed signing payload. Nothing was signed.");
  }
}

function verifyMatches(expected: ReturnType<typeof agentTypedData>, server: unknown): ReturnType<typeof agentTypedData> {
  assertValidTypedData(server);
  if (server.domain.chainId !== expected.domain.chainId) {
    throw new WallySigningError("Wally asked for a signature on a different network. Nothing was signed.");
  }
  if (!isAddressEqual(server.domain.verifyingContract, expected.domain.verifyingContract)) {
    throw new WallySigningError("Wally asked for a signature for a different wallet contract. Nothing was signed.");
  }
  if (server.message.salt.toLowerCase() !== expected.message.salt.toLowerCase()) {
    throw new WallySigningError("Wally asked for a signature with an unexpected salt. Nothing was signed.");
  }
  let serverHash: Hex;
  try {
    serverHash = hashTypedData(server);
  } catch {
    throw new WallySigningError("Wally returned an invalid typed-data payload. Nothing was signed.");
  }
  if (hashTypedData(expected) !== serverHash) {
    throw new WallySigningError("Wally asked for a signature on a different payment. Nothing was signed.");
  }
  return expected;
}

/**
 * Rebuilds the expected EIP-712 `ModuleTx` payload from the caller's own request and pinned wallet address.
 * Never trusts calldata, chain ID, Roles address, or salt returned by the server.
 */
export function verifyPaymentPayload(params: {
  chainId: number;
  walletAddress: Address;
  transactionId: string;
  policyVersion: number | null;
  request: RequestTransactionInput;
  serverTypedData: unknown;
}): ReturnType<typeof agentTypedData> {
  const { chainId, walletAddress, transactionId, policyVersion, request, serverTypedData } = params;
  if (policyVersion === null || !Number.isInteger(policyVersion) || policyVersion < 1) {
    throw new WallySigningError("Wally's answer is missing a valid policy version. Nothing was signed.");
  }
  if (!isAddress(request.to, { strict: false })) {
    throw new WallySigningError("Recipient address is not valid. Nothing was signed.");
  }
  const to = getAddress(request.to.toLowerCase());
  const expectedRoles = predictRoles(chainId, walletAddress);

  let call: { to: Address; data: Hex };
  if (request.type === "call") {
    if (!isHex(request.data)) {
      throw new WallySigningError("Contract call data must be hex. Nothing was signed.");
    }
    call = { to, data: request.data };
  } else {
    const units = parseAmount(chainId, request.token, request.amount);
    if (units === null) {
      throw new WallySigningError("Wally's answer does not fit this payment amount. Nothing was signed.");
    }
    call = encodeTransfer(chainId, request.token, to, units);
  }

  const expected = agentTypedData(
    chainId,
    expectedRoles,
    encodePolicyCall(policyVersion, call),
    transactionSalt(transactionId),
  );
  return verifyMatches(expected, serverTypedData);
}

/** Rebuilds and verifies the EIP-712 payload for a link delegation check before signing. */
export function verifyDelegationCheckPayload(params: {
  chainId: number;
  walletAddress: Address;
  ownerAddress: Address;
  roleNumber: number;
  checkId: string;
  serverTypedData: unknown;
}): ReturnType<typeof agentTypedData> {
  const { chainId, walletAddress, ownerAddress, roleNumber, checkId, serverTypedData } = params;
  const expected = buildDelegationCheck({
    chainId,
    safe: walletAddress,
    owner: ownerAddress,
    roleNumber,
    checkId,
  });
  return verifyMatches(expected.typedData, serverTypedData);
}
