// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IThyreosCheckpointVerifier
/// @notice Phase 1 hardware-attestor quorum for Thyreos ticket attestations.
///         ML-DSA-87 verification stays off-chain (and on Thyreos L1). This
///         interface is the EVM 3-of-5 ECDSA checkpoint, not an on-chain ZK
///         verifier. Phase 2 ZK verification of ML-DSA-87 is out of scope.
interface IThyreosCheckpointVerifier {
    /// @dev EIP-712 struct signed by hardware attestors.
    ///      `action` 1 = release on the destination spoke.
    ///      `action` 2 = finalize the source lock (cannot be refunded).
    ///      `expiresAt` is a unix timestamp. Release fails closed when it is
    ///      zero or when `block.timestamp >= expiresAt`. Finalization fails
    ///      closed only when it is zero. On the source vault the same field
    ///      must also satisfy `expiresAt <= lock.refundAfter - SAFETY_MARGIN`,
    ///      so finalization can succeed after `expiresAt` while the lock is
    ///      open and before `refundAfter`.
    struct TicketAttestation {
        bytes32 ticketId;
        uint8 action;
        uint64 sourceChainId;
        uint64 destChainId;
        address token;
        address recipient;
        uint256 amount;
        uint64 checkpointHeight;
        bytes32 checkpointHash;
        uint64 expiresAt;
    }

    function ACTION_RELEASE() external view returns (uint8);
    function ACTION_FINALIZE() external view returns (uint8);
    function QUORUM() external view returns (uint256);

    /// @notice Destination-spoke check: `destChainId` must equal `block.chainid`.
    ///         Reverts unless 3 distinct attestors signed. The implementation
    ///         accepts this call only from the bound destination adapter.
    function verifyTicketAttestation(
        TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external returns (bool);

    /// @notice Source-spoke check: `sourceChainId` must equal `block.chainid`.
    ///         Used to finalize a lock so `reclaimExpiredLock` cannot refund it.
    ///         The implementation accepts this call only from the bound bridge vault.
    function verifyFinalizationAttestation(
        TicketAttestation calldata att,
        bytes[] calldata signatures
    ) external returns (bool);

    function hashTicketAttestation(
        TicketAttestation calldata att
    ) external view returns (bytes32);
}
