// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MainnetAllowlist
/// @notice Mainnet-only chain guard and canonical router/WETH/Permit2/EIP-2612 token allowlists.
///         Kept strictly separate from testnet configs. Never mixes testnet and mainnet chain IDs.
///         Rebasing tokens (e.g. stETH) and non-EIP-2612 tokens (Ethereum DAI, USDT, WBTC, WETH)
///         are intentionally excluded from eip2612Tokens (M-5, M-9).
library MainnetAllowlist {
    // Supported mainnets
    uint256 internal constant ETHEREUM_MAINNET = 1;
    uint256 internal constant BASE_MAINNET = 8453;
    uint256 internal constant ARBITRUM_ONE = 42_161;

    // Known testnets explicitly rejected by mainnet guards
    uint256 internal constant BASE_SEPOLIA = 84_532;
    uint256 internal constant ARB_SEPOLIA = 421_614;
    uint256 internal constant ETHEREUM_SEPOLIA = 11_155_111;

    // Canonical Uniswap Permit2 (CREATE2, identical across Ethereum, Base, Arbitrum)
    // Source: https://docs.uniswap.org/contracts/v3/reference/deployments/ethereum-deployments
    address internal constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    // Ethereum Mainnet (1)
    // WETH9 & SwapRouter02: https://docs.uniswap.org/contracts/v3/reference/deployments/ethereum-deployments
    address internal constant ETH_WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant ETH_SWAP_ROUTER_02 = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;
    // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
    address internal constant ETH_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    // EURC: https://developers.circle.com/stablecoins/eurc-contract-addresses
    address internal constant ETH_EURC = 0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c;
    // cbBTC: https://www.coinbase.com/en-gb/blog/coinbase-wrapped-btc-cbbtc-is-now-live
    address internal constant ETH_CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;

    // Base Mainnet (8453)
    // WETH9: https://docs.base.org/base-chain/network-information/base-contracts
    address internal constant BASE_WETH = 0x4200000000000000000000000000000000000006;
    // SwapRouter02: https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments
    address internal constant BASE_SWAP_ROUTER_02 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    // EURC: https://developers.circle.com/stablecoins/eurc-contract-addresses
    address internal constant BASE_EURC = 0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42;
    // cbBTC: https://www.coinbase.com/en-gb/blog/coinbase-wrapped-btc-cbbtc-is-now-live
    address internal constant BASE_CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;

    // Arbitrum One (42161)
    // WETH9 & SwapRouter02: https://docs.uniswap.org/contracts/v3/reference/deployments/arbitrum-deployments
    address internal constant ARB_WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
    address internal constant ARB_SWAP_ROUTER_02 = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;
    // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
    address internal constant ARB_USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    // ARB: https://arbiscan.io/token/0x912CE59144191C1204E64559FE8253a0e49E6548
    address internal constant ARB_TOKEN = 0x912CE59144191C1204E64559FE8253a0e49E6548;

    error TestnetChainInMainnetConfig(uint256 chainId);
    error UnsupportedMainnetChain(uint256 chainId);
    error MainnetChainInTestnetConfig(uint256 chainId);
    error UnsupportedTestnetChain(uint256 chainId);

    struct MainnetChainConfig {
        uint256 chainId;
        address weth;
        address router;
        address permit2;
        bool permit2Enabled;
        address[] eip2612Tokens;
    }

    function isKnownTestnet(
        uint256 chainId
    ) internal pure returns (bool) {
        return chainId == BASE_SEPOLIA || chainId == ARB_SEPOLIA || chainId == ETHEREUM_SEPOLIA;
    }

    function isSupportedMainnet(
        uint256 chainId
    ) internal pure returns (bool) {
        return chainId == ETHEREUM_MAINNET || chainId == BASE_MAINNET || chainId == ARBITRUM_ONE;
    }

    function requireMainnetChain(
        uint256 chainId
    ) internal pure {
        if (isKnownTestnet(chainId)) revert TestnetChainInMainnetConfig(chainId);
        if (!isSupportedMainnet(chainId)) revert UnsupportedMainnetChain(chainId);
    }

    function requireTestnetChain(
        uint256 chainId
    ) internal pure {
        if (isSupportedMainnet(chainId)) revert MainnetChainInTestnetConfig(chainId);
        if (chainId != BASE_SEPOLIA && chainId != ARB_SEPOLIA) revert UnsupportedTestnetChain(chainId);
    }

    function getChainConfig(
        uint256 chainId
    ) internal pure returns (MainnetChainConfig memory cfg) {
        requireMainnetChain(chainId);

        if (chainId == ETHEREUM_MAINNET) {
            address[] memory tokens = new address[](3);
            tokens[0] = ETH_USDC;
            tokens[1] = ETH_EURC;
            tokens[2] = ETH_CBBTC;
            return MainnetChainConfig({
                chainId: ETHEREUM_MAINNET,
                weth: ETH_WETH,
                router: ETH_SWAP_ROUTER_02,
                permit2: CANONICAL_PERMIT2,
                permit2Enabled: false,
                eip2612Tokens: tokens
            });
        }

        if (chainId == BASE_MAINNET) {
            address[] memory tokens = new address[](3);
            tokens[0] = BASE_USDC;
            tokens[1] = BASE_EURC;
            tokens[2] = BASE_CBBTC;
            return MainnetChainConfig({
                chainId: BASE_MAINNET,
                weth: BASE_WETH,
                router: BASE_SWAP_ROUTER_02,
                permit2: CANONICAL_PERMIT2,
                permit2Enabled: false,
                eip2612Tokens: tokens
            });
        }

        address[] memory arbTokens = new address[](2);
        arbTokens[0] = ARB_USDC;
        arbTokens[1] = ARB_TOKEN;
        return MainnetChainConfig({
            chainId: ARBITRUM_ONE,
            weth: ARB_WETH,
            router: ARB_SWAP_ROUTER_02,
            permit2: CANONICAL_PERMIT2,
            permit2Enabled: false,
            eip2612Tokens: arbTokens
        });
    }
}
