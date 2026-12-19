# Thyreos Ticket Hub testnet deployment plan

Test-only plan for Arbitrum Sepolia (`421614`) and Base Sepolia (`84532`).

This PR does **not** run `forge script --broadcast`, does **not** broadcast a transaction, does **not** spend, and does **not** target mainnet. Commands below are the runbook for a later testnet deploy. Do not add `--broadcast`. Do not point them at chain id `1`.

`src/GasRescueSwap.sol` is not part of this deploy and was not modified.

## What gets deployed, per spoke

Deploy the same three contracts on **each** spoke, in this order. The verifier address is a constructor argument of the vault and the adapter, so it has to exist first.

1. `ThyreosCheckpointVerifier`
2. `StrandedBridgeVault`
3. `StrandedDestRescueAdapter`

Use a Base Sepolia RPC only when `cast chain-id` prints `84532`. Use an Arbitrum Sepolia RPC only when it prints `421614`. If it prints anything else, stop.

Suggested initial parameters (testnet, not mainnet):

| Parameter | Value |
| --- | --- |
| `initialOwner` | A multisig or hardware owner. Not an agent hot key. Same owner is fine on both spokes. |
| `guardian` | A different non-zero address from `initialOwner`. |
| Attestors | Exactly 5 unique non-zero hardware ECDSA addresses, the same set on both spokes unless a rotation is queued later. |
| `feeBps` | An integer from `0` to `500` inclusive. `500` is the hard cap (5%). |
| Token caps | One row per rescue token: `perTxCap > 0`, `dailyCap > 0`, `perTxCap <= dailyCap`. |
| Verifier | The verifier deployed in step 1 **on that same spoke**. |

Lock window baked into the vault: `refundAfter` must be at least 2 hours and at most 14 days from `block.timestamp`. A ticket attestation must expire at least 1 hour (`SAFETY_MARGIN`) before `refundAfter`. Timelock on admin changes: 48 hours. The first bind of `bridgeVault` and `destAdapter` on the verifier has no delay. Guardian `pause()`: 0 delay.

## 1. ThyreosCheckpointVerifier

Constructor:

```
constructor(
  address initialOwner,
  address guardian,
  address[5] initialAttestors
)
```

Example (placeholders, not live keys):

```bash
# Do not add --broadcast. This PR did not run this.
forge create src/hub/ThyreosCheckpointVerifier.sol:ThyreosCheckpointVerifier \
  --rpc-url "$RPC" \
  --private-key "$DEPLOYER_KEY" \
  --constructor-args "$OWNER" "$GUARDIAN" \
    "[$ATTESTOR_0,$ATTESTOR_1,$ATTESTOR_2,$ATTESTOR_3,$ATTESTOR_4]"
```

The constructor reverts if `block.chainid` is not `84532` or `421614`, if owner or guardian is zero, if guardian equals owner, or if the five attestors are not unique and non-zero.

Post-deploy reads:

```bash
cast chain-id --rpc-url "$RPC"
cast call "$VERIFIER" "owner()(address)" --rpc-url "$RPC"
cast call "$VERIFIER" "guardian()(address)" --rpc-url "$RPC"
cast call "$VERIFIER" "QUORUM()(uint256)" --rpc-url "$RPC"
cast call "$VERIFIER" "attestors(uint256)(address)" 0 --rpc-url "$RPC"
cast call "$VERIFIER" "attestors(uint256)(address)" 1 --rpc-url "$RPC"
cast call "$VERIFIER" "attestors(uint256)(address)" 2 --rpc-url "$RPC"
cast call "$VERIFIER" "attestors(uint256)(address)" 3 --rpc-url "$RPC"
cast call "$VERIFIER" "attestors(uint256)(address)" 4 --rpc-url "$RPC"
cast call "$VERIFIER" "paused()(bool)" --rpc-url "$RPC"
```

Expect quorum `3`, the five hardware addresses, `paused = false`, and the chain id you selected.

## 2. StrandedBridgeVault

Constructor:

```
constructor(
  address initialOwner,
  address guardian,
  address verifier,
  uint16 feeBps,
  address[] tokens,
  uint256[] perTxCaps,
  uint256[] dailyCaps
)
```

`verifier` is the step 1 address on this spoke. Array lengths must match.

```bash
# Do not add --broadcast. This PR did not run this.
forge create src/hub/StrandedBridgeVault.sol:StrandedBridgeVault \
  --rpc-url "$RPC" \
  --private-key "$DEPLOYER_KEY" \
  --constructor-args "$OWNER" "$GUARDIAN" "$VERIFIER" 500 \
    "[$TOKEN]" "[$PER_TX_CAP]" "[$DAILY_CAP]"
```

