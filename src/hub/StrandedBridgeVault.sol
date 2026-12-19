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

/// @title StrandedBridgeVault
/// @notice Source-spoke lock for the rescue-only Ticket Hub.
///         Users lock ERC-20s here. Thyreos L1 does not custody tokens: it is
///         the quantum-safe receipt / attestation ledger. This vault never
///         wraps tokens and never calls `src/GasRescueSwap.sol`.
///         That swap contract was left completely untouched because it holds
///         zero funds between transactions (Spencer's order).
/// @dev Fee is hard-capped at `MAX_FEE_BPS` (500 = 5%). The fee recorded on
///      lock is informational (`amount * feeBps / 10_000`). The locked balance
///      stays whole until refund or verifier-backed finalization. The
///      destination adapter charges the relayer fee on release, once.
///      A finalized lock's amount is tracked in `finalizedBalance` and can
///      leave only through a 48-hour owner withdrawal. Open locks stay put.
///      Deploy only on Base Sepolia (84532) or Arbitrum Sepolia (421614).
contract StrandedBridgeVault is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using RollingWindowCaps for RollingWindowCaps.Storage;

    uint16 public constant MAX_FEE_BPS = 500;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    /// @dev Attestation expiry must land at least this far before `refundAfter`.
    ///      `MIN_LOCK_DURATION` is longer, so a new lock has room for a live attestation.
    uint256 public constant SAFETY_MARGIN = 1 hours;
    uint256 public constant MIN_LOCK_DURATION = 2 hours;
    uint256 public constant MAX_LOCK_DURATION = 14 days;
    uint256 public constant TIMELOCK_DELAY = 48 hours;
    uint64 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint64 public constant ARB_SEPOLIA_CHAIN_ID = 421_614;
    uint8 public constant ACTION_FINALIZE = 2;

    enum LockStatus {
        None,
        Open,
        Finalized,
        Refunded
    }

    struct Lock {
        address user;
        address token;
        uint256 amount;
        uint256 fee;
        uint64 destChainId;
        address destRecipient;
        uint64 refundAfter;
        uint64 nonce;
        uint64 lockedAt;
        LockStatus status;
    }

    struct PendingCaps {
        address token;
        uint256 perTxCap;
        uint256 dailyCap;
        uint64 executeAfter;
        bool pending;
    }

    struct FinalizedWithdrawal {
        address token;
        address to;
        uint256 amount;
        uint64 executeAfter;
        bool pending;
    }

    address public guardian;
    IThyreosCheckpointVerifier public verifier;
    uint16 public feeBps;

    mapping(address user => uint64 nonce) public nonces;
    mapping(bytes32 ticketId => Lock) private _locks;
    mapping(bytes32 ticketId => bytes32 checkpointHash) public finalizedCheckpoints;
    /// @notice Tokens moved from open locks into finalized status. Open locks are not included.
    mapping(address token => uint256) public finalizedBalance;
    mapping(bytes32 opId => FinalizedWithdrawal) public finalizedWithdrawals;
    uint256 internal finalizedWithdrawalNonce;

    RollingWindowCaps.Storage internal _caps;

    uint16 public queuedFeeBps;
    uint64 public feeExecuteAfter;
    bool public feeChangePending;

    PendingCaps public pendingCaps;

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
    error DestIsSelf(uint64 destChainId);
    error ZeroAmount();
    error RefundWindow(uint64 refundAfter);
    error InvalidReceived(uint256 requested, uint256 received);
    error TicketExists(bytes32 ticketId);
    error LockNotOpen(bytes32 ticketId);
    error NotLockUser(address caller);
    error LockNotExpired(bytes32 ticketId, uint64 refundAfter);
    error LockRefundWindowReached(uint64 refundAfter);
    error BadAction(uint8 action);
    error LockBindingMismatch();
    error WrongSourceChain(uint64 sourceChainId);
    error AttestationRejected();
    error AttestationExpired(uint64 expiresAt);
    error ExpiryBreaksMargin(uint64 expiresAt, uint64 refundAfter);
    error InsufficientFinalized(address token, uint256 available, uint256 amount);
    error FinalizedInsolvent(address token, uint256 balance, uint256 finalized);
    error WithdrawalNotPending(bytes32 opId);
    error LengthMismatch();
    error FeeAboveCap(uint16 feeBps);
    error NotGuardian();
    error NoPendingOp();
    error TimelockNotElapsed(uint64 executeAfter);
    error OpAlreadyPending();

    event TicketLocked(
        bytes32 indexed ticketId,
        address indexed user,
        address indexed token,
        uint256 amount,
        uint256 fee,
        uint64 destChainId,
        address destRecipient,
        uint64 refundAfter,
        uint64 nonce
    );
    event TicketFinalized(bytes32 indexed ticketId, bytes32 checkpointHash);
    event LockReclaimed(bytes32 indexed ticketId, address indexed user, address indexed token, uint256 amount);
    event FinalizedWithdrawQueued(
        bytes32 indexed opId, address indexed token, address indexed to, uint256 amount, uint64 executeAfter
    );
    event FinalizedWithdrawExecuted(bytes32 indexed opId, address indexed token, address indexed to, uint256 amount);
    event FinalizedWithdrawCancelled(bytes32 indexed opId);
    event FeeQueued(uint16 feeBps, uint64 executeAfter);
    event FeeUpdated(uint16 feeBps);
    event FeeChangeCancelled();
    event CapsQueued(address indexed token, uint256 perTxCap, uint256 dailyCap, uint64 executeAfter);
    event CapsUpdated(address indexed token, uint256 perTxCap, uint256 dailyCap);
    event CapsChangeCancelled();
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

    function getLock(
        bytes32 ticketId
    ) external view returns (Lock memory) {
        return _locks[ticketId];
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

    /// @notice Lock `amount` of `token` for release on `destChainId`.
    /// @dev `ticketId = keccak256(abi.encode(chainid, this, sender, token, lockedAmount,
    ///      destChainId, destRecipient, nonce, refundAfter))`. `lockedAmount` is the
    ///      balance delta actually received (fee-on-transfer safe). Nonce is monotonic
    ///      per user. Caps must already be non-zero for `token`.
    ///      `refundAfter` is the recorded refund time. A finalization attestation
    ///      must satisfy `expiresAt <= refundAfter - SAFETY_MARGIN`.
    function lockRescuedTokens(
        address token,
        uint256 amount,
        uint64 destChainId,
        address destRecipient,
        uint64 refundAfter
    ) external whenNotPaused nonReentrant returns (bytes32 ticketId) {
        if (token == address(0) || destRecipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        _requireDest(destChainId);
        if (refundAfter < block.timestamp + MIN_LOCK_DURATION || refundAfter > block.timestamp + MAX_LOCK_DURATION) {
            revert RefundWindow(refundAfter);
        }
        // Allowlist only. Cap math runs once, inside `consume`, on the amount received.
        RollingWindowCaps.Config memory cfg = _caps.config[token];
        if (cfg.perTxCap == 0 || cfg.dailyCap == 0) revert RollingWindowCaps.TokenNotAllowlisted(token);

        uint64 nonce = nonces[msg.sender];
        nonces[msg.sender] = nonce + 1;

        uint256 beforeBal = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - beforeBal;
        if (received == 0 || received > amount) revert InvalidReceived(amount, received);

        _caps.consume(token, received);

        uint256 fee = Math.mulDiv(received, feeBps, BPS_DENOMINATOR);
        ticketId = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                msg.sender,
                token,
                received,
                destChainId,
                destRecipient,
                nonce,
                refundAfter
            )
        );
        if (_locks[ticketId].status != LockStatus.None) revert TicketExists(ticketId);

        _locks[ticketId] = Lock({
            user: msg.sender,
            token: token,
            amount: received,
            fee: fee,
            destChainId: destChainId,
            destRecipient: destRecipient,
            refundAfter: refundAfter,
            nonce: nonce,
            lockedAt: uint64(block.timestamp),
            status: LockStatus.Open
        });

        emit TicketLocked(ticketId, msg.sender, token, received, fee, destChainId, destRecipient, refundAfter, nonce);
    }

    /// @notice Verifier-backed finalization. A finalized ticket cannot be refunded.
    ///         The two-argument `(ticketId, checkpointHash)` form cannot carry the
    ///         signed fields, so Phase 1 commits finalization only after
    ///         `verifier.verifyFinalizationAttestation` (3-of-5, checkpoint commit).
    ///         The attestation must bind this lock's token, amount, recipient, and dest.
    ///         Invariant: `att.expiresAt <= lock.refundAfter - SAFETY_MARGIN`, and
    ///         `att.expiresAt` is non-zero. Requires `block.timestamp < lock.refundAfter`.
    ///         Finalization may succeed throughout `[expiresAt, refundAfter)` while
    ///         the lock is open. That closes the destination release window before
    ///         this lock can be refunded, and still lets a ticket already paid out
    ///         on the destination be finalized on the source until `refundAfter`.
    function markTicketFinalized(
        IThyreosCheckpointVerifier.TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external whenNotPaused nonReentrant {
        Lock storage lock = _locks[att.ticketId];
        if (lock.status != LockStatus.Open) revert LockNotOpen(att.ticketId);
        if (block.timestamp >= lock.refundAfter) revert LockRefundWindowReached(lock.refundAfter);
        if (att.action != ACTION_FINALIZE) revert BadAction(att.action);
        if (att.sourceChainId != uint64(block.chainid)) revert WrongSourceChain(att.sourceChainId);
        if (
            att.destChainId != lock.destChainId || att.token != lock.token || att.recipient != lock.destRecipient
                || att.amount != lock.amount || att.checkpointHash == bytes32(0)
        ) revert LockBindingMismatch();
        if (att.expiresAt == 0) revert AttestationExpired(att.expiresAt);
        if (uint256(lock.refundAfter) <= SAFETY_MARGIN) revert ExpiryBreaksMargin(att.expiresAt, lock.refundAfter);
        uint64 latestExpiry = lock.refundAfter - uint64(SAFETY_MARGIN);
        if (att.expiresAt > latestExpiry) revert ExpiryBreaksMargin(att.expiresAt, lock.refundAfter);

        if (!verifier.verifyFinalizationAttestation(att, signatures)) revert AttestationRejected();

        uint256 amount = lock.amount;
        address token = lock.token;
        lock.status = LockStatus.Finalized;
        finalizedBalance[token] += amount;
        finalizedCheckpoints[att.ticketId] = att.checkpointHash;
        emit TicketFinalized(att.ticketId, att.checkpointHash);
    }

    /// @notice Fail-closed timeout refund. Only `lock.user`, only after `refundAfter`,
    ///         only while the lock is still open (not finalized, not refunded).
    ///         Status is set to refunded before the token transfer.
    function reclaimExpiredLock(
        bytes32 ticketId
    ) external whenNotPaused nonReentrant {
        Lock storage lock = _locks[ticketId];
        if (lock.status != LockStatus.Open) revert LockNotOpen(ticketId);
        if (msg.sender != lock.user) revert NotLockUser(msg.sender);
        if (block.timestamp < lock.refundAfter) revert LockNotExpired(ticketId, lock.refundAfter);

        uint256 amount = lock.amount;
        address token = lock.token;
        address user = lock.user;
        uint64 lockedAt = lock.lockedAt;
        lock.status = LockStatus.Refunded;
        _caps.release(token, amount, lockedAt);

        IERC20(token).safeTransfer(user, amount);
        emit LockReclaimed(ticketId, user, token, amount);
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

    /// @notice Queue a withdrawal of finalized (not open) lock funds. Owner only.
    ///         `amount` must be `<= finalizedBalance[token]` now and again at execute.
    function queueWithdrawFinalized(
        address token,
        address to,
        uint256 amount
    ) external onlyOwner returns (bytes32 opId) {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (amount > finalizedBalance[token]) revert InsufficientFinalized(token, finalizedBalance[token], amount);

        opId = keccak256(abi.encode(token, to, amount, finalizedWithdrawalNonce, block.timestamp));
        finalizedWithdrawalNonce++;
        if (finalizedWithdrawals[opId].pending) revert OpAlreadyPending();

        uint64 executeAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        finalizedWithdrawals[opId] =
            FinalizedWithdrawal({token: token, to: to, amount: amount, executeAfter: executeAfter, pending: true});
        emit FinalizedWithdrawQueued(opId, token, to, amount, executeAfter);
    }

    /// @notice Pull `amount` from `finalizedBalance` after the 48-hour delay.
    ///         Open-lock tokens stay in the vault: the transfer is capped by the
    ///         finalized balance, and only when the token balance covers that
    ///         finalized balance. The remainder (open locks, plus any donation)
    ///         is unchanged.
    function executeWithdrawFinalized(
        bytes32 opId
    ) external onlyOwner nonReentrant {
        FinalizedWithdrawal memory op = finalizedWithdrawals[opId];
        if (!op.pending) revert WithdrawalNotPending(opId);
        if (block.timestamp < op.executeAfter) revert TimelockNotElapsed(op.executeAfter);
        if (op.to == address(0)) revert ZeroAddress();
        if (op.amount == 0) revert ZeroAmount();

        uint256 finalized = finalizedBalance[op.token];
        if (op.amount > finalized) revert InsufficientFinalized(op.token, finalized, op.amount);
        uint256 bal = IERC20(op.token).balanceOf(address(this));
        if (bal < finalized) revert FinalizedInsolvent(op.token, bal, finalized);

        delete finalizedWithdrawals[opId];
        finalizedBalance[op.token] = finalized - op.amount;
        IERC20(op.token).safeTransfer(op.to, op.amount);
        emit FinalizedWithdrawExecuted(opId, op.token, op.to, op.amount);
    }

    function cancelWithdrawFinalized(
        bytes32 opId
    ) external onlyOwner {
        if (!finalizedWithdrawals[opId].pending) revert WithdrawalNotPending(opId);
        delete finalizedWithdrawals[opId];
        emit FinalizedWithdrawCancelled(opId);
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

    function _requireDest(
        uint64 destChainId
    ) internal view {
        if (destChainId != BASE_SEPOLIA_CHAIN_ID && destChainId != ARB_SEPOLIA_CHAIN_ID) {
            revert ChainNotAllowed(destChainId);
        }
        if (uint256(destChainId) == block.chainid) revert DestIsSelf(destChainId);
    }
}
