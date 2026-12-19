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
| `ThyreosCheckpointVerifier` | 5 hardware attestor addresses, quorum 3, append-only checkpoint hashes, EIP-712 ECDSA. |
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
  bytes32 checkpointHash,
  uint64 expiresAt
)
```

`action = 1` is destination release (`destChainId` must equal `block.chainid`). `action = 2` is source finalization (`sourceChainId` must equal `block.chainid`). OpenZeppelin `ECDSA.recover` rejects a short signature and a high-s malleable signature.

The EIP-712 domain includes the verifier address and `block.chainid`, so a signature for the Base verifier does not verify on the Arbitrum verifier.

`expiresAt` is a unix timestamp and is the last field of the type string. Release fails closed when `expiresAt` is `0` or when `block.timestamp >= expiresAt`. Finalization fails closed only when `expiresAt` is `0`, and requires `expiresAt <= lock.refundAfter - SAFETY_MARGIN`. The source vault also requires `block.timestamp < lock.refundAfter`, so finalization succeeds throughout `[expiresAt, refundAfter)` while the lock is open. From `refundAfter` onward an open lock can be reclaimed, and finalization reverts. The verifier checks the action-specific expiry rule before quorum and before it records a checkpoint. The destination adapter checks the release rule again before release. The source vault checks the finalization rule again, and also requires:

```
expiresAt <= lock.refundAfter - SAFETY_MARGIN
```

`SAFETY_MARGIN` is 1 hour. Attestors must put that same bound on the release attestation and on the finalization attestation. A release after expiry reverts. If the destination never paid, the user can still `reclaimExpiredLock` once `refundAfter` has passed. If the destination already released before expiry, the source can still finalize throughout `[expiresAt, refundAfter)` while the lock is open, so the user cannot reclaim a ticket that was already paid out during that window. Finalization requires `block.timestamp < lock.refundAfter`.

Checkpoints are append-only per height. A different hash at a height that was already recorded reverts (`CheckpointConflict`). The same hash at the same height is idempotent. A height below `latestCheckpointHeight` is accepted and does not decrease `latestCheckpointHeight`. `latestCheckpointHeight` advances only when the new height is strictly greater. An older in-flight ticket therefore still verifies after a later height has been stored. Replay protection is `consumedTickets` on the adapter and `LockStatus` on the vault, not a regression revert.

`verifyTicketAttestation` accepts calls only from the bound `destAdapter`. `verifyFinalizationAttestation` accepts calls only from the bound `bridgeVault`. Until those addresses are set, both entrypoints revert. The verifier is deployed first, so the owner binds each address once with no delay (`bindBridgeVault`, `bindDestAdapter`). A later rotation is `queueBridgeVault` / `queueDestAdapter`, then `execute*` after 48 hours, or `cancel*`. A bind target cannot be the zero address, the owner, the pending owner, the guardian, or an attestor.

## Fee

`MAX_FEE_BPS = 500` (5 percent). `feeBps` is configurable only downward or equal to that cap, and only through the 48-hour timelock (the constructor may set the initial value).

`fee = amount * feeBps / 10_000`, computed with `Math.mulDiv`.

The fee is charged **once**, on destination release:

- Recipient receives `amount - fee`.
- Relayer (`msg.sender` of `releaseWithAttestation`) receives `fee` when `fee > 0`.

The source vault records the same formula in `TicketLocked` for observers and does **not** skim it from the lock. `reclaimExpiredLock` returns the full locked amount (the balance delta actually received). That avoids a double fee and keeps the timeout refund whole.

## Caps

Caps are spoke-isolated and per token. A token is allowlisted only when both `perTxCap` and `dailyCap` are non-zero and `perTxCap <= dailyCap`. Zero/zero delists. `(perTxCap == 0) != (dailyCap == 0)` and `perTxCap > dailyCap` revert `BadCapConfig` inside `queueSetTokenCaps` on both the vault and the adapter, before a timelock is queued. Initial caps may be set in the constructor. Later changes wait 48 hours.

The daily cap is a fixed 24-slot hourly ring. `currentHour = block.timestamp / 1 hours` and the slot is `currentHour % 24`. Each slot stores `(hourIndex, amount)`. Used is the sum of slots whose `hourIndex <= currentHour` and `currentHour - hourIndex < 24`. A write that lands on a stale slot resets that slot to `(currentHour, 0)` before adding. There is no charge list and no prune. A charge can drop as much as 3599 seconds before 24 wall-clock hours, because the window is hour indexes, not exact timestamps. At hour index + 24 the bucket is gone. A refunded source lock subtracts its amount from the lock's hour slot when that hour is still inside the window and the slot still holds that hour, so a refund does not keep burning the cap. `consume` is the only cap check on the write path. `requireRoom` is not called before it.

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

`refundAfter` must sit in `[block.timestamp + 2 hours, block.timestamp + 14 days]`. `MIN_LOCK_DURATION` is 2 hours, which is longer than `SAFETY_MARGIN` (1 hour), so every new lock has room for a live attestation that still expires before the refund.

Destination replay: `consumedTickets[ticketId] = true` is written before either `safeTransfer`. A second `releaseWithAttestation` for that id reverts.

Finalization: `markTicketFinalized(att, signatures)` checks the lock is open, requires `block.timestamp < lock.refundAfter`, and checks that the attestation binds the lock's token, amount, recipient, and dest chain. It rejects `expiresAt == 0` and `expiresAt > refundAfter - SAFETY_MARGIN`, then calls `verifyFinalizationAttestation`. Finalization succeeds throughout `[expiresAt, refundAfter)` while the lock is open. At `refundAfter` and after, it reverts `LockRefundWindowReached` and the lock stays open for `reclaimExpiredLock`. Status becomes finalized and `finalizedBalance[token]` increases by the lock amount. Open locks are not included in that balance. A finalized ticket cannot be refunded. The `(ticketId, checkpointHash)` pair alone is not enough to authorize finalization, because it does not carry the signed fields.

Finalized inventory can leave the vault only through `queueWithdrawFinalized(token, to, amount)`, then `executeWithdrawFinalized(opId)` after 48 hours, or `cancelWithdrawFinalized(opId)`. Queue and cancel are owner-only. Execute is owner-only and `nonReentrant`. `to` must be non-zero, `amount` must be non-zero, and `amount` must be `<= finalizedBalance[token]` both at queue and at execute. Execute decrements `finalizedBalance` before the transfer, and it reverts if the token balance is below `finalizedBalance` (`FinalizedInsolvent`). After a withdrawal the vault's token balance is still at least the sum of open locks for that token, because only the finalized balance is spent. Pause does not block this path, so a pause cannot trap finalized inventory that the owner has already queued.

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
| First `bindBridgeVault` / `bindDestAdapter` | Owner | 0, and only while that address is still unset |
| Later `queueBridgeVault` / `queueDestAdapter` | Owner | 48 hours |
| Adapter `queueWithdraw` / `executeWithdraw` | Owner | 48 hours, and `executeWithdraw` is allowed while paused |
| Vault `queueWithdrawFinalized` / `executeWithdrawFinalized` | Owner | 48 hours, bounded by `finalizedBalance[token]`, allowed while paused |

Guardian, owner, and pending owner are disjoint non-zero addresses. On the verifier, attestors are also disjoint from owner, pending owner, and guardian, including a guardian or attestor set that is already queued. `transferOwnership` reverts before a pending owner is stored when the new owner is the guardian (and, on the verifier, when the new owner is an attestor). `acceptOwnership` hits the same check inside `_transferOwnership`. `renounceOwnership` reverts. Guardian cannot unpause, cannot move caps, and cannot withdraw liquidity. Pause is the safe direction, so it is immediate. Unpause and every parameter that loosens policy wait `TIMELOCK_DELAY = 48 hours`. A queued op can be cancelled. A second queue of the same op reverts until the first is executed or cancelled.

`executeWithdraw` stays available while the adapter is paused so a pause is not a trap for liquidity that was already queued, or that the owner queues after the pause and waits out the 48 hours.

## Threat model

| Threat | What goes wrong | What holds |
| --- | --- | --- |
| Relayer is dishonest | Tries to redirect the payout or replay a release | Recipient and amount are inside the quorum signature. Replay hits `consumedTickets`. Relayer only earns `fee`. |
| One or two attestors compromised | Try to reach quorum alone | Quorum is 3 distinct keys from the set of 5. Duplicates revert. |
| Three attestors compromised | Can sign a bad release within caps | Per-tx cap, rolling daily cap, fee cap, and immediate guardian pause. Rotation of the set waits 48 hours, which is also the window to cancel. |
| Signature replay on the other spoke | Same bytes submitted on Base and Arb | EIP-712 domain binds chain id and verifier address. ML-DSA context strings bind the product kind. |
| Checkpoint rollback | A later hash is overwritten, or an in-flight ticket is bricked | A conflicting hash at a stored height reverts. An older height is accepted and does not lower `latestCheckpointHeight`. Replay is `consumedTickets` and lock status. Verify entrypoints are not permissionless. |
| Malleable or short ECDSA | Second valid `(r, s, v)` for one signer | OpenZeppelin ECDSA rejects high `s` and length other than 65. |
| User locks and dest never releases, or the attestation expires first | Funds stuck | `reclaimExpiredLock` after `refundAfter`, once the vault is unpaused. Expiry is at least `SAFETY_MARGIN` before `refundAfter`, so a release and a reclaim cannot both succeed. |
| Pause during an incident | User cannot exit until unpause | Fail closed. Unpause itself waits 48 hours. Documented in the deployment runbook. |
| Owner key | Instant parameter change or instant unpause | Those paths are timelocked. Owner can still pause immediately. |
| Guardian key | Drains or unpauses | Guardian can only pause. |
| Fee-on-transfer or rebasing token | Ticket amount disagrees with balance | Lock records the balance delta and reverts if the delta is 0 or above the requested amount. |
| Reentrancy on `transfer` / `transferFrom` | Double release or double refund | `nonReentrant`, plus status / `consumedTickets` written before the outbound transfer. |
| Mainnet deploy or self-bridge | Real funds, or a no-op bridge | Constructor rejects chain id other than `84532` and `421614`. Dest must be the other one of those two. |
| Admin drains adapter liquidity | Instant withdrawal | 48-hour queued withdrawal. Cancel during the delay. |
| Admin drains open source locks | Withdrawal of funds that are still refundable | `finalizedBalance` increases only in `markTicketFinalized`. Withdrawals cannot exceed it, and cannot run when the token balance is below it. |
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
| `latestCheckpointHeight` never decreases, and a stored height keeps its hash | Older heights are stored. `CheckpointConflict` on a different hash. No regression revert. |
| Destination ticket pays at most once | `consumedTickets` set before transfers |
| Source lock refunds at most once, and only the user, and only after `refundAfter` | `LockStatus` plus `NotLockUser` plus `LockNotExpired` |
| Finalized lock does not refund | Status is `Finalized` before any later reclaim |
| Locked amount equals tokens received | Balance delta, revert on 0 or on extra |
| Pause blocks lock, release, refund, and verify | `whenNotPaused` |
| Guardian pause does not wait | `pause()` has no timelock |
| Release requires `expiresAt != 0` and `block.timestamp < expiresAt`. Finalization requires `expiresAt != 0` and `block.timestamp < lock.refundAfter`, and succeeds throughout `[expiresAt, refundAfter)` while the lock is open | Verifier and adapter enforce the release rule. Verifier and vault enforce the finalization expiry rule. Vault also enforces `expiresAt <= refundAfter - SAFETY_MARGIN` and `block.timestamp < lock.refundAfter` |
| Open locks stay solvent after a finalized withdrawal | `finalizedBalance` is the only spendable source inventory. Token balance must cover it at execute |
| Owner, pending owner, guardian, and (on the verifier) attestors stay disjoint | `transferOwnership`, `_transferOwnership`, guardian queue and execute, attestor queue and execute |
| Verify entrypoints are not permissionless | `OnlyDestAdapter`, `OnlyBridgeVault`. First bind is once. Later rotation waits 48 hours |
| Cap config is rejected at queue time | `BadCapConfig` in `queueSetTokenCaps` on the vault and the adapter |
| Unpause, fee, caps, attestors, guardian, verifier, spoke rebinding, liquidity withdraw, finalized withdraw wait 48 hours | `TimelockNotElapsed`. The first vault and adapter bind has no delay |
| Thyreos L1 holds no ERC-20 from this hub | No L1 custody function exists in these contracts |
| `GasRescueSwap` bytecode in this PR is untouched | File not edited |

## Out of scope

- Mainnet, and any chain other than `84532` and `421614`.
- On-chain ML-DSA-87 or ZK verification (Phase 2).
- Wrapping, minting a hub token, or moving inventory onto Thyreos L1.
- Editing `src/GasRescueSwap.sol`.
- A broadcast deployment. See `docs/THYREOS_TESTNET_DEPLOYMENT_PLAN.md`.

## Audit bounce fixes

1. `TicketAttestation.expiresAt` is part of the EIP-712 type. Release fails closed when `expiresAt == 0` or `block.timestamp >= expiresAt`. Finalization fails closed only when `expiresAt == 0`, and requires `expiresAt <= refundAfter - SAFETY_MARGIN` (1 hour) and `block.timestamp < lock.refundAfter`, so finalization succeeds throughout `[expiresAt, refundAfter)` while the lock is open. From `refundAfter` onward the user can reclaim an open lock, and finalization is impossible. `MIN_LOCK_DURATION` is 2 hours. An expired ticket that was never released can be reclaimed, and release stays impossible after that.
2. The daily cap is a 24-slot hourly ring (`Bucket { uint64 hourIndex; uint192 amount }`). Used is O(24). Stale slots reset on write. `requireRoom` is not called before `consume`.
3. An older checkpoint height no longer reverts and does not lower `latestCheckpointHeight`. A conflicting hash at the same height still reverts. `verifyTicketAttestation` is only the bound adapter. `verifyFinalizationAttestation` is only the bound vault. The first bind is owner-only with no delay. A later rotation waits 48 hours and can be cancelled.
4. `finalizedBalance[token]` increases only when a lock is finalized. Withdrawal of that balance is a 48-hour owner queue, bounded by `finalizedBalance` at queue and at execute. Open locks stay refundable.
5. `transferOwnership` and `acceptOwnership` revert when the new owner is the guardian, and on the verifier when the new owner is an attestor. Guardian and attestor rotation reject owner and pending owner at queue and at execute.
6. `queueSetTokenCaps` rejects a half-zero config and `perTxCap > dailyCap` on both spokes before the timelock starts. Zero/zero still delists.
