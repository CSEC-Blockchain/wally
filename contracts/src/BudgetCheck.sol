// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IRolesAllowances {
    function allowances(bytes32 key)
        external
        view
        returns (uint128 refill, uint128 maxRefill, uint64 period, uint128 balance, uint64 timestamp);
}

/// @title Budget check for changing a Zodiac Roles v2 allowance
/// @notice Reverts unless an allowance is still exactly as the owner saw it when they signed.
/// @dev `setAllowance` overwrites the remaining balance. Without this step in the same batch, a payment that lands
///      between signing and execution would be forgotten, and the agent could spend that amount again.
///      It has no storage, no owner and cannot be upgraded. All it can do is cancel the owner's batch.
contract BudgetCheck {
    error BudgetChanged(bytes32 key, uint128 balance, uint64 timestamp);

    function check(address roles, bytes32 key, uint128 expectedBalance, uint64 expectedTimestamp) external view {
        (,,, uint128 balance, uint64 timestamp) = IRolesAllowances(roles).allowances(key);
        if (balance != expectedBalance || timestamp != expectedTimestamp) {
            revert BudgetChanged(key, balance, timestamp);
        }
    }
}
