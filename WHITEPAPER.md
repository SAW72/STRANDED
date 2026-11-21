# STRANDED
## GasRescue Protocol — Atomic, Gasless ERC-20 Rescue
### White Paper
**Steward of the King LLC | November 2026**

---

## Abstract

STRANDED is a Foundry-built smart contract protocol on Arbitrum Sepolia that atomically rescues ERC-20 tokens stranded in contracts or EOAs where the owner cannot reach them. It uses EIP-712 signed orders, permit/Permit2 authorization, and a one-percent fee plus approximately twenty percent gas top-up model. A community points layer rewards contributors. This white paper covers the problem, solution, architecture, economics, security, testnet status, and roadmap.

## 1. Problem

ERC-20 tokens get stranded in three common ways: sent to a contract that cannot forward them, locked behind a lost or compromised key with no recovery path, or trapped by a buggy approval or allowance. Users lose access to real value with no on-chain remedy. Existing "token rescue" tools are either custodial (you hand over the tokens and hope), require the token contract owner to act (impossible when that owner is unreachable), or only work for specific token implementations. There is no general-purpose, non-custodial, atomic rescue mechanism that works across arbitrary ERC-20s.

## 2. Solution

STRANDED introduces a **GasRescue** order flow. A rescuer discovers stranded tokens, constructs an EIP-712 typed rescue order specifying the token, amount, destination, and fee, and has the stranded-token holder (or an authorized party) sign it off-chain. The rescuer then submits the signed order on-chain. The contract verifies the signature, pulls the tokens via permit or Permit2, forwards them to the destination, and pays the rescuer a one-percent fee plus a gas top-up from the rescued amount. No private keys are ever exposed, no custody is transferred, and the entire operation is atomic — either the rescue completes fully or it reverts with nothing moved.

## 3. Technical Architecture

- **Language/Framework:** Solidity, built and tested with Foundry.
- **Deployment:** Arbitrum Sepolia (primary testnet); additional testnet deployments planned.
- **Authorization:** EIP-712 typed structured data for off-chain order signing; supports ERC-2612 permit and Permit2 for gasless approvals.
- **Order lifecycle:** Construct → sign off-chain → submit on-chain → verify → execute atomically → emit events.
- **Fee model:** One percent of rescued amount to the protocol/rescuer, plus approximately twenty percent gas top-up to cover the rescuer's transaction cost.
- **Security:** OpenZeppelin guards, reentrancy protection, strict input validation, signature replay protection via nonce, and a dedicated security repository (STRANDED-SECURITY) containing Slither scans and Foundry fuzz tests.
- **Privacy extension:** stranded-privacy-shim provides fresh sweep-wallet generation and one-time receive destinations without touching the core rescue contract.

## 4. Economics and IP

The one-percent fee funds protocol operations and rescuer incentives. No governance token at launch. IP is held by Steward of the King LLC as source code and the security-testing methodology. The protocol is designed to be auditable and grant-friendly: open testnet deployments, public security reports, and a clear fee schedule.

## 5. Security Properties

- **Non-custodial:** Keys never leave the signer's control.
- **Atomic:** Partial execution is impossible; failed rescues revert entirely.
- **Replay-safe:** Nonce-based order uniqueness prevents double execution.
- **Audited scope:** Core rescue contract is the sole audited surface; privacy shim is explicitly out of scope and does not modify rescue logic.
- **Fuzz-tested:** Foundry invariant and fuzz tests run in CI via STRANDED-SECURITY.

## 6. Status

- Foundry project live on GitHub (SAW72/STRANDED, public).
- Deployed on Arbitrum Sepolia as primary testnet.
- Security stack operational: OpenZeppelin guards, Slither, Foundry fuzz, findings reports.
- Community points and badges layer active for contributors.
- Eight open issues tracked on the repository.

## 7. Roadmap

- Mainnet deployment following additional audit rounds.
- Expand supported chains beyond Arbitrum.
- Formal verification pass on the core rescue path.
- Public bug-bounty integration (Immunefi/Cantina) tied to the on-chain dev work.
- SDK for third-party rescue frontends.

## 8. Conclusion

STRANDED solves a real, recurring loss vector in ERC-20 ecosystems with a non-custodial, atomic, auditable mechanism. The combination of EIP-712 orders, permit/Permit2, a transparent fee model, and a serious security pipeline makes it a credible candidate for mainnet and for grant and mentorship programs that value operational rigor.

---
*Steward of the King LLC — November 2026*
