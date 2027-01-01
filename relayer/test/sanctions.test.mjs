import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFunctionData } from "viem";
import { createRelayerApp } from "../app.mjs";
import { createKillSwitch } from "../killSwitch.mjs";
import { createRescueLog } from "../rescueLog.mjs";
import { toPublicError } from "../httpError.mjs";
import { buildSnapshot, parseSdnXml, validateSnapshot } from "../sanctions/parseSdn.mjs";
import {
  createSanctionsScreening,
  parseSanctionsConfig,
  quoteAddresses,
  refreshSnapshot,
  rescueAddresses,
} from "../sanctions/screening.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const SAMPLE = join(here, "..", "sanctions", "fixtures", "sdn-sample.xml");
const BUNDLED = join(here, "..", "sanctions", "sdn-snapshot.json");

// Real OFAC SDN digital currency addresses (publish date 12/18/2026).
const LISTED_ETH = "0x252a8bd2319d8a555b872990601221b3a2053bce";
const LISTED_ETH_CHECKSUM = "0x1CAb8177ACe78b1B6B1c393371F4f2dCAE40CbEB";
const LISTED_ARB = "0x4f47bc496083c727c5fbe3ce9cdf2b0f6496270c";
const CLEAN_USER = "0x1111111111111111111111111111111111111111";
const CLEAN_TOKEN = "0x2222222222222222222222222222222222222222";
const CLEAN_TO = "0x3333333333333333333333333333333333333333";
const CLEAN_NATIVE = "0x4444444444444444444444444444444444444444";

const HOUR = 60 * 60 * 1000;
const dirs = [];
async function tempDir() {
  const d = await mkdtemp(join(tmpdir(), "ofac-test-"));
  dirs.push(d);
  return d;
}
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let sampleXml;
let bundled;
before(async () => {
  sampleXml = await readFile(SAMPLE, "utf8");
  bundled = JSON.parse(await readFile(BUNDLED, "utf8"));
});

function snapshotFrom(parsed, fetchedAt) {
  return buildSnapshot(parsed, { fetchedAt });
}

async function writeSnapshot(dir, snap) {
  const path = join(dir, "sanctions", "sdn-snapshot.json");
  await mkdir(join(dir, "sanctions"), { recursive: true });
  await writeFile(path, typeof snap === "string" ? snap : JSON.stringify(snap));
  return path;
}

function config(dir, extra = {}) {
  return {
    ...parseSanctionsConfig({}, { dataDir: dir }),
    bundledPath: BUNDLED,
    refreshEnabled: false,
    ...extra,
  };
}

function swapData(tokenIn, to) {
  return encodeFunctionData({
    abi: [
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
    ],
    functionName: "swapExact",
    args: [tokenIn, 1n, to],
  });
}

function cleanQuote(extra = {}) {
  return { user: CLEAN_USER, tokenIn: CLEAN_TOKEN, amountIn: "1000", to: CLEAN_TO, nativeTo: CLEAN_NATIVE, ...extra };
}

function cleanRescue(orderExtra = {}, extra = {}) {
  return {
    order: {
      user: CLEAN_USER,
      tokenIn: CLEAN_TOKEN,
      to: CLEAN_TO,
      nativeTo: CLEAN_NATIVE,
      amountIn: "1000",
      ...orderExtra,
    },
    ...extra,
  };
}

