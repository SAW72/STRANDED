# thyreos/attest/v1

Shared attestation envelope for Stranded, Agent BV, RAT Score, fiat-crypto-pos, and Transport Chief.

Phase 1 status: specification and deterministic test vectors only. This document does not deploy a contract, spend funds, or talk to a live Thyreos L1 node. The production `thyreos_chain_id` and the L1 account-id wire format are called out below as unverified.

On-chain Stranded Phase 1 does **not** verify this envelope inside the EVM. Hardware attestors check the Thyreos ML-DSA-87 receipt off-chain, then sign an EIP-712 `TicketAttestation` (see `src/hub/ThyreosCheckpointVerifier.sol`). On-chain ZK verification of ML-DSA-87 is Phase 2.

## Envelope

Fixed big-endian layout. No varints, no length prefixes inside the envelope, no little-endian integers. Total preimage: **107 bytes**.

| Offset | Field | Width | Rule |
| --- | --- | --- | --- |
| 0 | `version` | u8 | Must be `1`. |
| 1 | `algorithm` | u8 | Must be `1` (ML-DSA-87 only). |
| 2 | `kind` | u8 | Enum below. Reject any other value. |
| 3 | `thyreos_chain_id` | bytes32 | Chain id the Thyreos verifier is configured for. |
| 35 | `source_chain_id` | u64 | Big-endian. Example: `84532` Base Sepolia, `421614` Arbitrum Sepolia. |
| 43 | `dest_chain_id` | u64 | Big-endian. `0` when the kind does not bridge. |
| 51 | `payload_hash` | bytes32 | `SHA3-256` of the canonical payload bytes. |
| 83 | `nonce` | u64 | Big-endian. Monotonic and unique per attestor and kind. |
| 91 | `issued_at` | u64 | Big-endian Unix seconds. |
| 99 | `expires_at` | u64 | Big-endian Unix seconds. |

`1 + 1 + 1 + 32 + 8 + 8 + 32 + 8 + 8 + 8 = 107`.

`SHA3-256` is NIST FIPS 202 (Python `hashlib.sha3_256`). It is not Ethereum `keccak256` and it is not SHA-256. Do not substitute either hash.

### Kind

| Value | Name | FIPS 204 `ctx` (exact ASCII, no NUL) | `dest_chain_id` |
| --- | --- | --- | --- |
| 1 | `rescue_ticket` | `thyreos/attest/v1/rescue_ticket` | Non-zero, and not equal to `source_chain_id`. |
| 2 | `agent_stamp` | `thyreos/attest/v1/agent_stamp` | `0`. |
| 3 | `score_hash` | `thyreos/attest/v1/score_hash` | `0`. |
| 4 | `settlement_root` | `thyreos/attest/v1/settlement_root` | `0`, or an allowed spoke chain id. |
| 5 | `withdrawal_receipt` | `thyreos/attest/v1/withdrawal_receipt` | `0`. |

The context string is the FIPS 204 `ctx` parameter. A signature over kind 1 must not verify under any other kind's context. Reject a context that is not the exact string for `kind`.

### Algorithm 1 (ML-DSA-87)

- Public key: exactly 2592 bytes.
- Signature: exactly 4627 bytes.
- Pure ML-DSA-87. The signed message is the **107-byte envelope preimage**. There is no SHA-256 prehash and no SHA3-256 prehash.
- `envelope_hash` below is `SHA3-256(envelope)` for test vectors and logs only. Verifiers must not check a signature over `envelope_hash`.

### Payload hash

`payload_hash = SHA3-256(canonical_payload_bytes)`.

Each product defines its own canonical payload for its kind. The hash is over those bytes, not over a JSON rendering unless that JSON is the canonical payload. The two vectors in this file use the binary payloads defined next to them. A verifier recomputes the hash and rejects a mismatch.

## Attestor address

```
digest32 = SHA3-256( ASCII("l1f/addr/v1") || u16_le(vk_len) || vk )
```

- `u16_le` is a 2-byte little-endian length of the verifying key only.
- For ML-DSA-87, `vk_len = 2592` (`0x0A20`), so the two length bytes are `20 0a`.
- This spec treats `digest32` (the full 32-byte SHA3-256 output) as the attestor id.

