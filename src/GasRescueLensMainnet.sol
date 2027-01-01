// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IGasRescueSwap} from "./interfaces/IGasRescueSwap.sol";
import {IGasRescueSwapViews} from "./interfaces/IGasRescueSwapViews.sol";

/// @title GasRescueLensMainnet
/// @notice Mainnet-only read-only helper bound to one GasRescueSwap deployment.
///         Contains zero Sepolia demo addresses, zero testnet-only paths, and
///         judges EIP-2612 and Permit2 rescue readiness separately (M-4, M-10).
contract GasRescueLensMainnet {
    uint256 public constant ETHEREUM_MAINNET = 1;
    uint256 public constant BASE_MAINNET = 8453;
    uint256 public constant ARBITRUM_ONE = 42_161;
    address public constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    IGasRescueSwapViews public immutable swap;

    struct Status {
        uint256 chainId;
        address swap;
        address owner;
        address pendingOwner;
        address dustRecipient;
        bool paused;
        address weth;
        address permit2;
        bool permit2Enabled;
        bool permit2IsCanonicalOrZero;
        bool chainAllowed;
    }

    struct AllowlistCheck {
        bool relayerAllowed;
        bool tokenAllowed;
        bool tokenEip2612;
        bool routerAllowed;
        bool nonceUsed;
    }

    /// @notice Separate readiness flags for EIP-2612 and Permit2 rescue paths (M-4).
    ///         Enabling Permit2 never invalidates eip2612Ready.
    struct RescueReadiness {
        bool notPaused;
        bool relayerOk;
        bool tokenAllowed;
        bool tokenEip2612;
        bool routerAllowed;
        bool nonceUnused;
        bool userFunded;
        bool permit2Enabled;
        bool permit2AddressOk;
        bool permit2AllowanceOk;
        bool eip2612Ready;
        bool permit2Ready;
        bool ready;
    }

    error ZeroAddress();
    error WrongChain();
    error NotGasRescueSwap();

    constructor(
        address swap_
    ) {
        if (!_isSupportedMainnet(block.chainid)) revert WrongChain();
        if (swap_ == address(0)) revert ZeroAddress();
        if (swap_.code.length == 0) revert NotGasRescueSwap();
        IGasRescueSwapViews candidate = IGasRescueSwapViews(swap_);
        if (candidate.ORDER_TYPEHASH() == bytes32(0) || candidate.weth() == address(0)) {
            revert NotGasRescueSwap();
        }
        if (!candidate.allowedChains(block.chainid)) revert WrongChain();
        swap = candidate;
    }

    function status() external view returns (Status memory out) {
        address p2 = swap.permit2();
        out = Status({
            chainId: block.chainid,
            swap: address(swap),
            owner: swap.owner(),
            pendingOwner: swap.pendingOwner(),
            dustRecipient: swap.dustRecipient(),
            paused: swap.paused(),
            weth: swap.weth(),
            permit2: p2,
            permit2Enabled: swap.permit2Enabled(),
            permit2IsCanonicalOrZero: _permit2Ok(p2),
            chainAllowed: swap.allowedChains(block.chainid)
        });
    }

    function allowlistCheck(
        address relayer,
        address token,
        address router,
        address user,
        uint256 nonce
    ) external view returns (AllowlistCheck memory out) {
        out = AllowlistCheck({
            relayerAllowed: swap.relayers(relayer) && relayer != swap.owner(),
            tokenAllowed: swap.allowedTokens(token),
            tokenEip2612: swap.eip2612Tokens(token),
            routerAllowed: swap.allowedRouters(router),
            nonceUsed: swap.usedNonces(user, nonce)
        });
    }

    function rescueReadiness(
        address relayer,
        address token,
        address router,
        address user,
        uint256 nonce,
        uint256 amountIn
    ) external view returns (RescueReadiness memory out) {
        out.notPaused = !swap.paused();
        out.relayerOk = swap.relayers(relayer) && relayer != swap.owner();
        out.tokenAllowed = swap.allowedTokens(token);
        out.tokenEip2612 = swap.eip2612Tokens(token);
        out.routerAllowed = swap.allowedRouters(router);
        out.nonceUnused = !swap.usedNonces(user, nonce);

        address p2 = swap.permit2();
        out.permit2Enabled = swap.permit2Enabled();
        out.permit2AddressOk = _permit2Ok(p2) && p2 != address(0);

        if (amountIn > 0 && token != address(0) && user != address(0) && token.code.length > 0) {
            try IERC20(token).balanceOf(user) returns (uint256 bal) {
                out.userFunded = bal >= amountIn;
            } catch {
                out.userFunded = false;
            }

            if (out.permit2AddressOk) {
                try IERC20(token).allowance(user, p2) returns (uint256 allowed) {
                    out.permit2AllowanceOk = allowed >= amountIn;
                } catch {
                    out.permit2AllowanceOk = false;
                }
            }
        }

        bool baseOk = out.notPaused && out.relayerOk && out.tokenAllowed && out.routerAllowed && out.nonceUnused
            && out.userFunded;

        out.eip2612Ready = baseOk && out.tokenEip2612;
        out.permit2Ready = baseOk && out.permit2Enabled && out.permit2AddressOk && out.permit2AllowanceOk;
        out.ready = out.eip2612Ready || out.permit2Ready;
    }

    function orderHash(
        IGasRescueSwap.Order calldata order
    ) external view returns (bytes32) {
        return swap.hashOrder(order);
    }

    function domainSeparator() external view returns (bytes32) {
        return swap.DOMAIN_SEPARATOR();
    }

    function _permit2Ok(
        address p2
    ) internal pure returns (bool) {
        return p2 == address(0) || p2 == CANONICAL_PERMIT2;
    }

    function _isSupportedMainnet(
        uint256 chainId
    ) internal pure returns (bool) {
        return chainId == ETHEREUM_MAINNET || chainId == BASE_MAINNET || chainId == ARBITRUM_ONE;
    }
}
