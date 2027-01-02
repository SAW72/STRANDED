# Stranded Mainnet Rescue Configuration

This document covers the mainnet-ready configuration for the original non-custodial rescue tool (`GasRescueSwap`, `GasRescueLensMainnet`, and `relayer`).

- **Open source, at users' own risk.** No warranty; on-chain transactions are irreversible.
- **1% fee retained.** `GasRescueSwap.sol` fee math is unchanged.
- **Hub excluded.** `src/hub` (Thyreos Ticket Hub) stays testnet-only and is not wired into any mainnet config or deploy script.
- **No broadcast by default.** Mainnet deploy scripts simulate/dry-run only unless explicitly unlocked by Spencer.

## Supported Mainnet Chains

Kept strictly separate from testnet configs (`config/mainnet/allowlist.json` and `script/mainnet/MainnetAllowlist.sol` vs `config/testnet/chains.json`). Guards fail loudly if a testnet chain ID reaches mainnet config or vice versa.

1. **Ethereum Mainnet (`1`):** Largest pool of genuinely gas-stranded ERC-20 wallets (high L1 gas makes 0-ETH deadlocks most common here) and deepest Uniswap V3 liquidity. Use a private orderflow RPC (e.g. Flashbots Protect) in `RPC_URLS` to mitigate MEV front-running.
2. **Base (`8453`):** Direct mainnet counterpart to Base Sepolia (`84532`), low L2 gas, large retail ERC-20 user base, and canonical Uniswap V3 `SwapRouter02` + `Permit2`.
3. **Arbitrum One (`42161`):** Direct mainnet counterpart to Arbitrum Sepolia (`421614`), low L2 gas, deep Uniswap V3 liquidity, and canonical Uniswap V3 `SwapRouter02` + `Permit2`.

## Verified Canonical Addresses & Sources

| Chain | Component | Address | Official Source |
| --- | --- | --- | --- |
| All (1, 8453, 42161) | Uniswap Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | https://docs.uniswap.org/contracts/v3/reference/deployments/ethereum-deployments |
| Ethereum (1) | WETH9 | `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` | https://docs.uniswap.org/contracts/v3/reference/deployments/ethereum-deployments |
| Ethereum (1) | SwapRouter02 | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` | https://docs.uniswap.org/contracts/v3/reference/deployments/ethereum-deployments |
| Ethereum (1) | USDC (EIP-2612) | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | https://developers.circle.com/stablecoins/usdc-contract-addresses |
| Ethereum (1) | EURC (EIP-2612) | `0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c` | https://developers.circle.com/stablecoins/eurc-contract-addresses |
| Ethereum (1) | cbBTC (EIP-2612) | `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` | https://www.coinbase.com/en-gb/blog/coinbase-wrapped-btc-cbbtc-is-now-live |
| Base (8453) | WETH9 | `0x4200000000000000000000000000000000000006` | https://docs.base.org/base-chain/network-information/base-contracts |
| Base (8453) | SwapRouter02 | `0x2626664c2603336E57B271c5C0b26F421741e481` | https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments |
| Base (8453) | USDC (EIP-2612) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | https://developers.circle.com/stablecoins/usdc-contract-addresses |
| Base (8453) | EURC (EIP-2612) | `0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42` | https://developers.circle.com/stablecoins/eurc-contract-addresses |
| Base (8453) | cbBTC (EIP-2612) | `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` | https://www.coinbase.com/en-gb/blog/coinbase-wrapped-btc-cbbtc-is-now-live |
| Arbitrum One (42161) | WETH9 | `0x82aF49447D8a07e3bd95BD0d56f35241523fBab1` | https://docs.uniswap.org/contracts/v3/reference/deployments/arbitrum-deployments |
| Arbitrum One (42161) | SwapRouter02 | `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` | https://docs.uniswap.org/contracts/v3/reference/deployments/arbitrum-deployments |
| Arbitrum One (42161) | USDC (EIP-2612) | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` | https://developers.circle.com/stablecoins/usdc-contract-addresses |
| Arbitrum One (42161) | ARB (EIP-2612) | `0x912CE59144191C1204E64559FE8253a0e49E6548` | https://arbiscan.io/token/0x912CE59144191C1204E64559FE8253a0e49E6548 |

## Permit2 Decision

- **Decision:** Wire canonical Uniswap Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) in the `GasRescueSwap` constructor, and keep `permit2Enabled = false` at initial launch (EIP-2612-only launch).
- **Reasoning:**
  1. `permit2` is constructor-immutable in `GasRescueSwap`. Wiring the canonical address at deploy time preserves the option to enable Permit2 later via `setPermit2Enabled(true)` from the multisig/timelock without redeploying.
  2. Permit2 still requires a prior on-chain `ERC20.approve(Permit2, amount)`. A wallet stranded at 0 ETH with no prior Permit2 approval cannot use Permit2 anyway, while EIP-2612 `permit()` works from 0 ETH with zero prior approvals.
  3. Keeping `permit2Enabled = false` at initial launch minimizes launch attack surface. `GasRescueLensMainnet` judges `eip2612Ready` and `permit2Ready` separately (M-4) so enabling Permit2 later never breaks EIP-2612 readiness checks.

## Token Limits (M-5, M-9)

- **Mainnet DAI, USDT, WBTC, WETH (M-5):** Excluded from `eip2612Tokens`. Ethereum DAI uses legacy non-EIP-2612 `permit(holder,spender,nonce,expiry,allowed,v,r,s)` (DAI-permit is intentionally not added). USDT, WBTC, and WETH have no `permit()` function. Users holding these tokens at 0 ETH without a prior Permit2 approval cannot be rescued by `GasRescueSwap`.
- **Rebasing and Fee-on-Transfer Tokens (M-9):** Strictly prohibited from the mainnet allowlist (e.g., Lido `stETH`). `GasRescueSwap` enforces exact wei balance deltas and end-of-transaction zero dust; share-rounding rebasing tokens will revert unpredictably.

## Relayer Production Requirements

- Set `NETWORK_MODE=mainnet` and `CHAIN_ID` (`1`, `8453`, or `42161`). See `relayer/.env.mainnet.example`.
- **Persistent storage (`DATA_DIR`):** Mount a persistent disk (e.g. Render Disk at `/var/data/stranded-relayer`) and set `REQUIRE_PERSISTENT_DATA_DIR=1`. Note: provisioning a persistent disk on hosting providers may incur monthly cost; nothing paid is provisioned in this PR.
- **RPC Failover:** Configure multiple endpoints via `RPC_URLS` (comma-separated) or `RPC_URL` + `RPC_FALLBACK_URLS`. Never commit keyed URLs.
- **Alerts:** Configure `MIN_RELAYER_BALANCE_ETH` (default `0.05` on mainnet) and `STUCK_TX_AGE_MS` (default `120000`). Alerts emit structured JSON logs and surface on `GET /health` under `alerts`.
