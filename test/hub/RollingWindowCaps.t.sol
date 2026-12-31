// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {RollingWindowCaps} from "../../src/hub/RollingWindowCaps.sol";

contract RollingWindowCapsHarness {
    using RollingWindowCaps for RollingWindowCaps.Storage;

    RollingWindowCaps.Storage internal caps;

    function setConfig(
        address token,
        uint256 perTxCap,
        uint256 dailyCap
    ) external {
        caps.setConfig(token, perTxCap, dailyCap);
    }

    function consume(
        address token,
        uint256 amount
    ) external {
        caps.consume(token, amount);
    }

    function release(
        address token,
        uint256 amount,
        uint64 lockedAt
    ) external {
        caps.release(token, amount, lockedAt);
    }

    function used(
        address token
    ) external view returns (uint256) {
        return caps.previewUsed(token);
    }

    function bucket(
        address token,
        uint256 slot
    ) external view returns (uint64 hourIndex, uint256 amount) {
        RollingWindowCaps.Bucket storage stored = caps.buckets[token][slot];
        return (stored.hourIndex, uint256(stored.amount));
    }
}

contract RollingWindowCapsTest is Test {
    RollingWindowCapsHarness internal harness;
    address internal token;

    function setUp() public {
        harness = new RollingWindowCapsHarness();
        token = makeAddr("token");
    }

    function test_chargesFallOutAfter24HourIndexes() public {
        uint256 start = _aligned(1_700_000_000);
        vm.warp(start);
        harness.setConfig(token, 1000, 5000);
        harness.consume(token, 10);
        vm.warp(start + 1 hours);
        harness.consume(token, 15);
        assertEq(harness.used(token), 25);

        vm.warp(start + 23 hours);
        assertEq(harness.used(token), 25);
        vm.warp(start + 24 hours);
        assertEq(harness.used(token), 15);
        vm.warp(start + 25 hours);
        assertEq(harness.used(token), 0);
    }

    function test_staleSlotResetsBeforeAdd() public {
        uint256 start = _aligned(1_700_000_000);
        vm.warp(start);
        harness.setConfig(token, 1000, 5000);
        harness.consume(token, 100);

        uint256 slot = (start / 1 hours) % 24;
        (uint64 hourIndex, uint256 amount) = harness.bucket(token, slot);
        assertEq(hourIndex, uint64(start / 1 hours));
        assertEq(amount, 100);

        vm.warp(start + 24 hours);
        assertEq(harness.used(token), 0);
        harness.consume(token, 40);

        (hourIndex, amount) = harness.bucket(token, slot);
        assertEq(hourIndex, uint64((start + 24 hours) / 1 hours));
        assertEq(amount, 40);
        assertEq(harness.used(token), 40);
    }

    function test_perTxAndDailyCaps() public {
        harness.setConfig(token, 100, 150);
        vm.warp(1_700_000_000);
        vm.expectRevert(abi.encodeWithSelector(RollingWindowCaps.PerTxCapExceeded.selector, token, 101, 100));
        harness.consume(token, 101);

        harness.consume(token, 100);
        vm.expectRevert(abi.encodeWithSelector(RollingWindowCaps.DailyCapExceeded.selector, token, 100, 51, 150));
        harness.consume(token, 51);
        assertEq(harness.used(token), 100);

        vm.warp(block.timestamp + 1 hours);
        harness.consume(token, 50);
        assertEq(harness.used(token), 150);
    }

    function test_badConfigAndReleaseCredit() public {
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        harness.setConfig(address(0), 1, 1);
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        harness.setConfig(token, 0, 1);
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        harness.setConfig(token, 1, 0);
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        harness.setConfig(token, 5, 4);

        harness.setConfig(token, 100, 100);
        uint256 start = 1_700_000_000;
        vm.warp(start);
        harness.consume(token, 80);
        harness.release(token, 80, uint64(start));
        assertEq(harness.used(token), 0);
        harness.consume(token, 80);

        vm.warp(start + 24 hours);
        harness.release(token, 80, uint64(start));
        assertEq(harness.used(token), 0);
        harness.consume(token, 80);
        assertEq(harness.used(token), 80);
    }

    function test_bucketAmountOverflowReverts() public {
        harness.setConfig(token, type(uint256).max, type(uint256).max);
        vm.warp(1_700_000_000);
        harness.consume(token, uint256(type(uint192).max));
        vm.expectRevert(RollingWindowCaps.CapOverflow.selector);
        harness.consume(token, 1);
        assertEq(harness.used(token), uint256(type(uint192).max));
    }

    function testFuzz_singleChargeFallsOut(
        uint128 rawAmount,
        uint32 rawWarp
    ) public {
        uint256 amount = bound(rawAmount, 1, 1_000_000 ether);
        uint256 warpBy = bound(rawWarp, 0, 96 hours);
        address fuzzToken = makeAddr("fuzz");
        harness.setConfig(fuzzToken, amount, amount);

        uint256 start = 1_700_000_000;
        vm.warp(start);
        harness.consume(fuzzToken, amount);
        vm.warp(start + warpBy);

        uint64 startHour = uint64(start / 1 hours);
        uint64 nowHour = uint64((start + warpBy) / 1 hours);
        if (nowHour - startHour < 24) {
            assertEq(harness.used(fuzzToken), amount);
        } else {
            assertEq(harness.used(fuzzToken), 0);
        }
    }

    function testFuzz_sameHourCap(
        uint128 rawA,
        uint128 rawB
    ) public {
        uint256 daily = 1_000_000;
        uint256 a = bound(rawA, 1, daily);
        uint256 b = bound(rawB, 1, daily);
        address fuzzToken = makeAddr("fuzz-cap");
        harness.setConfig(fuzzToken, daily, daily);
        vm.warp(1_700_000_000);
        harness.consume(fuzzToken, a);
        if (a + b > daily) {
            vm.expectRevert(abi.encodeWithSelector(RollingWindowCaps.DailyCapExceeded.selector, fuzzToken, a, b, daily));
            harness.consume(fuzzToken, b);
            assertEq(harness.used(fuzzToken), a);
        } else {
            harness.consume(fuzzToken, b);
            assertEq(harness.used(fuzzToken), a + b);
        }
    }

    function _aligned(
        uint256 timestamp
    ) internal pure returns (uint256) {
        return (timestamp / 1 hours) * 1 hours;
    }
}
