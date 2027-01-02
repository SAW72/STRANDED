import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  parseEther,
  parseSignature,
  parseUnits,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createRelayerApp } from "../app.mjs";
import { createKillSwitch } from "../killSwitch.mjs";
import { createNonceStore } from "../nonceStore.mjs";
import { createBuildQuote } from "../quote.mjs";
import { rescueAbi } from "../rescueAbi.mjs";
import { assertFeeRecipient, createSanctionsScreening } from "../sanctions/screening.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");

const RUN_FORK = process.env.RUN_BASE_FORK_TEST === "1";
const BASE_RPC_URL = process.env.BASE_MAINNET_RPC_URL || "https://mainnet.base.org";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const BASE_ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const BASE_QUOTER = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const CANONICAL_PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
// Base USDC whale (Base Bridge / Circle reserve or Aave V3 Base USDC aToken pool)
const USDC_WHALES = [
  "0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A",
  "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB",
  "0x20FE51A9229EEf2cF8Ad9E89d91CAb9312cF3b7A",
];

// Throwaway local-only test keys (never used on any live network)
const OWNER_PK = generatePrivateKey();
const RELAYER_PK = generatePrivateKey();
const USER_PK = generatePrivateKey();
const FEE_TO = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // anvil #3

const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "o", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function waitForAnvil(rpcUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json.result) return Number(BigInt(json.result));
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("anvil fork did not become ready in time");
}

