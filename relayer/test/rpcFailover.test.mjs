import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPublicClient } from "viem";
import { base } from "viem/chains";
import { createFailoverTransport, parseRpcUrls, redactRpcUrl } from "../rpcTimeout.mjs";

test("parseRpcUrls merges and deduplicates RPC_URLS, RPC_URL, and RPC_FALLBACK_URLS", () => {
  const urls = parseRpcUrls({
    RPC_URLS: "https://primary.example/v2/key1, https://secondary.example/rpc",
    RPC_URL: "https://primary.example/v2/key1",
    RPC_FALLBACK_URLS: "https://tertiary.example/rpc",
  });
  assert.deepEqual(urls, [
    "https://primary.example/v2/key1",
    "https://secondary.example/rpc",
    "https://tertiary.example/rpc",
  ]);
  assert.equal(redactRpcUrl("https://primary.example/v2/secret-key?apiKey=123"), "https://primary.example");
});

test("parseRpcUrls rejects missing or non-http URLs", () => {
  assert.throws(() => parseRpcUrls({}), /At least one RPC URL/);
  assert.throws(() => parseRpcUrls({ RPC_URL: "ws://bad.example" }), /http or https/);
  assert.throws(() => parseRpcUrls({ RPC_URL: "not-a-url" }), /Invalid RPC URL/);
});

test("createFailoverTransport fails over from failing primary RPC to healthy secondary RPC", async () => {
  let primaryHits = 0;
  let secondaryHits = 0;

  const primary = http.createServer((_req, res) => {
    primaryHits += 1;
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "primary_down" }));
  });

  const secondary = http.createServer((req, res) => {
    secondaryHits += 1;
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: "0x2105" }));
    });
  });

  await Promise.all([
    new Promise((r) => primary.listen(0, "127.0.0.1", r)),
    new Promise((r) => secondary.listen(0, "127.0.0.1", r)),
  ]);

  try {
    const pUrl = `http://127.0.0.1:${primary.address().port}`;
    const sUrl = `http://127.0.0.1:${secondary.address().port}`;
    const transport = createFailoverTransport([pUrl, sUrl], { timeoutMs: 1000 });
    const client = createPublicClient({ chain: base, transport });

    const chainId = await client.getChainId();
    assert.equal(chainId, 8453);
    assert.equal(primaryHits >= 1, true);
    assert.equal(secondaryHits >= 1, true);
  } finally {
    await Promise.all([
      new Promise((r) => primary.close(r)),
      new Promise((r) => secondary.close(r)),
    ]);
  }
});
