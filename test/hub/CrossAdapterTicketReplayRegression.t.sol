// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {IThyreosCheckpointVerifier} from "../../src/hub/IThyreosCheckpointVerifier.sol";
import {ThyreosCheckpointVerifier} from "../../src/hub/ThyreosCheckpointVerifier.sol";
import {StrandedDestRescueAdapter} from "../../src/hub/StrandedDestRescueAdapter.sol";
import {HubSigners} from "./HubSigners.sol";

/// @notice Regression for the cross-adapter release-ticket replay after a
///         destAdapter rotation (Security mainnet-readiness review, item 1).
///         Built from Security's local PoC. On main 9285d500 the same RELEASE
///         calldata pays 99 ether on adapterV1 and another 99 ether on
///         adapterV2. With the fix, the verifier records the consumed release
///         ticket, so the replay on adapterV2 reverts.
contract CrossAdapterTicketReplayRegressionTest is HubSigners {
    uint64 internal constant BASE_SEPOLIA = 84_532;
    uint64 internal constant ARB_SEPOLIA = 421_614;

    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal recipient = makeAddr("recipient");
    address internal relayer = makeAddr("relayer");

    function test_regression_crossAdapterReplayAfterDestAdapterRotation_reverts() public {
        vm.chainId(ARB_SEPOLIA);
        MockERC20 token = new MockERC20("USD", "USD");

        ThyreosCheckpointVerifier verifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());

        address[] memory tokens = new address[](1);
        uint256[] memory perTx = new uint256[](1);
        uint256[] memory daily = new uint256[](1);
        tokens[0] = address(token);
        perTx[0] = 1000 ether;
        daily[0] = 10_000 ether;

        StrandedDestRescueAdapter adapterV1 =
            new StrandedDestRescueAdapter(owner, guardian, address(verifier), 100, tokens, perTx, daily);
        StrandedDestRescueAdapter adapterV2 =
            new StrandedDestRescueAdapter(owner, guardian, address(verifier), 100, tokens, perTx, daily);

        vm.prank(owner);
        verifier.bindDestAdapter(address(adapterV1));

        token.mint(address(adapterV1), 500 ether);
        token.mint(address(adapterV2), 500 ether);

        bytes32 ticketId = keccak256("ticket-replay-test");
        IThyreosCheckpointVerifier.TicketAttestation memory att = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: 1,
            sourceChainId: BASE_SEPOLIA,
            destChainId: ARB_SEPOLIA,
            token: address(token),
            recipient: recipient,
            amount: 100 ether,
            checkpointHeight: 1,
            checkpointHash: keccak256("cp-1"),
            expiresAt: uint64(block.timestamp + 7 days)
        });
        bytes32 digest = verifier.hashTicketAttestation(att);
        bytes[] memory sigs = _quorum(digest);

        // 1) Normal release on adapterV1.
        vm.prank(relayer);
        adapterV1.releaseWithAttestation(att, sigs);
        assertEq(token.balanceOf(recipient), 99 ether);

        // 2) Owner rotates destAdapter to adapterV2 after the 48h timelock (ticket still unexpired).
        vm.prank(owner);
        verifier.queueDestAdapter(address(adapterV2));
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        verifier.executeDestAdapter();
        assertEq(verifier.destAdapter(), address(adapterV2));
        assertFalse(adapterV2.consumedTickets(ticketId));

        // 3) The exact same calldata must not pay out again on adapterV2.
        vm.prank(relayer);
        // Any revert is accepted here so this file also compiles against main
        // 9285d500, where the verifier has no ReleaseTicketConsumed error.
        vm.expectRevert();
        adapterV2.releaseWithAttestation(att, sigs);
        assertEq(token.balanceOf(recipient), 99 ether, "no second payout on adapterV2");
        assertEq(token.balanceOf(address(adapterV2)), 500 ether, "adapterV2 liquidity untouched");

        // 4) A fresh ticket still releases normally on adapterV2.
        IThyreosCheckpointVerifier.TicketAttestation memory fresh = att;
        fresh.ticketId = keccak256("ticket-fresh-after-rotation");
        bytes[] memory freshSigs = _quorum(verifier.hashTicketAttestation(fresh));
        vm.prank(relayer);
        adapterV2.releaseWithAttestation(fresh, freshSigs);
        assertEq(token.balanceOf(recipient), 198 ether);
    }
}