Post-deploy reads:

```bash
cast call "$VAULT" "owner()(address)" --rpc-url "$RPC"
cast call "$VAULT" "guardian()(address)" --rpc-url "$RPC"
cast call "$VAULT" "verifier()(address)" --rpc-url "$RPC"
cast call "$VAULT" "feeBps()(uint16)" --rpc-url "$RPC"
cast call "$VAULT" "MAX_FEE_BPS()(uint16)" --rpc-url "$RPC"
cast call "$VAULT" "tokenCaps(address)(uint256,uint256)" "$TOKEN" --rpc-url "$RPC"
```

Expect `feeBps <= 500`, `MAX_FEE_BPS = 500`, and `verifier` equal to the step 1 address.

## 3. StrandedDestRescueAdapter

Same constructor shape as the vault. Fund liquidity after deploy. Funding is a normal ERC-20 `approve` plus `fundLiquidity`. It is not a user deposit product.

```bash
# Do not add --broadcast. This PR did not run this.
forge create src/hub/StrandedDestRescueAdapter.sol:StrandedDestRescueAdapter \
  --rpc-url "$RPC" \
  --private-key "$DEPLOYER_KEY" \
  --constructor-args "$OWNER" "$GUARDIAN" "$VERIFIER" 500 \
    "[$TOKEN]" "[$PER_TX_CAP]" "[$DAILY_CAP]"
```

Post-deploy reads: `owner`, `guardian`, `verifier`, `feeBps`, `MAX_FEE_BPS`, `tokenCaps`, `paused`. Then, only when a testnet wallet is ready to provide liquidity (this PR does not):

```bash
cast call "$TOKEN" "balanceOf(address)(uint256)" "$ADAPTER" --rpc-url "$RPC"
```

## 4. Bind the verifier (once, no delay)

Do this on each spoke after steps 1 to 3, before any lock or release. The owner calls `bindBridgeVault` and `bindDestAdapter` once. A second call reverts `AlreadyBound`. A zero address, the owner, the pending owner, the guardian, or an attestor reverts `RolesNotDisjoint` (or `ZeroAddress`).

```bash
# Do not add --broadcast. This PR did not run this.
cast send "$VERIFIER" "bindBridgeVault(address)" "$VAULT" \
  --rpc-url "$RPC" --private-key "$OWNER_KEY"
cast send "$VERIFIER" "bindDestAdapter(address)" "$ADAPTER" \
  --rpc-url "$RPC" --private-key "$OWNER_KEY"

cast call "$VERIFIER" "bridgeVault()(address)" --rpc-url "$RPC"
cast call "$VERIFIER" "destAdapter()(address)" --rpc-url "$RPC"
```

Expect `bridgeVault` equal to `$VAULT` and `destAdapter` equal to `$ADAPTER` on that same spoke. Until both reads match, `verifyFinalizationAttestation` and `verifyTicketAttestation` revert, so do not start the smoke checks.

A later rotation is not a second bind. Owner calls `queueBridgeVault(address)` or `queueDestAdapter(address)`, waits 48 hours, then `executeBridgeVault` or `executeDestAdapter`. Cancel with `cancelBridgeVault` or `cancelDestAdapter`. Execute before 48 hours reverts `TimelockNotElapsed`.

## Smoke checks (later, on testnet, not in this PR)

Use Base as source (`84532`) and Arbitrum as dest (`421614`) for the first direction. Repeat with the ids swapped for the return direction.

1. **Lock, then release.** On Base, the user `approve`s the vault and calls `lockRescuedTokens(token, amount, 421614, destRecipient, refundAfter)` with `refundAfter` between 2 hours and 14 days out. Record `ticketId` and the locked amount (balance delta). Hardware attestors sign an EIP-712 `TicketAttestation` with `action = 1`, `sourceChainId = 84532`, `destChainId = 421614`, the locked amount, `expiresAt` strictly after the release time and `expiresAt <= refundAfter - 1 hours`, and a checkpoint hash. A height older than `latestCheckpointHeight` is allowed when that height is unset or already stores the same hash. A different hash at a stored height reverts. On Arbitrum, a relayer calls `releaseWithAttestation`. Recipient balance increases by `amount - fee`. Relayer balance increases by `fee`. `consumedTickets(ticketId)` is true. A release at `expiresAt`, or with `expiresAt == 0`, reverts, and the source lock stays open.
2. **Expired lock refund.** On Base, lock a second ticket. Do not finalize it. After `refundAfter`, `lock.user` calls `reclaimExpiredLock`. User token balance increases by the locked amount. A second reclaim reverts.
3. **Cap.** `lockRescuedTokens` or `releaseWithAttestation` with `amount = perTxCap + 1` reverts. Two locks that each fit `perTxCap` but whose sum exceeds `dailyCap` inside 24 hours: the second reverts.
4. **Pause.** Guardian calls `pause()` on the vault (and on the adapter and verifier). The same block, `lockRescuedTokens`, `reclaimExpiredLock`, and `releaseWithAttestation` revert. `paused()` is true. No 48-hour wait for the pause itself.

