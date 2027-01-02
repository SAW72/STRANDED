import test from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData } from "viem";
import {
  SWAP_ROUTER_02_ABI,
  createBuildQuote,
  encodeSwapRouter02ExactInputSingle,
} from "../quote.mjs";
import {
  assertFeeRecipient,
  createSanctionsScreening,
  rescueAddresses,
} from "../sanctions/screening.mjs";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const BASE_ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const BASE_QUOTER = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const SWAP_CONTRACT = "0x1111111111111111111111111111111111111111";
const FEE_TO = "0x2222222222222222222222222222222222222222";
const USER = "0x3333333333333333333333333333333333333333";
const RELAYER = "0x4444444444444444444444444444444444444444";
// Known OFAC SDN address from bundled sdn-snapshot.json (Tornado Cash router)
const SANCTIONED = "0x0330070fd38ec3bb94f58fa55d40368271e9e54a";

test("createBuildQuote in uniswap-v3 mode builds exactInputSingle with recipient = GasRescueSwap (SCA P-2)", async () => {
  const seenTiers = [];
  const publicClient = {
    getCode: async () => "0x6001",
    readContract: async ({ functionName }) => {
      if (functionName === "balanceOf") return 100_000_000n; // 100 USDC
      if (functionName === "symbol") return "USDC";
      if (functionName === "decimals") return 6;
      throw new Error(`unexpected readContract: ${functionName}`);
    },
    simulateContract: async ({ args }) => {
      const fee = args[0].fee;
      seenTiers.push(fee);
      if (fee === 500) return { result: [4_500_000_000_000_000n, 0n, 0, 120000n] };
      if (fee === 3000) return { result: [4_200_000_000_000_000n, 0n, 0, 120000n] };
      throw new Error("no pool");
    },
  };

  const buildQuote = createBuildQuote({
    publicClient,
    nonceStore: { reserve: async () => 7n },
    rescueLog: { append: async () => {} },
    tokenAddress: BASE_USDC,
    feeTo: FEE_TO,
    router: BASE_ROUTER,
    swap: SWAP_CONTRACT,
    relayerAddress: RELAYER,
    chainId: 8453,
    routerMode: "uniswap-v3",
    wethAddress: BASE_WETH,
    quoterAddress: BASE_QUOTER,
  });

  const q = await buildQuote({ user: USER, tokenIn: BASE_USDC, amountIn: "50000000", chainId: 8453 });
  assert.equal(q.chainId, 8453);
  assert.equal(q.quoteSource, "uniswap-v3-quoter-v2");
  assert.equal(q.poolFee, 500);
  assert.equal(q.feeAmount, "500000"); // 1%
  assert.equal(q.swapData.slice(0, 10), "0x04e45aaf");

  const decoded = decodeFunctionData({ abi: SWAP_ROUTER_02_ABI, data: q.swapData });
  assert.equal(decoded.functionName, "exactInputSingle");
  const p = decoded.args[0];
  assert.equal(p.tokenIn.toLowerCase(), BASE_USDC.toLowerCase());
  assert.equal(p.tokenOut.toLowerCase(), BASE_WETH.toLowerCase());
  assert.equal(p.recipient.toLowerCase(), SWAP_CONTRACT.toLowerCase());
  assert.equal(p.amountOutMinimum, BigInt(q.minAmountOut));
  assert.equal(seenTiers.includes(500), true);
});

