# Stranded rescue-only Ticket Hub (Phase 1)

Testnet design for Arbitrum Sepolia (`421614`) and Base Sepolia (`84532`). No mainnet. No Thyreos L1 token custody. This PR does not broadcast, deploy, or spend.

## Architecture

Stranded rescues ERC-20s that are stuck on an EVM spoke. Phase 1 moves that rescue across two spokes with a lock on the source and a release on the destination.

Thyreos L1 is the quantum-safe receipt and attestation ledger. It does not wrap tokens, does not hold ERC-20 inventory, and does not custody user funds. The ML-DSA-87 envelope is specified in `docs/THYREOS_ATTEST_V1_SPEC.md`. Phase 1 EVM contracts do not verify ML-DSA-87. An on-chain ZK proof of ML-DSA-87 is Phase 2 and is out of scope.

`src/GasRescueSwap.sol` is unchanged. Spencer's order: leave it alone because it holds zero funds between transactions. The hub does not call it. `git diff` against the base commit for that file is empty.

```
user ERC-20
    |
    | lockRescuedTokens (source spoke vault)
    v
StrandedBridgeVault  ---- ticketId ---->  hardware attestors (3 of 5 ECDSA)
    |                                              |
    | refund if still open after refundAfter      | EIP-712 TicketAttestation
    v                                              v
user                                       StrandedDestRescueAdapter
                                           pays recipient (amount - fee)
                                           pays relayer (fee)
                                           from adapter liquidity
Thyreos L1 records the ML-DSA-87 receipt. It does not hold the ERC-20.
```

Contracts:

| Contract | Role |
| --- | --- |
| `ThyreosCheckpointVerifier` | 5 hardware attestor addresses, quorum 3, monotonic checkpoint, EIP-712 ECDSA. |
| `StrandedBridgeVault` | Source lock, per-token caps, timeout refund, verifier-backed finalization. |
| `StrandedDestRescueAdapter` | Destination release, replay set, relayer fee, liquidity. |

Both Sepolia chains deploy all three. A Base vault's `destChainId` is Arbitrum Sepolia, and the Arbitrum adapter releases that ticket. The opposite direction is the same contracts with the chain ids swapped. A spoke never locks to itself. Mainnet chain id `1` is rejected in the constructor and in dest checks.

## Phase 1 trust

Thyreos side: quantum-safe ML-DSA-87 (off-chain / L1), pure, no SHA-256 prehash, context string per kind so a rescue ticket signature cannot replay as an agent stamp.

EVM release leg: 3-of-5 hardware attestor ECDSA over:

```
TicketAttestation(
  bytes32 ticketId,
  uint8 action,
  uint64 sourceChainId,
  uint64 destChainId,
  address token,
  address recipient,
  uint256 amount,
  uint64 checkpointHeight,
  bytes32 checkpointHash
)
```

`action = 1` is destination release (`destChainId` must equal `block.chainid`). `action = 2` is source finalization (`sourceChainId` must equal `block.chainid`). OpenZeppelin `ECDSA.recover` rejects a short signature and a high-s malleable signature.

The EIP-712 domain includes the verifier address and `block.chainid`, so a signature for the Base verifier does not verify on the Arbitrum verifier.

Checkpoints are monotonic. A height below `latestCheckpointHeight` reverts. A different hash at a height that was already recorded reverts. The same hash at the same height is idempotent. Attestors must not sign a later height until in-flight tickets at the current height are submitted, or those tickets will fail the regression check.

## Fee

`MAX_FEE_BPS = 500` (5 percent). `feeBps` is configurable only downward or equal to that cap, and only through the 48-hour timelock (the constructor may set the initial value).

`fee = amount * feeBps / 10_000`, computed with `Math.mulDiv`.

The fee is charged **once**, on destination release:

- Recipient receives `amount - fee`.
- Relayer (`msg.sender` of `releaseWithAttestation`) receives `fee` when `fee > 0`.

The source vault records the same formula in `TicketLocked` for observers and does **not** skim it from the lock. `reclaimExpiredLock` returns the full locked amount (the balance delta actually received). That avoids a double fee and keeps the timeout refund whole.

## Caps

Caps are spoke-isolated and per token. A token is allowlisted only when both `perTxCap` and `dailyCap` are non-zero and `perTxCap <= dailyCap`. Zero/zero delists. Initial caps may be set in the constructor. Later changes wait 48 hours.

The daily cap is a rolling 24-hour window: a charge counts while its timestamp is `>= block.timestamp - 24 hours`. At the exact 24-hour mark it still counts. One second later it drops. A refunded source lock removes its charge if it is still inside the window, so a refund does not keep burning the cap.

## Ticket id and replay

Source:

```
ticketId = keccak256(abi.encode(
  block.chainid,
  address(vault),
  msg.sender,
  token,
  lockedAmount,
  destChainId,
  destRecipient,
  nonce,
  refundAfter
))
```

`lockedAmount` is the vault's token balance delta, not the requested amount, so a fee-on-transfer token cannot desync the ticket from the tokens held. `nonce` is monotonic per user. A received amount of `0` or greater than the requested amount reverts.

`refundAfter` must sit in `[block.timestamp + 1 hours, block.timestamp + 14 days]`.

Destination replay: `consumedTickets[ticketId] = true` is written before either `safeTransfer`. A second `releaseWithAttestation` for that id reverts.

Finalization: `markTicketFinalized(att, signatures)` checks the lock is open and that the attestation binds the lock's token, amount, recipient, and dest chain, then calls `verifyFinalizationAttestation`. Status becomes finalized. A finalized ticket cannot be refunded. The `(ticketId, checkpointHash)` pair alone is not enough to authorize finalization, because it does not carry the signed fields.