test(
  "Base mainnet Anvil fork: real Base USDC rescue through POST /v1/quotes and POST /v1/rescues returns 200",
  { skip: !RUN_FORK, timeout: 120_000 },
  async () => {
    const anvilBin = process.env.ANVIL_BIN || "anvil";
    const port = await getFreePort();
    const rpcUrl = `http://127.0.0.1:${port}`;
    const anvil = spawn(
      anvilBin,
      ["--fork-url", BASE_RPC_URL, "--port", String(port), "--chain-id", "8453", "--silent"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let server;
    let sanctions;
    try {
      const chainId = await waitForAnvil(rpcUrl);
      assert.equal(chainId, 8453);

      const transport = http(rpcUrl, { timeout: 20_000 });
      const publicClient = createPublicClient({ chain: base, transport });
      const ownerAcc = privateKeyToAccount(OWNER_PK);
      const relayerAcc = privateKeyToAccount(RELAYER_PK);
      const userAcc = privateKeyToAccount(USER_PK);

      const ownerWallet = createWalletClient({ account: ownerAcc, chain: base, transport });
      const relayerWallet = createWalletClient({ account: relayerAcc, chain: base, transport });

      // Zero out throwaway user ETH balance to prove true 0-ETH rescue
      await publicClient.request({ method: "anvil_setBalance", params: [ownerAcc.address, "0x8ac7230489e80000"] });
      await publicClient.request({ method: "anvil_setBalance", params: [relayerAcc.address, "0x8ac7230489e80000"] });
      await publicClient.request({ method: "anvil_setBalance", params: [userAcc.address, "0x0"] });
      assert.equal(await publicClient.getBalance({ address: userAcc.address }), 0n);

      // Deploy compiled GasRescueSwap on the local Base mainnet fork (never broadcast to live network)
      const artifact = JSON.parse(readFileSync(join(REPO_ROOT, "out", "GasRescueSwap.sol", "GasRescueSwap.json"), "utf8"));
      const deployHash = await ownerWallet.deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode.object,
        args: [ownerAcc.address, relayerAcc.address, BASE_WETH, CANONICAL_PERMIT2, [8453n]],
      });
      const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
      const swapAddr = deployReceipt.contractAddress;
      assert.ok(swapAddr);

      // Owner allowlists Base SwapRouter02 and Base native USDC
      const h1 = await ownerWallet.writeContract({
        address: swapAddr,
        abi: artifact.abi,
        functionName: "setRouterAllowed",
        args: [BASE_ROUTER, true],
      });
      const h2 = await ownerWallet.writeContract({
        address: swapAddr,
        abi: artifact.abi,
        functionName: "setEip2612Token",
        args: [BASE_USDC, true],
      });
      await Promise.all([
        publicClient.waitForTransactionReceipt({ hash: h1 }),
        publicClient.waitForTransactionReceipt({ hash: h2 }),
      ]);

      // Fund 0-ETH user with 50 Base USDC on the local fork via whale impersonation
      const rescueAmount = parseUnits("50", 6);
      let funded = false;
      for (const whale of USDC_WHALES) {
        const wBal = await publicClient.readContract({
          address: BASE_USDC,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [whale],
        });
        if (wBal >= rescueAmount) {
          await publicClient.request({ method: "anvil_impersonateAccount", params: [whale] });
          await publicClient.request({ method: "anvil_setBalance", params: [whale, "0xde0b6b3a7640000"] });
          const txHash = await publicClient.request({
            method: "eth_sendTransaction",
            params: [
              {
                from: whale,
                to: BASE_USDC,
                data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [userAcc.address, rescueAmount] }),
              },
            ],
          });
          await publicClient.waitForTransactionReceipt({ hash: txHash });
          await publicClient.request({ method: "anvil_stopImpersonatingAccount", params: [whale] });
          funded = true;
          break;
        }
      }
      assert.equal(funded, true, "expected at least one Base USDC whale with >= 50 USDC");

      // Start real relayer HTTP app with Uniswap V3 quoting + OFAC sanctions screening + FEE_TO pin
      const nonceStore = createNonceStore({ isNonceUsed: async () => false });
      const buildQuote = createBuildQuote({
        publicClient,
        nonceStore,
        rescueLog: { append: async () => {} },
        tokenAddress: BASE_USDC,
        feeTo: FEE_TO,
        router: BASE_ROUTER,
        swap: swapAddr,
        relayerAddress: relayerAcc.address,
        chainId: 8453,
        routerMode: "uniswap-v3",
        wethAddress: BASE_WETH,
        quoterAddress: BASE_QUOTER,
      });

      sanctions = createSanctionsScreening({
        env: { SANCTIONS_REFRESH: "0", SANCTIONS_MAX_AGE_HOURS: "87600" },
        rescueLog: { append: async () => {} },
        tokenAddress: BASE_USDC,
      });
      await sanctions.start();

      const submitRescue = async (body) => {
        const raw = body.order;
        const order = {
          user: raw.user,
          tokenIn: raw.tokenIn,
          amountIn: BigInt(raw.amountIn),
          feeAmount: BigInt(raw.feeAmount),
          feeTo: raw.feeTo,
          amountSwap: BigInt(raw.amountSwap),
          minAmountOut: BigInt(raw.minAmountOut),
          to: raw.to,
          nativeTo: raw.nativeTo,
          router: raw.router,
          pathHash: raw.pathHash,
          chainId: BigInt(raw.chainId),
          deadline: BigInt(raw.deadline),
          nonce: BigInt(raw.nonce),
        };
        assertFeeRecipient(order, FEE_TO);
        assert.equal(keccak256(body.swapData), order.pathHash);
        const txHash = await relayerWallet.writeContract({
          address: swapAddr,
          abi: rescueAbi,
          functionName: "rescueWithPermit",
          args: [order, body.orderSignature, Number(body.v), body.r, body.s, body.swapData],
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
        assert.equal(receipt.status, "success");
        return { ok: true, txHash };
      };

      server = createRelayerApp({
        killSwitch: createKillSwitch({ supportedChains: [8453] }),
        allowedOrigins: ["http://localhost:5173"],
        liveStatus: async () => ({ ok: true, chainId: 8453, sanctions: sanctions.status() }),
        buildQuote: async (body) => {
          await sanctions.screenQuote(body, "POST /v1/quotes");
          return buildQuote(body);
        },
        submitRescue: async (body) => {
          await sanctions.screenRescue(body, "POST /v1/rescues");
          return submitRescue(body);
        },
        chainId: 8453,
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const relayerUrl = `http://127.0.0.1:${server.address().port}`;

      // 1. POST /v1/quotes on Base (8453)
      const qRes = await fetch(`${relayerUrl}/v1/quotes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user: userAcc.address,
          tokenIn: BASE_USDC,
          amountIn: rescueAmount.toString(),
          chainId: 8453,
        }),
      });
      assert.equal(qRes.status, 200);
      const quote = await qRes.json();
      assert.equal(quote.chainId, 8453);
      assert.equal(quote.router.toLowerCase(), BASE_ROUTER.toLowerCase());
      assert.equal(quote.swapData.slice(0, 10), "0x04e45aaf");
      assert.equal(BigInt(quote.feeAmount), parseUnits("0.5", 6)); // 1% of 50 USDC

      // 2. Sign EIP-712 Order + EIP-2612 Permit on Base USDC with 0-ETH user
      const order = {
        user: userAcc.address,
        tokenIn: quote.tokenIn,
        amountIn: BigInt(quote.amountIn),
        feeAmount: BigInt(quote.feeAmount),
        feeTo: quote.feeTo,
        amountSwap: BigInt(quote.amountSwap),
        minAmountOut: BigInt(quote.minAmountOut),
        to: quote.to,
        nativeTo: quote.nativeTo,
        router: quote.router,
        pathHash: quote.pathHash,
        chainId: BigInt(quote.chainId),
        deadline: BigInt(quote.deadline),
        nonce: BigInt(quote.nonce),
      };

      const orderSignature = await userAcc.signTypedData({
        domain: { name: "StewardGasRescue", version: "1", chainId: 8453, verifyingContract: swapAddr },
        types: {
          Order: [
            { name: "user", type: "address" },
            { name: "tokenIn", type: "address" },
            { name: "amountIn", type: "uint256" },
            { name: "feeAmount", type: "uint256" },
            { name: "feeTo", type: "address" },
            { name: "amountSwap", type: "uint256" },
            { name: "minAmountOut", type: "uint256" },
            { name: "to", type: "address" },
            { name: "nativeTo", type: "address" },
            { name: "router", type: "address" },
            { name: "pathHash", type: "bytes32" },
            { name: "chainId", type: "uint256" },
            { name: "deadline", type: "uint256" },
            { name: "nonce", type: "uint256" },
          ],
        },
        primaryType: "Order",
        message: order,
      });

      const [usdcName, usdcVersion, permitNonce] = await Promise.all([
        publicClient.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "name" }),
        publicClient.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "version" }),
        publicClient.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "nonces", args: [userAcc.address] }),
      ]);

      const permitSigRaw = await userAcc.signTypedData({
        domain: { name: usdcName, version: usdcVersion, chainId: 8453, verifyingContract: BASE_USDC },
        types: {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "Permit",
        message: {
          owner: userAcc.address,
          spender: swapAddr,
          value: order.amountIn,
          nonce: permitNonce,
          deadline: order.deadline,
        },
      });
      const parsedSig = parseSignature(permitSigRaw);
      const v = parsedSig.v ?? BigInt(parsedSig.yParity + 27);
      const { r, s } = parsedSig;

      // 3. POST /v1/rescues -> 200
      const feeBefore = await publicClient.readContract({
        address: BASE_USDC,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [FEE_TO],
      });
      const rRes = await fetch(`${relayerUrl}/v1/rescues`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          order: {
            ...order,
            amountIn: order.amountIn.toString(),
            feeAmount: order.feeAmount.toString(),
            amountSwap: order.amountSwap.toString(),
            minAmountOut: order.minAmountOut.toString(),
            chainId: order.chainId.toString(),
            deadline: order.deadline.toString(),
            nonce: order.nonce.toString(),
          },
          orderSignature,
          v: Number(v),
          r,
          s,
          swapData: quote.swapData,
        }),
      });
      assert.equal(rRes.status, 200);
      const rBody = await rRes.json();
      assert.equal(rBody.ok, true);
      assert.ok(rBody.txHash);

      // Verify on-chain settlement on local fork
      const userEthAfter = await publicClient.getBalance({ address: userAcc.address });
      const feeAfter = await publicClient.readContract({
        address: BASE_USDC,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [FEE_TO],
      });
      const swapDust = await publicClient.readContract({
        address: BASE_USDC,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [swapAddr],
      });
      assert.equal(userEthAfter >= order.minAmountOut, true, "0-ETH user received native ETH");
      assert.equal(feeAfter - feeBefore, order.feeAmount, "1% fee delivered to FEE_TO");
      assert.equal(swapDust, 0n, "zero dust left on GasRescueSwap");
    } finally {
      if (sanctions) sanctions.stop();
      if (server) await new Promise((r) => server.close(r));
      anvil.kill("SIGTERM");
    }
  },
);
