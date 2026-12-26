// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title Expiry condition for Zodiac Roles v2
/// @notice Passes while the block time is before the timestamp stored in the role's condition.
/// @dev Implements the Roles v2 custom condition call. It has no storage, no owner and makes no calls,
///      and it can only deny: every other condition in the role must still pass.
contract ExpiryCondition {
    /// @param extra Unix timestamp in seconds, as the 12 bytes configured after this contract's address.
    /// @return success True while the current block time is before `extra`.
    /// @return reason Always zero. Roles reports the failure as CustomConditionViolation.
    function check(
        address,
        uint256,
        bytes calldata,
        uint8, // Enum.Operation
        uint256,
        uint256,
        bytes12 extra
    ) external view returns (bool success, bytes32 reason) {
        return (block.timestamp < uint96(extra), 0);
    }
}
