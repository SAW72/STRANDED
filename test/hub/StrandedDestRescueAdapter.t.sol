// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {IThyreosCheckpointVerifier} from "../../src/hub/IThyreosCheckpointVerifier.sol";
import {RollingWindowCaps} from "../../src/hub/RollingWindowCaps.sol";
import {StrandedDestRescueAdapter} from "../../src/hub/StrandedDestRescueAdapter.sol";
import {ThyreosCheckpointVerifier} from "../../src/hub/ThyreosCheckpointVerifier.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {HubSigners} from "./HubSigners.sol";

contract StrandedDestRescueAdapterTest is HubSigners {
    ThyreosCheckpointVerifier verifier;
    StrandedDestRescueAdapter adapter;
    MockERC20 token;
    address owner;
    address guardian;
    address funder;
    address relayer;
    address recipient;

    uint64 constant ARB = 421_614;
    uint64 constant BASE = 84_532;
    uint256 constant AMOUNT = 1_000_000;
    uint16 constant FEE_BPS = 500;
    uint256 constant PER_TX = 1_000_000;
    uint256 constant DAILY = 1_500_000;
    bytes32 constant CP = keccak256("checkpoint-1");

    function setUp() public {
        vm.chainId(ARB);
        vm.warp(1_700_000_000);
        owner = makeAddr("owner");
        guardian = makeAddr("guardian");
        funder = makeAddr("funder");
        relayer = makeAddr("relayer");
        recipient = makeAddr("recipient");

        verifier = new ThyreosCheckpointVerifier(owner, guardian, _attestors());
        token = new MockERC20("Mock", "M");
        adapter = _deploy(FEE_BPS);

        token.mint(funder, 10_000_000);
        vm.prank(funder);
        token.approve(address(adapter), type(uint256).max);
        vm.prank(funder);
        adapter.fundLiquidity(address(token), 5_000_000);
    }

    function test_release_paysRecipientAndRelayer() public {
        bytes32 ticketId = keccak256("release-1");
        IThyreosCheckpointVerifier.TicketAttestation memory att = _att(ticketId, AMOUNT, 1, CP);
        bytes[] memory sigs = _quorum(verifier.hashTicketAttestation(att));

        uint256 recipientBefore = token.balanceOf(recipient);
        uint256 relayerBefore = token.balanceOf(relayer);
        vm.prank(relayer);
        adapter.releaseWithAttestation(att, sigs);

        assertEq(token.balanceOf(recipient), recipientBefore + 950_000);
        assertEq(token.balanceOf(relayer), relayerBefore + 50_000);
        assertTrue(adapter.consumedTickets(ticketId));
        assertEq(verifier.latestCheckpointHeight(), 1);
        assertEq(adapter.rollingUsed(address(token)), AMOUNT);
    }

    function test_release_replayRejected() public {
        bytes32 ticketId = keccak256("release-replay");
        IThyreosCheckpointVerifier.TicketAttestation memory att = _att(ticketId, AMOUNT, 1, CP);
        bytes[] memory sigs = _quorum(verifier.hashTicketAttestation(att));
        vm.prank(relayer);
        adapter.releaseWithAttestation(att, sigs);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(StrandedDestRescueAdapter.TicketConsumed.selector, ticketId));
        adapter.releaseWithAttestation(att, sigs);
        assertEq(token.balanceOf(recipient), 950_000);
    }

    function test_release_rejectsTwoOfFive() public {
        IThyreosCheckpointVerifier.TicketAttestation memory att = _att(keccak256("short"), AMOUNT, 1, CP);
        bytes32 digest = verifier.hashTicketAttestation(att);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(PK1, digest);
        sigs[1] = _sign(PK2, digest);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ThyreosCheckpointVerifier.BadQuorum.selector, 2));
        adapter.releaseWithAttestation(att, sigs);
        assertFalse(adapter.consumedTickets(att.ticketId));
    }

    function test_release_enforcesPerTxAndRollingDailyCap() public {
        IThyreosCheckpointVerifier.TicketAttestation memory tooBig = _att(keccak256("too-big"), PER_TX + 1, 1, CP);
        bytes[] memory tooBigSigs = _quorum(verifier.hashTicketAttestation(tooBig));
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(RollingWindowCaps.PerTxCapExceeded.selector, address(token), PER_TX + 1, PER_TX)
        );
        adapter.releaseWithAttestation(tooBig, tooBigSigs);

        IThyreosCheckpointVerifier.TicketAttestation memory first = _att(keccak256("day-1"), AMOUNT, 1, CP);
        vm.prank(relayer);
        adapter.releaseWithAttestation(first, _quorum(verifier.hashTicketAttestation(first)));

        IThyreosCheckpointVerifier.TicketAttestation memory second = _att(keccak256("day-2"), AMOUNT, 1, CP);
        bytes[] memory secondSigs = _quorum(verifier.hashTicketAttestation(second));
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(RollingWindowCaps.DailyCapExceeded.selector, address(token), AMOUNT, AMOUNT, DAILY)
        );
        adapter.releaseWithAttestation(second, secondSigs);
        assertFalse(adapter.consumedTickets(second.ticketId));

        vm.warp(block.timestamp + 24 hours + 1);
        vm.prank(relayer);
        adapter.releaseWithAttestation(second, _quorum(verifier.hashTicketAttestation(second)));
        assertTrue(adapter.consumedTickets(second.ticketId));
        assertEq(adapter.rollingUsed(address(token)), AMOUNT);
    }

    function test_feeBps_cannotExceedMax() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StrandedDestRescueAdapter.FeeAboveCap.selector, uint16(501)));
        adapter.queueSetFeeBps(501);

        vm.expectRevert(abi.encodeWithSelector(StrandedDestRescueAdapter.FeeAboveCap.selector, uint16(501)));
        _deploy(501);
        assertEq(adapter.feeBps(), FEE_BPS);
    }

    function test_paused_reverts_guardianPauseAndFeeTimelock() public {
        uint256 openedAt = block.timestamp;
        vm.prank(guardian);
        adapter.pause();
        assertTrue(adapter.paused());
        assertEq(block.timestamp, openedAt);

        IThyreosCheckpointVerifier.TicketAttestation memory att = _att(keccak256("paused"), AMOUNT, 1, CP);
        bytes[] memory sigs = _quorum(verifier.hashTicketAttestation(att));
        vm.prank(relayer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        adapter.releaseWithAttestation(att, sigs);

        vm.prank(owner);
        adapter.queueSetFeeBps(250);
        vm.warp(openedAt + 48 hours - 1);
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(StrandedDestRescueAdapter.TimelockNotElapsed.selector, uint64(openedAt + 48 hours))
        );
        adapter.executeSetFeeBps();

        vm.warp(openedAt + 48 hours);
        vm.prank(owner);
        adapter.executeSetFeeBps();
        assertEq(adapter.feeBps(), 250);

        uint256 cancelAt = openedAt + 48 hours;
        vm.prank(owner);
        adapter.queueUnpause();
        vm.prank(owner);
        adapter.cancelUnpause();
        vm.warp(cancelAt + 48 hours);
        vm.prank(owner);
        vm.expectRevert(StrandedDestRescueAdapter.NoPendingOp.selector);
        adapter.executeUnpause();
        assertTrue(adapter.paused());
    }

    function test_constructor_revertsOnMainnet() public {
        vm.chainId(1);
        address[] memory tokens = new address[](0);
        uint256[] memory empty = new uint256[](0);
        vm.expectRevert(abi.encodeWithSelector(StrandedDestRescueAdapter.ChainNotAllowed.selector, uint256(1)));
        new StrandedDestRescueAdapter(owner, guardian, address(verifier), FEE_BPS, tokens, empty, empty);
    }

    function _deploy(
        uint16 feeBps_
    ) internal returns (StrandedDestRescueAdapter deployed) {
        address[] memory tokens = new address[](1);
        uint256[] memory perTxCaps = new uint256[](1);
        uint256[] memory dailyCaps = new uint256[](1);
        tokens[0] = address(token);
        perTxCaps[0] = PER_TX;
        dailyCaps[0] = DAILY;
        deployed =
            new StrandedDestRescueAdapter(owner, guardian, address(verifier), feeBps_, tokens, perTxCaps, dailyCaps);
    }

    function _att(
        bytes32 ticketId,
        uint256 amount,
        uint64 height,
        bytes32 checkpointHash
    ) internal view returns (IThyreosCheckpointVerifier.TicketAttestation memory att) {
        att = IThyreosCheckpointVerifier.TicketAttestation({
            ticketId: ticketId,
            action: adapter.ACTION_RELEASE(),
            sourceChainId: BASE,
            destChainId: ARB,
            token: address(token),
            recipient: recipient,
            amount: amount,
            checkpointHeight: height,
            checkpointHash: checkpointHash
        });
    }
}
