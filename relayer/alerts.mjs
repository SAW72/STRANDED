import { parseEther } from "viem";

export const DEFAULT_MIN_BALANCE_ETH_MAINNET = "0.05";
export const DEFAULT_MIN_BALANCE_ETH_TESTNET = "0.01";
export const DEFAULT_STUCK_TX_AGE_MS = 120_000;
export const DEFAULT_ALERT_COOLDOWN_MS = 300_000;
export const DEFAULT_ALERT_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export function assertValidWebhookUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("ALERT_WEBHOOK_URL must be a valid https URL.");
  }
  if (u.protocol !== "https:") {
    throw new Error("ALERT_WEBHOOK_URL must use https.");
  }
  if (u.username || u.password) {
    throw new Error("ALERT_WEBHOOK_URL must not embed credentials.");
  }
  return s;
}

/**
 * Parse alert thresholds from environment variables (no secrets, no paid services).
 * @param {Record<string, string | undefined>} [env]
 * @param {{ networkMode?: string }} [opts]
 */
export function parseAlertConfig(env = {}, opts = {}) {
  const mode = String(opts.networkMode ?? env.NETWORK_MODE ?? "testnet")
    .trim()
    .toLowerCase();

  let minBalanceWei;
  const rawWei = String(env.MIN_RELAYER_BALANCE_WEI ?? "").trim();
  const rawEth = String(env.MIN_RELAYER_BALANCE_ETH ?? "").trim();
  if (rawWei) {
    minBalanceWei = BigInt(rawWei);
  } else if (rawEth) {
    minBalanceWei = parseEther(rawEth);
  } else {
    minBalanceWei = parseEther(mode === "mainnet" ? DEFAULT_MIN_BALANCE_ETH_MAINNET : DEFAULT_MIN_BALANCE_ETH_TESTNET);
  }

  const parsePosInt = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };

  return {
    minBalanceWei,
    stuckTxAgeMs: parsePosInt(env.STUCK_TX_AGE_MS, DEFAULT_STUCK_TX_AGE_MS),
    cooldownMs: parsePosInt(env.ALERT_COOLDOWN_MS, DEFAULT_ALERT_COOLDOWN_MS),
    pollIntervalMs: parsePosInt(env.ALERT_POLL_INTERVAL_MS, DEFAULT_ALERT_POLL_INTERVAL_MS),
    webhookUrl: assertValidWebhookUrl(env.ALERT_WEBHOOK_URL),
    webhookTimeoutMs: parsePosInt(env.ALERT_WEBHOOK_TIMEOUT_MS, DEFAULT_WEBHOOK_TIMEOUT_MS),
  };
}

/**
 * Balance and stuck-transaction alert monitor.
 * Emits structured JSON alerts to log (and optional operator-configured webhook)
 * with per-key cooldown, and exposes current alert state for /health.
 *
 * @param {object} deps
 * @param {{ getBalance: Function, getTransactionReceipt: Function }} deps.publicClient
 * @param {string} deps.relayerAddress
 * @param {number} deps.chainId
 * @param {bigint} [deps.minBalanceWei]
 * @param {number} [deps.stuckTxAgeMs]
 * @param {number} [deps.cooldownMs]
 * @param {string} [deps.webhookUrl]
 * @param {(...args: unknown[]) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {typeof fetch} [deps.fetchImpl]
 */