Finalizing the source lock (so the timeout refund is no longer available) is `markTicketFinalized` with `action = 2` and a 3-of-5 signature whose `sourceChainId` is the vault's chain. `expiresAt` must be non-zero and `<= refundAfter - 1 hours`. Finalization requires `block.timestamp < lock.refundAfter` and succeeds throughout `[expiresAt, refundAfter)` while the lock is open. At `refundAfter` and after, finalization reverts and the user can reclaim the open lock. Do that only after the dest release is accepted. A finalized ticket must revert on `reclaimExpiredLock`. `finalizedBalance(token)` increases by the locked amount. Moving those tokens out is `queueWithdrawFinalized`, 48 hours, then `executeWithdrawFinalized`. That path cannot spend open-lock funds.

## Rollback and kill switch

Pause is fail-closed. Users cannot withdraw a live lock until the vault is unpaused and `refundAfter` has passed.

1. Guardian (or owner) calls `pause()` on the verifier, the vault, and the adapter on the affected spoke. This is immediate. Do all three. A paused verifier also rejects new quorum checks.
2. Owner calls the matching `cancel*` on anything already queued (`cancelUnpause`, `cancelSetFeeBps`, `cancelSetTokenCaps`, `cancelAttestorRotation`, `cancelGuardian`, `cancelSetVerifier`, `cancelWithdraw`, `cancelWithdrawFinalized`, `cancelBridgeVault`, `cancelDestAdapter`). A queued unpause, cap raise, spoke rebind, or finalized withdrawal should not sit waiting to execute into an incident.
3. Leave the contracts paused until the fault is understood. `executeUnpause` reverts until 48 hours after `queueUnpause`.
4. User recovery: after `executeUnpause`, `lock.user` calls `reclaimExpiredLock` for each still-open lock whose `refundAfter` has passed. Finalized locks do not refund. That is the point of finalization, so do not finalize a ticket whose dest release failed.
5. Adapter liquidity unwind: owner `queueWithdraw(token, to, amount)`, wait 48 hours, `executeWithdraw`. Execute is allowed while the adapter is paused. Cancel with `cancelWithdraw` if the queue was a mistake.
6. Do not "fix" a paused spoke by deploying to mainnet, by broadcasting a forge script from this PR, or by editing `GasRescueSwap`.

## Explicit non-goals of this PR

- No `forge script --broadcast`.
- No testnet spend and no mainnet spend.
- No chain id `1`.
- No Thyreos L1 token custody.
- No change to `src/GasRescueSwap.sol`.

## Audit bounce fixes

1. Release and finalization attestations carry `expiresAt`. Release fails closed when `expiresAt == 0` or `block.timestamp >= expiresAt`. Finalization fails closed only when `expiresAt == 0`, and requires `expiresAt <= refundAfter - 1 hours` and `block.timestamp < lock.refundAfter`, so finalization succeeds throughout `[expiresAt, refundAfter)` while the lock is open. From `refundAfter` onward an open lock can be reclaimed, and finalization is impossible. The lock window starts at 2 hours.
2. Daily caps are a 24-slot hourly ring. Cap math is O(24). `queueSetTokenCaps` rejects a bad config before the timelock.
3. Deploy order is verifier, vault, adapter, then one owner bind of `bridgeVault` and `destAdapter`. A later spoke change waits 48 hours. Older checkpoint heights do not brick in-flight tickets. Only the bound adapter and the bound vault can verify.
4. Finalized source inventory is `finalizedBalance`. Withdrawal is a separate 48-hour queue and cannot touch open locks.
5. Owner, pending owner, guardian, and attestors stay disjoint, including `acceptOwnership`.
6. See `docs/THYREOS_SPOKE_VAULT_DESIGN.md` for the same six items in the contract design.
