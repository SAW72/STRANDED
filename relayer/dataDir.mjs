import { chmodSync, mkdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const DEFAULT_DATA_DIR = "./data";

/**
 * Determine whether a DATA_DIR path looks ephemeral (relative or under /tmp).
 * @param {string} rawPath
 */
export function isEphemeralDataDir(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return true;
  if (!isAbsolute(trimmed)) return true;
  return (
    trimmed === "/tmp" ||
    trimmed.startsWith("/tmp/") ||
    trimmed === "/var/tmp" ||
    trimmed.startsWith("/var/tmp/")
  );
}

/**
 * Resolve and prepare DATA_DIR for persistent relayer state (idempotency, nonce,
 * kill-switch, rescue log, rate limits).
 *
 * Note: Mounting a persistent disk (e.g. Render Disk at /var/data/stranded-relayer)
 * may incur hosting fees. This module validates configuration only.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ ensureDir?: boolean, log?: (...args: unknown[]) => void }} [opts]
 */
export function resolveDataDir(env = {}, opts = {}) {
  const raw = String(env.DATA_DIR ?? "").trim() || DEFAULT_DATA_DIR;
  const resolved = resolve(raw);
  const ephemeral = isEphemeralDataDir(raw);
  const requirePersistent = /^(1|true|yes|on)$/i.test(String(env.REQUIRE_PERSISTENT_DATA_DIR ?? "").trim());
  const isProd = Boolean(env.RENDER) || String(env.NETWORK_MODE ?? "").trim().toLowerCase() === "mainnet";
  const log = opts.log || ((...args) => console.warn(...args));

  if (requirePersistent && ephemeral) {
    throw new Error(
      `DATA_DIR "${raw}" is ephemeral (relative or /tmp), but REQUIRE_PERSISTENT_DATA_DIR is enabled. Mount persistent storage (e.g. /var/data/stranded-relayer).`,
    );
  }

  if (isProd && ephemeral) {
    log(
      `[relayer] WARNING: DATA_DIR="${raw}" (resolved: ${resolved}) is ephemeral. Restarts will wipe idempotency, kill-switch, and rate-limit state. Mount persistent storage for production.`,
    );
  }

  if (opts.ensureDir !== false) {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
    chmodSync(resolved, 0o700);
  }

  return {
    raw,
    path: resolved,
    ephemeral,
  };
}