Unverified L1 wire details (not checked against a live Thyreos node in this PR):

- Whether production accounts use this `u16_le` length codec or a different prefix.
- Whether the on-wire account id is the full 32-byte digest, the first 20 bytes, or the last 20 bytes. Both 20-byte slices of the synthetic vector are printed below and labeled unverified. Do not truncate until the L1 rule is confirmed.
- The production `thyreos_chain_id`. The test vector uses `SHA3-256("thyreos/chain-id/sepolia-phase1")` as a labeled Phase 1 test constant, not as a claim about mainnet or about the live testnet id.

Phase 1 EVM contracts do not derive ML-DSA addresses. They store five hardware ECDSA attestor addresses.

## Fail closed

Reject the attestation if any of these are true:

- `version != 1`, `algorithm != 1`, or `kind` is outside `1..5`.
- Envelope length is not 107, public key length is not 2592, or signature length is not 4627.
- Any integer in the envelope is not the width and endianness in the table.
- `payload_hash` does not equal `SHA3-256` of the canonical payload the verifier rebuilds.
- Context string is not the exact string for `kind`.
- `thyreos_chain_id` is not the verifier's configured id.
- `source_chain_id` is not a chain that product allows.
- `dest_chain_id` violates the kind rule in the table (including a bridge kind with dest `0`, or a non-bridge kind with a non-zero dest).
- `issued_at > now + 300` (future skew of 300 seconds).
- `expires_at <= now`, or `expires_at <= issued_at`.
- `expires_at > issued_at + 7 days` (recommended max TTL).
- `(attestor, kind, nonce)` was already accepted. Nonces are monotonic per attestor and kind.
- ML-DSA-87 verification fails, including a signature that was produced under a different context string.
- The caller hashed the envelope with SHA-256 or keccak256 and verified that digest instead of the raw 107 bytes.

Unknown fields are not skipped. There is no extension region in v1.

## Test vectors

Computed with `python3` and `hashlib.sha3_256` (FIPS 202). Re-run the snippet before trusting a copied digest. Do not invent a replacement hash.

Shared inputs:

- `thyreos_chain_id = SHA3-256("thyreos/chain-id/sepolia-phase1")`
- `issued_at = 1766001600`
- `expires_at = 1766088000` (24 hours later, inside the 7-day TTL)
- Vector 1 kind `1`, source `84532`, dest `421614`, nonce `1`
- Vector 2 kind `2`, source `84532`, dest `0`, nonce `7`

Vector 1 payload (101 bytes), rescue ticket:

| Field | Width | Value |
| --- | --- | --- |
| payload version | u8 | `1` |
| user | 20 bytes | `0x1111111111111111111111111111111111111111` |
| token | 20 bytes | `0x2222222222222222222222222222222222222222` |
| amount | u256 big-endian | `1000000` |
| dest recipient | 20 bytes | `0x3333333333333333333333333333333333333333` |
| refund_after | u64 big-endian | `1766088000` |

Vector 2 payload (53 bytes), agent stamp:

| Field | Width | Value |
| --- | --- | --- |
| payload version | u8 | `1` |
| agent | 20 bytes | `0x4444444444444444444444444444444444444444` |
| statement_hash | bytes32 | `SHA3-256("agent-stamp-statement-v1")` |

Address vector (synthetic, not a real ML-DSA-87 key): `vk = 0x11` repeated 2592 times.

