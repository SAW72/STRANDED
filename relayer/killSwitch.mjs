import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fail } from "./httpError.mjs";

/** Relayer-side pause. Distinct from owner-only GasRescueSwap.pause(). */

export const ARB_SEPOLIA_CHAIN_ID = 421614;
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const SUPPORTED_TESTNET_CHAINS = Object.freeze([ARB_SEPOLIA_CHAIN_ID, BASE_SEPOLIA_CHAIN_ID]);
export const RELAYER_PAUSED = "relayer_paused";

const STATE_VERSION = 1;

export function parseEnvFlag(value) {
  const v = String(value ?? "")
    .trim()
    .toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function isSupportedTestnetChain(chainId, supportedChains = SUPPORTED_TESTNET_CHAINS) {
  const n = Number(chainId);
  return Number.isInteger(n) && supportedChains.includes(n);
}

/**
 * Parse per-chain kill switch env flags (e.g. KILL_SWITCH_421614=1, KILL_SWITCH_84532=1,
 * or KILL_SWITCH_CHAINS=421614,84532).
 * @param {Record<string, string | undefined>} env
 * @param {readonly number[]} [supportedChains]
 */
export function parseChainKillSwitches(env = {}, supportedChains = SUPPORTED_TESTNET_CHAINS) {
  const out = {};
  for (const id of supportedChains) {
    out[id] = parseEnvFlag(env[`KILL_SWITCH_${id}`]);
  }
  const list = String(env.KILL_SWITCH_CHAINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const raw of list) {
    const id = Number(raw);
    if (isSupportedTestnetChain(id, supportedChains)) {
      out[id] = true;
    }
  }
  return out;
}

function atomicWriteJsonSync(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  const data = `${JSON.stringify(payload, null, 2)}\n`;
  let fd;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, data, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.initial]
 * @param {Record<number | string, boolean>} [opts.initialChains]
 * @param {readonly number[]} [opts.supportedChains]
 * @param {string} [opts.dataDir]
 * @param {string} [opts.filePath]
 * @param {() => number} [opts.now]
 */
export function createKillSwitch(opts = {}) {
  const supportedChains = Array.isArray(opts.supportedChains) && opts.supportedChains.length > 0
    ? opts.supportedChains.map(Number)
    : [...SUPPORTED_TESTNET_CHAINS];
  const filePath = opts.filePath || (opts.dataDir ? join(opts.dataDir, "kill-switch.json") : null);
  const markerPath = filePath ? `${filePath}.initialized` : null;
  const now = opts.now || Date.now;

  let globalPaused = Boolean(opts.initial);
  let corrupt = false;
  let missingState = false;
  /** @type {Map<number, boolean>} */
  const chainPaused = new Map();
  for (const id of supportedChains) {
    chainPaused.set(id, Boolean(opts.initialChains && opts.initialChains[id]));
  }

  function persist() {
    if (!filePath) return;
    const chainsObj = {};
    for (const id of supportedChains) {
      chainsObj[String(id)] = Boolean(chainPaused.get(id));
    }
    atomicWriteJsonSync(filePath, {
      version: STATE_VERSION,
      global: globalPaused,
      chains: chainsObj,
      updatedAt: now(),
    });
  }

  function ensureMarkerSync() {
    if (!markerPath || existsSync(markerPath)) return;
    atomicWriteJsonSync(markerPath, {
      version: STATE_VERSION,
      initializedAt: now(),
    });
  }

  function failClosed(reason) {
    globalPaused = true;
    corrupt = true;
    if (reason === "missing") missingState = true;
    for (const id of supportedChains) {
      chainPaused.set(id, true);
    }
  }

  function loadPersisted() {
    if (!filePath) return;
    const hasState = existsSync(filePath);
    const hasMarker = markerPath ? existsSync(markerPath) : false;

    if (!hasState && hasMarker) {
      // Fail closed: initialized marker exists, but kill-switch state file is missing (ENOENT).
      failClosed("missing");
      return;
    }

    if (!hasState && !hasMarker) {
      // Clean first boot: persist initial state and write initialized marker.
      persist();
      ensureMarkerSync();
      return;
    }

    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== STATE_VERSION ||
        typeof parsed.global !== "boolean" ||
        !parsed.chains ||
        typeof parsed.chains !== "object" ||
        Array.isArray(parsed.chains)
      ) {
        throw new Error("invalid kill-switch state");
      }
      // Env KILL_SWITCH=1 forces paused on boot; otherwise restore persisted state.
      globalPaused = Boolean(opts.initial) || parsed.global;
      for (const id of supportedChains) {
        const persistedChain = parsed.chains[String(id)];
        const envChain = Boolean(opts.initialChains && opts.initialChains[id]);
        chainPaused.set(id, envChain || Boolean(persistedChain));
      }
      ensureMarkerSync();
    } catch {
      // Fail closed on corrupt or unreadable persisted kill-switch state.
      failClosed("corrupt");
    }
  }

  loadPersisted();

  function assertSupportedChain(chainId) {
    const id = Number(chainId);
    if (!isSupportedTestnetChain(id, supportedChains)) {
      throw fail(400, "wrong_chain", "Only supported testnet chains (421614, 84532) can be targeted.");
    }
    return id;
  }

  function isPaused(chainId) {
    if (chainId === undefined || chainId === null || chainId === "") {
      return globalPaused;
    }
    const id = Number(chainId);
    if (globalPaused) return true;
    if (!isSupportedTestnetChain(id, supportedChains)) {
      // Fail closed for unknown or mainnet chain IDs.
      return true;
    }
    return Boolean(chainPaused.get(id));
  }

  function setPaused(value, chainId) {
    const next = Boolean(value);
    if (chainId === undefined || chainId === null || chainId === "") {
      globalPaused = next;
      if (!next) {
        corrupt = false;
        missingState = false;
      }
      persist();
      ensureMarkerSync();
      return globalPaused;
    }
    const id = assertSupportedChain(chainId);
    chainPaused.set(id, next);
    persist();
    ensureMarkerSync();
    return Boolean(chainPaused.get(id));
  }

  function pause(chainId) {
    return setPaused(true, chainId);
  }

  function unpause(chainId) {
    return setPaused(false, chainId);
  }

  function status() {
    const chains = {};
    for (const id of supportedChains) {
      chains[String(id)] = Boolean(globalPaused || chainPaused.get(id));
    }
    return {
      paused: globalPaused,
      global: globalPaused,
      chains,
      corrupt,
      missingState,
    };
  }

  return {
    filePath,
    markerPath,
    supportedChains: [...supportedChains],
    isPaused,
    pause,
    unpause,
    setPaused,
    status,
  };
}
