// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IThyreosCheckpointVerifier} from "../../src/hub/IThyreosCheckpointVerifier.sol";
import {StrandedBridgeVault} from "../../src/hub/StrandedBridgeVault.sol";
import {StrandedDestRescueAdapter} from "../../src/hub/StrandedDestRescueAdapter.sol";
import {ThyreosCheckpointVerifier} from "../../src/hub/ThyreosCheckpointVerifier.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {HubSigners} from "./HubSigners.sol";

/// @notice An expired release cannot pay out, and the user can still reclaim the open source lock.
contract TicketExpiryTest is HubSigners {
    uint64 internal constant BASE = 84_532;
    uint64 internal constant ARB = 421_614;
    uint256 internal constant AMOUNT = 1_000_000;
    bytes32 internal constant CP = keccak256("checkpoint-expiry");

    function test_expiredTicket_reclaimSucceeds_releaseStaysImpossible() public {
        uint256 start = 1_700_000_000;
        vm.warp(start);
        address owner = makeAddr("owner");
        address guardian = makeAddr("guardian");
        address user = makeAddr("user");
        address recipient = makeAddr("recipient");
        address relayer = makeAddr("relayer");
        MockERC20 token = new MockERC20("Mock", "M");

        vm.chainId(BASE);
        ThyreosCheckpointVerifier sourceVerifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        StrandedBridgeVault vault = _vault(owner, guardian, address(sourceVerifier), address(token));
        vm.prank(owner);
        sourceVerifier.bindBridgeVault(address(vault));

        vm.chainId(ARB);
        ThyreosCheckpointVerifier destVerifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        StrandedDestRescueAdapter adapter = _adapter(owner, guardian, address(destVerifier), address(token));
        vm.prank(owner);
        destVerifier.bindDestAdapter(address(adapter));

        token.mint(user, AMOUNT);
        token.mint(address(this), AMOUNT);
        vm.prank(user);
        token.approve(address(vault), AMOUNT);
        token.approve(address(adapter), AMOUNT);
        adapter.fundLiquidity(address(token), AMOUNT);

        vm.chainId(BASE);
        uint64 refundAfter = uint64(start + 4 hours);
        uint64 expiry = uint64(uint256(refundAfter) - vault.SAFETY_MARGIN());
        vm.prank(user);
        bytes32 ticketId = vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, refundAfter);

        vm.chainId(ARB);
        IThyreosCheckpointVerifier.TicketAttestation memory att = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: adapter.ACTION_RELEASE(),
            sourceChainId: BASE,
            destChainId: ARB,
            token: address(token),
            recipient: recipient,
            amount: AMOUNT,
            checkpointHeight: 1,
            checkpointHash: CP,
            expiresAt: expiry
        });
        bytes[] memory sigs = _quorum(destVerifier.hashTicketAttestation(att));

        vm.warp(expiry);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(StrandedDestRescueAdapter.AttestationExpired.selector, expiry));
        adapter.releaseWithAttestation(att, sigs);
        assertFalse(adapter.consumedTickets(ticketId));
        assertEq(token.balanceOf(recipient), 0);

        vm.warp(refundAfter);
        vm.chainId(BASE);
        uint256 userBefore = token.balanceOf(user);
        vm.prank(user);
        vault.reclaimExpiredLock(ticketId);
        assertEq(token.balanceOf(user), userBefore + AMOUNT);
        assertEq(token.balanceOf(address(vault)), 0);
        assertEq(uint8(vault.getLock(ticketId).status), uint8(StrandedBridgeVault.LockStatus.Refunded));

        vm.chainId(ARB);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(StrandedDestRescueAdapter.AttestationExpired.selector, expiry));
        adapter.releaseWithAttestation(att, sigs);
        assertFalse(adapter.consumedTickets(ticketId));
        assertEq(token.balanceOf(address(adapter)), AMOUNT);
        assertEq(token.balanceOf(recipient), 0);
    }

    function test_releasedTicket_finalizesAfterExpiry_reclaimReverts() public {
        uint256 start = 1_700_000_000;
        vm.warp(start);
        address owner = makeAddr("owner");
        address guardian = makeAddr("guardian");
        address user = makeAddr("user");
        address recipient = makeAddr("recipient");
        address relayer = makeAddr("relayer");
        MockERC20 token = new MockERC20("Mock", "M");

        vm.chainId(BASE);
        ThyreosCheckpointVerifier sourceVerifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        StrandedBridgeVault vault = _vault(owner, guardian, address(sourceVerifier), address(token));
        vm.prank(owner);
        sourceVerifier.bindBridgeVault(address(vault));

        vm.chainId(ARB);
        ThyreosCheckpointVerifier destVerifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        StrandedDestRescueAdapter adapter = _adapter(owner, guardian, address(destVerifier), address(token));
        vm.prank(owner);
        destVerifier.bindDestAdapter(address(adapter));

        token.mint(user, AMOUNT);
        token.mint(address(this), AMOUNT);
        vm.prank(user);
        token.approve(address(vault), AMOUNT);
        token.approve(address(adapter), AMOUNT);
        adapter.fundLiquidity(address(token), AMOUNT);

        vm.chainId(BASE);
        uint64 refundAfter = uint64(start + 4 hours);
        uint64 expiry = uint64(uint256(refundAfter) - vault.SAFETY_MARGIN());
        vm.prank(user);
        bytes32 ticketId = vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, refundAfter);

        vm.chainId(ARB);
        IThyreosCheckpointVerifier.TicketAttestation memory releaseAtt = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: adapter.ACTION_RELEASE(),
            sourceChainId: BASE,
            destChainId: ARB,
            token: address(token),
            recipient: recipient,
            amount: AMOUNT,
            checkpointHeight: 1,
            checkpointHash: CP,
            expiresAt: expiry
        });
        bytes[] memory releaseSigs = _quorum(destVerifier.hashTicketAttestation(releaseAtt));

        vm.warp(expiry - 1);
        vm.prank(relayer);
        adapter.releaseWithAttestation(releaseAtt, releaseSigs);
        assertTrue(adapter.consumedTickets(ticketId));
        assertEq(token.balanceOf(recipient), AMOUNT);

        vm.warp(uint256(expiry) + 10 minutes);
        vm.chainId(BASE);
        IThyreosCheckpointVerifier.TicketAttestation memory finAtt = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: vault.ACTION_FINALIZE(),
            sourceChainId: BASE,
            destChainId: ARB,
            token: address(token),
            recipient: recipient,
            amount: AMOUNT,
            checkpointHeight: 1,
            checkpointHash: CP,
            expiresAt: expiry
        });
        bytes[] memory finSigs = _quorum(sourceVerifier.hashTicketAttestation(finAtt));
        vault.markTicketFinalized(finAtt, finSigs);
        assertEq(uint8(vault.getLock(ticketId).status), uint8(StrandedBridgeVault.LockStatus.Finalized));

        vm.warp(refundAfter);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.LockNotOpen.selector, ticketId));
        vault.reclaimExpiredLock(ticketId);
        assertEq(uint8(vault.getLock(ticketId).status), uint8(StrandedBridgeVault.LockStatus.Finalized));
        assertEq(token.balanceOf(user), 0);
        assertEq(token.balanceOf(address(vault)), AMOUNT);
    }

    function _vault(
        address owner,
        address guardian,
        address verifier,
        address token
    ) internal returns (StrandedBridgeVault deployed) {
        address[] memory tokens = new address[](1);
        uint256[] memory perTx = new uint256[](1);
        uint256[] memory daily = new uint256[](1);
        tokens[0] = token;
        perTx[0] = AMOUNT;
        daily[0] = AMOUNT;
        deployed = new StrandedBridgeVault(owner, guardian, verifier, 0, tokens, perTx, daily);
    }

    function _adapter(
        address owner,
        address guardian,
        address verifier,
        address token
    ) internal returns (StrandedDestRescueAdapter deployed) {
        address[] memory tokens = new address[](1);
        uint256[] memory perTx = new uint256[](1);
        uint256[] memory daily = new uint256[](1);
        tokens[0] = token;
        perTx[0] = AMOUNT;
        daily[0] = AMOUNT;
        deployed = new StrandedDestRescueAdapter(owner, guardian, verifier, 0, tokens, perTx, daily);
    }
}
