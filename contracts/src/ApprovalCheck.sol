// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title Deadline for an owner's approval of one agent transaction
/// @notice Reverts once the deadline has passed. Otherwise it records which request the owner approved.
/// @dev A Safe signature never expires. With this step first in the owner's batch, a signed approval does: the batch
///      succeeds or fails as a whole. It has no storage, no owner and no access to funds, and cannot be upgraded. All it
///      can do is cancel the owner's batch. Anyone can call it, so an event means something only when `wallet` is the
///      Safe that also made the payment in the same transaction.
contract ApprovalCheck {
    error ApprovalExpired(uint256 deadline);

    event ApprovalUsed(address indexed wallet, bytes32 indexed request, address indexed agent, uint256 policyVersion);

    /// @param deadline Unix timestamp in seconds. The approval works only before it.
    function check(bytes32 request, address agent, uint256 policyVersion, uint256 deadline) external {
        if (block.timestamp >= deadline) revert ApprovalExpired(deadline);
        emit ApprovalUsed(msg.sender, request, agent, policyVersion);
    }
}