export function createAlertMonitor(deps) {
  const {
    publicClient,
    relayerAddress,
    chainId,
    minBalanceWei = parseEther(DEFAULT_MIN_BALANCE_ETH_TESTNET),
    stuckTxAgeMs = DEFAULT_STUCK_TX_AGE_MS,
    cooldownMs = DEFAULT_ALERT_COOLDOWN_MS,
    webhookUrl = "",
    webhookTimeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS,
    log = (...args) => console.error(...args),
    now = Date.now,
    fetchImpl = globalThis.fetch,
  } = deps;

  const validatedWebhookUrl = assertValidWebhookUrl(webhookUrl);
  /** @type {Map<string, number>} */
  const lastEmittedAt = new Map();
  /** @type {Map<string, { txHash: string, nonce?: string, submittedAt: number }>} */
  const pendingTxs = new Map();

  let lastBalanceWei = null;
  let lastBalanceCheckedAt = null;
  let lowBalance = false;
  /** @type {Array<{ txHash: string, nonce?: string, ageMs: number }>} */
  let stuckTxs = [];
  let timer = null;

  async function emitAlert(key, type, payload) {
    const t = now();
    const prev = lastEmittedAt.get(key);
    if (prev !== undefined && t - prev < cooldownMs) {
      return false;
    }
    lastEmittedAt.set(key, t);
    const event = {
      event: "relayer_alert",
      type,
      chainId: Number(chainId),
      relayer: relayerAddress,
      at: new Date(t).toISOString(),
      ...payload,
    };
    log(JSON.stringify(event));
    if (validatedWebhookUrl && typeof fetchImpl === "function") {
      const controller = new AbortController();
      const timerId = setTimeout(() => controller.abort(), webhookTimeoutMs);
      try {
        await fetchImpl(validatedWebhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(event),
          signal: controller.signal,
        });
      } catch {
        // Never crash the relayer if an alert webhook is unreachable or times out.
      } finally {
        clearTimeout(timerId);
      }
    }
    return true;
  }

  async function checkBalance() {
    try {
      const bal = await publicClient.getBalance({ address: /** @type {`0x${string}`} */ (relayerAddress) });
      lastBalanceWei = BigInt(bal);
      lastBalanceCheckedAt = now();
      if (lastBalanceWei < minBalanceWei) {
        lowBalance = true;
        await emitAlert("low_balance", "low_relayer_balance", {
          balanceWei: lastBalanceWei.toString(),
          minBalanceWei: minBalanceWei.toString(),
        });
      } else {
        lowBalance = false;
        lastEmittedAt.delete("low_balance");
      }
      return { ok: true, lowBalance, balanceWei: lastBalanceWei };
    } catch {
      return { ok: false, lowBalance, balanceWei: lastBalanceWei };
    }
  }

  function trackPendingTx(txHash, meta = {}) {
    if (!txHash) return;
    const key = String(txHash).toLowerCase();
    if (!pendingTxs.has(key)) {
      pendingTxs.set(key, {
        txHash: String(txHash),
        nonce: meta.nonce !== undefined ? String(meta.nonce) : undefined,
        submittedAt: typeof meta.submittedAt === "number" ? meta.submittedAt : now(),
      });
    }
  }

  function clearPendingTx(txHash) {
    if (!txHash) return;
    const key = String(txHash).toLowerCase();
    pendingTxs.delete(key);
    lastEmittedAt.delete(`stuck:${key}`);
    stuckTxs = stuckTxs.filter((s) => s.txHash.toLowerCase() !== key);
  }

  async function checkStuckTxs() {
    const t = now();
    const currentlyStuck = [];
    for (const [key, item] of pendingTxs.entries()) {
      const ageMs = t - item.submittedAt;
      if (ageMs < stuckTxAgeMs) continue;

      let receipt = null;
      try {
        receipt = await publicClient.getTransactionReceipt({ hash: /** @type {`0x${string}`} */ (item.txHash) });
      } catch {
        receipt = null;
      }
      if (receipt) {
        pendingTxs.delete(key);
        lastEmittedAt.delete(`stuck:${key}`);
        continue;
      }

      const entry = { txHash: item.txHash, ...(item.nonce ? { nonce: item.nonce } : {}), ageMs };
      currentlyStuck.push(entry);
      await emitAlert(`stuck:${key}`, "stuck_tx", {
        txHash: item.txHash,
        nonce: item.nonce,
        ageMs,
        thresholdMs: stuckTxAgeMs,
      });
    }
    stuckTxs = currentlyStuck;
    return stuckTxs;
  }

  async function checkAll() {
    await Promise.all([checkBalance(), checkStuckTxs()]);
    return status();
  }

  function status() {
    const activeAlerts = [];
    if (lowBalance) activeAlerts.push("low_relayer_balance");
    if (stuckTxs.length > 0) activeAlerts.push("stuck_tx");
    return {
      lowBalance,
      balanceWei: lastBalanceWei === null ? null : lastBalanceWei.toString(),
      minBalanceWei: minBalanceWei.toString(),
      lastBalanceCheckedAt,
      pendingTxCount: pendingTxs.size,
      stuckTxAgeMs,
      stuckTxs: [...stuckTxs],
      activeAlerts,
    };
  }

  function start(intervalMs = DEFAULT_ALERT_POLL_INTERVAL_MS) {
    if (timer) return;
    timer = setInterval(() => {
      void checkAll();
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return {
    checkBalance,
    trackPendingTx,
    clearPendingTx,
    checkStuckTxs,
    checkAll,
    status,
    start,
    stop,
  };
}
