// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdStorage, stdStorage} from "forge-std/StdStorage.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {IThyreosCheckpointVerifier} from "../../src/hub/IThyreosCheckpointVerifier.sol";
import {ThyreosCheckpointVerifier} from "../../src/hub/ThyreosCheckpointVerifier.sol";
import {HubSigners} from "./HubSigners.sol";

contract ThyreosCheckpointVerifierTest is HubSigners {
    using stdStorage for StdStorage;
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
        vm.startPrank(owner);
        verifier.bindDestAdapter(address(this));
        verifier.bindBridgeVault(address(this));
        vm.stopPrank();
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

    function test_checkpoint_olderHeightDoesNotBrick_conflictReverts_latestNeverDecreases() public {
        IThyreosCheckpointVerifier.TicketAttestation memory first = _release(TICKET, 10, CP);
        verifier.verifyTicketAttestation(first, _quorum(verifier.hashTicketAttestation(first)));

        bytes32 olderHash = keccak256("checkpoint-older");
        IThyreosCheckpointVerifier.TicketAttestation memory older = _release(keccak256("ticket-old"), 9, olderHash);
        assertTrue(verifier.verifyTicketAttestation(older, _quorum(verifier.hashTicketAttestation(older))));
        assertEq(verifier.latestCheckpointHeight(), 10);
        assertEq(verifier.checkpointHashes(9), olderHash);
        assertEq(verifier.checkpointHashes(10), CP);

        IThyreosCheckpointVerifier.TicketAttestation memory newer = _release(keccak256("ticket-new"), 12, CP);
        assertTrue(verifier.verifyTicketAttestation(newer, _quorum(verifier.hashTicketAttestation(newer))));
        assertEq(verifier.latestCheckpointHeight(), 12);

        IThyreosCheckpointVerifier.TicketAttestation memory between =
            _release(keccak256("ticket-between"), 11, keccak256("checkpoint-11"));
        assertTrue(verifier.verifyTicketAttestation(between, _quorum(verifier.hashTicketAttestation(between))));
        assertEq(verifier.latestCheckpointHeight(), 12);

        bytes32 other = keccak256("checkpoint-other");
        IThyreosCheckpointVerifier.TicketAttestation memory clash = _release(keccak256("ticket-clash"), 10, other);
        bytes[] memory clashSigs = _quorum(verifier.hashTicketAttestation(clash));
        vm.expectRevert(
            abi.encodeWithSelector(ThyreosCheckpointVerifier.CheckpointConflict.selector, uint64(10), CP, other)
        );
        verifier.verifyTicketAttestation(clash, clashSigs);

        IThyreosCheckpointVerifier.TicketAttestation memory same = _release(keccak256("ticket-same"), 10, CP);
        assertTrue(verifier.verifyTicketAttestation(same, _quorum(verifier.hashTicketAttestation(same))));
        assertEq(verifier.latestCheckpointHeight(), 12);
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

    function test_constructor_rejectsOwnerOrGuardianAsAttestor() public {
        address[5] memory asOwner = _attestors();
        asOwner[0] = owner;
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, owner));
        new ThyreosCheckpointVerifier(owner, guardian, asOwner);

        address[5] memory asGuardian = _attestors();
        asGuardian[1] = guardian;
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, guardian));
        new ThyreosCheckpointVerifier(owner, guardian, asGuardian);
    }

    function test_attestation_revertsWhenExpiryMissingOrElapsed() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 8, CP);
        att.expiresAt = 0;
        bytes[] memory zeroSigs = _quorum(verifier.hashTicketAttestation(att));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.AttestationExpired.selector, uint64(0)));
        verifier.verifyTicketAttestation(att, zeroSigs);

        att.expiresAt = uint64(block.timestamp);
        bytes[] memory nowSigs = _quorum(verifier.hashTicketAttestation(att));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.AttestationExpired.selector, att.expiresAt));
        verifier.verifyTicketAttestation(att, nowSigs);

        IThyreosCheckpointVerifier.TicketAttestation memory fin = att;
        fin.ticketId = keccak256("fin-expired");
        fin.action = verifier.ACTION_FINALIZE();
        fin.sourceChainId = ARB;
        fin.destChainId = BASE;
        fin.expiresAt = 0;
        bytes[] memory finSigs = _quorum(verifier.hashTicketAttestation(fin));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.AttestationExpired.selector, uint64(0)));
        verifier.verifyFinalizationAttestation(fin, finSigs);

        fin.ticketId = keccak256("fin-past-expiry");
        fin.checkpointHeight = 9;
        fin.checkpointHash = keccak256("checkpoint-fin-past");
        fin.expiresAt = uint64(block.timestamp);
        bytes[] memory finPastSigs = _quorum(verifier.hashTicketAttestation(fin));
        assertTrue(verifier.verifyFinalizationAttestation(fin, finPastSigs));
        assertEq(verifier.checkpointHashes(9), fin.checkpointHash);
    }

    function test_bind_onceThen48h_andCancel() public {
        ThyreosCheckpointVerifier fresh = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        address adapter = makeAddr("adapter");
        address vault = makeAddr("vault");

        IThyreosCheckpointVerifier.TicketAttestation memory att = _release(TICKET, 3, CP);
        bytes[] memory sigs = _quorum(fresh.hashTicketAttestation(att));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.OnlyDestAdapter.selector, address(this)));
        fresh.verifyTicketAttestation(att, sigs);
        assertFalse(fresh.hasCheckpoint());

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, makeAddr("stranger")));
        fresh.bindDestAdapter(adapter);

        vm.startPrank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.NotBound.selector);
        fresh.queueDestAdapter(adapter);
        vm.expectRevert(ThyreosCheckpointVerifier.ZeroAddress.selector);
        fresh.bindDestAdapter(address(0));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, owner));
        fresh.bindDestAdapter(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, guardian));
        fresh.bindDestAdapter(guardian);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, vm.addr(PK1)));
        fresh.bindDestAdapter(vm.addr(PK1));

        address alice = makeAddr("alice");
        fresh.transferOwnership(alice);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, alice));
        fresh.bindBridgeVault(alice);

        fresh.bindDestAdapter(adapter);
        fresh.bindBridgeVault(vault);
        vm.expectRevert(ThyreosCheckpointVerifier.AlreadyBound.selector);
        fresh.bindDestAdapter(makeAddr("adapter-2"));
        vm.expectRevert(ThyreosCheckpointVerifier.AlreadyBound.selector);
        fresh.bindBridgeVault(makeAddr("vault-2"));
        vm.stopPrank();
        assertEq(fresh.destAdapter(), adapter);
        assertEq(fresh.bridgeVault(), vault);

        address adapter2 = makeAddr("adapter-2");
        uint256 queuedAt = block.timestamp;
        vm.prank(owner);
        fresh.queueDestAdapter(adapter2);
        uint64 readyAt = uint64(queuedAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.TimelockNotElapsed.selector, readyAt));
        fresh.executeDestAdapter();
        vm.prank(owner);
        fresh.cancelDestAdapter();
        vm.warp(readyAt);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.NoPendingOp.selector);
        fresh.executeDestAdapter();
        assertEq(fresh.destAdapter(), adapter);

        vm.prank(owner);
        fresh.queueDestAdapter(adapter2);
        vm.warp(uint256(readyAt) + 48 hours);
        vm.prank(owner);
        fresh.executeDestAdapter();
        assertEq(fresh.destAdapter(), adapter2);

        address vault2 = makeAddr("vault-2");
        uint256 vaultQueuedAt = block.timestamp;
        vm.prank(owner);
        fresh.queueBridgeVault(vault2);
        vm.prank(owner);
        fresh.cancelBridgeVault();
        vm.warp(vaultQueuedAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.NoPendingOp.selector);
        fresh.executeBridgeVault();
        assertEq(fresh.bridgeVault(), vault);

        vm.prank(owner);
        fresh.queueBridgeVault(vault2);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        fresh.executeBridgeVault();
        assertEq(fresh.bridgeVault(), vault2);
    }

    function test_callers_onlyBoundAdapterAndVault() public {
        ThyreosCheckpointVerifier fresh = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        address adapter = makeAddr("adapter");
        address vault = makeAddr("vault");
        vm.startPrank(owner);
        fresh.bindDestAdapter(adapter);
        fresh.bindBridgeVault(vault);
        vm.stopPrank();

        IThyreosCheckpointVerifier.TicketAttestation memory releaseAtt = _release(keccak256("rel"), 4, CP);
        bytes[] memory releaseSigs = _quorum(fresh.hashTicketAttestation(releaseAtt));
        vm.prank(vault);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.OnlyDestAdapter.selector, vault));
        fresh.verifyTicketAttestation(releaseAtt, releaseSigs);
        assertFalse(fresh.hasCheckpoint());

        vm.prank(adapter);
        assertTrue(fresh.verifyTicketAttestation(releaseAtt, releaseSigs));
        assertEq(fresh.latestCheckpointHeight(), 4);

        IThyreosCheckpointVerifier.TicketAttestation memory fin = releaseAtt;
        fin.ticketId = keccak256("fin-caller");
        fin.action = fresh.ACTION_FINALIZE();
        fin.sourceChainId = ARB;
        fin.destChainId = BASE;
        bytes[] memory finSigs = _quorum(fresh.hashTicketAttestation(fin));
        vm.prank(adapter);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.OnlyBridgeVault.selector, adapter));
        fresh.verifyFinalizationAttestation(fin, finSigs);
        vm.prank(vault);
        assertTrue(fresh.verifyFinalizationAttestation(fin, finSigs));
        assertEq(fresh.latestCheckpointHeight(), 4);
    }

    function test_roles_transferAcceptGuardianAndAttestors() public {
        ThyreosCheckpointVerifier fresh = new ThyreosCheckpointVerifier(owner, guardian, _attestors());

        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.GuardianMustDifferFromOwner.selector);
        fresh.transferOwnership(guardian);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, vm.addr(PK1)));
        fresh.transferOwnership(vm.addr(PK1));
        assertEq(fresh.pendingOwner(), address(0));

        stdstore.target(address(fresh)).sig("pendingOwner()").checked_write(guardian);
        vm.prank(guardian);
        vm.expectRevert(ThyreosCheckpointVerifier.GuardianMustDifferFromOwner.selector);
        fresh.acceptOwnership();
        assertEq(fresh.owner(), owner);

        stdstore.target(address(fresh)).sig("pendingOwner()").checked_write(vm.addr(PK1));
        vm.prank(vm.addr(PK1));
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, vm.addr(PK1)));
        fresh.acceptOwnership();
        assertEq(fresh.owner(), owner);

        address neutral = makeAddr("neutral");
        vm.prank(owner);
        fresh.transferOwnership(neutral);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.GuardianMustDifferFromOwner.selector);
        fresh.queueGuardian(owner);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, vm.addr(PK1)));
        fresh.queueGuardian(vm.addr(PK1));

        address alice = makeAddr("alice");
        vm.prank(owner);
        fresh.transferOwnership(alice);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.GuardianMustDifferFromOwner.selector);
        fresh.queueGuardian(alice);

        address bob = makeAddr("bob");
        vm.prank(owner);
        fresh.queueGuardian(bob);
        vm.prank(owner);
        fresh.transferOwnership(bob);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vm.expectRevert(ThyreosCheckpointVerifier.GuardianMustDifferFromOwner.selector);
        fresh.executeGuardian();
        assertEq(fresh.guardian(), guardian);

        ThyreosCheckpointVerifier rotation = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        address[5] memory bad = _attestors();
        bad[0] = owner;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, owner));
        rotation.queueAttestorRotation(bad);
        bad[0] = guardian;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, guardian));
        rotation.queueAttestorRotation(bad);

        address carol = makeAddr("carol");
        vm.prank(owner);
        rotation.transferOwnership(carol);
        bad[0] = carol;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, carol));
        rotation.queueAttestorRotation(bad);

        address[5] memory next = _rotatedAttestors();
        address incoming = next[0];
        vm.prank(owner);
        rotation.queueAttestorRotation(next);
        vm.prank(owner);
        rotation.transferOwnership(incoming);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.RolesNotDisjoint.selector, incoming));
        rotation.executeAttestorRotation();
        assertTrue(rotation.isAttestor(vm.addr(PK1)));
        assertFalse(rotation.isAttestor(incoming));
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
            checkpointHash: checkpointHash,
            expiresAt: _futureExpiry()
        });
    }
}
