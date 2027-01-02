import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionData, encodeFunctionData, toFunctionSelector } from "viem";
import { fail } from "../httpError.mjs";
import {
  OFAC_SDN_XML_URL,
  buildSnapshot,
  parseSdnXml,
  validateSnapshot,
} from "./parseSdn.mjs";

export const SANCTIONED_ADDRESS = "sanctioned_address";
export const SANCTIONS_LIST_UNAVAILABLE = "sanctions_list_unavailable";
export const SANCTIONED_MESSAGE = "This request can't be processed.";
export const SANCTIONS_UNAVAILABLE_MESSAGE =
  "Rescues are unavailable right now. Please try again later.";

export const DEFAULT_MAX_AGE_HOURS = 168;
export const DEFAULT_MIN_EVM_ADDRESSES = 50;
export const DEFAULT_REFRESH_HOURS = 24;
export const BUNDLED_SNAPSHOT = fileURLToPath(new URL("./sdn-snapshot.json", import.meta.url));

const HOUR_MS = 60 * 60 * 1000;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const OFAC_HOST = "sanctionslistservice.ofac.treas.gov";
// The official OFAC download answers GET with one redirect to OFAC's published-file storage.
const OFAC_PUBLISHED_HOST = "wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com";

function isHttpsHost(value, host) {
  if (typeof value !== "string") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== host || url.port || url.username || url.password) return null;
  return url;
}

/** Only the official OFAC HTTPS service may be configured as the list source. */
export function assertOfficialSourceUrl(value) {
  const url = isHttpsHost(value, OFAC_HOST);
  if (!url || url.hash) {
    const err = new Error("SANCTIONS_SOURCE_URL must be https on sanctionslistservice.ofac.treas.gov.");
    err.code = "sanctions_source_url_invalid";
    throw err;
  }
  return value;
}

const SWAP_DATA_ABI = [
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

function positiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function flagOff(raw) {
  return ["0", "off", "false", "no", "disabled"].includes(String(raw ?? "").trim().toLowerCase());
}

/** Read screening settings. Screening is always on; there is no off switch. */
export function parseSanctionsConfig(env = process.env, { dataDir = "./data" } = {}) {
  const refreshHours = positiveNumber(env.SANCTIONS_REFRESH_HOURS, DEFAULT_REFRESH_HOURS);
  return {
    snapshotPath: String(env.SANCTIONS_SNAPSHOT_PATH || "").trim() || join(dataDir, "sanctions", "sdn-snapshot.json"),
    bundledPath: String(env.SANCTIONS_BUNDLED_SNAPSHOT || "").trim() || BUNDLED_SNAPSHOT,
    sourceUrl: assertOfficialSourceUrl(String(env.SANCTIONS_SOURCE_URL || "").trim() || OFAC_SDN_XML_URL),
    maxAgeMs: positiveNumber(env.SANCTIONS_MAX_AGE_HOURS, DEFAULT_MAX_AGE_HOURS) * HOUR_MS,
    minEvmAddresses: Math.floor(positiveNumber(env.SANCTIONS_MIN_EVM_ADDRESSES, DEFAULT_MIN_EVM_ADDRESSES)),
    refreshIntervalMs: Math.min(refreshHours, 24 * 7) * HOUR_MS,
    refreshEnabled: !flagOff(env.SANCTIONS_REFRESH),
    downloadTimeoutMs: positiveNumber(env.SANCTIONS_DOWNLOAD_TIMEOUT_MS, 60000),
  };
}

function evmOrNull(value) {
  const s = String(value ?? "").trim();
  return EVM_ADDRESS.test(s) ? s.toLowerCase() : null;
}

const SWAP_EXACT_SELECTOR = toFunctionSelector(SWAP_DATA_ABI[0]).toLowerCase();
const EXACT_INPUT_SINGLE_SELECTOR = toFunctionSelector(SWAP_DATA_ABI[1]).toLowerCase();

function invalidSwapData() {
  return fail(400, "invalid_swap_data", "The swap data isn't valid. Please get a new quote and try again.");
}

/**
 * Decode supported swap calldata (demo swapExact or Uniswap V3 SwapRouter02 exactInputSingle)
 * for sanctions screening. Any unknown selector or unreadable/noncanonical calldata is refused.
 */
function decodeSwapDataAddresses(swapData) {
  // When omitted, server.mjs builds swapData from the order fields, which are screened.
  if (swapData === undefined || swapData === null || swapData === "") return [];
  if (typeof swapData !== "string") throw invalidSwapData();
  const data = swapData.toLowerCase();
  if (!/^0x[0-9a-f]+$/.test(data) || data.length < 10 || (data.length - 2) % 2 !== 0) throw invalidSwapData();
  const selector = data.slice(0, 10);
  if (selector !== SWAP_EXACT_SELECTOR && selector !== EXACT_INPUT_SINGLE_SELECTOR) {
    throw fail(400, "unsupported_swap_data", "This swap type isn't supported. Please get a new quote and try again.");
  }
  try {
    const decoded = decodeFunctionData({ abi: SWAP_DATA_ABI, data: /** @type {`0x${string}`} */ (data) });
    if (selector === SWAP_EXACT_SELECTOR) {
      if (decoded.functionName !== "swapExact" || !decoded.args) throw new Error("not swapExact");
      const canonical = encodeFunctionData({
        abi: SWAP_DATA_ABI,
        functionName: "swapExact",
        args: [decoded.args[0], decoded.args[1], decoded.args[2]],
      });
      if (canonical.toLowerCase() !== data) throw new Error("noncanonical swapData");
      return [decoded.args[0], decoded.args[2]];
    }
    if (decoded.functionName !== "exactInputSingle" || !decoded.args || !decoded.args[0]) {
      throw new Error("not exactInputSingle");
    }
    const p = decoded.args[0];
    const canonical = encodeFunctionData({
      abi: SWAP_DATA_ABI,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          fee: p.fee,
          recipient: p.recipient,
          amountIn: p.amountIn,
          amountOutMinimum: p.amountOutMinimum,
          sqrtPriceLimitX96: p.sqrtPriceLimitX96,
        },
      ],
    });
    if (canonical.toLowerCase() !== data) throw new Error("noncanonical exactInputSingle");
    return [p.tokenIn, p.tokenOut, p.recipient];
  } catch {
    throw invalidSwapData();
  }
}