/** HTTP app wired the same way server.mjs wires screening. */
async function withScreenedServer(screening, fn) {
  let quoteCalls = 0;
  let rescueCalls = 0;
  const server = createRelayerApp({
    killSwitch: createKillSwitch(),
    liveStatus: async () => ({ ok: true, live: true, chainId: 421614, sanctions: screening.status() }),
    allowedOrigins: [],
    chainId: 421614,
    buildQuote: async (body) => {
      await screening.screenQuote(body, "POST /v1/quotes");
      quoteCalls += 1;
      return { quoteId: "q1", user: body.user };
    },
    submitRescue: async (body) => {
      await screening.screenRescue(body, "POST /v1/rescues");
      rescueCalls += 1;
      return { ok: true, txHash: `0x${"ab".repeat(32)}` };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const post = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, body: await res.json() };
  };
  try {
    return await fn({ post, get, quoteCalls: () => quoteCalls, rescueCalls: () => rescueCalls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function loadedScreening(opts = {}) {
  const dir = opts.dir || (await tempDir());
  const screening = createSanctionsScreening({
    config: config(dir, opts.config || {}),
    rescueLog: opts.rescueLog || createRescueLog({ dataDir: dir }),
    tokenAddress: opts.tokenAddress || CLEAN_TOKEN,
    now: opts.now,
    fetchImpl: opts.fetchImpl,
    log: () => {},
  });
  await screening.load();
  return { screening, dir };
}

const QUOTE_PATHS = ["/quotes", "/v1/quotes"];

describe("OFAC SDN parser", () => {
  it("parses a small real-format SDN XML sample", () => {
    const parsed = parseSdnXml(sampleXml);
    assert.equal(parsed.publishDate, "2026-12-18");
    assert.equal(parsed.recordCount, 5);
    assert.equal(parsed.evm.length, 23);
    assert.ok(parsed.evm.includes(LISTED_ETH));
    assert.ok(parsed.evm.includes(LISTED_ETH_CHECKSUM.toLowerCase()));
    assert.ok(parsed.evm.includes(LISTED_ARB), "ARB-labeled EVM address is included");
    assert.ok(parsed.evm.every((a) => a === a.toLowerCase()));
    assert.equal(parsed.solana.length, 1);
    assert.equal(parsed.evmCountsByAsset.ETH, 23);
  });

  it("matches the bundled snapshot to the official list metadata", () => {
    assert.equal(bundled.publishDate, "2026-12-18");
    assert.equal(bundled.recordCount, 19635);
    assert.equal(bundled.sourceSha256, "85678d080394baa053f1cd85ad69e1a3586d781ea17e371e1cc9ef8de4623873");
    assert.equal(bundled.evm.length, 127);
    assert.equal(bundled.solana.length, 4);
    assert.ok(validateSnapshot(bundled, { minEvmAddresses: 50 }).ok);
  });

  it("rejects truncated, non-SDN and count-mismatched XML", () => {
    assert.throws(() => parseSdnXml(sampleXml.slice(0, sampleXml.length - 40)), /truncated/);
    assert.throws(() => parseSdnXml("<html>nope</html>"), /not_sdn_xml/);
    assert.throws(() => parseSdnXml(sampleXml.replace("<Record_Count>5<", "<Record_Count>9<")), /record_count_mismatch/);
  });
});

describe("address collection", () => {
  it("quote covers user, token and both destinations, with defaults", () => {
    assert.deepEqual(quoteAddresses({ user: CLEAN_USER }, { tokenAddress: CLEAN_TOKEN }), [
      CLEAN_USER,
      CLEAN_TOKEN,
      CLEAN_USER,
      CLEAN_USER,
      CLEAN_TOKEN,
    ]);
  });

  it("rescue covers order user, token, both destinations and swapData addresses", () => {
    const body = cleanRescue({}, { swapData: swapData(CLEAN_TOKEN, CLEAN_NATIVE) });
    const addrs = rescueAddresses(body, { tokenAddress: CLEAN_TOKEN }).map((a) => String(a).toLowerCase());
    for (const a of [CLEAN_USER, CLEAN_TOKEN, CLEAN_TO, CLEAN_NATIVE]) assert.ok(addrs.includes(a), a);
  });
});

describe("screening over HTTP", () => {
  it("lets a clean quote and rescue through on every path", async () => {
    const { screening } = await loadedScreening();
    await withScreenedServer(screening, async ({ post, quoteCalls, rescueCalls }) => {
      for (const p of QUOTE_PATHS) {
        const r = await post(p, cleanQuote());
        assert.equal(r.status, 200, JSON.stringify(r.body));
      }
      const s = await post("/v1/rescues", cleanRescue());
      assert.equal(s.status, 200, JSON.stringify(s.body));
      assert.equal(quoteCalls(), 2);
      assert.equal(rescueCalls(), 1);
    });
  });

  const cases = [
    ["listed user", () => cleanQuote({ user: LISTED_ETH }), () => cleanRescue({ user: LISTED_ETH })],
    ["listed token", () => cleanQuote({ tokenIn: LISTED_ETH }), () => cleanRescue({ tokenIn: LISTED_ETH })],
    ["listed token destination (to)", () => cleanQuote({ to: LISTED_ETH }), () => cleanRescue({ to: LISTED_ETH })],
    [
      "listed native destination (nativeTo)",
      () => cleanQuote({ nativeTo: LISTED_ETH }),
      () => cleanRescue({ nativeTo: LISTED_ETH }),
    ],
  ];

  for (const [name, quote, rescue] of cases) {
    it(`blocks a ${name} on every quote path and on submit, including re-quotes and retries`, async () => {
      const dir = await tempDir();
      const { screening } = await loadedScreening({ dir });
      await withScreenedServer(screening, async ({ post, quoteCalls, rescueCalls }) => {
        for (const p of QUOTE_PATHS) {
          for (let i = 0; i < 2; i += 1) {
            const r = await post(p, quote());
            assert.equal(r.status, 403, `${p} ${JSON.stringify(r.body)}`);
            assert.equal(r.body.error, "sanctioned_address");
            assert.equal(r.body.ok, false);
            const text = JSON.stringify(r.body).toLowerCase();
            assert.equal(text.includes(LISTED_ETH), false, "response does not echo the address");
            assert.equal(/user|token|native|destination|field/.test(String(r.body.message || "")), false);
          }
        }
        for (let i = 0; i < 2; i += 1) {
          const s = await post("/v1/rescues", rescue());
          assert.equal(s.status, 403, JSON.stringify(s.body));
          assert.equal(s.body.error, "sanctioned_address");
        }
        assert.equal(quoteCalls(), 0);
        assert.equal(rescueCalls(), 0);
      });
      const lines = (await readFile(join(dir, "rescues.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
      const blocked = lines.filter((l) => l.event === "sanctions_blocked");
      assert.equal(blocked.length, 6);
      for (const row of blocked) {
        assert.equal(row.addresses, LISTED_ETH);
        assert.equal(row.listPublishDate, "2026-12-18");
        assert.match(row.listSha256, /^[0-9a-f]{64}$/);
        assert.ok(!Number.isNaN(Date.parse(row.ts)));
        assert.ok(["quote", "submit"].includes(row.stage));
      }
    });
  }

  it("blocks a listed address written in checksum or upper case", async () => {
    const { screening } = await loadedScreening();
    await withScreenedServer(screening, async ({ post }) => {
      const upper = `0x${LISTED_ETH.slice(2).toUpperCase()}`;
      for (const variant of [LISTED_ETH_CHECKSUM, upper]) {
        const q = await post("/v1/quotes", cleanQuote({ user: variant }));
        assert.equal(q.status, 403, variant);
        const s = await post("/v1/rescues", cleanRescue({ nativeTo: variant }));
        assert.equal(s.status, 403, variant);
      }
    });
  });

  it("blocks a listed recipient hidden in swapData", async () => {
    const { screening } = await loadedScreening();
    await withScreenedServer(screening, async ({ post, rescueCalls }) => {
      const s = await post("/v1/rescues", cleanRescue({}, { swapData: swapData(CLEAN_TOKEN, LISTED_ETH) }));
      assert.equal(s.status, 403);
      assert.equal(rescueCalls(), 0);
    });
  });

  it("blocks when the configured default token is listed", async () => {
    const { screening } = await loadedScreening({ tokenAddress: LISTED_ARB });
    await withScreenedServer(screening, async ({ post }) => {
      const q = cleanQuote();
      delete q.tokenIn;
      assert.equal((await post("/quotes", q)).status, 403);
      const r = cleanRescue();
      delete r.order.tokenIn;
      assert.equal((await post("/v1/rescues", r)).status, 403);
    });
  });
});

describe("fail closed", () => {
  async function expectUnavailable(screening) {
    await withScreenedServer(screening, async ({ post, get, quoteCalls, rescueCalls }) => {
      for (const p of QUOTE_PATHS) {
        const q = await post(p, cleanQuote());
        assert.equal(q.status, 503, JSON.stringify(q.body));
        assert.equal(q.body.error, "sanctions_list_unavailable");
      }
      const s = await post("/v1/rescues", cleanRescue());
      assert.equal(s.status, 503);
      assert.equal(s.body.error, "sanctions_list_unavailable");
      assert.equal(quoteCalls(), 0);
      assert.equal(rescueCalls(), 0);
      const h = await get("/health");
      assert.equal(h.status, 200);
      assert.equal(h.body.sanctions.available, false);
    });
  }

  it("refuses when no list exists", async () => {
    const dir = await tempDir();
    const screening = createSanctionsScreening({
      config: config(dir, { bundledPath: join(dir, "nope.json") }),
      log: () => {},
    });
    await screening.load();
    assert.equal(screening.status().reason, "missing");
    await expectUnavailable(screening);
  });

  it("refuses when the list is corrupt", async () => {
    const dir = await tempDir();
    await writeSnapshot(dir, "{not json");
    const screening = createSanctionsScreening({
      config: config(dir, { bundledPath: join(dir, "nope.json") }),
      log: () => {},
    });
    await screening.load();
    assert.equal(screening.status().reason, "corrupt");
    await expectUnavailable(screening);
  });

  it("refuses when the list is empty or suspiciously small", async () => {
    for (const [evm, reason] of [[[], "empty"], [bundled.evm.slice(0, 3), "too_small"]]) {
      const dir = await tempDir();
      await writeSnapshot(dir, { ...bundled, evm });
      const screening = createSanctionsScreening({
        config: config(dir, { bundledPath: join(dir, "nope.json") }),
        log: () => {},
      });
      await screening.load();
      assert.equal(screening.status().reason, reason);
      await expectUnavailable(screening);
    }
  });

  it("refuses when the list is older than the max age", async () => {
    const fetched = Date.parse(bundled.fetchedAt);
    const { screening } = await loadedScreening({ now: () => fetched + 169 * HOUR });
    assert.equal(screening.status().reason, "stale");
    await expectUnavailable(screening);
  });

  it("reports list state on health when available", async () => {
    const { screening } = await loadedScreening();
    await withScreenedServer(screening, async ({ get }) => {
      const h = await get("/v1/health");
      assert.equal(h.body.sanctions.available, true);
      assert.equal(h.body.sanctions.publishDate, "2026-12-18");
      assert.equal(h.body.sanctions.evmAddressCount, 127);
    });
  });

  it("maps both codes to their HTTP status", () => {
    const a = toPublicError(Object.assign(new Error("x"), { status: 403, error: "sanctioned_address" }));
    assert.equal(a.status, 403);
    const b = toPublicError(Object.assign(new Error("x"), { status: 503, error: "sanctions_list_unavailable" }));
    assert.equal(b.status, 503);
  });
});

describe("refresh", () => {
  function xmlResponse(xml, status = 200) {
    return { ok: status === 200, status, arrayBuffer: async () => Buffer.from(xml, "utf8") };
  }

  it("downloads, verifies and atomically swaps in a new list", async () => {
    const dir = await tempDir();
    const cfg = config(dir, { minEvmAddresses: 10 });
    const snap = await refreshSnapshot({ config: cfg, fetchImpl: async () => xmlResponse(sampleXml) });
    assert.equal(snap.evm.length, 23);
    const onDisk = JSON.parse(await readFile(cfg.snapshotPath, "utf8"));
    assert.equal(onDisk.sourceSha256, snap.sourceSha256);
    const files = await readdir(join(dir, "sanctions"));
    assert.deepEqual(files, ["sdn-snapshot.json"], "no temp file left behind");
  });

  it("a failed refresh keeps the last good list while it is within max age", async () => {
    const dir = await tempDir();
    const { screening } = await loadedScreening({
      dir,
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    const before = screening.status();
    const result = await screening.refresh();
    assert.equal(result.ok, false);
    const afterStatus = screening.status();
    assert.equal(afterStatus.available, true);
    assert.equal(afterStatus.sourceSha256, before.sourceSha256);
    assert.equal(afterStatus.lastRefresh.ok, false);
    await withScreenedServer(screening, async ({ post }) => {
      assert.equal((await post("/v1/quotes", cleanQuote())).status, 200);
      assert.equal((await post("/v1/rescues", cleanRescue({ user: LISTED_ETH }))).status, 403);
    });
  });

  it("a failed refresh does not rescue a stale list", async () => {
    const fetched = Date.parse(bundled.fetchedAt);
    const { screening } = await loadedScreening({
      now: () => fetched + 200 * HOUR,
      fetchImpl: async () => xmlResponse("<html>maintenance</html>"),
    });
    assert.equal((await screening.refresh()).ok, false);
    assert.equal(screening.status().available, false);
    await expectUnavailable503(screening);
  });

  it("rejects a download with too few addresses and keeps the old snapshot file", async () => {
    const dir = await tempDir();
    const cfg = config(dir, { minEvmAddresses: 10 });
    await refreshSnapshot({ config: cfg, fetchImpl: async () => xmlResponse(sampleXml) });
    const before = await readFile(cfg.snapshotPath, "utf8");
    await assert.rejects(
      refreshSnapshot({ config: { ...cfg, minEvmAddresses: 500 }, fetchImpl: async () => xmlResponse(sampleXml) }),
      /too_few_evm_addresses/,
    );
    await assert.rejects(
      refreshSnapshot({ config: cfg, fetchImpl: async () => xmlResponse(sampleXml.slice(0, 1000)) }),
      /truncated/,
    );
    assert.equal(await readFile(cfg.snapshotPath, "utf8"), before);
  });

  it("a successful refresh replaces the list and lifts staleness", async () => {
    const dir = await tempDir();
    let clock = Date.parse(bundled.fetchedAt) + 300 * HOUR;
    const { screening } = await loadedScreening({
      dir,
      now: () => clock,
      config: { minEvmAddresses: 10 },
      fetchImpl: async () => xmlResponse(sampleXml),
    });
    assert.equal(screening.status().reason, "stale");
    assert.equal((await screening.refresh()).ok, true);
    const s = screening.status();
    assert.equal(s.available, true);
    assert.equal(s.origin, "refreshed");
    assert.equal(s.evmAddressCount, 23);
  });
});

async function expectUnavailable503(screening) {
  await withScreenedServer(screening, async ({ post }) => {
    const q = await post("/v1/quotes", cleanQuote());
    assert.equal(q.status, 503);
    assert.equal(q.body.error, "sanctions_list_unavailable");
  });
}

describe("server wiring", () => {
  it("screens quotes and rescues before the handlers and reports status on health", async () => {
    const src = await readFile(join(here, "..", "server.mjs"), "utf8");
    assert.match(src, /await sanctions\.screenQuote\(body/);
    assert.match(src, /await sanctions\.screenRescue\(body/);
    assert.match(src, /sanctions: sanctions\.status\(\)/);
    assert.match(src, /await sanctions\.start\(\)/);
  });
});
