#!/usr/bin/env node
// Refresh the OFAC SDN address snapshot used by the relayer's sanctions screening.
//
//   node sanctions/refresh.mjs            download, verify, atomically replace the snapshot
//   node sanctions/refresh.mjs --check    download and verify only, write nothing
//
// Exit code 0 on success, 1 on any failure (the previous snapshot is kept).
// The running relayer also refreshes itself daily; it picks up a snapshot written
// here on its next restart, or on its own next refresh.
import { parseSanctionsConfig, refreshSnapshot } from "./screening.mjs";

const dryRun = process.argv.includes("--check");
let config;

try {
  config = parseSanctionsConfig(process.env, { dataDir: process.env.DATA_DIR || "./data" });
  const snapshot = await refreshSnapshot({ config, dryRun });
  console.log(
    JSON.stringify({
      ok: true,
      wrote: dryRun ? null : config.snapshotPath,
      source: snapshot.source,
      publishDate: snapshot.publishDate,
      recordCount: snapshot.recordCount,
      sourceSha256: snapshot.sourceSha256,
      fetchedAt: snapshot.fetchedAt,
      evmAddressCount: snapshot.evm.length,
      solanaAddressCount: snapshot.solana.length,
      evmCountsByAsset: snapshot.evmCountsByAsset,
    }),
  );
} catch (err) {
  const reason = err && err.reason ? `parse_${err.reason}` : String((err && err.message) || "refresh_failed").slice(0, 120);
  console.error(JSON.stringify({ ok: false, error: reason, kept: config ? config.snapshotPath : null }));
  process.exit(1);
}
