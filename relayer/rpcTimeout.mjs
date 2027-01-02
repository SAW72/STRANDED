import { custom as viemCustom, fallback as viemFallback, http as viemHttp } from "viem";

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
      const liveId = Number(liveChainId);
      if (liveId !== Number(chainId)) {
        return {
          ok: true,
          live: false,
          stubRpc: false,
          chainId: Number(chainId),
          liveChainId: liveId,
          swap,
          swapCode: false,
          relayer: relayerAddress,
          rpc: "degraded",
          rpcError: "chain_id_mismatch",
          pointsHook: Boolean(pointsHook()),
        };
      }
      return {
        ok: true,
        live: true,
        stubRpc: false,
        chainId: liveId,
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

/**
 * Redact path/query from an RPC URL so API keys in endpoint paths are never logged.
 * @param {string} rawUrl
 */
export function redactRpcUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return `${u.protocol}//${u.host}`;
  } catch {
    return "<invalid-rpc-url>";
  }
}

/**
 * Parse one or more RPC URLs from RPC_URLS, RPC_URL, and RPC_FALLBACK_URLS.
 * Deduplicates while preserving priority order. Never embeds secrets.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ defaultUrl?: string }} [opts]
 * @returns {string[]}
 */
export function parseRpcUrls(env = {}, opts = {}) {
  const candidates = [];
  const pushList = (raw) => {
    for (const part of String(raw ?? "").split(",")) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(trimmed);
    }
  };
  pushList(env.RPC_URLS);
  pushList(env.RPC_URL);
  pushList(env.RPC_FALLBACK_URLS);

  if (candidates.length === 0 && opts.defaultUrl) {
    candidates.push(String(opts.defaultUrl).trim());
  }

  const seen = new Set();
  const out = [];
  for (const url of candidates) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid RPC URL in configuration: ${redactRpcUrl(url)}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`RPC URL must use http or https: ${redactRpcUrl(url)}`);
    }
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  if (out.length === 0) {
    throw new Error("At least one RPC URL is required (set RPC_URLS or RPC_URL).");
  }
  return out;
}

/**
 * Build a failover viem transport across multiple bounded RPC endpoints.
 * Falls back to the single bounded transport when only one URL is configured.
 * @param {string | readonly string[]} rpcUrls
 * @param {{ timeoutMs?: number, fetchOptions?: RequestInit }} [opts]
 */
export class ChainIdMismatchError extends Error {
  /**
   * @param {string} redactedUrl
   * @param {number} expectedChainId
   * @param {number} actualChainId
   */
  constructor(redactedUrl, expectedChainId, actualChainId) {
    super(`rpc_chain_id_mismatch: ${redactedUrl} reported chain ${actualChainId}, expected ${expectedChainId}`);
    this.name = "ChainIdMismatchError";
    this.code = "CHAIN_ID_MISMATCH";
    this.expectedChainId = expectedChainId;
    this.actualChainId = actualChainId;
  }
}

/**
 * Wrap a bounded HTTP transport so it pins eth_chainId to expectedChainId before
 * serving any RPC request (F-5). A wrong-chain endpoint throws ChainIdMismatchError,
 * allowing viem fallback() to fail over to a matching endpoint instead of trusting it.
 * @param {string} rpcUrl
 * @param {{ expectedChainId: number, timeoutMs?: number, fetchOptions?: RequestInit }} opts
 */
export function createChainPinnedTransport(rpcUrl, opts) {
  const expected = Number(opts.expectedChainId);
  const baseFactory = createBoundedTransport(rpcUrl, opts);
  const redacted = redactRpcUrl(rpcUrl);
  let verifiedPromise = null;

  return (config) => {
    const inner = baseFactory(config);
    return viemCustom({
      async request({ method, params }) {
        if (method !== "eth_chainId") {
          if (!verifiedPromise) {
            verifiedPromise = (async () => {
              const hexId = await inner.request({ method: "eth_chainId", params: [] });
              const actual = Number(BigInt(hexId));
              if (actual !== expected) {
                throw new ChainIdMismatchError(redacted, expected, actual);
              }
              return actual;
            })().catch((err) => {
              verifiedPromise = null;
              throw err;
            });
          }
          await verifiedPromise;
        }
        const res = await inner.request({ method, params });
        if (method === "eth_chainId") {
          const actual = Number(BigInt(res));
          if (actual !== expected) {
            throw new ChainIdMismatchError(redacted, expected, actual);
          }
        }
        return res;
      },
    })(config);
  };
}

/**
 * Build a failover viem transport across multiple bounded RPC endpoints.
 * When expectedChainId is provided (F-5), every endpoint is pinned to that chain ID
 * and any wrong-chain response is refused and failed over.
 * @param {string | readonly string[]} rpcUrls
 * @param {{ expectedChainId?: number, timeoutMs?: number, fetchOptions?: RequestInit }} [opts]
 */
export function createFailoverTransport(rpcUrls, opts = {}) {
  const urls = Array.isArray(rpcUrls) ? rpcUrls : [rpcUrls];
  if (urls.length === 0) {
    throw new Error("createFailoverTransport requires at least one RPC URL");
  }
  const makeOne = (url) =>
    opts.expectedChainId !== undefined && opts.expectedChainId !== null
      ? createChainPinnedTransport(url, { ...opts, expectedChainId: Number(opts.expectedChainId) })
      : createBoundedTransport(url, opts);

  if (urls.length === 1) {
    return makeOne(urls[0]);
  }
  const transports = urls.map(makeOne);
  return viemFallback(transports, {
    rank: false,
    retryCount: 0,
  });
}
