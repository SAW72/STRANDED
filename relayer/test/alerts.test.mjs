import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAlertMonitor, parseAlertConfig } from "../alerts.mjs";
import { isEphemeralDataDir, resolveDataDir } from "../dataDir.mjs";

test("parseAlertConfig reads thresholds for mainnet and testnet", () => {
  const mainnetCfg = parseAlertConfig({}, { networkMode: "mainnet" });
  assert.equal(mainnetCfg.minBalanceWei, 50_000_000_000_000_000n); // 0.05 ETH
  const customCfg = parseAlertConfig({
    MIN_RELAYER_BALANCE_ETH: "0.25",
    STUCK_TX_AGE_MS: "45000",
    ALERT_COOLDOWN_MS: "10000",
  });
  assert.equal(customCfg.minBalanceWei, 250_000_000_000_000_000n);
  assert.equal(customCfg.stuckTxAgeMs, 45000);
  assert.equal(customCfg.cooldownMs, 10000);
});

test("createAlertMonitor fires low-balance alert with cooldown and clears on recovery", async () => {
  let clock = 1_000_000;
  let balance = 10_000_000_000_000_000n; // 0.01 ETH
  const logs = [];

  const monitor = createAlertMonitor({
    publicClient: {
      getBalance: async () => balance,
      getTransactionReceipt: async () => null,
    },
    relayerAddress: "0x00000000000000000000000000000000000000aa",
    chainId: 8453,
    minBalanceWei: 50_000_000_000_000_000n,
    cooldownMs: 60_000,
    now: () => clock,
    log: (msg) => logs.push(JSON.parse(String(msg))),
  });

  await monitor.checkBalance();
  assert.equal(monitor.status().lowBalance, true);
  assert.deepEqual(monitor.status().activeAlerts, ["low_relayer_balance"]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, "low_relayer_balance");

  // Inside cooldown: does not spam
  clock += 10_000;
  await monitor.checkBalance();
  assert.equal(logs.length, 1);

  // Past cooldown: emits again
  clock += 60_000;
  await monitor.checkBalance();
  assert.equal(logs.length, 2);

  // Recovery clears alert
  balance = 100_000_000_000_000_000n;
  await monitor.checkBalance();
  assert.equal(monitor.status().lowBalance, false);
  assert.deepEqual(monitor.status().activeAlerts, []);
});

test("createAlertMonitor fires stuck-tx alert after threshold and clears when mined", async () => {
  let clock = 2_000_000;
  let mined = false;
  const logs = [];
  const txHash = "0x1111111111111111111111111111111111111111111111111111111111111111";

  const monitor = createAlertMonitor({
    publicClient: {
      getBalance: async () => 1_000_000_000_000_000_000n,
      getTransactionReceipt: async () => (mined ? { status: "success", transactionHash: txHash } : null),
    },
    relayerAddress: "0x00000000000000000000000000000000000000aa",
    chainId: 8453,
    stuckTxAgeMs: 30_000,
    cooldownMs: 60_000,
    now: () => clock,
    log: (msg) => logs.push(JSON.parse(String(msg))),
  });

  monitor.trackPendingTx(txHash, { nonce: "7", submittedAt: clock });

  // Too young: no alert
  clock += 10_000;
  await monitor.checkStuckTxs();
  assert.equal(monitor.status().stuckTxs.length, 0);
  assert.equal(logs.length, 0);

  // Past threshold and unmined: fires stuck_tx alert
  clock += 25_000;
  await monitor.checkStuckTxs();
  assert.equal(monitor.status().stuckTxs.length, 1);
  assert.deepEqual(monitor.status().activeAlerts, ["stuck_tx"]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, "stuck_tx");
  assert.equal(logs[0].txHash, txHash);

  // Once mined: cleared automatically
  mined = true;
  clock += 5_000;
  await monitor.checkStuckTxs();
  assert.equal(monitor.status().stuckTxs.length, 0);
  assert.deepEqual(monitor.status().activeAlerts, []);
});

test("resolveDataDir flags ephemeral paths and enforces REQUIRE_PERSISTENT_DATA_DIR", () => {
  assert.equal(isEphemeralDataDir("./data"), true);
  assert.equal(isEphemeralDataDir("/tmp/relayer-data"), true);
  assert.equal(isEphemeralDataDir("/var/data/stranded-relayer"), false);

  assert.throws(
    () => resolveDataDir({ DATA_DIR: "./data", REQUIRE_PERSISTENT_DATA_DIR: "1" }, { ensureDir: false }),
    /ephemeral/i,
  );

  const warnings = [];
  const tmpDir = mkdtempSync(join(tmpdir(), "stranded-datadir-"));
  try {
    const info = resolveDataDir(
      { DATA_DIR: tmpDir, NETWORK_MODE: "mainnet" },
      { log: (m) => warnings.push(String(m)) },
    );
    assert.equal(info.ephemeral, true);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
