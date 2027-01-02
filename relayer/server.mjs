import { createPublicClient, createWalletClient, encodeFunctionData, keccak256, parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createAlertMonitor, parseAlertConfig } from "./alerts.mjs";
import { getSupportedChainIds, parseNetworkMode, resolveChainConfig } from "./chains.mjs";
import { resolveDataDir } from "./dataDir.mjs";
import { createRelayerApp } from "./app.mjs";
import { parseTrustedProxyHops } from "./clientIp.mjs";
import {
  INVALID_AMOUNT_MESSAGE,
  MISSING_USER_MESSAGE,
  PATH_MISMATCH_MESSAGE,
  ROUTER_NOT_ALLOWED_MESSAGE,
  asBroadcastFailure,
  fail,
  logSimulationFailure,
  simulationFailure,
} from "./httpError.mjs";
import {
  PERMIT_NONCE_STATUS,
  checkPermitNonceConsumed,
  createIdempotencyStore,
  withRescueIntentClaim,
} from "./idempotencyStore.mjs";
import {
  createKillSwitch,
  parseChainKillSwitches,
  parseEnvFlag,
} from "./killSwitch.mjs";
import { createNonceStore } from "./nonceStore.mjs";
import { createBuildQuote, encodeSwapData } from "./quote.mjs";
import { rescueAbi } from "./rescueAbi.mjs";
import {
  deliverPointsNotify,
  findTxAtNonce,
  notePointsReceiptReplacement,
  pointsMinConfirmations,
  pointsPushEnabled,
  schedulePointsNotify,
  schedulePointsRetry,
} from "./points/notify.mjs";
import { createRescueLog, orderLogSummary } from "./rescueLog.mjs";
import { assertFeeRecipient, createSanctionsScreening } from "./sanctions/screening.mjs";
import { createRescueLimiter, parseRescueLimitConfig } from "./rescueLimit.mjs";
import {
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_ATTEMPTS,
  isAlreadyKnownError,
  isNonceRetryError,
  isUnderpricedError,
  withBroadcastRetry,
} from "./retry.mjs";
import {
  createFailoverTransport,
  createLiveStatus,
  parseHealthRpcTimeoutMs,
  parseRpcTimeoutMs,
  parseRpcUrls,
  redactRpcUrl,
  withRpcTimeout,
} from "./rpcTimeout.mjs";

if (process.env.RELAYER_KEY_FILE || process.env.RELAYER_PRIVATE_KEY_FILE) {
  console.error("Key files are forbidden. Export RELAYER_PRIVATE_KEY in the process environment only.");
  process.exit(1);
}

function relayerPrivateKey() {
  const raw = String(process.env.RELAYER_PRIVATE_KEY || "")
    .trim()
    .replace(/^['"]|['"]$/g, "");
  if (!raw) {
    console.error("RELAYER_PRIVATE_KEY is missing -- set it in the process environment. Do not read a key file.");
    process.exit(1);
  }
  const hex = raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    console.error("RELAYER_PRIVATE_KEY must be hex. Do not paste an address or mnemonic.");
    process.exit(1);
  }
  if (hex.length === 40) {
    console.error("RELAYER_PRIVATE_KEY looks like an address (20 bytes). Paste the 32-byte private key.");
    process.exit(1);
  }
  if (hex.length !== 64) {
    console.error(`RELAYER_PRIVATE_KEY must be 32 bytes (64 hex chars), got ${hex.length} hex chars.`);
    process.exit(1);
  }
  return /** @type {`0x${string}`} */ (`0x${hex}`);
}

const SWAP = process.env.GAS_RESCUE_SWAP_ADDRESS;
const NETWORK_MODE = parseNetworkMode(process.env.NETWORK_MODE);
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
const FEE_TO = process.env.FEE_TO;
const ROUTER = process.env.ROUTER_ADDRESS;
const CHAIN_ID = Number(process.env.CHAIN_ID || (typeof NETWORK_MODE !== "undefined" && NETWORK_MODE === "mainnet" ? 8453 : 421614));
const RPC_TIMEOUT_MS = parseRpcTimeoutMs(process.env.RPC_TIMEOUT_MS);
const HEALTH_RPC_TIMEOUT_MS = parseHealthRpcTimeoutMs(process.env.HEALTH_RPC_TIMEOUT_MS, RPC_TIMEOUT_MS);
// DEMO_TOKEN overrides TOKEN_ADDRESS after H1. Unset, TOKEN_ADDRESS (live GRTT) stays the demo token.
const TOKEN = process.env.DEMO_TOKEN || process.env.TOKEN_ADDRESS;
const DATA_DIR_INFO = resolveDataDir(process.env);
const DATA_DIR = DATA_DIR_INFO.path;
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || "").trim();
const BROADCAST_MAX_ATTEMPTS = Number(process.env.BROADCAST_MAX_ATTEMPTS || DEFAULT_MAX_ATTEMPTS);
const BROADCAST_RETRY_BASE_MS = Number(process.env.BROADCAST_RETRY_BASE_MS || DEFAULT_BASE_DELAY_MS);
const TRUSTED_PROXY_HOPS = parseTrustedProxyHops(process.env.TRUSTED_PROXY_HOPS);
// Unset means the defaults in parseRescueLimitConfig (1 wallet / 3 per IP / 4h).
const RESCUE_LIMITS = parseRescueLimitConfig(process.env);
const ALLOWED_ORIGINS = [
  process.env.CORS_ORIGINS || "http://localhost:5173,http://127.0.0.1:5173",
  process.env.APP_ORIGIN || "",
]
  .join(",")
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

