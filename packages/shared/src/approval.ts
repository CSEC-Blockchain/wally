import { type Address, type Hex, encodeFunctionData, keccak256, toHex } from "viem";
import { approvalCheckAbi, rolesAbi } from "./abi";
import { type Call, type SafeTx, buildSafeTx, encodeMultiSend, predictRoles } from "./account";
import { getNetwork } from "./chain";
import { approvalRoleKey } from "./delegation";

/*
 * Approvals.
 *
 * An approval is one Safe transaction, signed by the owner, that contains the exact call the agent asked for. It runs
 * through the same Roles contract as the agent's own payments, under a role that only the wallet holds, so the policy's
 * recipients, limits and end date still apply. The Safe's nonce makes it work once, and ApprovalCheck ends it on time.
 */

/** How long a signed approval can work. Short, because a signature that has left Wally cannot be taken back. */
export const APPROVAL_SECONDS = 30 * 60;

/** How a request is named on-chain. */
export const approvalKey = (id: string): Hex => keccak256(toHex(`wally:approval:${id}`));

export type ApprovalTerms = {
  chainId: number; safe: Address; agent: Address; version: number; request: Hex;
  /** Unix seconds. The approval works only before it. */
  deadline: number;
  call: Call;
};

/** The approved call, as the wallet makes it. Simulated from the Safe's address, it shows what the policy would answer. */
export const encodeApprovedCall = (version: number, call: Call): Hex => encodeFunctionData({
  abi: rolesAbi, functionName: "execTransactionWithRole", args: [call.to, 0n, call.data, 0, approvalRoleKey(version), true],
});

export function encodeApproval(p: ApprovalTerms, nonce: bigint): SafeTx {
  const { contracts } = getNetwork(p.chainId);
  return buildSafeTx({
    to: contracts.multiSendCallOnly.address,
    data: encodeMultiSend([
      { to: contracts.approvalCheck.address, data: encodeFunctionData({ abi: approvalCheckAbi, functionName: "check", args: [p.request, p.agent, BigInt(p.version), BigInt(p.deadline)] }) },
      { to: predictRoles(p.chainId, p.safe), data: encodeApprovedCall(p.version, p.call) },
    ]),
  }, nonce, 1);
}
