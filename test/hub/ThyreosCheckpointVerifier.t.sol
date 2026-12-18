// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {IThyreosCheckpointVerifier} from "../../src/hub/IThyreosCheckpointVerifier.sol";
import {ThyreosCheckpointVerifier} from "../../src/hub/ThyreosCheckpointVerifier.sol";
import {HubSigners} from "./HubSigners.sol";

contract ThyreosCheckpointVerifierTest is HubSigners {
    ThyreosCheckpointVerifier verifier;
    address owner;
    address guardian;
    address token;
    address recipient;

    uint64 constant ARB = 421_614;
    uint64 constant BASE = 84_532;
    uint256 constant AMOUNT = 1_000_000;
    uint256 constant START = 1_700_000_000;
    bytes32 constant TICKET = keccak256("ticket-1");
    bytes32 constant CP = keccak256("checkpoint-1");

    function setUp() public {
        vm.chainId(ARB);
        vm.warp(1_700_000_000);
        owner = makeAddr("owner");
        guardian = makeAddr("guardian");
        token = makeAddr("token");
        recipient = makeAddr("recipient");
        verifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
    }

    function test_quorum3of5_passes() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes32 digest = verifier.hashTicketAttestation(att);
        assertTrue(verifier.verifyTicketAttestation(att, _quorum(digest)));
        assertEq(verifier.latestCheckpointHeight(), 10);
        assertEq(verifier.checkpointHashes(10), CP);
        assertTrue(verifier.hasCheckpoint());
    }

    function test_quorum_rejectsTwoAndFour() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes32 digest = verifier.hashTicketAttestation(att);
        bytes[] memory two = new bytes[](2);
        two[0] = _sign(PK1, digest);
        two[1] = _sign(PK2, digest);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.BadQuorum.selector, 2));
        verifier.verifyTicketAttestation(att, two);

        bytes[] memory four = new bytes[](4);
        four[0] = _sign(PK1, digest);
        four[1] = _sign(PK2, digest);
        four[2] = _sign(PK3, digest);
        four[3] = _sign(PK4, digest);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.BadQuorum.selector, 4));
        verifier.verifyTicketAttestation(att, four);
    }

    function test_duplicateSigner_reverts() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes32 digest = verifier.hashTicketAttestation(att);
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = _sign(PK1, digest);
        sigs[1] = _sign(PK1, digest);
        sigs[2] = _sign(PK2, digest);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.DuplicateSigner.selector, vm.addr(PK1)));
        verifier.verifyTicketAttestation(att, sigs);
    }

    function test_nonAttestor_reverts() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes32 digest = verifier.hashTicketAttestation(att);
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = _sign(PK1, digest);
        sigs[1] = _sign(PK2, digest);
        sigs[2] = _sign(PK_OUTSIDER, digest);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.NotAttestor.selector, vm.addr(PK_OUTSIDER)));
        verifier.verifyTicketAttestation(att, sigs);
    }

    function test_wrongChainIds_revert() public {
        bytes32 digest;

        IThyreosCheckpointVerifier.TicketAttestation memory wrongDest = _release(TICKET, 10, CP);
        wrongDest.destChainId = BASE;
        digest = verifier.hashTicketAttestation(wrongDest);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.WrongDestChain.selector, BASE));
        verifier.verifyTicketAttestation(wrongDest, _quorum(digest));

        IThyreosCheckpointVerifier.TicketAttestation memory mainnetDest = _release(TICKET, 10, CP);
        mainnetDest.destChainId = 1;
        digest = verifier.hashTicketAttestation(mainnetDest);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.WrongDestChain.selector, uint64(1)));
        verifier.verifyTicketAttestation(mainnetDest, _quorum(digest));

        IThyreosCheckpointVerifier.TicketAttestation memory badSource = _release(TICKET, 10, CP);
        badSource.sourceChainId = 1;
        digest = verifier.hashTicketAttestation(badSource);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.WrongSourceChain.selector, uint64(1)));
        verifier.verifyTicketAttestation(badSource, _quorum(digest));

        IThyreosCheckpointVerifier.TicketAttestation memory selfSource = _release(TICKET, 10, CP);
        selfSource.sourceChainId = ARB;
        digest = verifier.hashTicketAttestation(selfSource);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.WrongSourceChain.selector, ARB));
        verifier.verifyTicketAttestation(selfSource, _quorum(digest));
    }

    function test_checkpoint_regressesAndConflicts() public {
        IThyreosCheckpointVerifier.TicketAttestation memory first = _release(TICKET, 10, CP);
        verifier.verifyTicketAttestation(first, _quorum(verifier.hashTicketAttestation(first)));

        IThyreosCheckpointVerifier.TicketAttestation memory older = _release(keccak256("ticket-old"), 9, CP);
        bytes[] memory olderSigs = _quorum(verifier.hashTicketAttestation(older));
        vm.expectRevert(
            abi.encodeWithSelector(ThyreosCheckpointVerifier.CheckpointRegressed.selector, uint64(9), uint64(10))
        );
        verifier.verifyTicketAttestation(older, olderSigs);

        bytes32 other = keccak256("checkpoint-other");
        IThyreosCheckpointVerifier.TicketAttestation memory clash = _release(keccak256("ticket-clash"), 10, other);
        bytes[] memory clashSigs = _quorum(verifier.hashTicketAttestation(clash));
        vm.expectRevert(
            abi.encodeWithSelector(ThyreosCheckpointVerifier.CheckpointConflict.selector, uint64(10), CP, other)
        );
        verifier.verifyTicketAttestation(clash, clashSigs);

        IThyreosCheckpointVerifier.TicketAttestation memory same = _release(keccak256("ticket-same"), 10, CP);
        assertTrue(verifier.verifyTicketAttestation(same, _quorum(verifier.hashTicketAttestation(same))));
        assertEq(verifier.latestCheckpointHeight(), 10);
    }

    function test_invalidSignatureLength_reverts() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = new bytes(64);
        sigs[1] = _sign(PK2, verifier.hashTicketAttestation(att));
        sigs[2] = _sign(PK3, verifier.hashTicketAttestation(att));
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 64));
        verifier.verifyTicketAttestation(att, sigs);
    }

    function test_highS_reverts() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes32 digest = verifier.hashTicketAttestation(att);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PK1, digest);
        uint256 secpN = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 sHigh = bytes32(secpN - uint256(s));
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = abi.encodePacked(r, sHigh, v);
        sigs[1] = _sign(PK2, digest);
        sigs[2] = _sign(PK3, digest);
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureS.selector, sHigh));
        verifier.verifyTicketAttestation(att, sigs);
    }

    function test_paused_reverts_guardianPauseIsImmediate() public {
        uint256 openedAt = block.timestamp;
        vm.prank(guardian);
        verifier.pause();
        assertTrue(verifier.paused());
        assertEq(block.timestamp, openedAt);

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(ThyreosCheckpointVerifier.NotGuardian.selector);
        verifier.pause();

        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 10, CP);
        bytes[] memory sigs = _quorum(verifier.hashTicketAttestation(att));
        vm.expectRevert(Pausable.EnforcedPause.selector);
        verifier.verifyTicketAttestation(att, sigs);
    }

    function test_attestorRotation_waits48h_thenRotates_andCancelWorks() public {
        address[5] memory next = _rotatedAttestors();
        uint256 queuedAt = START;
        vm.prank(owner);
        verifier.queueAttestorRotation(next);

        uint64 readyAt = uint64(queuedAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.TimelockNotElapsed.selector, readyAt));
        verifier.executeAttestorRotation();

        vm.warp(queuedAt + 48 hours - 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.TimelockNotElapsed.selector, readyAt));
        verifier.executeAttestorRotation();

        vm.warp(queuedAt + 48 hours);
        vm.prank(owner);
        verifier.executeAttestorRotation();
        assertTrue(verifier.isAttestor(vm.addr(PK6)));
        assertFalse(verifier.isAttestor(vm.addr(PK1)));

        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 4, CP);
        bytes[] memory stale = _quorum(verifier.hashTicketAttestation(att));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.NotAttestor.selector, vm.addr(PK1)));
        verifier.verifyTicketAttestation(att, stale);
        assertTrue(verifier.verifyTicketAttestation(att, _rotatedQuorum(verifier.hashTicketAttestation(att))));

        ThyreosCheckpointVerifier fresh = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        uint256 cancelAt = START + 48 hours;
        vm.prank(owner);
        fresh.queueAttestorRotation(next);
        vm.prank(owner);
        fresh.cancelAttestorRotation();
        vm.warp(cancelAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.NoPendingOp.selector);
        fresh.executeAttestorRotation();
        assertTrue(fresh.isAttestor(vm.addr(PK1)));
        assertFalse(fresh.isAttestor(vm.addr(PK6)));
    }

    function test_unpause_waits48h_andCancelWorks() public {
        vm.prank(guardian);
        verifier.pause();
        uint256 queuedAt = START;
        vm.prank(owner);
        verifier.queueUnpause();

        uint64 readyAt = uint64(queuedAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.TimelockNotElapsed.selector, readyAt));
        verifier.executeUnpause();

        vm.warp(queuedAt + 48 hours - 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.TimelockNotElapsed.selector, readyAt));
        verifier.executeUnpause();

        vm.warp(queuedAt + 48 hours);
        vm.prank(owner);
        verifier.executeUnpause();
        assertFalse(verifier.paused());

        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 1, CP);
        assertTrue(verifier.verifyTicketAttestation(att, _quorum(verifier.hashTicketAttestation(att))));

        vm.prank(guardian);
        verifier.pause();
        uint256 cancelAt = START + 48 hours;
        vm.prank(owner);
        verifier.queueUnpause();
        vm.prank(owner);
        verifier.cancelUnpause();
        vm.warp(cancelAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.NoPendingOp.selector);
        verifier.executeUnpause();
        assertTrue(verifier.paused());
    }

    function test_constructor_revertsOnMainnetAndDuplicateAttestors() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.ChainNotAllowed.selector, uint256(1)));
        new ThyreosCheckpointVerifier(owner, guardian, _attestors());

        vm.chainId(ARB);
        address[5] memory dup = _attestors();
        dup[3] = dup[0];
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.DuplicateAttestor.selector, dup[0]));
        new ThyreosCheckpointVerifier(owner, guardian, dup);
    }

    function _release(
        bytes32 ticketId,
        uint64 height,
        bytes32 checkpointHash
    ) internal view returns (IThyreosCheckpointVerifier.TicketAttestation memory att) {
        att = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: verifier.ACTION_RELEASE(),
            sourceChainId: BASE,
            destChainId: ARB,
            token: token,
            recipient: recipient,
            amount: AMOUNT,
            checkpointHeight: height,
            checkpointHash: checkpointHash
        });
    }
}
