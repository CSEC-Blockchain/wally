// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ApprovalCheck} from "../src/ApprovalCheck.sol";

contract ApprovalCheckTest is Test {
    ApprovalCheck approval = new ApprovalCheck();
    bytes32 constant REQUEST = keccak256("wally:approval:apr_1");
    address constant AGENT = address(0xA9);

    function test_revertsFromTheExactDeadline() public {
        vm.warp(1_800_000_000);
        approval.check(REQUEST, AGENT, 1, 1_800_000_001);
        vm.expectRevert(abi.encodeWithSelector(ApprovalCheck.ApprovalExpired.selector, 1_800_000_000));
        approval.check(REQUEST, AGENT, 1, 1_800_000_000);
        vm.expectRevert(abi.encodeWithSelector(ApprovalCheck.ApprovalExpired.selector, 1_799_999_999));
        approval.check(REQUEST, AGENT, 1, 1_799_999_999);
    }

    function test_recordsWhichWalletApprovedWhat() public {
        address wallet = makeAddr("wallet");
        vm.expectEmit(address(approval));
        emit ApprovalCheck.ApprovalUsed(wallet, REQUEST, AGENT, 7);
        vm.prank(wallet);
        approval.check(REQUEST, AGENT, 7, block.timestamp + 1);
    }

    function testFuzz_onlyTimeDecides(bytes32 request, address agent, uint256 version, uint256 deadline, uint64 time)
        public
    {
        vm.warp(time);
        if (time >= deadline) vm.expectRevert(abi.encodeWithSelector(ApprovalCheck.ApprovalExpired.selector, deadline));
        approval.check(request, agent, version, deadline);
    }

    function test_holdsNoState() public {
        vm.record();
        approval.check(REQUEST, AGENT, 1, type(uint256).max);
        (bytes32[] memory reads, bytes32[] memory writes) = vm.accesses(address(approval));
        assertEq(reads.length + writes.length, 0);
    }

    function test_takesNoEther() public {
        (bool sent,) = address(approval).call{value: 1}("");
        assertFalse(sent);
        (sent,) = address(approval).call{value: 1}(
            abi.encodeCall(ApprovalCheck.check, (REQUEST, AGENT, 1, type(uint256).max))
        );
        assertFalse(sent);
    }
}
