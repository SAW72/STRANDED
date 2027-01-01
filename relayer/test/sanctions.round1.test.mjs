import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import * as viem from "viem";
import { createRelayerApp } from "../app.mjs";
import { createKillSwitch } from "../killSwitch.mjs";
import { createRescueLog } from "../rescueLog.mjs";
import * as httpError from "../httpError.mjs";
import { rescueAbi } from "../rescueAbi.mjs";
import { encodeSwapData } from "../quote.mjs";
import * as screeningModule from "../sanctions/screening.mjs";
import { OFAC_SDN_XML_URL } from "../sanctions/parseSdn.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const BUNDLED = join(here, "..", "sanctions", "sdn-snapshot.json");
const LISTED = "0x252a8bd2319d8a555b872990601221b3a2053bce";
const USER = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const TO = "0x3333333333333333333333333333333333333333";
const ROUTER = "0x4444444444444444444444444444444444444444";
const FEE = "0x30466A210961c0C2C13AF0A9d35dfC6E8858bA9D";
const OTHER_FEE = "0x5555555555555555555555555555555555555555";

const dirs = [];
let serverSource;
let sample;
before(async () => {
  serverSource = await readFile(join(here, "..", "server.mjs"), "utf8");
  sample = await readFile(join(here, "..", "sanctions", "fixtures", "sdn-sample.xml"), "utf8");
});
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function tempDir() {
  const d = await mkdtemp(join(tmpdir(), "ofac-round1-"));
  dirs.push(d);
  return d;
}

function section(startText, endText) {
  const start = serverSource.indexOf(startText);
  const end = serverSource.indexOf(endText, start);
  assert.ok(start >= 0 && end > start, "server section " + startText);
  return serverSource.slice(start, end);
}

/**
 * Run the real validation at the top of server.mjs submitRescue, stopping where
 * it would claim the rescue intent. Nothing is signed or sent.
 */
function realSubmitValidation(configuredFeeTo, onPass) {
  const asOrder = section("function asOrder(raw) {", "async function readSentBlock()");
  const submit = section("async function submitRescue(body) {", "    return await withRescueIntentClaim(");
  const code = asOrder + "\n" + submit + "\n return onPass(order);\n } catch (err) { throw err; }\n}\nsubmitRescue;";
  const context = {
    ...httpError,
    ...screeningModule,
    ...viem,
    FEE_TO: configuredFeeTo,
    ROUTER,
    CHAIN_ID: 421614,
    rescueAbi,
    encodeSwapData,
    orderLogSummary: () => ({}),
    callDigest: () => ({ txInputHash: "0x" }),
    onPass,
  };
  return vm.runInNewContext(code, context);
}

function order(extra = {}) {
  const data = encodeSwapData(TOKEN, 1n, TO);
  return {
    user: USER,
    tokenIn: TOKEN,
    amountIn: "1000",
    feeAmount: "10",
    feeTo: FEE,
    amountSwap: "1",
    minAmountOut: "0",
    to: TO,
    nativeTo: TO,
    router: ROUTER,
    pathHash: viem.keccak256(data),
    chainId: "421614",
    deadline: "4294967295",
    nonce: "1",
    ...extra,
  };
}

function body(orderExtra = {}, extra = {}) {
  return { order: order(orderExtra), orderSignature: "0xabcd", v: 27, r: "0x" + "11".repeat(32), s: "0x" + "22".repeat(32), ...extra };
}

