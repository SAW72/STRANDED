import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ARB_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_CHAIN_ID,
  RELAYER_PAUSED,
  createKillSwitch,
  parseChainKillSwitches,
  parseEnvFlag,
} from "../killSwitch.mjs";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "stranded-ks-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("kill switch", () => {
  it("parses env flags and per-chain env config", () => {
    assert.equal(parseEnvFlag("1"), true);
    assert.equal(parseEnvFlag("true"), true);
    assert.equal(parseEnvFlag("ON"), true);
    assert.equal(parseEnvFlag("0"), false);
    assert.equal(parseEnvFlag(""), false);
    assert.equal(parseEnvFlag(undefined), false);

    const chains = parseChainKillSwitches({
      KILL_SWITCH_421614: "0",
      KILL_SWITCH_84532: "true",
    });
    assert.equal(chains[ARB_SEPOLIA_CHAIN_ID], false);
    assert.equal(chains[BASE_SEPOLIA_CHAIN_ID], true);

    const fromList = parseChainKillSwitches({ KILL_SWITCH_CHAINS: "421614, 1, 8453" });
    assert.equal(fromList[ARB_SEPOLIA_CHAIN_ID], true);
    assert.equal(fromList[BASE_SEPOLIA_CHAIN_ID], false);
    assert.equal(fromList[1], undefined);
    assert.equal(fromList[8453], undefined);
  });

  it("pauses and unpauses globally and per testnet chain in memory", () => {
    const ks = createKillSwitch({ initial: true });
    assert.equal(ks.isPaused(), true);
    assert.equal(ks.isPaused(ARB_SEPOLIA_CHAIN_ID), true);
    assert.equal(ks.isPaused(BASE_SEPOLIA_CHAIN_ID), true);

    ks.unpause();
    assert.equal(ks.isPaused(), false);
    assert.equal(ks.isPaused(ARB_SEPOLIA_CHAIN_ID), false);
    assert.equal(ks.isPaused(BASE_SEPOLIA_CHAIN_ID), false);

    // Pause only Base Sepolia; Arb Sepolia stays live
    ks.pause(BASE_SEPOLIA_CHAIN_ID);
    assert.equal(ks.isPaused(), false);
    assert.equal(ks.isPaused(ARB_SEPOLIA_CHAIN_ID), false);
    assert.equal(ks.isPaused(BASE_SEPOLIA_CHAIN_ID), true);

    // Mainnet chains fail closed and cannot be targeted by admin pause/unpause
    assert.equal(ks.isPaused(1), true);
    assert.equal(ks.isPaused(8453), true);
    assert.throws(() => ks.pause(1), (err) => err.status === 400 && err.error === "wrong_chain");
    assert.throws(() => ks.unpause(8453), (err) => err.status === 400 && err.error === "wrong_chain");

    ks.pause();
    assert.equal(ks.isPaused(), true);
    assert.equal(RELAYER_PAUSED, "relayer_paused");
  });

  it("persists global and per-chain kill-switch state durably across restarts", () => {
    withTempDir((dir) => {
      const ks1 = createKillSwitch({ dataDir: dir, initial: false });
      ks1.pause(ARB_SEPOLIA_CHAIN_ID);
      assert.equal(ks1.isPaused(ARB_SEPOLIA_CHAIN_ID), true);
      assert.equal(ks1.isPaused(BASE_SEPOLIA_CHAIN_ID), false);

      // Reload after simulated restart
      const ks2 = createKillSwitch({ dataDir: dir, initial: false });
      assert.equal(ks2.isPaused(), false);
      assert.equal(ks2.isPaused(ARB_SEPOLIA_CHAIN_ID), true);
      assert.equal(ks2.isPaused(BASE_SEPOLIA_CHAIN_ID), false);

      ks2.pause();
      const ks3 = createKillSwitch({ dataDir: dir, initial: false });
      assert.equal(ks3.isPaused(), true);
      assert.equal(ks3.isPaused(BASE_SEPOLIA_CHAIN_ID), true);

      ks3.unpause();
      ks3.unpause(ARB_SEPOLIA_CHAIN_ID);
      const ks4 = createKillSwitch({ dataDir: dir, initial: false });
      assert.equal(ks4.isPaused(), false);
      assert.equal(ks4.isPaused(ARB_SEPOLIA_CHAIN_ID), false);
    });
  });

  it("fails closed when initialized marker exists but kill-switch state file is missing", () => {
    withTempDir((dir) => {
      const ks1 = createKillSwitch({ dataDir: dir, initial: false });
      assert.equal(ks1.isPaused(), false);
      assert.equal(existsSync(ks1.filePath), true);
      assert.equal(existsSync(ks1.markerPath), true);

      // Delete state file while initialized marker remains
      unlinkSync(ks1.filePath);

      const ks2 = createKillSwitch({ dataDir: dir, initial: false });
      assert.equal(ks2.isPaused(), true);
      assert.equal(ks2.isPaused(ARB_SEPOLIA_CHAIN_ID), true);
      assert.equal(ks2.isPaused(BASE_SEPOLIA_CHAIN_ID), true);
      assert.equal(ks2.status().corrupt, true);
      assert.equal(ks2.status().missingState, true);
    });
  });

  it("fails closed when persisted kill-switch state is corrupt", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "kill-switch.json"), "not valid json", "utf8");
      const ks = createKillSwitch({ dataDir: dir, initial: false });
      assert.equal(ks.isPaused(), true);
      assert.equal(ks.isPaused(ARB_SEPOLIA_CHAIN_ID), true);
      assert.equal(ks.isPaused(BASE_SEPOLIA_CHAIN_ID), true);
      assert.equal(ks.status().corrupt, true);
    });
  });
});