test("createBuildQuote in uniswap-v3 mode returns 502 quote_unavailable when all fee tiers fail", async () => {
  const publicClient = {
    getCode: async () => "0x6001",
    readContract: async ({ functionName }) => {
      if (functionName === "balanceOf") return 100_000_000n;
      if (functionName === "symbol") return "USDC";
      if (functionName === "decimals") return 6;
      return 0n;
    },
    simulateContract: async () => {
      throw new Error("pool missing");
    },
  };
  const buildQuote = createBuildQuote({
    publicClient,
    nonceStore: { reserve: async () => 1n },
    rescueLog: { append: async () => {} },
    tokenAddress: BASE_USDC,
    feeTo: FEE_TO,
    router: BASE_ROUTER,
    swap: SWAP_CONTRACT,
    relayerAddress: RELAYER,
    chainId: 8453,
    routerMode: "uniswap-v3",
    wethAddress: BASE_WETH,
    quoterAddress: BASE_QUOTER,
  });

  await assert.rejects(
    () => buildQuote({ user: USER, tokenIn: BASE_USDC, amountIn: "50000000", chainId: 8453 }),
    (err) => err && err.status === 502 && err.error === "quote_unavailable",
  );
});

test("sanctions screening decodes SwapRouter02 exactInputSingle, blocks sanctioned recipient/tokens, and refuses unknown/corrupt calldata", async () => {
  const cleanSwapData = encodeSwapRouter02ExactInputSingle({
    tokenIn: BASE_USDC,
    tokenOut: BASE_WETH,
    fee: 500,
    recipient: SWAP_CONTRACT,
    amountIn: 5_000_000n,
    amountOutMinimum: 1_000_000_000_000n,
  });

  const addrs = rescueAddresses(
    {
      order: { user: USER, tokenIn: BASE_USDC, to: USER, nativeTo: USER, feeTo: FEE_TO },
      swapData: cleanSwapData,
    },
    { tokenAddress: BASE_USDC },
  );
  assert.equal(addrs.map((a) => a?.toLowerCase()).includes(BASE_WETH.toLowerCase()), true);
  assert.equal(addrs.map((a) => a?.toLowerCase()).includes(SWAP_CONTRACT.toLowerCase()), true);

  // Unknown selector refused
  assert.throws(
    () => rescueAddresses({ order: { user: USER }, swapData: "0xdeadbeef00000000" }),
    (err) => err && err.status === 400 && err.error === "unsupported_swap_data",
  );

  // Trailing garbage bytes on exactInputSingle refused (non-canonical)
  assert.throws(
    () => rescueAddresses({ order: { user: USER }, swapData: `${cleanSwapData}00` }),
    (err) => err && err.status === 400 && err.error === "invalid_swap_data",
  );

  // FEE_TO pin preserved
  assert.throws(
    () => assertFeeRecipient({ feeTo: USER }, FEE_TO),
    (err) => err && err.status === 400 && err.error === "fee_recipient_mismatch",
  );

  // Live screening blocks sanctioned recipient inside exactInputSingle calldata
  const sanctions = createSanctionsScreening({
    env: { SANCTIONS_REFRESH: "0", SANCTIONS_MAX_AGE_HOURS: "87600" },
    rescueLog: { append: async () => {} },
    tokenAddress: BASE_USDC,
  });
  await sanctions.start();
  try {
    // Clean passes
    await sanctions.screenRescue(
      {
        order: { user: USER, tokenIn: BASE_USDC, to: USER, nativeTo: USER, feeTo: FEE_TO },
        swapData: cleanSwapData,
      },
      "POST /v1/rescues",
    );

    // Sanctioned recipient in exactInputSingle blocked with 403
    const badRecipientData = encodeSwapRouter02ExactInputSingle({
      tokenIn: BASE_USDC,
      tokenOut: BASE_WETH,
      fee: 500,
      recipient: SANCTIONED,
      amountIn: 5_000_000n,
      amountOutMinimum: 1_000_000_000_000n,
    });
    await assert.rejects(
      () =>
        sanctions.screenRescue(
          {
            order: { user: USER, tokenIn: BASE_USDC, to: USER, nativeTo: USER, feeTo: FEE_TO },
            swapData: badRecipientData,
          },
          "POST /v1/rescues",
        ),
      (err) => err && err.status === 403 && err.error === "sanctioned_address",
    );
  } finally {
    sanctions.stop();
  }
});
