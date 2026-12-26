// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {BudgetCheck} from "../src/BudgetCheck.sol";

/// @dev Same storage struct and generated getter as Roles v2, so the field order under test is the real one.
///      The real contract is used in packages/shared/test/policy.fork.test.ts.
contract RolesAllowances {
    struct Allowance {
        uint128 refill;
        uint128 maxRefill;
        uint64 period;
        uint128 balance;
        uint64 timestamp;
    }

    mapping(bytes32 => Allowance) public allowances;

    function set(bytes32 key, Allowance calldata a) external {
        allowances[key] = a;
    }
}

contract BudgetCheckTest is Test {
    BudgetCheck budgetCheck = new BudgetCheck();
    RolesAllowances roles = new RolesAllowances();
    bytes32 constant KEY = "USDC-daily";

    function setUp() public {
        roles.set(KEY, RolesAllowances.Allowance(10, 11, 86400, 7, 1_800_000_000));
    }

    function test_passesWhenNothingChanged() public view {
        budgetCheck.check(address(roles), KEY, 7, 1_800_000_000);
    }

    function test_revertsWhenTheBudgetWasSpentFrom() public {
        vm.expectRevert(abi.encodeWithSelector(BudgetCheck.BudgetChanged.selector, KEY, 7, 1_800_000_000));
        budgetCheck.check(address(roles), KEY, 8, 1_800_000_000);
    }

    function test_revertsWhenTheWindowMoved() public {
        vm.expectRevert(abi.encodeWithSelector(BudgetCheck.BudgetChanged.selector, KEY, 7, 1_800_000_000));
        budgetCheck.check(address(roles), KEY, 7, 1_799_913_600);
    }

    function test_revertsForAnotherKey() public {
        vm.expectRevert(abi.encodeWithSelector(BudgetCheck.BudgetChanged.selector, bytes32("EURC-daily"), 0, 0));
        budgetCheck.check(address(roles), "EURC-daily", 7, 1_800_000_000);
    }

    function test_revertsWhenThereIsNoContract() public {
        vm.expectRevert();
        budgetCheck.check(address(0xdead), KEY, 0, 0);
    }

    function testFuzz_passesOnlyOnAnExactMatch(uint128 stored, uint64 time, uint128 expected, uint64 expectedTime)
        public
    {
        roles.set(KEY, RolesAllowances.Allowance(1, 2, 3, stored, time));
        bool same = stored == expected && time == expectedTime;
        try budgetCheck.check(address(roles), KEY, expected, expectedTime) {
            assertTrue(same);
        } catch {
            assertFalse(same);
        }
        budgetCheck.check(address(roles), KEY, stored, time);
    }

    function test_writesNothing() public {
        vm.record();
        budgetCheck.check(address(roles), KEY, 7, 1_800_000_000);
        (, bytes32[] memory own) = vm.accesses(address(budgetCheck));
        (, bytes32[] memory theirs) = vm.accesses(address(roles));
        assertEq(own.length + theirs.length, 0);
    }
}
