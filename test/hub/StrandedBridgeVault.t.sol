// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StdStorage, stdStorage} from "forge-std/StdStorage.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {IThyreosCheckpointVerifier} from "../../src/hub/IThyreosCheckpointVerifier.sol";
import {RollingWindowCaps} from "../../src/hub/RollingWindowCaps.sol";
import {StrandedBridgeVault} from "../../src/hub/StrandedBridgeVault.sol";
import {ThyreosCheckpointVerifier} from "../../src/hub/ThyreosCheckpointVerifier.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockFeeOnTransferToken} from "../../src/mocks/MockFeeOnTransferToken.sol";
import {HubSigners} from "./HubSigners.sol";

contract StrandedBridgeVaultTest is HubSigners {
    using stdStorage for StdStorage;
    ThyreosCheckpointVerifier verifier;
    StrandedBridgeVault vault;
    MockERC20 token;
    address owner;
    address guardian;
    address user;
    address recipient;

    uint64 constant BASE = 84_532;
    uint64 constant ARB = 421_614;
    uint256 constant AMOUNT = 1_000_000;
    uint16 constant FEE_BPS = 500;
    uint256 constant PER_TX = 1_000_000;
    uint256 constant DAILY = 1_500_000;
    bytes32 constant CP = keccak256("checkpoint-1");

    function setUp() public {
        vm.chainId(BASE);
        vm.warp(1_700_000_000);
        owner = makeAddr("owner");
        guardian = makeAddr("guardian");
        user = makeAddr("user");
        recipient = makeAddr("recipient");

        verifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        token = new MockERC20("Mock", "M");
        vault = _deploy(address(token), PER_TX, DAILY, FEE_BPS);
        vm.prank(owner);
        verifier.bindBridgeVault(address(vault));

        token.mint(user, 100_000_000);
        vm.prank(user);
        token.approve(address(vault), type(uint256).max);
    }

    function test_lock_baseToArb_recordsTicketAndFee() public {
        uint64 refundAfter = uint64(block.timestamp + 2 hours);
        uint256 userBefore = token.balanceOf(user);
        vm.prank(user);
        bytes32 ticketId = vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, refundAfter);

        bytes32 expected = keccak256(
            abi.encode(
                block.chainid, address(vault), user, address(token), AMOUNT, ARB, recipient, uint64(0), refundAfter
            )
        );
        assertEq(ticketId, expected);
        assertEq(token.balanceOf(user), userBefore - AMOUNT);
        assertEq(token.balanceOf(address(vault)), AMOUNT);

        StrandedBridgeVault.Lock memory lock = vault.getLock(ticketId);
        assertEq(lock.user, user);
        assertEq(lock.amount, AMOUNT);
        assertEq(lock.fee, 50_000);
        assertEq(uint8(lock.status), uint8(StrandedBridgeVault.LockStatus.Open));
        assertEq(vault.nonces(user), 1);

        vm.prank(user);
        bytes32 second = vault.lockRescuedTokens(address(token), 500_000, ARB, recipient, refundAfter);
        assertTrue(second != ticketId);
        assertEq(vault.nonces(user), 2);
    }

    function test_lock_rejectsMainnetSelfAndUnknownToken() public {
        uint64 refundAfter = uint64(block.timestamp + 2 hours);
        vm.startPrank(user);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.ChainNotAllowed.selector, uint256(1)));
        vault.lockRescuedTokens(address(token), AMOUNT, 1, recipient, refundAfter);

        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.DestIsSelf.selector, BASE));
        vault.lockRescuedTokens(address(token), AMOUNT, BASE, recipient, refundAfter);

        address other = makeAddr("otherToken");
        vm.expectRevert(abi.encodeWithSelector(RollingWindowCaps.TokenNotAllowlisted.selector, other));
        vault.lockRescuedTokens(other, AMOUNT, ARB, recipient, refundAfter);
        vm.stopPrank();
    }

    function test_lock_enforcesPerTxAndRollingDailyCap() public {
        uint256 openedAt = block.timestamp;
        uint64 refundAfter = uint64(openedAt + 2 hours);
        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(RollingWindowCaps.PerTxCapExceeded.selector, address(token), PER_TX + 1, PER_TX)
        );
        vault.lockRescuedTokens(address(token), PER_TX + 1, ARB, recipient, refundAfter);

        _lock(AMOUNT, refundAfter);
        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(RollingWindowCaps.DailyCapExceeded.selector, address(token), AMOUNT, AMOUNT, DAILY)
        );
        vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, refundAfter);
        assertEq(vault.rollingUsed(address(token)), AMOUNT);

        vm.warp(openedAt + 24 hours + 1);
        uint64 later = uint64(openedAt + 24 hours + 1 + 2 hours);
        vm.prank(user);
        vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, later);
        assertEq(vault.rollingUsed(address(token)), AMOUNT);
    }

    function test_feeBps_cannotExceedMax_timelockCanLowerIt() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.FeeAboveCap.selector, uint16(501)));
        vault.queueSetFeeBps(501);

        address[] memory tokens = new address[](0);
        uint256[] memory empty = new uint256[](0);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.FeeAboveCap.selector, uint16(501)));
        new StrandedBridgeVault(owner, guardian, address(verifier), 501, tokens, empty, empty);

        uint256 queuedAt = block.timestamp;
        vm.prank(owner);
        vault.queueSetFeeBps(100);
        vm.warp(queuedAt + 48 hours - 1);
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(StrandedBridgeVault.TimelockNotElapsed.selector, uint64(queuedAt + 48 hours))
        );
        vault.executeSetFeeBps();
        vm.warp(queuedAt + 48 hours);
        vm.prank(owner);
        vault.executeSetFeeBps();
        assertEq(vault.feeBps(), 100);
    }

    function test_feeChange_cancelWorks() public {
        vm.prank(owner);
        vault.queueSetFeeBps(100);
        vm.prank(owner);
        vault.cancelSetFeeBps();
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vm.expectRevert(StrandedBridgeVault.NoPendingOp.selector);
        vault.executeSetFeeBps();
        assertEq(vault.feeBps(), FEE_BPS);
    }

    function test_reclaim_revertsBeforeDeadline_succeedsAfter_andRestoresCap() public {
        uint64 refundAfter = uint64(block.timestamp + 2 hours);
        bytes32 ticketId = _lock(AMOUNT, refundAfter);
        uint256 vaultBal = token.balanceOf(address(vault));

        vm.warp(refundAfter - 1);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.LockNotExpired.selector, ticketId, refundAfter));
        vault.reclaimExpiredLock(ticketId);

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.NotLockUser.selector, makeAddr("stranger")));
        vault.reclaimExpiredLock(ticketId);

        uint256 userBefore = token.balanceOf(user);
        vm.warp(refundAfter);
        vm.prank(user);
        vault.reclaimExpiredLock(ticketId);
        assertEq(token.balanceOf(user), userBefore + AMOUNT);
        assertEq(token.balanceOf(address(vault)), vaultBal - AMOUNT);
        assertEq(uint8(vault.getLock(ticketId).status), uint8(StrandedBridgeVault.LockStatus.Refunded));
        assertEq(vault.rollingUsed(address(token)), 0);

        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.LockNotOpen.selector, ticketId));
        vault.reclaimExpiredLock(ticketId);

        uint64 again = uint64(uint256(refundAfter) + 2 hours);
        vm.prank(user);
        vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, again);
    }

    function test_reclaim_revertsWhenPaused_andWhenFinalized() public {
        uint64 refundAfter = uint64(block.timestamp + 7 days);
        bytes32 ticketId = _lock(AMOUNT, refundAfter);

        vm.prank(guardian);
        vault.pause();
        vm.prank(user);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.reclaimExpiredLock(ticketId);

        vm.prank(owner);
        vault.queueUnpause();
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vault.executeUnpause();

        _finalize(ticketId);
        vm.warp(refundAfter);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.LockNotOpen.selector, ticketId));
        vault.reclaimExpiredLock(ticketId);
        assertEq(vault.finalizedCheckpoints(ticketId), CP);
        assertEq(vault.finalizedBalance(address(token)), AMOUNT);
    }

    function test_guardianPauseIsImmediate() public {
        uint256 openedAt = block.timestamp;
        vm.prank(guardian);
        vault.pause();
        assertTrue(vault.paused());
        assertEq(block.timestamp, openedAt);

        vm.prank(user);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.lockRescuedTokens(address(token), AMOUNT, ARB, recipient, uint64(block.timestamp + 2 hours));
    }

    function test_feeOnTransfer_locksReceivedDelta() public {
        MockFeeOnTransferToken feeToken = new MockFeeOnTransferToken("Fee", "FEE", 100);
        StrandedBridgeVault feeVault = _deploy(address(feeToken), PER_TX, DAILY, FEE_BPS);
        uint256 requested = 10_000;
        feeToken.mint(user, requested);
        vm.prank(user);
        feeToken.approve(address(feeVault), requested);

        uint64 refundAfter = uint64(block.timestamp + 2 hours);
        vm.prank(user);
        bytes32 ticketId = feeVault.lockRescuedTokens(address(feeToken), requested, ARB, recipient, refundAfter);

        StrandedBridgeVault.Lock memory lock = feeVault.getLock(ticketId);
        assertEq(lock.amount, 9900);
        assertEq(lock.fee, 495);
        assertEq(feeToken.balanceOf(address(feeVault)), 9900);
    }

    function test_finalization_revertsWhenExpiryBreaksMarginOrIsZero_succeedsAfterExpiry() public {
        uint64 refundAfter = uint64(block.timestamp + 4 hours);
        bytes32 ticketId = _lock(AMOUNT, refundAfter);
        uint64 latest = uint64(uint256(refundAfter) - vault.SAFETY_MARGIN());

        IThyreosCheckpointVerifier.TicketAttestation memory zero = _finalization(ticketId, 0);
        bytes[] memory zeroSigs = _quorum(verifier.hashTicketAttestation(zero));
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.AttestationExpired.selector, uint64(0)));
        vault.markTicketFinalized(zero, zeroSigs);

        IThyreosCheckpointVerifier.TicketAttestation memory late = _finalization(ticketId, latest + 1);
        bytes[] memory lateSigs = _quorum(verifier.hashTicketAttestation(late));
        vm.expectRevert(
            abi.encodeWithSelector(StrandedBridgeVault.ExpiryBreaksMargin.selector, latest + 1, refundAfter)
        );
        vault.markTicketFinalized(late, lateSigs);
        assertEq(uint8(vault.getLock(ticketId).status), uint8(StrandedBridgeVault.LockStatus.Open));

        bytes32 other = _lock(100_000, refundAfter);
        _finalize(other);
        assertEq(vault.finalizedBalance(address(token)), 100_000);

        bytes32 afterExpiry = _lock(100_000, refundAfter);

        IThyreosCheckpointVerifier.TicketAttestation memory atExpiry = _finalization(ticketId, latest);
        bytes[] memory atExpirySigs = _quorum(verifier.hashTicketAttestation(atExpiry));
        vm.warp(latest);
        vault.markTicketFinalized(atExpiry, atExpirySigs);
        assertEq(uint8(vault.getLock(ticketId).status), uint8(StrandedBridgeVault.LockStatus.Finalized));

        IThyreosCheckpointVerifier.TicketAttestation memory pastExpiry = _finalization(afterExpiry, latest);
        bytes[] memory pastExpirySigs = _quorum(verifier.hashTicketAttestation(pastExpiry));
        vm.warp(uint256(latest) + 10 minutes);
        vault.markTicketFinalized(pastExpiry, pastExpirySigs);
        assertEq(uint8(vault.getLock(afterExpiry).status), uint8(StrandedBridgeVault.LockStatus.Finalized));
        assertTrue(block.timestamp < refundAfter);
    }

    function test_finalizedBalance_tracksFinalizedOnly() public {
        uint64 refundAfter = uint64(block.timestamp + 4 hours);
        bytes32 openId = _lock(400_000, refundAfter);
        assertEq(vault.finalizedBalance(address(token)), 0);
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(StrandedBridgeVault.InsufficientFinalized.selector, address(token), 0, 400_000)
        );
        vault.queueWithdrawFinalized(address(token), owner, 400_000);

        bytes32 finId = _lock(400_000, refundAfter);
        _finalize(finId);
        assertEq(vault.finalizedBalance(address(token)), 400_000);
        assertEq(uint8(vault.getLock(openId).status), uint8(StrandedBridgeVault.LockStatus.Open));
        assertEq(uint8(vault.getLock(finId).status), uint8(StrandedBridgeVault.LockStatus.Finalized));
    }

    function test_withdrawFinalized_timelockZeroCancelAndOverBalance() public {
        uint64 refundAfter = uint64(block.timestamp + 4 hours);
        _finalize(_lock(400_000, refundAfter));
        _finalize(_lock(400_000, refundAfter));
        assertEq(vault.finalizedBalance(address(token)), 800_000);

        vm.startPrank(owner);
        vm.expectRevert(StrandedBridgeVault.ZeroAddress.selector);
        vault.queueWithdrawFinalized(address(token), address(0), 1);
        vm.expectRevert(StrandedBridgeVault.ZeroAmount.selector);
        vault.queueWithdrawFinalized(address(token), owner, 0);
        vm.expectRevert(
            abi.encodeWithSelector(StrandedBridgeVault.InsufficientFinalized.selector, address(token), 800_000, 800_001)
        );
        vault.queueWithdrawFinalized(address(token), owner, 800_001);

        address treasury = makeAddr("treasury");
        bytes32 kept = vault.queueWithdrawFinalized(address(token), treasury, 100_000);
        bytes32 dropped = vault.queueWithdrawFinalized(address(token), treasury, 100_000);
        vault.cancelWithdrawFinalized(dropped);
        vm.stopPrank();

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.WithdrawalNotPending.selector, dropped));
        vault.executeWithdrawFinalized(dropped);

        (,,, uint64 executeAfter, bool pending) = vault.finalizedWithdrawals(kept);
        assertTrue(pending);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.TimelockNotElapsed.selector, executeAfter));
        vault.executeWithdrawFinalized(kept);
        vm.warp(executeAfter - 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.TimelockNotElapsed.selector, executeAfter));
        vault.executeWithdrawFinalized(kept);

        vm.warp(executeAfter);
        vm.prank(owner);
        vault.executeWithdrawFinalized(kept);
        assertEq(token.balanceOf(treasury), 100_000);
        assertEq(vault.finalizedBalance(address(token)), 700_000);

        vm.prank(owner);
        bytes32 tooMuch = vault.queueWithdrawFinalized(address(token), treasury, 700_000);
        vm.prank(owner);
        bytes32 alsoTooMuch = vault.queueWithdrawFinalized(address(token), treasury, 700_000);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vault.executeWithdrawFinalized(tooMuch);
        assertEq(vault.finalizedBalance(address(token)), 0);
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(StrandedBridgeVault.InsufficientFinalized.selector, address(token), 0, 700_000)
        );
        vault.executeWithdrawFinalized(alsoTooMuch);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_withdrawFinalized_leavesOpenLockSolvent() public {
        uint64 refundAfter = uint64(block.timestamp + 3 days);
        bytes32 openId = _lock(400_000, refundAfter);
        _finalize(_lock(400_000, refundAfter));

        address treasury = makeAddr("treasury");
        vm.prank(owner);
        bytes32 opId = vault.queueWithdrawFinalized(address(token), treasury, 400_000);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vault.executeWithdrawFinalized(opId);

        assertEq(token.balanceOf(treasury), 400_000);
        assertEq(token.balanceOf(address(vault)), 400_000);
        assertEq(vault.finalizedBalance(address(token)), 0);
        assertEq(uint8(vault.getLock(openId).status), uint8(StrandedBridgeVault.LockStatus.Open));

        vm.warp(refundAfter);
        uint256 userBefore = token.balanceOf(user);
        vm.prank(user);
        vault.reclaimExpiredLock(openId);
        assertEq(token.balanceOf(user), userBefore + 400_000);
        assertEq(token.balanceOf(address(vault)), 0);
        assertEq(uint8(vault.getLock(openId).status), uint8(StrandedBridgeVault.LockStatus.Refunded));
    }

    function test_queueSetTokenCaps_rejectsBadConfig() public {
        vm.startPrank(owner);
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        vault.queueSetTokenCaps(address(token), 0, 1);
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        vault.queueSetTokenCaps(address(token), 1, 0);
        vm.expectRevert(RollingWindowCaps.BadCapConfig.selector);
        vault.queueSetTokenCaps(address(token), 5, 4);
        vault.queueSetTokenCaps(address(token), 0, 0);
        vm.stopPrank();
        (address queuedToken, uint256 perTx, uint256 daily,, bool pending) = vault.pendingCaps();
        assertTrue(pending);
        assertEq(queuedToken, address(token));
        assertEq(perTx, 0);
        assertEq(daily, 0);
    }

    function test_roles_ownerAndGuardianStayDisjoint() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, user));
        vault.queueWithdrawFinalized(address(token), user, 1);

        vm.prank(owner);
        vm.expectRevert(StrandedBridgeVault.GuardianMustDifferFromOwner.selector);
        vault.transferOwnership(guardian);
        assertEq(vault.pendingOwner(), address(0));

        address alice = makeAddr("alice");
        vm.prank(owner);
        vault.transferOwnership(alice);
        vm.prank(owner);
        vm.expectRevert(StrandedBridgeVault.GuardianMustDifferFromOwner.selector);
        vault.queueGuardian(owner);
        vm.prank(owner);
        vm.expectRevert(StrandedBridgeVault.GuardianMustDifferFromOwner.selector);
        vault.queueGuardian(alice);

        address bob = makeAddr("bob");
        vm.prank(owner);
        vault.queueGuardian(bob);
        vm.prank(owner);
        vault.transferOwnership(bob);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vm.expectRevert(StrandedBridgeVault.GuardianMustDifferFromOwner.selector);
        vault.executeGuardian();
        assertEq(vault.guardian(), guardian);

        stdstore.target(address(vault)).sig("pendingOwner()").checked_write(guardian);
        vm.prank(guardian);
        vm.expectRevert(StrandedBridgeVault.GuardianMustDifferFromOwner.selector);
        vault.acceptOwnership();
        assertEq(vault.owner(), owner);
    }

    function test_constructor_revertsOnMainnet() public {
        vm.chainId(1);
        address[] memory tokens = new address[](0);
        uint256[] memory empty = new uint256[](0);
        vm.expectRevert(abi.encodeWithSelector(StrandedBridgeVault.ChainNotAllowed.selector, uint256(1)));
        new StrandedBridgeVault(owner, guardian, address(verifier), FEE_BPS, tokens, empty, empty);
    }

    function _deploy(
        address token_,
        uint256 perTx,
        uint256 daily,
        uint16 feeBps_
    ) internal returns (StrandedBridgeVault deployed) {
        address[] memory tokens = new address[](1);
        uint256[] memory perTxCaps = new uint256[](1);
        uint256[] memory dailyCaps = new uint256[](1);
        tokens[0] = token_;
        perTxCaps[0] = perTx;
        dailyCaps[0] = daily;
        deployed = new StrandedBridgeVault(owner, guardian, address(verifier), feeBps_, tokens, perTxCaps, dailyCaps);
    }

    function _lock(
        uint256 amount,
        uint64 refundAfter
    ) internal returns (bytes32 ticketId) {
        vm.prank(user);
        ticketId = vault.lockRescuedTokens(address(token), amount, ARB, recipient, refundAfter);
    }

    function _finalization(
        bytes32 ticketId,
        uint64 expiry
    ) internal view returns (IThyreosCheckpointVerifier.TicketAttestation memory att) {
        StrandedBridgeVault.Lock memory lock = vault.getLock(ticketId);
        att = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: verifier.ACTION_FINALIZE(),
            sourceChainId: BASE,
            destChainId: lock.destChainId,
            token: lock.token,
            recipient: lock.destRecipient,
            amount: lock.amount,
            checkpointHeight: 1,
            checkpointHash: CP,
            expiresAt: expiry
        });
    }

    function _finalize(
        bytes32 ticketId
    ) internal {
        StrandedBridgeVault.Lock memory lock = vault.getLock(ticketId);
        IThyreosCheckpointVerifier.TicketAttestation memory att = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: verifier.ACTION_FINALIZE(),
            sourceChainId: BASE,
            destChainId: lock.destChainId,
            token: lock.token,
            recipient: lock.destRecipient,
            amount: lock.amount,
            checkpointHeight: 1,
            checkpointHash: CP,
            expiresAt: uint64(uint256(lock.refundAfter) - vault.SAFETY_MARGIN())
        });
        vault.markTicketFinalized(att, _quorum(verifier.hashTicketAttestation(att)));
    }
}