/**
 * The parsed order must pay the rescue fee to the relayer's configured FEE_TO.
 * Refuses every submit when FEE_TO is unset or not an address.
 * @param {{ feeTo?: unknown }} order
 * @param {unknown} configuredFeeTo
 */
export function assertFeeRecipient(order, configuredFeeTo) {
  const expected = typeof configuredFeeTo === "string" ? evmOrNull(configuredFeeTo) : null;
  if (!expected) {
    throw fail(503, "fee_recipient_unavailable", "Rescues are unavailable right now. Please try again later.");
  }
  const actual = order && typeof order.feeTo === "string" ? evmOrNull(order.feeTo) : null;
  if (!actual || actual !== expected) {
    throw fail(400, "fee_recipient_mismatch", "The fee recipient doesn't match this quote. Please get a new quote and try again.");
  }
}


/**
 * Every address a quote touches: the user, the token, and both destinations.
 * Mirrors quote.mjs: tokenIn defaults to the configured token, and each
 * destination defaults to the user.
 */
export function quoteAddresses(body, { tokenAddress } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const user = b.user;
  return [user, b.tokenIn || tokenAddress, b.to || user, b.nativeTo || user, tokenAddress];
}

/**
 * Every address a rescue submission touches: order user, token, both
 * destinations (token remainder and native gas), the fee recipient, plus the token
 * and recipient encoded in swapData.
 */
export function rescueAddresses(body, { tokenAddress } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const order = b.order && typeof b.order === "object" ? b.order : {};
  return [
    order.user ?? b.user,
    order.tokenIn ?? b.tokenIn,
    order.to,
    order.nativeTo,
    order.feeTo,
    tokenAddress,
    ...decodeSwapDataAddresses(b.swapData),
  ];
}

async function readSnapshotFile(path, minEvmAddresses) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    return { ok: false, reason: err && err.code === "ENOENT" ? "missing" : "unreadable" };
  }
  return validateSnapshot(text, { minEvmAddresses });
}

async function writeSnapshotAtomic(path, snapshot) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o644 });
  await rename(tmp, path);
}

/**
 * Download, verify and parse the official SDN XML, then atomically replace the
 * snapshot. Throws on any failure and leaves the previous snapshot untouched.
 */