```python
import hashlib

def u8(n):
    return n.to_bytes(1, "big")

def u16_le(n):
    return n.to_bytes(2, "little")

def u64(n):
    return n.to_bytes(8, "big")

def u256(n):
    return n.to_bytes(32, "big")

def sha3(b):
    return hashlib.sha3_256(b).digest()

thyreos_chain_id = sha3(b"thyreos/chain-id/sepolia-phase1")
issued_at = 1_766_001_600
expires_at = 1_766_088_000

user = bytes.fromhex("1111111111111111111111111111111111111111")
token = bytes.fromhex("2222222222222222222222222222222222222222")
recipient = bytes.fromhex("3333333333333333333333333333333333333333")
payload1 = b"".join([
    u8(1),
    user,
    token,
    u256(1_000_000),
    recipient,
    u64(1_766_088_000),
])
payload_hash_1 = sha3(payload1)
envelope1 = b"".join([
    u8(1),
    u8(1),
    u8(1),
    thyreos_chain_id,
    u64(84_532),
    u64(421_614),
    payload_hash_1,
    u64(1),
    u64(issued_at),
    u64(expires_at),
])
assert len(envelope1) == 107
envelope_hash_1 = sha3(envelope1)

agent = bytes.fromhex("4444444444444444444444444444444444444444")
statement = sha3(b"agent-stamp-statement-v1")
payload2 = b"".join([u8(1), agent, statement])
payload_hash_2 = sha3(payload2)
envelope2 = b"".join([
    u8(1),
    u8(1),
    u8(2),
    thyreos_chain_id,
    u64(84_532),
    u64(0),
    payload_hash_2,
    u64(7),
    u64(issued_at),
    u64(expires_at),
])
assert len(envelope2) == 107
envelope_hash_2 = sha3(envelope2)

vk = b"\x11" * 2592
addr_preimage = b"l1f/addr/v1" + u16_le(len(vk)) + vk
addr_digest = sha3(addr_preimage)

print("thyreos_chain_id", thyreos_chain_id.hex())
print("payload_hash_1", payload_hash_1.hex())
print("envelope_hash_1", envelope_hash_1.hex())
print("statement", statement.hex())
print("payload_hash_2", payload_hash_2.hex())
print("envelope_hash_2", envelope_hash_2.hex())
print("vk_len_le", u16_le(2592).hex())
print("addr_digest", addr_digest.hex())
```

Digests produced by that snippet:

| Name | Hex |
| --- | --- |
| `thyreos_chain_id` | `3be42d18964895e5fd1b7bcb8feb7cc389e1ffc281130a70bdeeede3170e2aed` |
| vector 1 `payload_hash` | `67e642aa1b84dd3bd5db0edcbc53838bbb3c2b2d24c2beb8fa862d9f15899465` |
| vector 1 `envelope_hash` | `4b2656faad4578f0b63e0fa1de2b1d2cab9c4d13644188f3af1f0df9d630561e` |
| vector 2 `statement_hash` | `4f87f1b77a8a602c96fde4ae9d720a6c88b87a2e32faa6f41e9aa5820206af10` |
| vector 2 `payload_hash` | `ac67b56f3e93c3cebc7194f63c1c2a1aa6979282d90012d4bd08da6cbd157564` |
| vector 2 `envelope_hash` | `3d03099e5cd65a976d8e5c76bdf22dbc287704122330120dd80e9ec96578d9e6` |
| `u16_le(2592)` | `200a` |
| address `digest32` | `6570ddd36e1b6b692e87a7c4b61fab62def3a43bc791769e20d17c7f7e63c07d` |

Envelope preimages (107 bytes each):

- Vector 1: `0101013be42d18964895e5fd1b7bcb8feb7cc389e1ffc281130a70bdeeede3170e2aed0000000000014a340000000000066eee67e642aa1b84dd3bd5db0edcbc53838bbb3c2b2d24c2beb8fa862d9f1589946500000000000000010000000069430bc00000000069445d40`
- Vector 2: `0101023be42d18964895e5fd1b7bcb8feb7cc389e1ffc281130a70bdeeede3170e2aed0000000000014a340000000000000000ac67b56f3e93c3cebc7194f63c1c2a1aa6979282d90012d4bd08da6cbd15756400000000000000070000000069430bc00000000069445d40`

Unverified 20-byte slices of the synthetic address digest (do not use as an account id):

- First 20 bytes: `6570ddd36e1b6b692e87a7c4b61fab62def3a43b`
- Last 20 bytes: `b61fab62def3a43bc791769e20d17c7f7e63c07d`

Context strings to bind if these vectors are ever signed:

- Vector 1: `thyreos/attest/v1/rescue_ticket`
- Vector 2: `thyreos/attest/v1/agent_stamp`

No ML-DSA-87 signature is included. This PR does not claim a FIPS 204 implementation produced a signature over these preimages.