## Timeout refund

`reclaimExpiredLock(ticketId)`:

- Reverts while paused.
- Reverts unless the caller is `lock.user`.
- Reverts unless `block.timestamp >= lock.refundAfter`.
- Reverts unless the lock is still open (not finalized, not already refunded).
- Sets status to refunded, releases the rolling-cap charge, then transfers the locked tokens to `lock.user`.

There is no third-party refund. The user calls it.

## Pause and timelock

| Action | Who | Delay |
| --- | --- | --- |
| `pause()` | Guardian, and also the owner | 0 |
| `queueUnpause` / `executeUnpause` / `cancelUnpause` | Owner | 48 hours |
| Attestor rotation (verifier) | Owner | 48 hours |
| Guardian rotation | Owner | 48 hours |
| `feeBps`, token caps, verifier pointer | Owner | 48 hours |
| Adapter `queueWithdraw` / `executeWithdraw` | Owner | 48 hours, and `executeWithdraw` is allowed while paused |

Guardian and owner are different non-zero addresses. `renounceOwnership` reverts. Guardian cannot unpause, cannot move caps, and cannot withdraw liquidity. Pause is the safe direction, so it is immediate. Unpause and every parameter that loosens policy wait `TIMELOCK_DELAY = 48 hours`. A queued op can be cancelled. A second queue of the same op reverts until the first is executed or cancelled.

`executeWithdraw` stays available while the adapter is paused so a pause is not a trap for liquidity that was already queued, or that the owner queues after the pause and waits out the 48 hours.

## Threat model

| Threat | What goes wrong | What holds |
| --- | --- | --- |
| Relayer is dishonest | Tries to redirect the payout or replay a release | Recipient and amount are inside the quorum signature. Replay hits `consumedTickets`. Relayer only earns `fee`. |
| One or two attestors compromised | Try to reach quorum alone | Quorum is 3 distinct keys from the set of 5. Duplicates revert. |
| Three attestors compromised | Can sign a bad release within caps | Per-tx cap, rolling daily cap, fee cap, and immediate guardian pause. Rotation of the set waits 48 hours, which is also the window to cancel. |
| Signature replay on the other spoke | Same bytes submitted on Base and Arb | EIP-712 domain binds chain id and verifier address. ML-DSA context strings bind the product kind. |
| Checkpoint rollback | Old ticket admitted after a later checkpoint | Height below `latestCheckpointHeight` reverts. Hash conflict at the same height reverts. |
| Malleable or short ECDSA | Second valid `(r, s, v)` for one signer | OpenZeppelin ECDSA rejects high `s` and length other than 65. |
| User locks and dest never releases | Funds stuck | `reclaimExpiredLock` after `refundAfter`, once the vault is unpaused. |
| Pause during an incident | User cannot exit until unpause | Fail closed. Unpause itself waits 48 hours. Documented in the deployment runbook. |
| Owner key | Instant parameter change or instant unpause | Those paths are timelocked. Owner can still pause immediately. |
| Guardian key | Drains or unpauses | Guardian can only pause. |
| Fee-on-transfer or rebasing token | Ticket amount disagrees with balance | Lock records the balance delta and reverts if the delta is 0 or above the requested amount. |
| Reentrancy on `transfer` / `transferFrom` | Double release or double refund | `nonReentrant`, plus status / `consumedTickets` written before the outbound transfer. |
| Mainnet deploy or self-bridge | Real funds, or a no-op bridge | Constructor rejects chain id other than `84532` and `421614`. Dest must be the other one of those two. |
| Admin drains adapter liquidity | Instant withdrawal | 48-hour queued withdrawal. Cancel during the delay. |
| GasRescueSwap regression | Edit a contract that must stay empty between txs | File is not modified by this work. |

## Invariants

| Invariant | Where it is enforced |
| --- | --- |
| Fee never exceeds 5% | `MAX_FEE_BPS = 500` on construct and on every fee write, both spokes |
| Only Base Sepolia and Arb Sepolia | Constructor `ChainNotAllowed`, dest allowlist |
| No lock to the deploying chain | `DestIsSelf` |
| No lock to mainnet | Dest `1` is not in the allowlist |
| Exactly 5 unique non-zero attestors | Constructor and rotation validator |
| Release and finalization need 3 distinct attestors | `QUORUM = 3`, duplicate and non-attestor reverts |
| Checkpoint does not move backwards | `CheckpointRegressed`, `CheckpointConflict` |
| Destination ticket pays at most once | `consumedTickets` set before transfers |
| Source lock refunds at most once, and only the user, and only after `refundAfter` | `LockStatus` plus `NotLockUser` plus `LockNotExpired` |
| Finalized lock does not refund | Status is `Finalized` before any later reclaim |
| Locked amount equals tokens received | Balance delta, revert on 0 or on extra |
| Pause blocks lock, release, refund, and verify | `whenNotPaused` |
| Guardian pause does not wait | `pause()` has no timelock |
| Unpause, fee, caps, attestors, guardian, verifier, liquidity withdraw wait 48 hours | `TimelockNotElapsed` |
| Thyreos L1 holds no ERC-20 from this hub | No L1 custody function exists in these contracts |
| `GasRescueSwap` bytecode in this PR is untouched | File not edited |

## Out of scope

- Mainnet, and any chain other than `84532` and `421614`.
- On-chain ML-DSA-87 or ZK verification (Phase 2).
- Wrapping, minting a hub token, or moving inventory onto Thyreos L1.
- Editing `src/GasRescueSwap.sol`.
- A broadcast deployment. See `docs/THYREOS_TESTNET_DEPLOYMENT_PLAN.md`.
