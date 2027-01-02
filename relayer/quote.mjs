import { encodeFunctionData, keccak256 } from "viem";
import {
  AMOUNT_TOO_SMALL_MESSAGE,
  INSUFFICIENT_BALANCE_MESSAGE,
  INVALID_AMOUNT_MESSAGE,
  INVALID_TOKEN_ADDRESS_MESSAGE,
  QUOTE_UNAVAILABLE_MESSAGE,
  TOKEN_NOT_CONTRACT_MESSAGE,
  UPSTREAM_MESSAGE,
  fail,
} from "./httpError.mjs";
import { parseQuoteBody } from "./quoteRequest.mjs";
import { slipMinAmountOut, splitRescueAmounts } from "./quoteMath.mjs";

const mockRouterAbi = [
  {
    type: "function",
    name: "swapExact",
    stateMutability: "nonpayable",
    inputs: [
      { name: "tokenIn", type: "address" },
      { name: "amountIn", type: "uint256" },
      { name: "to", type: "address" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "payAmount",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "quote",
    stateMutability: "view",
    inputs: [{ name: "amountIn", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
];

export const SWAP_ROUTER_02_ABI = [
  {
    type: "function",
    name: "exactInputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
];

export const QUOTER_V2_ABI = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
];

export const DEFAULT_UNISWAP_FEE_TIERS = Object.freeze([500, 3000, 100, 10000]);

const erc20Abi = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
];

/** Same `swapExact` encoding as `src/ArbSepoliaDemoPath.sol`. pathHash = keccak256(swapData). */
export function encodeSwapData(tokenIn, amountSwap, nativeTo) {
  return encodeFunctionData({
    abi: mockRouterAbi,
    functionName: "swapExact",
    args: [tokenIn, amountSwap, nativeTo],
  });
}

/**
 * Encode Uniswap V3 SwapRouter02 exactInputSingle calldata.
 * recipient MUST be the GasRescueSwap contract so weth.withdraw and minAmountOut settle (SCA P-2).
 */
export function encodeSwapRouter02ExactInputSingle({
  tokenIn,
  tokenOut,
  fee,
  recipient,
  amountIn,
  amountOutMinimum,
  sqrtPriceLimitX96 = 0n,
}) {
  return encodeFunctionData({
    abi: SWAP_ROUTER_02_ABI,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn,
        tokenOut,
        fee: Number(fee),
        recipient,
        amountIn: BigInt(amountIn),
        amountOutMinimum: BigInt(amountOutMinimum),
        sqrtPriceLimitX96: BigInt(sqrtPriceLimitX96),
      },
    ],
  });
}

export function contractCodePresent(code) {
  return Boolean(code && code !== "0x" && code !== "0x0");
}

function upstream(log, err) {
  log("relayer_upstream", err && err.name ? String(err.name) : "rpc_failed");
  return fail(502, "upstream_unavailable", UPSTREAM_MESSAGE);
}

/**
 * Quote builder. RPC is injected so tests never touch a live chain or a key.
 * Supports both demo router (testnet) and Uniswap V3 SwapRouter02 + QuoterV2 (mainnet).
 * @param {object} deps
 */
export function createBuildQuote(deps) {
  const publicClient = deps.publicClient;
  const nonceStore = deps.nonceStore;
  const rescueLog = deps.rescueLog;
  const tokenAddress = deps.tokenAddress;
  const feeTo = deps.feeTo;
  const router = deps.router;
  const swap = deps.swap;
  const relayerAddress = deps.relayerAddress;
  const defaultChainId = Number(deps.chainId ?? 421614);
  const wethAddress = deps.wethAddress || "";
  const quoterAddress = deps.quoterAddress || "";
  const configuredPoolFee = deps.poolFee !== undefined && deps.poolFee !== null ? Number(deps.poolFee) : null;
  const routerMode = deps.routerMode || (quoterAddress && wethAddress ? "uniswap-v3" : "demo");
  const log = deps.log || ((...args) => console.error(...args));

  async function readDemoNativeOut(amountSwap) {
    try {
      const quoted = await publicClient.readContract({
        address: /** @type {`0x${string}`} */ (router),
        abi: mockRouterAbi,
        functionName: "quote",
        args: [amountSwap],
      });
      if (quoted > 0n) return { payAmount: quoted, quoteSource: "locked-demo-router" };
      return { payAmount: 0n, quoteSource: "locked-demo-router" };
    } catch (err) {
      if (err && err.error && err.status) throw err;
      // Routers without `quote` (including the retired open MockSwapRouter) expose only a fixed payAmount().
    }
    try {
      const payAmount = await publicClient.readContract({
        address: /** @type {`0x${string}`} */ (router),
        abi: mockRouterAbi,
        functionName: "payAmount",
      });
      return { payAmount, quoteSource: "mock-swap-router" };
    } catch (err) {
      throw upstream(log, err);
    }
  }

  async function readUniswapV3Out(tokenIn, amountSwap) {
    if (!quoterAddress || !wethAddress) {
      throw fail(502, "quote_unavailable", QUOTE_UNAVAILABLE_MESSAGE);
    }
    const tiers = configuredPoolFee ? [configuredPoolFee] : DEFAULT_UNISWAP_FEE_TIERS;
    let bestOut = 0n;
    let bestFee = tiers[0];
    let anySucceeded = false;

    for (const fee of tiers) {
      try {
        const sim = await publicClient.simulateContract({
          address: /** @type {`0x${string}`} */ (quoterAddress),
          abi: QUOTER_V2_ABI,
          functionName: "quoteExactInputSingle",
          args: [
            {
              tokenIn: /** @type {`0x${string}`} */ (tokenIn),
              tokenOut: /** @type {`0x${string}`} */ (wethAddress),
              amountIn: amountSwap,
              fee,
              sqrtPriceLimitX96: 0n,
            },
          ],
        });
        const result = sim && sim.result;
        const out = Array.isArray(result) ? BigInt(result[0]) : BigInt(result ?? 0n);
        anySucceeded = true;
        if (out > bestOut) {
          bestOut = out;
          bestFee = fee;
        }
      } catch {
        // Pool for this fee tier may not exist or lack liquidity; try next tier.
      }
    }

    if (!anySucceeded) {
      throw fail(502, "quote_unavailable", QUOTE_UNAVAILABLE_MESSAGE);
    }
    return { payAmount: bestOut, quoteSource: "uniswap-v3-quoter-v2", poolFee: bestFee };
  }

  return async function buildQuote(body) {
    const parsed = parseQuoteBody(body, { defaultChainId });
    const user = parsed.user;
    const tokenIn = parsed.tokenIn || tokenAddress;
    const amountIn = parsed.amountIn;
    if (!tokenIn) {
      throw fail(400, "invalid_address", INVALID_TOKEN_ADDRESS_MESSAGE);
    }

    let code;
    try {
      code = await publicClient.getCode({ address: /** @type {`0x${string}`} */ (tokenIn) });
    } catch (err) {
      throw upstream(log, err);
    }
    if (!contractCodePresent(code)) {
      throw fail(400, "token_not_contract", TOKEN_NOT_CONTRACT_MESSAGE);
    }

    let bal;
    try {
      bal = await publicClient.readContract({
        address: /** @type {`0x${string}`} */ (tokenIn),
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [user],
      });
    } catch (err) {
      throw upstream(log, err);
    }
    if (bal < amountIn) {
      throw fail(400, "insufficient_balance", INSUFFICIENT_BALANCE_MESSAGE);
    }

    let tokenSymbol;
    let tokenDecimals;
    try {
      [tokenSymbol, tokenDecimals] = await Promise.all([
        publicClient.readContract({
          address: /** @type {`0x${string}`} */ (tokenIn),
          abi: erc20Abi,
          functionName: "symbol",
        }),
        publicClient.readContract({
          address: /** @type {`0x${string}`} */ (tokenIn),
          abi: erc20Abi,
          functionName: "decimals",
        }),
      ]);
    } catch (err) {
      throw upstream(log, err);
    }

    let amountSwap;
    let feeAmount;
    let amountRemainder;
    try {
      ({ amountSwap, feeAmount, amountRemainder } = splitRescueAmounts(amountIn, parsed.amountSwap));
    } catch (err) {
      if (err && err.status === 400) {
        throw fail(400, "invalid_amount_split", INVALID_AMOUNT_MESSAGE);
      }
      throw err;
    }

    const to = body.to || user;
    const nativeTo = body.nativeTo || user;

    let payAmount;
    let quoteSource;
    let poolFee;
    let minAmountOut;
    let swapData;

    if (routerMode === "uniswap-v3") {
      ({ payAmount, quoteSource, poolFee } = await readUniswapV3Out(tokenIn, amountSwap));
      if (payAmount <= 0n) {
        throw fail(400, "amount_too_small", AMOUNT_TOO_SMALL_MESSAGE);
      }
      minAmountOut = slipMinAmountOut(payAmount);
      // Recipient MUST be GasRescueSwap so it receives WETH, calls weth.withdraw, and checks minAmountOut (SCA P-2).
      swapData = encodeSwapRouter02ExactInputSingle({
        tokenIn,
        tokenOut: wethAddress,
        fee: poolFee,
        recipient: swap,
        amountIn: amountSwap,
        amountOutMinimum: minAmountOut,
        sqrtPriceLimitX96: 0n,
      });
    } else {
      swapData = encodeSwapData(tokenIn, amountSwap, nativeTo);
      ({ payAmount, quoteSource } = await readDemoNativeOut(amountSwap));
      if (payAmount <= 0n) {
        throw fail(400, "amount_too_small", AMOUNT_TOO_SMALL_MESSAGE);
      }
      let routerEth;
      try {
        routerEth = await publicClient.getBalance({
          address: /** @type {`0x${string}`} */ (router),
        });
      } catch (err) {
        throw upstream(log, err);
      }
      if (routerEth < payAmount) {
        throw fail(502, "quote_unavailable", QUOTE_UNAVAILABLE_MESSAGE);
      }
      minAmountOut = slipMinAmountOut(payAmount);
    }

    const pathHash = keccak256(swapData);
    const slippageBps = 100;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);
    const nonce = await nonceStore.reserve(user, { ttlMs: 30 * 60 * 1000 });
    const quote = {
      quoteId: pathHash.slice(0, 18),
      chainId: parsed.chainId,
      tokenIn,
      tokenSymbol: String(tokenSymbol),
      tokenDecimals: Number(tokenDecimals),
      user,
      amountIn: amountIn.toString(),
      amountSwap: amountSwap.toString(),
      feeAmount: feeAmount.toString(),
      feeTo,
      to,
      nativeTo,
      amountOut: payAmount.toString(),
      minAmountOut: minAmountOut.toString(),
      slippageBps,
      quoteSource,
      ...(poolFee !== undefined ? { poolFee } : {}),
      amountRemainder: amountRemainder.toString(),
      router,
      pathHash,
      swapData,
      deadline: deadline.toString(),
      nonce: nonce.toString(),
      nonceReserved: true,
      live: true,
      stubRpc: false,
      swap,
      relayer: relayerAddress,
    };
    await rescueLog.append({ event: "quote", ...quote });
    return quote;
  };
}