export async function refreshSnapshot(opts = {}) {
  const config = opts.config || parseSanctionsConfig(opts.env || process.env, { dataDir: opts.dataDir });
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const now = opts.now || Date.now;
  const sourceUrl = assertOfficialSourceUrl(config.sourceUrl);
  const request = {
    redirect: /** @type {RequestRedirect} */ ("manual"),
    signal: AbortSignal.timeout(config.downloadTimeoutMs),
    headers: { "user-agent": "stranded-relayer-sanctions-refresh/1.0", accept: "text/xml,application/xml" },
  };
  const isRedirect = (r) => Boolean(r && (r.status === 0 || r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400)));
  const discard = async (r) => {
    if (r && r.body && typeof r.body.cancel === "function") await r.body.cancel().catch(() => {});
  };
  let res = await fetchImpl(sourceUrl, request);
  if (isRedirect(res)) {
    const location = res.headers && typeof res.headers.get === "function" ? res.headers.get("location") : null;
    let target = null;
    try {
      target = location ? isHttpsHost(new URL(location, sourceUrl).href, OFAC_PUBLISHED_HOST) : null;
    } catch {
      target = null;
    }
    await discard(res);
    if (!target || !target.pathname.startsWith("/Published/")) throw new Error("download_redirect_refused");
    res = await fetchImpl(target.href, request);
    if (isRedirect(res)) {
      await discard(res);
      throw new Error("download_redirect_refused");
    }
  }
  if (res && res.redirected) throw new Error("download_redirect_refused");
  if (!res || !res.ok) throw new Error(`download_failed_http_${res ? res.status : "none"}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error("download_too_large");
  const parsed = parseSdnXml(bytes);
  if (parsed.evm.length === 0) throw new Error("no_evm_addresses");
  if (parsed.evm.length < config.minEvmAddresses) throw new Error("too_few_evm_addresses");
  const snapshot = buildSnapshot(parsed, { fetchedAt: new Date(now()).toISOString(), sourceUrl: config.sourceUrl });
  const check = validateSnapshot(snapshot, { minEvmAddresses: config.minEvmAddresses });
  if (!check.ok) throw new Error(`snapshot_${check.reason}`);
  if (opts.currentPublishDate && snapshot.publishDate < opts.currentPublishDate) {
    throw new Error("older_than_current_list");
  }
  if (!opts.dryRun) await writeSnapshotAtomic(config.snapshotPath, snapshot);
  return snapshot;
}

/**
 * Screening state. Loads the refreshed snapshot, else the bundled one.
 * Fails closed: any unusable or stale list refuses quotes and rescues.
 */
export function createSanctionsScreening(opts = {}) {
  const config = opts.config || parseSanctionsConfig(opts.env || process.env, { dataDir: opts.dataDir });
  assertOfficialSourceUrl(config.sourceUrl);
  const now = opts.now || Date.now;
  const log = opts.log || ((...args) => console.error(...args));
  const rescueLog = opts.rescueLog || null;
  const tokenAddress = opts.tokenAddress;
  const fetchImpl = opts.fetchImpl;

  let current = null; // { snapshot, fetchedMs, evm: Set, origin }
  let loadProblem = "missing";
  let lastRefresh = null; // { at, ok, error }
  let timer = null;
  let refreshing = null;

  function adopt(snapshot, fetchedMs, origin) {
    current = { snapshot, fetchedMs, origin, evm: new Set(snapshot.evm) };
    loadProblem = null;
  }

  async function load() {
    const refreshed = await readSnapshotFile(config.snapshotPath, config.minEvmAddresses);
    const bundled = await readSnapshotFile(config.bundledPath, config.minEvmAddresses);
    const candidates = [];
    if (refreshed.ok) candidates.push({ ...refreshed, origin: "refreshed" });
    if (bundled.ok) candidates.push({ ...bundled, origin: "bundled" });
    if (candidates.length === 0) {
      current = null;
      loadProblem = refreshed.reason !== "missing" ? refreshed.reason : bundled.reason;
      return status();
    }
    candidates.sort((a, b) => b.fetchedMs - a.fetchedMs);
    const best = candidates[0];
    adopt(best.snapshot, best.fetchedMs, best.origin);
    return status();
  }

  function ageMs() {
    return current ? now() - current.fetchedMs : null;
  }

  function unavailableReason() {
    if (!current) return loadProblem || "missing";
    const age = ageMs();
    if (age > config.maxAgeMs) return "stale";
    if (age < -HOUR_MS) return "fetched_in_future";
    return null;
  }

  function status() {
    const reason = unavailableReason();
    const snap = current && current.snapshot;
    return {
      available: reason === null,
      reason,
      publishDate: snap ? snap.publishDate : null,
      fetchedAt: snap ? snap.fetchedAt : null,
      sourceSha256: snap ? snap.sourceSha256 : null,
      evmAddressCount: snap ? snap.evm.length : 0,
      solanaAddressCount: snap && Array.isArray(snap.solana) ? snap.solana.length : 0,
      origin: current ? current.origin : null,
      maxAgeHours: config.maxAgeMs / HOUR_MS,
      lastRefresh,
    };
  }

  async function record(entry) {
    if (!rescueLog) return;
    try {
      await rescueLog.append(entry);
    } catch {
      log("sanctions_log", "error");
    }
  }

  /**
   * Throws 503 sanctions_list_unavailable when the list can't be used, and
   * 403 sanctioned_address when any address is on the list.
   * @param {unknown[]} addresses
   * @param {{ path: string, stage: "quote" | "submit" }} ctx
   */
  async function assertAllowed(addresses, ctx) {
    const reason = unavailableReason();
    if (reason !== null) {
      log("sanctions_list_unavailable", `stage=${ctx.stage}`, `reason=${reason}`);
      await record({ event: "sanctions_unavailable", stage: ctx.stage, path: ctx.path, reason });
      throw fail(503, SANCTIONS_LIST_UNAVAILABLE, SANCTIONS_UNAVAILABLE_MESSAGE);
    }
    const matched = [];
    for (const value of addresses) {
      const addr = evmOrNull(value);
      if (addr && current.evm.has(addr) && !matched.includes(addr)) matched.push(addr);
    }
    if (matched.length > 0) {
      await record({
        event: "sanctions_blocked",
        stage: ctx.stage,
        path: ctx.path,
        addresses: matched.join(","),
        listPublishDate: current.snapshot.publishDate,
        listSha256: current.snapshot.sourceSha256,
      });
      log("sanctions_blocked", `stage=${ctx.stage}`, `list=${current.snapshot.publishDate}`);
      throw fail(403, SANCTIONED_ADDRESS, SANCTIONED_MESSAGE);
    }
  }

  function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const snapshot = await refreshSnapshot({
          config,
          fetchImpl,
          now,
          currentPublishDate: current ? current.snapshot.publishDate : undefined,
        });
        adopt(snapshot, Date.parse(snapshot.fetchedAt), "refreshed");
        lastRefresh = { at: new Date(now()).toISOString(), ok: true, error: null };
        log("sanctions_refresh", "ok", `publishDate=${snapshot.publishDate}`, `evm=${snapshot.evm.length}`);
        return { ok: true, snapshot };
      } catch (err) {
        const error = err && err.reason ? `parse_${err.reason}` : String((err && err.message) || "refresh_failed").slice(0, 80);
        lastRefresh = { at: new Date(now()).toISOString(), ok: false, error };
        log("sanctions_refresh", "failed", error, current ? "keeping_last_good_list" : "no_list_loaded");
        return { ok: false, error };
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  /** Load from disk, refresh at once if nothing usable or stale, then refresh on a timer. */
  async function start() {
    await load();
    if (config.refreshEnabled) {
      if (unavailableReason() !== null) await refresh();
      else void refresh();
      timer = setInterval(() => void refresh(), config.refreshIntervalMs);
      if (typeof timer.unref === "function") timer.unref();
    }
    const s = status();
    log(
      "sanctions_screening",
      s.available ? "ready" : `unavailable reason=${s.reason}`,
      `publishDate=${s.publishDate}`,
      `evm=${s.evmAddressCount}`,
    );
    return s;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    config,
    load,
    start,
    stop,
    refresh,
    status,
    assertAllowed,
    screenQuote: (body, path = "quote") => assertAllowed(quoteAddresses(body, { tokenAddress }), { path, stage: "quote" }),
    screenRescue: (body, path = "submit") =>
      assertAllowed(rescueAddresses(body, { tokenAddress }), { path, stage: "submit" }),
  };
}
