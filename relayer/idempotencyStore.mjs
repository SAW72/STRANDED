import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fail } from "./httpError.mjs";
import { DEFAULT_RPC_TIMEOUT_MS, withRpcTimeout } from "./rpcTimeout.mjs";

export const IDEMPOTENCY_STATE = Object.freeze({
  ABSENT: "absent",
  PENDING: "pending",
  CONFIRMED: "confirmed",
});

export const PERMIT_NONCE_STATUS = Object.freeze({
  CONFIRMED: "confirmed",
  PENDING: "pending",
  ABSENT: "absent",
});

const STORE_VERSION = 1;

/**
 * Canonical key per rescue intent: (chainId, user, permit/order nonce).
 * @param {{ chainId: number | bigint | string, user: string, nonce: number | bigint | string }} intent
 */
export function intentKey(intent) {
  const chainId = Number(intent.chainId);
  const user = String(intent.user || "").trim().toLowerCase();
  const nonce = BigInt(intent.nonce).toString();
  if (!Number.isInteger(chainId) || chainId <= 0 || !user) {
    throw new Error("invalid idempotency intent");
  }
  return `${chainId}:${user}:${nonce}`;
}

function normalizeDigest(digest) {
  if (!digest) return null;
  return String(digest).trim().toLowerCase();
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

function cloneRecord(rec) {
  if (!rec) return { state: IDEMPOTENCY_STATE.ABSENT };
  return {
    ...rec,
    signedHashes: Array.isArray(rec.signedHashes) ? [...rec.signedHashes] : [],
  };
}

/**
 * Fail-closed check for on-chain permit/order nonce consumption.
 * Returns "confirmed" when usedNonces === true, "absent" when usedNonces === false,
 * and "pending" (unknown) on any RPC error, timeout, or non-boolean response.
 * NEVER returns false / "absent" on RPC error.
 *
 * @param {object} opts
 * @param {(user: string, nonce: bigint) => Promise<boolean>} opts.readUsedNonce
 * @param {string} opts.user
 * @param {bigint} opts.nonce
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<"confirmed" | "pending" | "absent">}
 */
export async function checkPermitNonceConsumed(opts) {
  const { readUsedNonce, user, nonce, timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = opts;
  try {
    const used = await withRpcTimeout(() => readUsedNonce(user, nonce), timeoutMs, "usedNonces");
    if (used === true) return PERMIT_NONCE_STATUS.CONFIRMED;
    if (used === false) return PERMIT_NONCE_STATUS.ABSENT;
    return PERMIT_NONCE_STATUS.PENDING;
  } catch {
    return PERMIT_NONCE_STATUS.PENDING;
  }
}

/**
 * Durable three-state idempotency store (confirmed | pending | absent) with
 * write-ahead atomic file persistence, initialized-marker fail-closed detection,
 * and serialized in-flight claims to prevent concurrent same-intent races.
 *
 * @param {object} [opts]
 * @param {string} [opts.dataDir]
 * @param {string} [opts.filePath]
 * @param {() => number} [opts.now]
 */
export function createIdempotencyStore(opts = {}) {
  const filePath = opts.filePath || join(opts.dataDir || "./data", "idempotency.json");
  const markerPath = `${filePath}.initialized`;
  const now = opts.now || Date.now;
  /** @type {Map<string, object>} */
  const records = new Map();
  /** @type {Map<string, { orderDigest: string | null, claimId: string, startedAt: number }>} */
  const inFlight = new Map();
  let failedClosed = false;
  let failureReason = "";
  let queue = Promise.resolve();

  function persistSync() {
    const obj = {};
    for (const [k, v] of records.entries()) {
      obj[k] = v;
    }
    atomicWriteJsonSync(filePath, {
      version: STORE_VERSION,
      updatedAt: now(),
      records: obj,
    });
  }

  function ensureMarkerSync() {
    if (existsSync(markerPath)) return;
    atomicWriteJsonSync(markerPath, {
      version: STORE_VERSION,
      initializedAt: now(),
    });
  }

  function assertUsable() {
    if (failedClosed) {
      throw fail(
        503,
        "rescue_pending",
        "Idempotency state is unavailable; refusing rescue to prevent duplicate broadcast.",
      );
    }
  }

  function loadSync() {
    const hasState = existsSync(filePath);
    const hasMarker = existsSync(markerPath);

    if (!hasState && hasMarker) {
      // Fail closed: initialized marker exists, but state file is missing (ENOENT).
      failedClosed = true;
      failureReason = "missing_state_file";
      return;
    }

    if (!hasState && !hasMarker) {
      // Clean first boot: create initial empty state file and initialized marker.
      persistSync();
      ensureMarkerSync();
      return;
    }

    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== STORE_VERSION ||
      typeof parsed.records !== "object" ||
      Array.isArray(parsed.records)
    ) {
      throw new Error("corrupt idempotency store");
    }
    for (const [k, v] of Object.entries(parsed.records)) {
      if (!v || typeof v !== "object") throw new Error("corrupt idempotency record");
      if (v.state !== IDEMPOTENCY_STATE.PENDING && v.state !== IDEMPOTENCY_STATE.CONFIRMED) {
        throw new Error(`invalid idempotency state: ${String(v.state)}`);
      }
      records.set(k, {
        key: k,
        state: v.state,
        chainId: Number(v.chainId),
        user: String(v.user).toLowerCase(),
        nonce: String(v.nonce),
        orderDigest: normalizeDigest(v.orderDigest),
        txHash: v.txHash ? String(v.txHash) : null,
        signedHashes: Array.isArray(v.signedHashes) ? v.signedHashes.map(String) : [],
        sentBlock: v.sentBlock ? String(v.sentBlock) : "",
        createdAt: Number(v.createdAt || 0),
        updatedAt: Number(v.updatedAt || 0),
      });
    }
    ensureMarkerSync();
  }

  // Fail closed on startup if persisted file is corrupt or missing after init.
  loadSync();

  function serialized(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function isFailedClosed() {
    return failedClosed;
  }

  function getFailureReason() {
    return failureReason;
  }

  function get(intent) {
    assertUsable();
    const key = intentKey(intent);
    return cloneRecord(records.get(key));
  }

  /**
   * Atomically claim an intent inside the serialized queue BEFORE any RPC call.
   * Rejects concurrent same-intent callers with 503 rescue_pending (or 409 idempotency_conflict
   * if a different orderDigest is presented for the same key).
   */
  function acquireInFlight(intent, meta = {}) {
    return serialized(() => {
      assertUsable();
      const key = intentKey(intent);
      const digest = normalizeDigest(meta.orderDigest);

      const active = inFlight.get(key);
      if (active) {
        if (active.orderDigest && digest && active.orderDigest !== digest) {
          throw fail(409, "idempotency_conflict", "This rescue nonce was already used for a different order.");
        }
        throw fail(503, "rescue_pending", "A rescue for this nonce is already in flight. Please try again shortly.");
      }

      const existing = records.get(key);
      if (existing && existing.orderDigest && digest && existing.orderDigest !== digest) {
        throw fail(409, "idempotency_conflict", "This rescue nonce was already used for a different order.");
      }

      const claimId = randomBytes(8).toString("hex");
      inFlight.set(key, { orderDigest: digest, claimId, startedAt: now() });
      return {
        key,
        claimId,
        existing: cloneRecord(existing),
        release: () => releaseInFlight(intent, claimId),
      };
    });
  }

  function releaseInFlight(intent, claimId) {
    return serialized(() => {
      const key = intentKey(intent);
      const active = inFlight.get(key);
      if (active && active.claimId === claimId) {
        inFlight.delete(key);
      }
    });
  }

  /**
   * Write-ahead persistence BEFORE signing/broadcasting.
   * Transitions absent -> pending; never downgrades confirmed -> pending.
   * Rejects existing pending records unless allowExistingPending is explicitly set
   * (used only after reconcile confirms no signed hash exists from a prior crash).
   */
  function recordPending(intent, meta = {}) {
    return serialized(() => {
      assertUsable();
      const key = intentKey(intent);
      const digest = normalizeDigest(meta.orderDigest);
      const existing = records.get(key);
      if (existing) {
        if (existing.orderDigest && digest && existing.orderDigest !== digest) {
          throw fail(409, "idempotency_conflict", "This rescue nonce was already used for a different order.");
        }
        if (existing.state === IDEMPOTENCY_STATE.CONFIRMED) {
          return cloneRecord(existing);
        }
        if (!meta.allowExistingPending) {
          throw fail(503, "rescue_pending", "A rescue for this nonce is already pending confirmation. Please try again shortly.");
        }
        const hashes = new Set(existing.signedHashes);
        if (meta.txHash) hashes.add(String(meta.txHash));
        if (Array.isArray(meta.signedHashes)) {
          for (const h of meta.signedHashes) if (h) hashes.add(String(h));
        }
        existing.txHash = meta.txHash ? String(meta.txHash) : existing.txHash;
        existing.signedHashes = [...hashes];
        if (meta.sentBlock) existing.sentBlock = String(meta.sentBlock);
        if (!existing.orderDigest && digest) existing.orderDigest = digest;
        existing.updatedAt = now();
        persistSync();
        return cloneRecord(existing);
      }

      const hashes = new Set();
      if (meta.txHash) hashes.add(String(meta.txHash));
      if (Array.isArray(meta.signedHashes)) {
        for (const h of meta.signedHashes) if (h) hashes.add(String(h));
      }
      const ts = now();
      const rec = {
        key,
        state: IDEMPOTENCY_STATE.PENDING,
        chainId: Number(intent.chainId),
        user: String(intent.user).trim().toLowerCase(),
        nonce: BigInt(intent.nonce).toString(),
        orderDigest: digest,
        txHash: meta.txHash ? String(meta.txHash) : null,
        signedHashes: [...hashes],
        sentBlock: meta.sentBlock ? String(meta.sentBlock) : "",
        createdAt: ts,
        updatedAt: ts,
      };
      records.set(key, rec);
      persistSync();
      return cloneRecord(rec);
    });
  }

  /**
   * Persist a signed txHash on a pending intent immediately upon signing / before broadcast.
   */
  function recordSignedHash(intent, txHash) {
    return serialized(() => {
      assertUsable();
      const key = intentKey(intent);
      const existing = records.get(key);
      if (!existing) {
        throw new Error(`cannot record txHash for absent intent ${key}`);
      }
      if (existing.state === IDEMPOTENCY_STATE.CONFIRMED) {
        return cloneRecord(existing);
      }
      const hash = String(txHash);
      if (!existing.signedHashes.includes(hash)) {
        existing.signedHashes.push(hash);
      }
      existing.txHash = hash;
      existing.updatedAt = now();
      persistSync();
      return cloneRecord(existing);
    });
  }

  /**
   * Transition an intent to confirmed once inclusion or nonce consumption is verified.
   */
  function recordConfirmed(intent, meta = {}) {
    return serialized(() => {
      assertUsable();
      const key = intentKey(intent);
      const digest = normalizeDigest(meta.orderDigest);
      const existing = records.get(key);
      const ts = now();
      if (existing) {
        if (existing.orderDigest && digest && existing.orderDigest !== digest) {
          throw fail(409, "idempotency_conflict", "This rescue nonce was already used for a different order.");
        }
        const hashes = new Set(existing.signedHashes);
        if (meta.txHash) hashes.add(String(meta.txHash));
        existing.state = IDEMPOTENCY_STATE.CONFIRMED;
        if (meta.txHash) existing.txHash = String(meta.txHash);
        existing.signedHashes = [...hashes];
        if (!existing.orderDigest && digest) existing.orderDigest = digest;
        existing.updatedAt = ts;
        persistSync();
        return cloneRecord(existing);
      }

      const hashes = meta.txHash ? [String(meta.txHash)] : [];
      const rec = {
        key,
        state: IDEMPOTENCY_STATE.CONFIRMED,
        chainId: Number(intent.chainId),
        user: String(intent.user).trim().toLowerCase(),
        nonce: BigInt(intent.nonce).toString(),
        orderDigest: digest,
        txHash: meta.txHash ? String(meta.txHash) : null,
        signedHashes: hashes,
        sentBlock: meta.sentBlock ? String(meta.sentBlock) : "",
        createdAt: ts,
        updatedAt: ts,
      };
      records.set(key, rec);
      persistSync();
      return cloneRecord(rec);
    });
  }

  function size() {
    return records.size;
  }

  return {
    filePath,
    markerPath,
    isFailedClosed,
    getFailureReason,
    get,
    acquireInFlight,
    releaseInFlight,
    recordPending,
    recordSignedHash,
    recordConfirmed,
    size,
  };
}

/**
 * Reconcile an incoming rescue intent against durable idempotency state before
 * signing or broadcasting. Never blindly re-signs a pending intent on restart.
 *
 * @param {object} opts
 * @param {ReturnType<typeof createIdempotencyStore>} opts.store
 * @param {{ chainId: number | bigint, user: string, nonce: bigint }} opts.intent
 * @param {string} [opts.orderDigest]
 * @param {(hash: string) => Promise<object>} opts.getReceipt
 * @param {(err: unknown) => boolean} opts.isReceiptNotFound
 * @param {(receipt: object) => boolean} opts.receiptSucceeded
 * @param {(user: string, nonce: bigint) => Promise<"confirmed" | "pending" | "absent">} opts.checkPermitNonce
 * @param {number} [opts.timeoutMs]
 */
export async function reconcileRescueIntent(opts) {
  const {
    store,
    intent,
    orderDigest,
    getReceipt,
    isReceiptNotFound,
    receiptSucceeded,
    checkPermitNonce,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  } = opts;
  const existing = store.get(intent);
  const digest = normalizeDigest(orderDigest);

  if (existing.state === IDEMPOTENCY_STATE.ABSENT) {
    return { action: "proceed", record: existing, allowExistingPending: false };
  }

  if (existing.orderDigest && digest && existing.orderDigest !== digest) {
    throw fail(409, "idempotency_conflict", "This rescue nonce was already used for a different order.");
  }

  if (existing.state === IDEMPOTENCY_STATE.CONFIRMED) {
    if (existing.txHash) {
      return { action: "return_confirmed", txHash: existing.txHash, record: existing };
    }
    throw fail(400, "used_nonce", "This rescue has already been submitted. Request a new quote if you still need gas.");
  }

  // State is PENDING: check all previously signed hashes for on-chain inclusion first.
  const hashes = new Set(existing.signedHashes || []);
  if (existing.txHash) hashes.add(existing.txHash);

  for (const hash of hashes) {
    let receipt;
    try {
      receipt = await withRpcTimeout(() => getReceipt(hash), timeoutMs, "getTransactionReceipt");
    } catch (err) {
      if (isReceiptNotFound(err)) continue;
      // Fail closed on RPC error/timeout: keep pending, never blindly re-sign.
      throw fail(503, "rescue_pending", "A rescue for this nonce is already pending confirmation. Please try again shortly.");
    }
    if (receiptSucceeded(receipt)) {
      const confirmed = await store.recordConfirmed(intent, { txHash: hash, orderDigest: digest });
      return { action: "return_confirmed", txHash: hash, record: confirmed };
    }
  }

  // Next check on-chain permit/order nonce consumption (fail closed on RPC error).
  const nonceStatus = await checkPermitNonce(intent.user, BigInt(intent.nonce));
  if (nonceStatus === PERMIT_NONCE_STATUS.CONFIRMED) {
    const confirmed = await store.recordConfirmed(intent, { txHash: existing.txHash || undefined, orderDigest: digest });
    if (confirmed.txHash) {
      return { action: "return_confirmed", txHash: confirmed.txHash, record: confirmed };
    }
    throw fail(400, "used_nonce", "This rescue has already been submitted. Request a new quote if you still need gas.");
  }

  if (nonceStatus === PERMIT_NONCE_STATUS.PENDING) {
    throw fail(503, "rescue_pending", "A rescue for this nonce is already pending confirmation. Please try again shortly.");
  }

  // On-chain nonce is absent, but if we already signed/broadcast a txHash before restart,
  // fail closed rather than blindly re-signing and double-broadcasting.
  if (hashes.size > 0) {
    throw fail(503, "rescue_pending", "A rescue for this nonce is already pending confirmation. Please try again shortly.");
  }

  // Write-ahead entry had no signed hash (process stopped before sign). Safe to proceed.
  return { action: "proceed", record: existing, allowExistingPending: true };
}

/**
 * Execute a rescue flow while holding an atomic in-flight claim from BEFORE
 * any RPC call through completion. Pre-broadcast errors release the in-flight
 * claim without leaving a pending record; once broadcast starts, durable pending
 * state remains on disk until reconciled.
 *
 * @template T
 * @param {object} opts
 * @param {ReturnType<typeof createIdempotencyStore>} opts.store
 * @param {{ chainId: number | bigint, user: string, nonce: bigint }} opts.intent
 * @param {string} [opts.orderDigest]
 * @param {(hash: string) => Promise<object>} opts.getReceipt
 * @param {(err: unknown) => boolean} opts.isReceiptNotFound
 * @param {(receipt: object) => boolean} opts.receiptSucceeded
 * @param {(user: string, nonce: bigint) => Promise<"confirmed" | "pending" | "absent">} opts.checkPermitNonce
 * @param {number} [opts.timeoutMs]
 * @param {(reconciled: { action: "proceed" | "return_confirmed", txHash?: string, allowExistingPending?: boolean }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withRescueIntentClaim(opts, fn) {
  const claim = await opts.store.acquireInFlight(opts.intent, { orderDigest: opts.orderDigest });
  try {
    const reconciled = await reconcileRescueIntent(opts);
    return await fn(reconciled);
  } finally {
    await claim.release();
  }
}
