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
///      rotation, and unpause each wait `TIMELOCK_DELAY` (48 hours).
contract ThyreosCheckpointVerifier is IThyreosCheckpointVerifier, EIP712, Pausable, Ownable2Step {
    uint256 public constant QUORUM = 3;
    uint256 public constant ATTESTOR_COUNT = 5;
    uint256 public constant TIMELOCK_DELAY = 48 hours;
    uint64 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    uint64 public constant ARB_SEPOLIA_CHAIN_ID = 421_614;

    uint8 public constant ACTION_RELEASE = 1;
    uint8 public constant ACTION_FINALIZE = 2;

    bytes32 public constant TICKET_ATTESTATION_TYPEHASH = keccak256(
        "TicketAttestation(bytes32 ticketId,uint8 action,uint64 sourceChainId,uint64 destChainId,address token,address recipient,uint256 amount,uint64 checkpointHeight,bytes32 checkpointHash)"
    );

    address public guardian;

    address[5] public attestors;
    mapping(address attestor => bool) public isAttestor;

    uint64 public latestCheckpointHeight;
    bool public hasCheckpoint;
    mapping(uint64 height => bytes32 hash) public checkpointHashes;
    mapping(uint64 height => bool) public checkpointRecorded;

    address[5] internal _queuedAttestors;
    uint64 public attestorRotationExecuteAfter;
    bool public attestorRotationPending;

    address public queuedGuardian;
    uint64 public guardianExecuteAfter;
    bool public guardianChangePending;

    uint64 public unpauseExecuteAfter;
    bool public unpausePending;

    error ChainNotAllowed(uint256 chainId);
    error ZeroAddress();
    error GuardianMustDifferFromOwner();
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
    error CheckpointRegressed(uint64 height, uint64 latest);
    error CheckpointConflict(uint64 height, bytes32 stored, bytes32 got);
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

    /// @notice Immediate pause. Guardian or owner. Unpause is timelocked.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        _pause();
    }

    /// @inheritdoc IThyreosCheckpointVerifier
    function verifyTicketAttestation(
        TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external whenNotPaused returns (bool) {
        _verify(att, signatures, false);
        return true;
    }

    /// @inheritdoc IThyreosCheckpointVerifier
    function verifyFinalizationAttestation(
        TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external whenNotPaused returns (bool) {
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
        if (nextGuardian == address(0)) revert ZeroAddress();
        if (nextGuardian == owner()) revert GuardianMustDifferFromOwner();
        queuedGuardian = nextGuardian;
        guardianExecuteAfter = uint64(block.timestamp + TIMELOCK_DELAY);
        guardianChangePending = true;
        emit GuardianChangeQueued(nextGuardian, guardianExecuteAfter);
    }

    function executeGuardian() external onlyOwner {
        if (!guardianChangePending) revert NoPendingOp();
        if (block.timestamp < guardianExecuteAfter) revert TimelockNotElapsed(guardianExecuteAfter);
        address nextGuardian = queuedGuardian;
        if (nextGuardian == address(0)) revert ZeroAddress();
        if (nextGuardian == owner()) revert GuardianMustDifferFromOwner();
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

    function _verify(
        TicketAttestation calldata att,
        bytes[] calldata signatures,
        bool finalization
    ) internal {
        if (att.ticketId == bytes32(0) || att.token == address(0) || att.recipient == address(0) || att.amount == 0) {
            revert InvalidAttestation();
        }
        if (att.checkpointHash == bytes32(0)) revert InvalidCheckpoint();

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

    function _commitCheckpoint(
        uint64 height,
        bytes32 checkpointHash
    ) internal {
        if (hasCheckpoint && height < latestCheckpointHeight) {
            revert CheckpointRegressed(height, latestCheckpointHeight);
        }
        if (checkpointRecorded[height]) {
            bytes32 stored = checkpointHashes[height];
            if (stored != checkpointHash) revert CheckpointConflict(height, stored, checkpointHash);
        } else {
            checkpointHashes[height] = checkpointHash;
            checkpointRecorded[height] = true;
            emit CheckpointAccepted(height, checkpointHash);
        }
        if (!hasCheckpoint || height > latestCheckpointHeight) {
            latestCheckpointHeight = height;
            hasCheckpoint = true;
        }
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
    ) internal pure {
        for (uint256 i = 0; i < ATTESTOR_COUNT; i++) {
            address candidate = nextAttestors[i];
            if (candidate == address(0)) revert ZeroAddress();
            for (uint256 j = 0; j < i; j++) {
                if (nextAttestors[j] == candidate) revert DuplicateAttestor(candidate);
            }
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
                att.checkpointHash
            )
        );
    }

    function _isAllowedChain(
        uint64 chainId
    ) internal pure returns (bool) {
        return chainId == BASE_SEPOLIA_CHAIN_ID || chainId == ARB_SEPOLIA_CHAIN_ID;
    }
}
