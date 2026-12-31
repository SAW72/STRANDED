// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IThyreosCheckpointVerifier} from "./IThyreosCheckpointVerifier.sol";
import {RollingWindowCaps} from "./RollingWindowCaps.sol";

/// @title StrandedDestRescueAdapter
/// @notice Destination-spoke release for the rescue-only Ticket Hub.
///         Pays `amount - fee` to the attested recipient and `fee` to the
///         relayer (`msg.sender`) from liquidity funded into this adapter.
///         Thyreos L1 does not hold these tokens. Replay protection is
///         `consumedTickets[ticketId]`, set before either transfer.
/// @dev `MAX_FEE_BPS` is 500 (5%) and is enforced on every fee write.
///      Per-token per-tx and 24-hour rolling caps are spoke-local.
///      Deploy only on Base Sepolia (84532) or Arbitrum Sepolia (421614).
contract StrandedDestRescueAdapter is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using RollingWindowCaps for RollingWindowCaps.Storage;

    uint16 public constant MAX_FEE_BPS = 500;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant TIMELOCK_DELAY = 48 hours;
    uint64 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint64 public constant ARB_SEPOLIA_CHAIN_ID = 421_614;
    uint8 public constant ACTION_RELEASE = 1;

    struct PendingCaps {
        address token;
        uint256 perTxCap;
        uint256 dailyCap;
        uint64 executeAfter;
        bool pending;
    }

    struct PendingWithdrawal {
        address token;
        address to;
        uint256 amount;
        uint64 executeAfter;
        bool pending;
    }

    address public guardian;
    IThyreosCheckpointVerifier public verifier;
    uint16 public feeBps;

    mapping(bytes32 ticketId => bool) public consumedTickets;
    RollingWindowCaps.Storage internal _caps;

    uint16 public queuedFeeBps;
    uint64 public feeExecuteAfter;
    bool public feeChangePending;

    PendingCaps public pendingCaps;
    PendingWithdrawal public pendingWithdrawal;

    address public queuedGuardian;
    uint64 public guardianExecuteAfter;
    bool public guardianChangePending;

    address public queuedVerifier;
    uint64 public verifierExecuteAfter;
    bool public verifierChangePending;

    uint64 public unpauseExecuteAfter;
    bool public unpausePending;

    error ChainNotAllowed(uint256 chainId);
    error ZeroAddress();
    error GuardianMustDifferFromOwner();
    error TicketConsumed(bytes32 ticketId);
    error BadAction(uint8 action);
    error WrongDestChain(uint64 destChainId);
    error WrongSourceChain(uint64 sourceChainId);
    error InvalidAttestation();
    error AttestationExpired(uint64 expiresAt);
    error AttestationRejected();
    error InsufficientLiquidity(address token, uint256 have, uint256 need);
    error LengthMismatch();
    error FeeAboveCap(uint16 feeBps);
    error NotGuardian();
    error NoPendingOp();
    error TimelockNotElapsed(uint64 executeAfter);
    error OpAlreadyPending();
    error InvalidFunding();
    error InvalidWithdrawal();

    event RescueReleased(
        bytes32 indexed ticketId,
        address indexed token,
        address indexed recipient,
        address relayer,
        uint256 amount,
        uint256 fee,
        bytes32 checkpointHash
    );
    event LiquidityFunded(address indexed from, address indexed token, uint256 amount);
    event FeeQueued(uint16 feeBps, uint64 executeAfter);
    event FeeUpdated(uint16 feeBps);
    event FeeChangeCancelled();
    event CapsQueued(address indexed token, uint256 perTxCap, uint256 dailyCap, uint64 executeAfter);
    event CapsUpdated(address indexed token, uint256 perTxCap, uint256 dailyCap);
    event CapsChangeCancelled();
    event WithdrawQueued(address indexed token, address indexed to, uint256 amount, uint64 executeAfter);
    event WithdrawExecuted(address indexed token, address indexed to, uint256 amount);
    event WithdrawCancelled();
    event VerifierQueued(address indexed nextVerifier, uint64 executeAfter);
    event VerifierUpdated(address indexed verifier);
    event VerifierChangeCancelled();
    event GuardianChangeQueued(address indexed nextGuardian, uint64 executeAfter);
    event GuardianChangeExecuted(address indexed newGuardian);
    event GuardianChangeCancelled();
    event UnpauseQueued(uint64 executeAfter);
    event UnpauseExecuted();
    event UnpauseCancelled();

    constructor(
        address initialOwner,
        address guardian_,
        address verifier_,
        uint16 feeBps_,
        address[] memory tokens,
        uint256[] memory perTxCaps,
        uint256[] memory dailyCaps
    ) Ownable(initialOwner) {
        if (block.chainid != uint256(BASE_SEPOLIA_CHAIN_ID) && block.chainid != uint256(ARB_SEPOLIA_CHAIN_ID)) {
            revert ChainNotAllowed(block.chainid);
        }
        if (initialOwner == address(0) || guardian_ == address(0) || verifier_ == address(0)) revert ZeroAddress();
        if (guardian_ == initialOwner) revert GuardianMustDifferFromOwner();
        if (feeBps_ > MAX_FEE_BPS) revert FeeAboveCap(feeBps_);
        if (tokens.length != perTxCaps.length || tokens.length != dailyCaps.length) revert LengthMismatch();

        guardian = guardian_;
        verifier = IThyreosCheckpointVerifier(verifier_);
        feeBps = feeBps_;
        for (uint256 i = 0; i < tokens.length; i++) {
            _caps.setConfig(tokens[i], perTxCaps[i], dailyCaps[i]);
            emit CapsUpdated(tokens[i], perTxCaps[i], dailyCaps[i]);
        }
    }

    function renounceOwnership() public pure override {
        revert("OwnershipCannotBeRenounced");
    }

    /// @dev Fails before `pendingOwner` is set when `newOwner` is the guardian.
    function transferOwnership(
        address newOwner
    ) public override onlyOwner {
        _rejectOwnerCandidate(newOwner);
        super.transferOwnership(newOwner);
    }

    /// @dev Also covers `acceptOwnership`.
    function _transferOwnership(
        address newOwner
    ) internal override {
        _rejectOwnerCandidate(newOwner);
        super._transferOwnership(newOwner);
    }

    function tokenCaps(
        address token
    ) external view returns (uint256 perTxCap, uint256 dailyCap) {
        RollingWindowCaps.Config memory cfg = _caps.config[token];
        return (cfg.perTxCap, cfg.dailyCap);
    }

    function rollingUsed(
        address token
    ) external view returns (uint256) {
        return _caps.previewUsed(token);
    }

    /// @notice Immediate pause. Guardian or owner. Unpause waits 48 hours.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        _pause();
    }

    /// @notice Anyone may add destination liquidity. Not a user deposit product:
    ///         tokens sit here so attested releases can pay out.
    function fundLiquidity(
        address token,
        uint256 amount
    ) external nonReentrant {
        if (token == address(0) || amount == 0) revert InvalidFunding();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit LiquidityFunded(msg.sender, token, amount);
    }

    /// @notice Release an attested rescue. 3-of-5 quorum is enforced by `verifier`.
    ///         `consumedTickets` is set before the transfers (checks-effects-interactions).
    function releaseWithAttestation(
        IThyreosCheckpointVerifier.TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external whenNotPaused nonReentrant {
        if (consumedTickets[att.ticketId]) revert TicketConsumed(att.ticketId);
        if (att.action != ACTION_RELEASE) revert BadAction(att.action);
        if (att.destChainId != uint64(block.chainid)) revert WrongDestChain(att.destChainId);
        if (
            (att.sourceChainId != BASE_SEPOLIA_CHAIN_ID && att.sourceChainId != ARB_SEPOLIA_CHAIN_ID)
                || att.sourceChainId == att.destChainId
        ) revert WrongSourceChain(att.sourceChainId);
        if (
            att.ticketId == bytes32(0) || att.token == address(0) || att.recipient == address(0) || att.amount == 0
                || att.checkpointHash == bytes32(0)
        ) revert InvalidAttestation();
        if (att.expiresAt == 0 || block.timestamp >= att.expiresAt) revert AttestationExpired(att.expiresAt);

        uint256 balance = IERC20(att.token).balanceOf(address(this));
        if (balance < att.amount) revert InsufficientLiquidity(att.token, balance, att.amount);

        if (!verifier.verifyTicketAttestation(att, signatures)) revert AttestationRejected();

        consumedTickets[att.ticketId] = true;
        _caps.consume(att.token, att.amount);

        uint256 fee = Math.mulDiv(att.amount, feeBps, BPS_DENOMINATOR);
        uint256 payout = att.amount - fee;
        if (payout > 0) IERC20(att.token).safeTransfer(att.recipient, payout);
        if (fee > 0) IERC20(att.token).safeTransfer(msg.sender, fee);

        emit RescueReleased(att.ticketId, att.token, att.recipient, msg.sender, att.amount, fee, att.checkpointHash);
    }

    function queueSetFeeBps(
        uint16 nextFeeBps
    ) external onlyOwner {
        if (feeChangePending) revert OpAlreadyPending();
        if (nextFeeBps > MAX_FEE_BPS) revert FeeAboveCap(nextFeeBps);
        queuedFeeBps = nextFeeBps;
        feeExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        feeChangePending = true;
        emit FeeQueued(nextFeeBps, feeExecuteAfter);
    }

    function executeSetFeeBps() external onlyOwner {
        if (!feeChangePending) revert NoPendingOp();
        if (block.timestamp < feeExecuteAfter) revert TimelockNotElapsed(feeExecuteAfter);
        uint16 nextFeeBps = queuedFeeBps;
        if (nextFeeBps > MAX_FEE_BPS) revert FeeAboveCap(nextFeeBps);
        feeChangePending = false;
        feeExecuteAfter = 0;
        feeBps = nextFeeBps;
        emit FeeUpdated(nextFeeBps);
    }

    function cancelSetFeeBps() external onlyOwner {
        if (!feeChangePending) revert NoPendingOp();
        feeChangePending = false;
        feeExecuteAfter = 0;
        queuedFeeBps = 0;
        emit FeeChangeCancelled();
    }

    function queueSetTokenCaps(
        address token,
        uint256 perTxCap,
        uint256 dailyCap
    ) external onlyOwner {
        if (pendingCaps.pending) revert OpAlreadyPending();
        if (token == address(0)) revert ZeroAddress();
        if ((perTxCap == 0) != (dailyCap == 0) || perTxCap > dailyCap) revert RollingWindowCaps.BadCapConfig();
        pendingCaps = PendingCaps({
            token: token,
            perTxCap: perTxCap,
            dailyCap: dailyCap,
            executeAfter: uint64(block.timestamp + TIMELOCK_DELAY),
            pending: true
        });
        emit CapsQueued(token, perTxCap, dailyCap, pendingCaps.executeAfter);
    }

    function executeSetTokenCaps() external onlyOwner {
        PendingCaps memory queued = pendingCaps;
        if (!queued.pending) revert NoPendingOp();
        if (block.timestamp < queued.executeAfter) revert TimelockNotElapsed(queued.executeAfter);
        delete pendingCaps;
        _caps.setConfig(queued.token, queued.perTxCap, queued.dailyCap);
        emit CapsUpdated(queued.token, queued.perTxCap, queued.dailyCap);
    }

    function cancelSetTokenCaps() external onlyOwner {
        if (!pendingCaps.pending) revert NoPendingOp();
        delete pendingCaps;
        emit CapsChangeCancelled();
    }

    /// @notice Queue an admin liquidity withdrawal. Executes after 48 hours,
    ///         including while the adapter is paused (controlled unwind).
    function queueWithdraw(
        address token,
        address to,
        uint256 amount
    ) external onlyOwner {
        if (pendingWithdrawal.pending) revert OpAlreadyPending();
        if (token == address(0) || to == address(0) || amount == 0) revert InvalidWithdrawal();
        pendingWithdrawal = PendingWithdrawal({
            token: token, to: to, amount: amount, executeAfter: uint64(block.timestamp + TIMELOCK_DELAY), pending: true
        });
        emit WithdrawQueued(token, to, amount, pendingWithdrawal.executeAfter);
    }

    function executeWithdraw() external onlyOwner nonReentrant {
        PendingWithdrawal memory queued = pendingWithdrawal;
        if (!queued.pending) revert NoPendingOp();
        if (block.timestamp < queued.executeAfter) revert TimelockNotElapsed(queued.executeAfter);
        delete pendingWithdrawal;
        IERC20(queued.token).safeTransfer(queued.to, queued.amount);
        emit WithdrawExecuted(queued.token, queued.to, queued.amount);
    }

    function cancelWithdraw() external onlyOwner {
        if (!pendingWithdrawal.pending) revert NoPendingOp();
        delete pendingWithdrawal;
        emit WithdrawCancelled();
    }

    function queueSetVerifier(
        address nextVerifier
    ) external onlyOwner {
        if (verifierChangePending) revert OpAlreadyPending();
        if (nextVerifier == address(0)) revert ZeroAddress();
        queuedVerifier = nextVerifier;
        verifierExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        verifierChangePending = true;
        emit VerifierQueued(nextVerifier, verifierExecuteAfter);
    }

    function executeSetVerifier() external onlyOwner {
        if (!verifierChangePending) revert NoPendingOp();
        if (block.timestamp < verifierExecuteAfter) revert TimelockNotElapsed(verifierExecuteAfter);
        address nextVerifier = queuedVerifier;
        if (nextVerifier == address(0)) revert ZeroAddress();
        verifierChangePending = false;
        verifierExecuteAfter = 0;
        queuedVerifier = address(0);
        verifier = IThyreosCheckpointVerifier(nextVerifier);
        emit VerifierUpdated(nextVerifier);
    }

    function cancelSetVerifier() external onlyOwner {
        if (!verifierChangePending) revert NoPendingOp();
        verifierChangePending = false;
        verifierExecuteAfter = 0;
        queuedVerifier = address(0);
        emit VerifierChangeCancelled();
    }

    function queueGuardian(
        address nextGuardian
    ) external onlyOwner {
        if (guardianChangePending) revert OpAlreadyPending();
        _rejectGuardianCandidate(nextGuardian);
        queuedGuardian = nextGuardian;
        guardianExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        guardianChangePending = true;
        emit GuardianChangeQueued(nextGuardian, guardianExecuteAfter);
    }

    function executeGuardian() external onlyOwner {
        if (!guardianChangePending) revert NoPendingOp();
        if (block.timestamp < guardianExecuteAfter) revert TimelockNotElapsed(guardianExecuteAfter);
        address nextGuardian = queuedGuardian;
        _rejectGuardianCandidate(nextGuardian);
        guardianChangePending = false;
        guardianExecuteAfter = 0;
        queuedGuardian = address(0);
        guardian = nextGuardian;
        emit GuardianChangeExecuted(nextGuardian);
    }

    function cancelGuardian() external onlyOwner {
        if (!guardianChangePending) revert NoPendingOp();
        guardianChangePending = false;
        guardianExecuteAfter = 0;
        queuedGuardian = address(0);
        emit GuardianChangeCancelled();
    }

    function queueUnpause() external onlyOwner {
        if (!paused()) revert ExpectedPause();
        if (unpausePending) revert OpAlreadyPending();
        unpauseExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        unpausePending = true;
        emit UnpauseQueued(unpauseExecuteAfter);
    }

    function executeUnpause() external onlyOwner {
        if (!unpausePending) revert NoPendingOp();
        if (block.timestamp < unpauseExecuteAfter) revert TimelockNotElapsed(unpauseExecuteAfter);
        unpausePending = false;
        unpauseExecuteAfter = 0;
        _unpause();
        emit UnpauseExecuted();
    }

    function cancelUnpause() external onlyOwner {
        if (!unpausePending) revert NoPendingOp();
        unpausePending = false;
        unpauseExecuteAfter = 0;
        emit UnpauseCancelled();
    }

    function _rejectOwnerCandidate(
        address newOwner
    ) internal view {
        if (newOwner == guardian) revert GuardianMustDifferFromOwner();
    }

    function _rejectGuardianCandidate(
        address nextGuardian
    ) internal view {
        if (nextGuardian == address(0)) revert ZeroAddress();
        if (nextGuardian == owner() || nextGuardian == pendingOwner()) revert GuardianMustDifferFromOwner();
    }
}