async function withApp(opts, fn) {
  const dir = await tempDir();
  const config = {
    ...screeningModule.parseSanctionsConfig({}, { dataDir: dir }),
    bundledPath: BUNDLED,
    refreshEnabled: false,
  };
  const screening = screeningModule.createSanctionsScreening({
    config,
    rescueLog: createRescueLog({ dataDir: dir }),
    tokenAddress: TOKEN,
    log: () => {},
    fetchImpl: opts.fetchImpl,
  });
  await screening.load();
  let passed = 0;
  const configured = Object.prototype.hasOwnProperty.call(opts, "feeTo") ? opts.feeTo : FEE;
  const submit = realSubmitValidation(configured, () => {
    passed += 1;
    return { ok: true, txHash: "0x" + "ab".repeat(32) };
  });
  const server = createRelayerApp({
    killSwitch: createKillSwitch(),
    liveStatus: async () => ({ ok: true }),
    allowedOrigins: [],
    chainId: 421614,
    buildQuote: async (b) => {
      await screening.screenQuote(b, "POST /v1/quotes");
      return { quoteId: "q1" };
    },
    submitRescue: async (b) => {
      await screening.screenRescue(b, "POST /v1/rescues");
      return submit(b);
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const post = async (path, payload) => {
    const res = await fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({ post, passed: () => passed, dir, screening });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function expect(r, status, code, label = "") {
  assert.deepEqual({ status: r.status, error: r.body && r.body.error }, { status, error: code }, label + " " + JSON.stringify(r));
}

function withSwap(swapData) {
  let pathHash = order().pathHash;
  if (typeof swapData === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(swapData)) pathHash = viem.keccak256(swapData);
  return body({ pathHash }, { swapData });
}

describe("round 1: fee recipient", () => {
  it("R1 listed feeTo is blocked as a sanctioned address", async () => {
    await withApp({}, async ({ post, passed, dir }) => {
      expect(await post("/v1/rescues", body({ feeTo: LISTED })), 403, "sanctioned_address");
      expect(await post("/v1/rescues", body({ feeTo: LISTED.toUpperCase().replace("0X", "0x") })), 403, "sanctioned_address");
      assert.equal(passed(), 0);
      const log = await readFile(join(dir, "rescues.jsonl"), "utf8");
      assert.match(log, /"event":"sanctions_blocked"/);
    });
    // Even if the operator configured a listed fee recipient, screening refuses it.
    await withApp({ feeTo: LISTED }, async ({ post, passed }) => {
      expect(await post("/v1/rescues", body({ feeTo: LISTED })), 403, "sanctioned_address");
      assert.equal(passed(), 0);
    });
  });

  it("R1 feeTo other than the configured FEE_TO is refused", async () => {
    await withApp({}, async ({ post, passed }) => {
      expect(await post("/v1/rescues", body({ feeTo: OTHER_FEE })), 400, "fee_recipient_mismatch");
      expect(await post("/v1/rescues", body({ feeTo: undefined })), 400, "fee_recipient_mismatch");
      assert.equal(passed(), 0);

      for (const feeTo of [FEE, FEE.toLowerCase(), "0x" + FEE.slice(2).toUpperCase()]) {
        const r = await post("/v1/rescues", body({ feeTo }));
        assert.equal(r.status, 200, feeTo + " " + JSON.stringify(r.body));
      }
      assert.equal(passed(), 3);
    });
  });

  it("R1 submit fails closed when FEE_TO is unset", async () => {
    for (const feeTo of [undefined, "", "   "]) {
      await withApp({ feeTo }, async ({ post, passed }) => {
        expect(await post("/v1/rescues", body()), 503, "fee_recipient_unavailable");
        assert.equal(passed(), 0);
      });
    }
  });
});

describe("round 1: swapData", () => {
  it("R1 uppercase swapData is normalized and a listed address is blocked", async () => {
    const listed = encodeSwapData(TOKEN, 1n, LISTED);
    const listedToken = encodeSwapData(LISTED, 1n, TO);
    const variants = [
      "0x" + listed.slice(2).toUpperCase(),
      listed.toUpperCase(),
      "0X" + listed.slice(2),
      listedToken.toUpperCase(),
    ];
    await withApp({}, async ({ screening }) => {
      for (const swapData of variants) {
        await assert.rejects(
          screening.screenRescue(body({}, { swapData })),
          (err) => err.status === 403 && err.error === "sanctioned_address",
          "expected sanctioned_address for " + swapData.slice(0, 12),
        );
      }
      const clean = encodeSwapData(TOKEN, 1n, TO);
      await screening.screenRescue(body({}, { swapData: clean.toUpperCase() }));
    });
    await withApp({}, async ({ post, passed }) => {
      expect(await post("/v1/rescues", body({ pathHash: viem.keccak256(listed) }, { swapData: "0x" + listed.slice(2).toUpperCase() })), 403, "sanctioned_address");
      assert.equal(passed(), 0);
    });
  });

  it("R1 swapData that fails to decode is refused with 400", async () => {
    const clean = encodeSwapData(TOKEN, 1n, TO);
    const dirty = clean.slice(0, 10) + "ff" + clean.slice(12);
    const variants = [clean.slice(0, 40), clean.slice(0, 10), "0x", "0xzz", "not-hex", 123, clean + "a", dirty, clean + "00".repeat(32)];
    await withApp({}, async ({ post, passed }) => {
      for (const swapData of variants) {
        expect(await post("/v1/rescues", withSwap(swapData)), 400, "invalid_swap_data", String(swapData));
      }
      assert.equal(passed(), 0);
      const omitted = await post("/v1/rescues", body());
      assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
    });
  });

  it("R1 swapData selector other than swapExact is refused with 400", async () => {
    const listed = encodeSwapData(TOKEN, 1n, LISTED);
    const clean = encodeSwapData(TOKEN, 1n, TO);
    await withApp({}, async ({ post, passed }) => {
      for (const swapData of ["0xdeadbeef" + listed.slice(10), "0xDEADBEEF" + clean.slice(10), "0xa9059cbb" + clean.slice(10)]) {
        expect(await post("/v1/rescues", withSwap(swapData)), 400, "unsupported_swap_data", swapData);
      }
      assert.equal(passed(), 0);
    });
  });
});

describe("round 1: whitespace", () => {
  it("R1 listed addresses with surrounding whitespace are blocked on quotes and submits", async () => {
    await withApp({}, async ({ post, screening }) => {
      for (const padded of [" " + LISTED, LISTED + " ", "\t" + LISTED + "\n", "  " + LISTED.toUpperCase().replace("0X", "0x") + "  "]) {
        for (const path of ["/quotes", "/v1/quotes"]) {
          for (const field of ["user", "tokenIn", "to", "nativeTo"]) {
            expect(await post(path, { user: USER, tokenIn: TOKEN, amountIn: "1000", to: TO, nativeTo: TO, [field]: padded }), 403, "sanctioned_address", path + " " + field);
          }
        }
        for (const field of ["user", "tokenIn", "to", "nativeTo"]) {
          expect(await post("/v1/rescues", body({ [field]: padded })), 403, "sanctioned_address", "submit " + field);
        }
        await assert.rejects(
          screening.screenRescue(body({ feeTo: padded })),
          (err) => err.status === 403 && err.error === "sanctioned_address",
          "expected sanctioned_address for padded feeTo",
        );
      }
    });
  });
});

describe("round 1: sanctions source", () => {
  const storage = "https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/example/SDN.XML";
  const redirect = (location) => new Response(null, { status: 302, headers: { location } });

  it("R1 SANCTIONS_SOURCE_URL accepts only the official OFAC HTTPS host", async () => {
    const dir = await tempDir();
    assert.equal(screeningModule.parseSanctionsConfig({}, { dataDir: dir }).sourceUrl, OFAC_SDN_XML_URL);
    const bad = [
      "http://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML",
      "https://example.com/SDN.XML",
      "https://sanctionslistservice.ofac.treas.gov.example.com/SDN.XML",
      "https://sanctionslistservice.ofac.treas.gov:8443/SDN.XML",
      "https://user:pass@sanctionslistservice.ofac.treas.gov/SDN.XML",
      storage,
      "not a url",
    ];
    for (const value of bad) {
      assert.throws(
        () => screeningModule.parseSanctionsConfig({ SANCTIONS_SOURCE_URL: value }, { dataDir: dir }),
        /SANCTIONS_SOURCE_URL/,
        value,
      );
      const config = { ...screeningModule.parseSanctionsConfig({}, { dataDir: dir }), sourceUrl: value, bundledPath: BUNDLED };
      assert.throws(() => screeningModule.createSanctionsScreening({ config, log: () => {} }), /SANCTIONS_SOURCE_URL/, value);
      let calls = 0;
      await assert.rejects(
        screeningModule.refreshSnapshot({
          config: { ...config, minEvmAddresses: 10 },
          fetchImpl: async () => {
            calls += 1;
            return new Response(sample);
          },
        }),
        /SANCTIONS_SOURCE_URL/,
        value,
      );
      assert.equal(calls, 0);
    }
  });

  it("R1 refresh refuses unapproved redirects and keeps the last good list", async () => {
    const calls = [];
    let target = "https://example.com/SDN.XML";
    await withApp(
      {
        fetchImpl: async (url, init) => {
          calls.push({ url: String(url), redirect: init.redirect });
          if (String(url) === OFAC_SDN_XML_URL && init.redirect === "manual") return redirect(target);
          if (String(url) === OFAC_SDN_XML_URL) return new Response(sample);
          return new Response(sample);
        },
      },
      async ({ screening, post }) => {
        for (const next of [
          "https://example.com/SDN.XML",
          "http://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/example/SDN.XML",
          "https://other-bucket.s3.us-gov-west-1.amazonaws.com/Published/example/SDN.XML",
        ]) {
          target = next;
          calls.length = 0;
          const result = await screening.refresh();
          assert.equal(result.ok, false, next);
          assert.equal(result.error, "download_redirect_refused");
          assert.deepEqual(calls, [{ url: OFAC_SDN_XML_URL, redirect: "manual" }]);
          assert.equal(screening.status().available, true);
          assert.equal(screening.status().origin, "bundled");
          expect(await post("/v1/rescues", body({ user: LISTED })), 403, "sanctioned_address");
        }
      },
    );
  });

  it("R1 refresh allows only the official OFAC storage redirect once", async () => {
    const dir = await tempDir();
    const config = { ...screeningModule.parseSanctionsConfig({}, { dataDir: dir }), minEvmAddresses: 10 };
    let second = false;
    const fetchImpl = async (url, init) => {
      assert.equal(init.redirect, "manual");
      if (String(url) === OFAC_SDN_XML_URL) return redirect(storage);
      assert.equal(String(url), storage);
      return second ? redirect("https://example.com/SDN.XML") : new Response(sample);
    };
    const snap = await screeningModule.refreshSnapshot({ config, fetchImpl, dryRun: true });
    assert.equal(snap.evm.length, 23);
    second = true;
    await assert.rejects(screeningModule.refreshSnapshot({ config, fetchImpl, dryRun: true }), /download_redirect_refused/);
  });

  it("R1 manual refresh reports an invalid SANCTIONS_SOURCE_URL clearly", async () => {
    const { spawnSync } = await import("node:child_process");
    const dir = await tempDir();
    const script = fileURLToPath(new URL("../sanctions/refresh.mjs", pathToFileURL(join(here, "x.mjs"))));
    const stub = join(dir, "no-network.mjs");
    await writeFile(stub, 'globalThis.fetch = async () => new Response("stub", { status: 404 });');
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, script, "--check"], {
      env: { PATH: process.env.PATH, DATA_DIR: dir, SANCTIONS_SOURCE_URL: "http://example.com/sdn.xml" },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(r.status, 1);
    const last = JSON.parse(r.stderr.trim().split("\n").pop());
    assert.match(last.error, /SANCTIONS_SOURCE_URL/);
  });
});
