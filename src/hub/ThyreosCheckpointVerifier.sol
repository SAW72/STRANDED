// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

import {IThyreosCheckpointVerifier} from "./IThyreosCheckpointVerifier.sol";

/// @title ThyreosCheckpointVerifier
/// @notice Phase 1 EVM checkpoint for the Stranded rescue Ticket Hub.
///         Five hardware attestor addresses, quorum 3. Signatures are ECDSA
///         over the EIP-712 `TicketAttestation` struct (OpenZeppelin ECDSA
///         rejects short signatures and high-s malleability).
///         Thyreos L1 remains the quantum-safe ML-DSA-87 receipt ledger.
///         On-chain ZK verification of ML-DSA-87 is Phase 2 and is not here.
///         Deploy only on Base Sepolia (84532) or Arbitrum Sepolia (421614).
/// @dev Guardian may `pause()` immediately. Attestor rotation, guardian
///      rotation, spoke binding rotation, and unpause each wait
///      `TIMELOCK_DELAY` (48 hours). The first `bridgeVault` and `destAdapter`
///      bindings are owner calls with no delay, because this verifier is
///      deployed before those contracts exist. Later rotations are timelocked.
///      `latestCheckpointHeight` is the highest height accepted. An older
///      height is stored and does not decrease it. Replay protection for a
///      release is `consumedReleaseTickets` in this verifier, which survives
///      `destAdapter` rotation, plus the adapter `consumedTickets` set.
///      Finalization replay protection is the vault lock status.
contract ThyreosCheckpointVerifier is IThyreosCheckpointVerifier, EIP712, Pausable, Ownable2Step {
    uint256 public constant QUORUM = 3;
    uint256 public constant ATTESTOR_COUNT = 5;
    uint256 public constant TIMELOCK_DELAY = 48 hours;
    uint64 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint64 public constant ARB_SEPOLIA_CHAIN_ID = 421_614;

    uint8 public constant ACTION_RELEASE = 1;
    uint8 public constant ACTION_FINALIZE = 2;

    bytes32 public constant TICKET_ATTESTATION_TYPEHASH = keccak256(
        "TicketAttestation(bytes32 ticketId,uint8 action,uint64 sourceChainId,uint64 destChainId,address token,address recipient,uint256 amount,uint64 checkpointHeight,bytes32 checkpointHash,uint64 expiresAt)"
    );

    address public guardian;
    address public bridgeVault;
    address public destAdapter;

    address[5] public attestors;
    mapping(address attestor => bool) public isAttestor;

    uint64 public latestCheckpointHeight;
    bool public hasCheckpoint;
    mapping(uint64 height => bytes32 hash) public checkpointHashes;
    mapping(uint64 height => bool) public checkpointRecorded;

    /// @notice Release ticket IDs already verified by this verifier. Kept here,
    ///         not only in the adapter, so a `destAdapter` rotation cannot pay
    ///         the same release ticket again from a fresh adapter.
    mapping(bytes32 ticketId => bool) public consumedReleaseTickets;

    address[5] internal _queuedAttestors;
    uint64 public attestorRotationExecuteAfter;
    bool public attestorRotationPending;

    address public queuedGuardian;
    uint64 public guardianExecuteAfter;
    bool public guardianChangePending;

    address public queuedBridgeVault;
    uint64 public bridgeVaultExecuteAfter;
    bool public bridgeVaultChangePending;

    address public queuedDestAdapter;
    uint64 public destAdapterExecuteAfter;
    bool public destAdapterChangePending;

    uint64 public unpauseExecuteAfter;
    bool public unpausePending;

    error ChainNotAllowed(uint256 chainId);
    error ZeroAddress();
    error GuardianMustDifferFromOwner();
    error RolesNotDisjoint(address account);
    error DuplicateAttestor(address attestor);
    error BadQuorum(uint256 got);
    error NotGuardian();
    error NotAttestor(address signer);
    error DuplicateSigner(address signer);
    error WrongDestChain(uint64 destChainId);
    error WrongSourceChain(uint64 sourceChainId);
    error BadAction(uint8 action);
    error InvalidAttestation();
    error InvalidCheckpoint();
    error AttestationExpired(uint64 expiresAt);
    error CheckpointConflict(uint64 height, bytes32 stored, bytes32 got);
    error OnlyDestAdapter(address caller);
    error ReleaseTicketConsumed(bytes32 ticketId);
    error OnlyBridgeVault(address caller);
    error AlreadyBound();
    error NotBound();
    error NoPendingOp();
    error TimelockNotElapsed(uint64 executeAfter);
    error OpAlreadyPending();

    event AttestorsUpdated(address a0, address a1, address a2, address a3, address a4);
    event AttestorRotationQueued(uint64 executeAfter);
    event AttestorRotationExecuted();
    event AttestorRotationCancelled();
    event UnpauseQueued(uint64 executeAfter);
    event UnpauseExecuted();
    event UnpauseCancelled();
    event GuardianChangeQueued(address indexed nextGuardian, uint64 executeAfter);
    event GuardianChangeExecuted(address indexed newGuardian);
    event GuardianChangeCancelled();
    event BridgeVaultBound(address indexed bridgeVault);
    event BridgeVaultQueued(address indexed nextVault, uint64 executeAfter);
    event BridgeVaultUpdated(address indexed bridgeVault);
    event BridgeVaultChangeCancelled();
    event DestAdapterBound(address indexed destAdapter);
    event DestAdapterQueued(address indexed nextAdapter, uint64 executeAfter);
    event DestAdapterUpdated(address indexed destAdapter);
    event DestAdapterChangeCancelled();
    event CheckpointAccepted(uint64 indexed height, bytes32 checkpointHash);
    event TicketAttestationVerified(bytes32 indexed ticketId, uint8 indexed action, bytes32 checkpointHash);

    constructor(
        address initialOwner,
        address guardian_,
        address[5] memory initialAttestors
    ) Ownable(initialOwner) EIP712("ThyreosCheckpointVerifier", "1") {
        if (block.chainid != uint256(BASE_SEPOLIA_CHAIN_ID) && block.chainid != uint256(ARB_SEPOLIA_CHAIN_ID)) {
            revert ChainNotAllowed(block.chainid);
        }
        if (initialOwner == address(0) || guardian_ == address(0)) revert ZeroAddress();
        if (guardian_ == initialOwner) revert GuardianMustDifferFromOwner();
        guardian = guardian_;
        _setAttestors(initialAttestors);
    }

    function renounceOwnership() public pure override {
        revert("OwnershipCannotBeRenounced");
    }

    /// @dev Fails before `pendingOwner` is set when `newOwner` is the guardian or an attestor.
    function transferOwnership(
        address newOwner
    ) public override onlyOwner {
        _rejectOwnerCandidate(newOwner);
        super.transferOwnership(newOwner);
    }

    /// @dev Also covers `acceptOwnership`, which calls this with the pending owner.
    function _transferOwnership(
        address newOwner
    ) internal override {
        _rejectOwnerCandidate(newOwner);
        super._transferOwnership(newOwner);
    }

    /// @notice Immediate pause. Guardian or owner. Unpause is timelocked.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        _pause();
    }

    /// @notice One-time owner bind. Zero delay. Reverts once `bridgeVault` is set.
    function bindBridgeVault(
        address vault_
    ) external onlyOwner {
        if (bridgeVault != address(0)) revert AlreadyBound();
        _rejectBindTarget(vault_);
        bridgeVault = vault_;
        emit BridgeVaultBound(vault_);
    }

    /// @notice One-time owner bind. Zero delay. Reverts once `destAdapter` is set.
    function bindDestAdapter(
        address adapter
    ) external onlyOwner {
        if (destAdapter != address(0)) revert AlreadyBound();
        _rejectBindTarget(adapter);
        destAdapter = adapter;
        emit DestAdapterBound(adapter);
    }

    /// @inheritdoc IThyreosCheckpointVerifier
    function verifyTicketAttestation(
        TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external whenNotPaused returns (bool) {
        if (msg.sender != destAdapter) revert OnlyDestAdapter(msg.sender);
        if (consumedReleaseTickets[att.ticketId]) revert ReleaseTicketConsumed(att.ticketId);
        _verify(att, signatures, false);
        consumedReleaseTickets[att.ticketId] = true;
        return true;
    }

    /// @inheritdoc IThyreosCheckpointVerifier
    function verifyFinalizationAttestation(
        TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external whenNotPaused returns (bool) {
        if (msg.sender != bridgeVault) revert OnlyBridgeVault(msg.sender);
        _verify(att, signatures, true);
        return true;
    }

    /// @inheritdoc IThyreosCheckpointVerifier
    function hashTicketAttestation(
        TicketAttestation calldata att
    ) external view returns (bytes32) {
        return _hashTypedDataV4(_structHash(att));
    }

    function queueAttestorRotation(
        address[5] calldata nextAttestors
    ) external onlyOwner {
        if (attestorRotationPending) revert OpAlreadyPending();
        _validateAttestors(nextAttestors);
        for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
            _queuedAttestors[i] = nextAttestors[i];
        }
        attestorRotationExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        attestorRotationPending = true;
        emit AttestorRotationQueued(attestorRotationExecuteAfter);
    }

    function executeAttestorRotation() external onlyOwner {
        if (!attestorRotationPending) revert NoPendingOp();
        if (block.timestamp < attestorRotationExecuteAfter) {
            revert TimelockNotElapsed(attestorRotationExecuteAfter);
        }
        address[5] memory nextAttestors;
        for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
            nextAttestors[i] = _queuedAttestors[i];
        }
        attestorRotationPending = false;
        attestorRotationExecuteAfter = 0;
        _setAttestors(nextAttestors);
        emit AttestorRotationExecuted();
    }

    function cancelAttestorRotation() external onlyOwner {
        if (!attestorRotationPending) revert NoPendingOp();
        attestorRotationPending = false;
        attestorRotationExecuteAfter = 0;
        emit AttestorRotationCancelled();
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

    function queueBridgeVault(
        address nextVault
    ) external onlyOwner {
        if (bridgeVault == address(0)) revert NotBound();
        if (bridgeVaultChangePending) revert OpAlreadyPending();
        _rejectBindTarget(nextVault);
        queuedBridgeVault = nextVault;
        bridgeVaultExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        bridgeVaultChangePending = true;
        emit BridgeVaultQueued(nextVault, bridgeVaultExecuteAfter);
    }

    function executeBridgeVault() external onlyOwner {
        if (!bridgeVaultChangePending) revert NoPendingOp();
        if (block.timestamp < bridgeVaultExecuteAfter) revert TimelockNotElapsed(bridgeVaultExecuteAfter);
        address nextVault = queuedBridgeVault;
        _rejectBindTarget(nextVault);
        bridgeVaultChangePending = false;
        bridgeVaultExecuteAfter = 0;
        queuedBridgeVault = address(0);
        bridgeVault = nextVault;
        emit BridgeVaultUpdated(nextVault);
    }

    function cancelBridgeVault() external onlyOwner {
        if (!bridgeVaultChangePending) revert NoPendingOp();
        bridgeVaultChangePending = false;
        bridgeVaultExecuteAfter = 0;
        queuedBridgeVault = address(0);
        emit BridgeVaultChangeCancelled();
    }

    function queueDestAdapter(
        address nextAdapter
    ) external onlyOwner {
        if (destAdapter == address(0)) revert NotBound();
        if (destAdapterChangePending) revert OpAlreadyPending();
        _rejectBindTarget(nextAdapter);
        queuedDestAdapter = nextAdapter;
        destAdapterExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        destAdapterChangePending = true;
        emit DestAdapterQueued(nextAdapter, destAdapterExecuteAfter);
    }

    function executeDestAdapter() external onlyOwner {
        if (!destAdapterChangePending) revert NoPendingOp();
        if (block.timestamp < destAdapterExecuteAfter) revert TimelockNotElapsed(destAdapterExecuteAfter);
        address nextAdapter = queuedDestAdapter;
        _rejectBindTarget(nextAdapter);
        destAdapterChangePending = false;
        destAdapterExecuteAfter = 0;
        queuedDestAdapter = address(0);
        destAdapter = nextAdapter;
        emit DestAdapterUpdated(nextAdapter);
    }

    function cancelDestAdapter() external onlyOwner {
        if (!destAdapterChangePending) revert NoPendingOp();
        destAdapterChangePending = false;
        destAdapterExecuteAfter = 0;
        queuedDestAdapter = address(0);
        emit DestAdapterChangeCancelled();
    }

    function _verify(
        TicketAttestation calldata att,
        bytes[] calldata signatures,
        bool finalization
    ) internal {
        if (att.ticketId == bytes32(0) || att.token == address(0) || att.recipient == address(0) || att.amount == 0) {
            revert InvalidAttestation();
        }
        if (att.checkpointHash == bytes32(0)) revert InvalidCheckpoint();
        // Release fails closed on a missing or elapsed expiry. Finalization
        // fails closed only when expiresAt is zero, so a ticket released on
        // the destination before expiry can still be finalized on the source
        // before refundAfter.
        if (finalization) {
            if (att.expiresAt == 0) revert AttestationExpired(att.expiresAt);
        } else if (att.expiresAt == 0 || block.timestamp >= att.expiresAt) {
            revert AttestationExpired(att.expiresAt);
        }

        if (finalization) {
            if (att.action != ACTION_FINALIZE) revert BadAction(att.action);
            if (att.sourceChainId != uint64(block.chainid)) revert WrongSourceChain(att.sourceChainId);
            if (!_isAllowedChain(att.destChainId) || att.destChainId == att.sourceChainId) {
                revert WrongDestChain(att.destChainId);
            }
        } else {
            if (att.action != ACTION_RELEASE) revert BadAction(att.action);
            if (att.destChainId != uint64(block.chainid)) revert WrongDestChain(att.destChainId);
            if (!_isAllowedChain(att.sourceChainId) || att.sourceChainId == att.destChainId) {
                revert WrongSourceChain(att.sourceChainId);
            }
        }

        _verifyQuorum(_hashTypedDataV4(_structHash(att)), signatures);
        _commitCheckpoint(att.checkpointHeight, att.checkpointHash);
        emit TicketAttestationVerified(att.ticketId, att.action, att.checkpointHash);
    }

    function _verifyQuorum(
        bytes32 digest,
        bytes[] calldata signatures
    ) internal view {
        if (signatures.length != QUORUM) revert BadQuorum(signatures.length);
        address[3] memory seen;
        for (uint256 i = 0; i < QUORUM; i++) {
            address signer = ECDSA.recover(digest, signatures[i]);
            if (!isAttestor[signer]) revert NotAttestor(signer);
            for (uint256 j = 0; j < i; j++) {
                if (seen[j] == signer) revert DuplicateSigner(signer);
            }
            seen[i] = signer;
        }
    }

    /// @dev Records `checkpointHash` the first time `height` is seen.
    ///      A different hash at that height reverts. `latestCheckpointHeight`
    ///      moves only upward, so an older in-flight ticket still verifies.
    function _commitCheckpoint(
        uint64 height,
        bytes32 checkpointHash
    ) internal {
        if (checkpointRecorded[height]) {
            bytes32 stored = checkpointHashes[height];
            if (stored != checkpointHash) revert CheckpointConflict(height, stored, checkpointHash);
        } else {
            checkpointHashes[height] = checkpointHash;
            checkpointRecorded[height] = true;
            emit CheckpointAccepted(height, checkpointHash);
        }
        if (height > latestCheckpointHeight) {
            latestCheckpointHeight = height;
        }
        hasCheckpoint = true;
    }

    function _setAttestors(
        address[5] memory nextAttestors
    ) internal {
        _validateAttestors(nextAttestors);
        for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
            address current = attestors[i];
            if (current != address(0)) isAttestor[current] = false;
        }
        for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
            address next = nextAttestors[i];
            attestors[i] = next;
            isAttestor[next] = true;
        }
        emit AttestorsUpdated(nextAttestors[0], nextAttestors[1], nextAttestors[2], nextAttestors[3], nextAttestors[4]);
    }

    function _validateAttestors(
        address[5] memory nextAttestors
    ) internal view {
        address currentOwner = owner();
        address pending = pendingOwner();
        for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
            address candidate = nextAttestors[i];
            if (candidate == address(0)) revert ZeroAddress();
            if (candidate == currentOwner || candidate == pending || candidate == guardian) {
                revert RolesNotDisjoint(candidate);
            }
            if (guardianChangePending && candidate == queuedGuardian) revert RolesNotDisjoint(candidate);
            for (uint256 j = 0; j < i; j++) {
                if (nextAttestors[j] == candidate) revert DuplicateAttestor(candidate);
            }
        }
    }

    function _rejectOwnerCandidate(
        address newOwner
    ) internal view {
        if (newOwner == guardian) revert GuardianMustDifferFromOwner();
        if (isAttestor[newOwner]) revert RolesNotDisjoint(newOwner);
    }

    function _rejectGuardianCandidate(
        address nextGuardian
    ) internal view {
        if (nextGuardian == address(0)) revert ZeroAddress();
        if (nextGuardian == owner() || nextGuardian == pendingOwner()) revert GuardianMustDifferFromOwner();
        if (isAttestor[nextGuardian]) revert RolesNotDisjoint(nextGuardian);
        if (attestorRotationPending) {
            for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
                if (_queuedAttestors[i] == nextGuardian) revert RolesNotDisjoint(nextGuardian);
            }
        }
    }

    function _rejectBindTarget(
        address account
    ) internal view {
        if (account == address(0)) revert ZeroAddress();
        if (account == owner() || account == pendingOwner() || account == guardian || isAttestor[account]) {
            revert RolesNotDisjoint(account);
        }
    }

    function _structHash(
        TicketAttestation calldata att
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TICKET_ATTESTATION_TYPEHASH,
                att.ticketId,
                att.action,
                att.sourceChainId,
                att.destChainId,
                att.token,
                att.recipient,
                att.amount,
                att.checkpointHeight,
                att.checkpointHash,
                att.expiresAt
            )
        );
    }

    function _isAllowedChain(
        uint64 chainId
    ) internal pure returns (bool) {
        return chainId == BASE_SEPOLIA_CHAIN_ID || chainId == ARB_SEPOLIA_CHAIN_ID;
    }
}