if (!SWAP || !FEE_TO || !ROUTER) {
  console.error("GAS_RESCUE_SWAP_ADDRESS, FEE_TO, ROUTER_ADDRESS required");
  process.exit(1);
}

let chainConfig;
try {
  chainConfig = resolveChainConfig(CHAIN_ID, { networkMode: NETWORK_MODE });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const SUPPORTED_CHAINS = getSupportedChainIds(NETWORK_MODE);

let RPC_URLS;
try {
  RPC_URLS = parseRpcUrls(process.env, { defaultUrl: chainConfig.defaultRpcUrl });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const account = privateKeyToAccount(relayerPrivateKey());

const transport = createFailoverTransport(RPC_URLS, {
  expectedChainId: CHAIN_ID,
  timeoutMs: RPC_TIMEOUT_MS,
  fetchOptions: {
    headers: { "User-Agent": "stranded-relayer/1.0" },
  },
});
const publicClient = createPublicClient({ chain: chainConfig.viemChain, transport });
const walletClient = createWalletClient({
  account,
  chain: chainConfig.viemChain,
  transport,
});

const usedNoncesAbi = [
  {
    type: "function",
    name: "usedNonces",
    stateMutability: "view",
    inputs: [
      { name: "user", type: "address" },
      { name: "nonce", type: "uint256" },
    ],
    outputs: [{ name: "used", type: "bool" }],
  },
];

const killSwitch = createKillSwitch({
  initial: parseEnvFlag(process.env.KILL_SWITCH),
  initialChains: parseChainKillSwitches(process.env, SUPPORTED_CHAINS),
  supportedChains: SUPPORTED_CHAINS,
  dataDir: DATA_DIR,
});
const idempotencyStore = createIdempotencyStore({ dataDir: DATA_DIR });
const rescueLog = createRescueLog({ dataDir: DATA_DIR });
// OFAC SDN screening. Loads the bundled or last refreshed list and refreshes daily.
const sanctions = createSanctionsScreening({ dataDir: DATA_DIR, rescueLog, tokenAddress: TOKEN });
await sanctions.start();

function readUsedNonce(user, nonce) {
  return withRpcTimeout(
    () =>
      publicClient.readContract({
        address: /** @type {`0x${string}`} */ (SWAP),
        abi: usedNoncesAbi,
        functionName: "usedNonces",
        args: [/** @type {`0x${string}`} */ (user), nonce],
      }),
    RPC_TIMEOUT_MS,
    "usedNonces",
  );
}

const nonceStore = createNonceStore({
  isNonceUsed: (user, nonce) => readUsedNonce(user, nonce),
});

const baseLiveStatus = createLiveStatus({
  publicClient,
  swap: SWAP,
  relayerAddress: account.address,
  chainId: CHAIN_ID,
  healthTimeoutMs: HEALTH_RPC_TIMEOUT_MS,
});

const ALERT_CONFIG = parseAlertConfig(process.env, { networkMode: NETWORK_MODE });
const alertMonitor = createAlertMonitor({
  publicClient,
  relayerAddress: account.address,
  chainId: CHAIN_ID,
  minBalanceWei: ALERT_CONFIG.minBalanceWei,
  stuckTxAgeMs: ALERT_CONFIG.stuckTxAgeMs,
  cooldownMs: ALERT_CONFIG.cooldownMs,
  webhookUrl: ALERT_CONFIG.webhookUrl,
  webhookTimeoutMs: ALERT_CONFIG.webhookTimeoutMs,
});

async function liveStatus() {
  return {
    ...(await baseLiveStatus()),
    networkMode: NETWORK_MODE,
    chainName: chainConfig.name,
    rpcEndpoints: RPC_URLS.length,
    pointsHook: pointsPushEnabled(process.env),
    alerts: alertMonitor.status(),
    sanctions: sanctions.status(),
  };
}

const buildQuote = createBuildQuote({
  publicClient,
  nonceStore,
  rescueLog,
  tokenAddress: TOKEN,
  feeTo: FEE_TO,
  router: ROUTER,
  swap: SWAP,
  relayerAddress: account.address,
  chainId: CHAIN_ID,
  routerMode: NETWORK_MODE === "mainnet" ? "uniswap-v3" : "demo",
  wethAddress: process.env.WETH_ADDRESS || chainConfig.weth || "",
  quoterAddress: process.env.QUOTER_V2_ADDRESS || chainConfig.quoterV2 || "",
  poolFee: process.env.UNISWAP_POOL_FEE ? Number(process.env.UNISWAP_POOL_FEE) : undefined,
});

function asOrder(raw) {
  try {
    if (!raw || typeof raw !== "object") {
      throw fail(400, "missing_user", MISSING_USER_MESSAGE);
    }
    return {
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
  } catch (err) {
    if (err && err.error && Number.isInteger(err.status)) throw err;
    throw fail(400, "invalid_amount", INVALID_AMOUNT_MESSAGE);
  }
}

async function readSentBlock() {
  for (let i = 0; i < 3; i += 1) {
    try {
      const head = await withRpcTimeout(() => publicClient.getBlockNumber(), RPC_TIMEOUT_MS, "getBlockNumber");
      if (typeof head === "bigint" && head > 0n) return head.toString();
    } catch {
      /* the next try, or leave the block unset */
    }
  }
  return "";
}

async function signRescue(txData) {
  const request = await withRpcTimeout(
    () =>
      walletClient.prepareTransactionRequest({
        account,
        to: /** @type {`0x${string}`} */ (SWAP),
        data: txData,
      }),
    RPC_TIMEOUT_MS,
    "prepareTransactionRequest",
  );
  const serialized = await walletClient.signTransaction(request);
  const parsed = parseTransaction(serialized);
  return { serialized, parsed, hash: keccak256(serialized) };
}

function simulateRescue(args) {
  return withRpcTimeout(
    () =>
      publicClient.simulateContract({
        account,
        address: /** @type {`0x${string}`} */ (SWAP),
        abi: rescueAbi,
        functionName: "rescueWithPermit",
        args,
      }),
    RPC_TIMEOUT_MS,
    "simulateContract",
  );
}

function isReceiptNotFound(err) {
  const parts = [];
  const visit = (inner) => {
    if (!inner || typeof inner !== "object") return;
    for (const key of ["name", "shortMessage", "details", "message"]) {
      const value = inner[key];
      if (typeof value === "string" && value) parts.push(value);
    }
  };
  if (err && typeof err.walk === "function") {
    try {
      err.walk((inner) => {
        visit(inner);
        return false;
      });
    } catch {
      visit(err);
    }
  } else {
    visit(err);
  }
  const text = parts.join(" ").toLowerCase();
  return (
    text.includes("transactionreceiptnotfounderror") ||
    (text.includes("transaction receipt") && text.includes("could not be found"))
  );
}

function receiptSucceeded(receipt) {
  if (!receipt || typeof receipt !== "object") return false;
  const status = receipt.status;
  return status === "success" || status === "0x1" || status === 1;
}

/** A timed-out send can still be the tx that mined. Credit that hash instead of signing another. */
async function minedSignedRescue(signedForRequest) {
  for (const item of signedForRequest) {
    if (!item || typeof item.hash !== "string") continue;
    let receipt;
    try {
      receipt = await withRpcTimeout(
        () =>
          publicClient.getTransactionReceipt({
            hash: /** @type {`0x${string}`} */ (item.hash),
          }),
        RPC_TIMEOUT_MS,
        "getTransactionReceipt",
      );
    } catch (err) {
      if (isReceiptNotFound(err)) continue;
      throw err;
    }
    if (receiptSucceeded(receipt)) return item;
  }
  return null;
}

/** Fail-closed permit nonce check: returns "confirmed" | "pending" | "absent" (never false on RPC error). */
function permitNonceConsumed(user, nonce) {
  return checkPermitNonceConsumed({
    readUsedNonce,
    user,
    nonce,
    timeoutMs: RPC_TIMEOUT_MS,
  });
}

function callDigest(txData, user) {
  return {
    txSelector: txData.slice(0, 10),
    txInputHash: keccak256(txData),
    txUser: String(user || "").toLowerCase(),
  };
}

function retryLog(info) {
  console.error(
    "broadcast_retry",
    `attempt=${info.attempt}/${info.maxAttempts}`,
    `transient=${info.transient}`,
    `delayMs=${info.delayMs}`,
    info.message,
  );
}

async function submitRescue(body) {
  const started = Date.now();
  const summary = orderLogSummary(body);
  let attempts = 0;
  try {
    const order = asOrder(body.order);
    const swapData =
      body.swapData ||
      (typeof NETWORK_MODE !== "undefined" && NETWORK_MODE === "mainnet"
        ? (() => {
            throw fail(400, "invalid_swap_data", "The swap data isn't valid. Please get a new quote and try again.");
          })()
        : encodeSwapData(order.tokenIn, order.amountSwap, order.nativeTo));
    if (keccak256(swapData) !== order.pathHash) {
      throw fail(400, "path_mismatch", PATH_MISMATCH_MESSAGE);
    }
    if (order.router.toLowerCase() !== ROUTER.toLowerCase()) {
      throw fail(400, "router_not_allowed", ROUTER_NOT_ALLOWED_MESSAGE);
    }
    assertFeeRecipient(order, FEE_TO);
    order.feeTo = FEE_TO.trim();
    const args = [
      order,
      body.orderSignature,
      Number(body.v ?? body.permitV),
      body.r ?? body.permitR,
      body.s ?? body.permitS,
      swapData,
    ];
    const txData = encodeFunctionData({ abi: rescueAbi, functionName: "rescueWithPermit", args });
    const call = callDigest(txData, order.user);
    const intent = {
      chainId: Number(order.chainId || CHAIN_ID),
      user: order.user,
      nonce: order.nonce,
    };

    return await withRescueIntentClaim(
      {
        store: idempotencyStore,
        intent,
        orderDigest: call.txInputHash,
        getReceipt: (hash) =>
          publicClient.getTransactionReceipt({ hash: /** @type {`0x${string}`} */ (hash) }),
        isReceiptNotFound,
        receiptSucceeded,
        checkPermitNonce: permitNonceConsumed,
        timeoutMs: RPC_TIMEOUT_MS,
      },
      async (reconciled) => {
        if (reconciled.action === "return_confirmed") {
          markIdempotentConsumed(order.user, order.nonce);
          return { ok: true, txHash: reconciled.txHash, stubRpc: false, attempts: 0, idempotent: true };
        }

        try {
          await simulateRescue(args);
        } catch (err) {
          logSimulationFailure(err);
          throw simulationFailure(err);
        }
        const sentBlock = await readSentBlock();
        // Write-ahead durable pending record BEFORE signing or broadcasting.
        await idempotencyStore.recordPending(intent, {
          orderDigest: call.txInputHash,
          sentBlock,
          allowExistingPending: Boolean(reconciled.allowExistingPending),
        });

        const signedForRequest = [];
        let signed = null;
        let verifiedInclusion = false;
        const txHash = await withBroadcastRetry(
      async (attempt) => {
        attempts = attempt;
        if (!signed) {
          if (signedForRequest.length > 0) {
            const mined = await minedSignedRescue(signedForRequest);
            if (mined) {
              signed = mined;
              verifiedInclusion = true;
              return mined.hash;
            }
            const nonceStatus = await permitNonceConsumed(order.user, order.nonce);
            if (nonceStatus === PERMIT_NONCE_STATUS.CONFIRMED) {
              const used = { errorName: "UsedNonce", shortMessage: "UsedNonce" };
              logSimulationFailure(used);
              throw simulationFailure(used);
            }
            if (nonceStatus === PERMIT_NONCE_STATUS.PENDING) {
              // Fail closed on RPC error/timeout: never re-sign when nonce state is unknown.
              throw new Error("timeout: permit nonce state unknown; refusing to re-sign");
            }
            try {
              await simulateRescue(args);
            } catch (err) {
              logSimulationFailure(err);
              throw simulationFailure(err);
            }
          }
          signed = await signRescue(txData);
          signedForRequest.push(signed);
          await idempotencyStore.recordSignedHash(intent, signed.hash);
        }
        try {
          return await withRpcTimeout(
            () => walletClient.sendRawTransaction({ serializedTransaction: signed.serialized }),
            RPC_TIMEOUT_MS,
            "sendRawTransaction",
          );
        } catch (err) {
          if (isAlreadyKnownError(err)) return signed.hash;
          if (isNonceRetryError(err) || isUnderpricedError(err)) {
            const mined = await minedSignedRescue(signedForRequest);
            if (mined) {
              signed = mined;
              verifiedInclusion = true;
              return mined.hash;
            }
            signed = null;
          }
          throw err;
        }
      },
      {
        maxAttempts: BROADCAST_MAX_ATTEMPTS,
        baseDelayMs: BROADCAST_RETRY_BASE_MS,
        log: retryLog,
      },
    );
    if (verifiedInclusion) {
      await idempotencyStore.recordConfirmed(intent, { txHash, orderDigest: call.txInputHash });
      alertMonitor.clearPendingTx(txHash);
    } else {
      alertMonitor.trackPendingTx(txHash, {
        nonce: signed?.parsed?.nonce !== undefined && signed?.parsed?.nonce !== null ? signed.parsed.nonce.toString() : undefined,
      });
    }
    nonceStore.markConsumed(order.user, order.nonce);
    const parsed = signed.parsed;
    const txFrom = String(parsed.from || account.address);
    const txNonce = parsed.nonce === undefined || parsed.nonce === null ? undefined : parsed.nonce.toString();
    const txTo = parsed.to ? String(parsed.to) : String(SWAP);
    await rescueLog.append({
      event: "rescue_ok",
      ...summary,
      txHash,
      txFrom,
      txNonce,
      txTo,
      ...call,
      ...(sentBlock ? { sentBlock } : {}),
      attempts,
      ms: Date.now() - started,
    });
    // The queued job waits for a mined receipt before it posts.
    // The broadcast retry callback above must not call this.
    try {
      const queued = schedulePointsNotify({
        chainId: CHAIN_ID,
        txHash,
        txFrom,
        txNonce,
        txTo,
        ...call,
        ...(sentBlock ? { sentBlock } : {}),
        dataDir: DATA_DIR,
        env: process.env,
        confirmReceipt: confirmPointsReceipt,
        lookupNonce: lookupPointsNonce,
        getTx: readPointsTx,
      });
      if (queued.durable) await queued.durable;
    } catch {
      console.error("points_notify", "error");
    }
        return { ok: true, txHash, stubRpc: false, attempts };
      },
    );
  } catch (err) {
    const raw = `${err && err.error ? err.error : ""} ${err && err.revert ? err.revert : ""} ${err && err.shortMessage ? err.shortMessage : ""} ${err && err.message ? err.message : ""}`;
    if (/used[_ ]?nonce/i.test(raw)) {
      try {
        if (body.order?.user != null && body.order?.nonce != null) {
          nonceStore.markConsumed(body.order.user, body.order.nonce);
          await idempotencyStore.recordConfirmed({
            chainId: Number(body.order.chainId || CHAIN_ID),
            user: body.order.user,
            nonce: body.order.nonce,
          });
        }
      } catch {
        /* ignore */
      }
    }
    const pub = asBroadcastFailure(err);
    const revert = err && typeof err.revert === "string" ? err.revert.slice(0, 180) : undefined;
    await rescueLog.append({
      event: "rescue_error",
      ...summary,
      error: String(pub.error || "broadcast_failed"),
      revert,
      attempts,
      ms: Date.now() - started,
    });
    throw pub;
  }
}

function markIdempotentConsumed(user, nonce) {
  nonceStore.markConsumed(user, nonce);
}

const rescueLimiter = createRescueLimiter({
  dataDir: DATA_DIR,
  env: process.env,
  config: RESCUE_LIMITS,
});

const server = createRelayerApp({
  killSwitch,
  adminSecret: ADMIN_SECRET,
  allowedOrigins: ALLOWED_ORIGINS,
  liveStatus,
  buildQuote: async (body) => {
    await sanctions.screenQuote(body, "POST /v1/quotes");
    return buildQuote(body);
  },
  submitRescue: async (body) => {
    await sanctions.screenRescue(body, "POST /v1/rescues");
    return submitRescue(body);
  },
  rescueLimiter,
  chainId: CHAIN_ID,
  trustedProxyHops: TRUSTED_PROXY_HOPS,
});

function lookupPointsNonce(from, nonce, item) {
  return findTxAtNonce(publicClient, from, nonce, item || {});
}

function readPointsTx(hash) {
  return withRpcTimeout(() => publicClient.getTransaction({ hash }), RPC_TIMEOUT_MS, "getTransaction");
}

function confirmPointsReceipt(hash) {
  const depth = pointsMinConfirmations(process.env, hash);
  const budget = 20_000;
  const started = Date.now();
  const first = publicClient.waitForTransactionReceipt({
    hash,
    confirmations: 1,
    timeout: budget,
    onReplaced(response) {
      const job = notePointsReceiptReplacement(
        { chainId: CHAIN_ID, txHash: hash, dataDir: DATA_DIR },
        response,
      );
      void Promise.resolve(job).catch(() => {
        console.error("points_notify", "error");
      });
    },
  });
  if (depth <= 1) return first;
  return first.then((receipt) => {
    const left = budget - (Date.now() - started);
    const nextHash = receipt && receipt.transactionHash ? receipt.transactionHash : hash;
    return publicClient.waitForTransactionReceipt({
      hash: nextHash,
      confirmations: pointsMinConfirmations(process.env, hash),
      timeout: left > 0 ? left : 1,
    });
  });
}

await rescueLimiter.ready;
try {
  schedulePointsRetry({
    dataDir: DATA_DIR,
    env: process.env,
    confirmReceipt: confirmPointsReceipt,
    lookupNonce: lookupPointsNonce,
    getTx: readPointsTx,
  });
} catch {
  console.error("points_notify", "error");
}
const limitLabel = (value) => (value == null ? "off" : String(value));

// Completed tDEMO rescue on Arb Sepolia. The hook did not keep an outbox row
// for it, and a new Render disk does not keep rescues.jsonl.
const PROVEN_POINTS_TX = "0x044e4ba0a0a1712024acafd2c43ddeaeeec0e2b12183d87bdf4dc070eab9d68f";

function replayProvenPoints() {
  if (NETWORK_MODE !== "testnet" || CHAIN_ID !== 421614) return;
  if (process.env.QA_POINTS_TARGET) return;
  if (!pointsPushEnabled(process.env)) return;
  const job = deliverPointsNotify({
    chainId: 421614,
    txHash: PROVEN_POINTS_TX,
    dataDir: DATA_DIR,
    env: process.env,
    confirmReceipt: confirmPointsReceipt,
    lookupNonce: lookupPointsNonce,
    getTx: readPointsTx,
  });
  void Promise.resolve(job).catch(() => {
    console.error("points_notify", "error");
  });
}

server.listen(PORT, HOST, () => {
  console.log(
    `relayer listening on ${HOST}:${PORT} stubRpc=false swap=${SWAP} relayer=${account.address} mode=${NETWORK_MODE} chain=${CHAIN_ID} (${chainConfig.name}) rpcEndpoints=${RPC_URLS.length} (${RPC_URLS.map(redactRpcUrl).join(',')}) paused=${killSwitch.isPaused()} rpcTimeoutMs=${RPC_TIMEOUT_MS} dataDir=${DATA_DIR} walletLimit=${limitLabel(RESCUE_LIMITS.perWallet)} ipLimit=${limitLabel(RESCUE_LIMITS.perIp)} windowMs=${RESCUE_LIMITS.windowMs} trustedProxyHops=${TRUSTED_PROXY_HOPS} pointsHook=${pointsPushEnabled(process.env)}`,
  );
  alertMonitor.start(ALERT_CONFIG.pollIntervalMs);
  void alertMonitor.checkBalance();
  replayProvenPoints();
});
