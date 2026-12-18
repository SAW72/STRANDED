import { http as viemHttp } from "viem";

export const DEFAULT_RPC_TIMEOUT_MS = 3500;
export const DEFAULT_HEALTH_RPC_TIMEOUT_MS = 2500;
export const MIN_RPC_TIMEOUT_MS = 100;
export const MAX_RPC_TIMEOUT_MS = 30000;

export class RpcTimeoutError extends Error {
  /**
   * @param {string} label
   * @param {number} timeoutMs
   */
  constructor(label, timeoutMs) {
    super(`rpc_timeout: ${label} exceeded ${timeoutMs}ms`);
    this.name = "RpcTimeoutError";
    this.code = "ETIMEDOUT";
    this.error = "rpc_timeout";
    this.status = 503;
    this.timeoutMs = timeoutMs;
    this.label = label;
  }
}

/**
 * Parse a bounded positive integer timeout in ms.
 * @param {unknown} value
 * @param {number} [fallback]
 */
export function parseRpcTimeoutMs(value, fallback = DEFAULT_RPC_TIMEOUT_MS) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_RPC_TIMEOUT_MS, Math.max(MIN_RPC_TIMEOUT_MS, Math.floor(n)));
}

/**
 * Parse health-check RPC timeout, capped so /health never stalls past Render's 5s timeout.
 * @param {unknown} value
 * @param {number} [rpcTimeoutMs]
 */
export function parseHealthRpcTimeoutMs(value, rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
  const cap = Math.min(4000, Math.max(MIN_RPC_TIMEOUT_MS, Number(rpcTimeoutMs) || DEFAULT_RPC_TIMEOUT_MS));
  const parsed = parseRpcTimeoutMs(value, Math.min(DEFAULT_HEALTH_RPC_TIMEOUT_MS, cap));
  return Math.min(parsed, cap);
}

/**
 * Race a promise or thunk against a strict timeout so an upstream RPC hang cannot stall a request.
 * @template T
 * @param {Promise<T> | (() => Promise<T>)} promiseOrFn
 * @param {number} [timeoutMs]
 * @param {string} [label]
 * @returns {Promise<T>}
 */
export async function withRpcTimeout(promiseOrFn, timeoutMs = DEFAULT_RPC_TIMEOUT_MS, label = "rpc") {
  const ms = parseRpcTimeoutMs(timeoutMs, DEFAULT_RPC_TIMEOUT_MS);
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new RpcTimeoutError(label, ms));
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    const work = typeof promiseOrFn === "function" ? Promise.resolve().then(promiseOrFn) : Promise.resolve(promiseOrFn);
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Build a viem HTTP transport with a bounded timeout and retryCount: 0 so our
 * single retry layer (retry.mjs) owns retries.
 * @param {string} rpcUrl
 * @param {{ timeoutMs?: number, fetchOptions?: RequestInit }} [opts]
 */
export function createBoundedTransport(rpcUrl, opts = {}) {
  const timeout = parseRpcTimeoutMs(opts.timeoutMs, DEFAULT_RPC_TIMEOUT_MS);
  const fetchOptions = {
    ...(opts.fetchOptions || {}),
    headers: {
      "User-Agent": "stranded-relayer/1.0",
      ...((opts.fetchOptions && opts.fetchOptions.headers) || {}),
    },
  };
  return viemHttp(rpcUrl, {
    timeout,
    retryCount: 0,
    fetchOptions,
  });
}

/**
 * Build a bounded liveStatus probe for /health so an upstream RPC hang never stalls /health.
 * @param {object} deps
 * @param {{ getBlockNumber: Function, getChainId: Function, getCode: Function }} deps.publicClient
 * @param {string} deps.swap
 * @param {string} deps.relayerAddress
 * @param {number} deps.chainId
 * @param {number} [deps.healthTimeoutMs]
 * @param {() => boolean} [deps.pointsHook]
 */
export function createLiveStatus(deps) {
  const {
    publicClient,
    swap,
    relayerAddress,
    chainId,
    healthTimeoutMs = DEFAULT_HEALTH_RPC_TIMEOUT_MS,
    pointsHook = () => false,
  } = deps;

  return async function liveStatus() {
    try {
      const [blockNumber, liveChainId, bytecode] = await withRpcTimeout(
        () =>
          Promise.all([
            publicClient.getBlockNumber(),
            publicClient.getChainId(),
            publicClient.getCode({ address: /** @type {`0x${string}`} */ (swap) }),
          ]),
        healthTimeoutMs,
        "health",
      );
      return {
        ok: true,
        live: true,
        stubRpc: false,
        chainId: Number(liveChainId),
        blockNumber: blockNumber.toString(),
        swap,
        swapCode: Boolean(bytecode && bytecode !== "0x"),
        relayer: relayerAddress,
        rpc: "live",
        pointsHook: Boolean(pointsHook()),
      };
    } catch (err) {
      const isTimeout = Boolean(err && (err.code === "ETIMEDOUT" || err.name === "RpcTimeoutError"));
      return {
        ok: true,
        live: false,
        stubRpc: false,
        chainId: Number(chainId),
        swap,
        swapCode: false,
        relayer: relayerAddress,
        rpc: "degraded",
        rpcError: isTimeout ? "rpc_timeout" : "rpc_unreachable",
        pointsHook: Boolean(pointsHook()),
      };
    }
  };
}
