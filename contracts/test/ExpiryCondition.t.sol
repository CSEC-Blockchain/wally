// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ExpiryCondition} from "../src/ExpiryCondition.sol";

contract ExpiryConditionTest is Test {
    ExpiryCondition condition = new ExpiryCondition();

    function check(uint96 expiry) internal view returns (bool ok, bytes32 reason) {
        return condition.check(address(1), 2, hex"1234", 1, 3, 4, bytes12(expiry));
    }

    function test_boundaries() public {
        vm.warp(1_800_000_000);
        (bool before,) = check(1_800_000_001);
        (bool exact,) = check(1_800_000_000);
        (bool past,) = check(1_799_999_999);
        assertTrue(before);
        assertFalse(exact);
        assertFalse(past);
    }

    function test_zeroExpiryIsAlwaysExpired() public view {
        (bool ok,) = check(0);
        assertFalse(ok);
    }

    function test_selectorMatchesRolesInterface() public pure {
        assertEq(
            ExpiryCondition.check.selector,
            bytes4(keccak256("check(address,uint256,bytes,uint8,uint256,uint256,bytes12)"))
        );
    }

    function testFuzz_onlyTimeDecides(uint96 expiry, uint64 time) public {
        vm.warp(time);
        (bool ok, bytes32 reason) = check(expiry);
        assertEq(ok, uint256(time) < uint256(expiry));
        assertEq(reason, bytes32(0));
    }

    function test_holdsNoState() public {
        vm.record();
        check(type(uint96).max);
        (bytes32[] memory reads, bytes32[] memory writes) = vm.accesses(address(condition));
        assertEq(reads.length + writes.length, 0);
    }
}
