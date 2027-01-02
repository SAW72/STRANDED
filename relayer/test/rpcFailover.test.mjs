import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPublicClient } from "viem";
import { base } from "viem/chains";
import { ChainIdMismatchError, createFailoverTransport, createLiveStatus, parseRpcUrls, redactRpcUrl } from "../rpcTimeout.mjs";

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

test("createFailoverTransport refuses wrong-chain primary RPC and fails over to matching chain (F-5)", async () => {
  const makeMockRpc = (chainHex) =>
    http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}");
        const result = parsed.method === "eth_chainId" ? chainHex : "0x10";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result }));
      });
    });

  const wrongChain = makeMockRpc("0x1"); // Ethereum mainnet 1, NOT Base 8453
  const rightChain = makeMockRpc("0x2105"); // Base 8453
  await Promise.all([
    new Promise((r) => wrongChain.listen(0, "127.0.0.1", r)),
    new Promise((r) => rightChain.listen(0, "127.0.0.1", r)),
  ]);

  try {
    const wUrl = `http://127.0.0.1:${wrongChain.address().port}`;
    const rUrl = `http://127.0.0.1:${rightChain.address().port}`;

    // Fails over from wrong-chain primary to matching secondary
    const transport = createFailoverTransport([wUrl, rUrl], { expectedChainId: 8453, timeoutMs: 1000 });
    const client = createPublicClient({ chain: base, transport });
    assert.equal(await client.getBlockNumber(), 16n);

    // Refuses when ONLY wrong-chain RPC is configured
    const badOnly = createFailoverTransport([wUrl], { expectedChainId: 8453, timeoutMs: 1000 });
    const badClient = createPublicClient({ chain: base, transport: badOnly });
    await assert.rejects(() => badClient.getBlockNumber(), (err) => err instanceof ChainIdMismatchError || /chain_id_mismatch/i.test(String(err)));
  } finally {
    await Promise.all([
      new Promise((r) => wrongChain.close(r)),
      new Promise((r) => rightChain.close(r)),
    ]);
  }
});

test("createLiveStatus marks rpc degraded on chain_id_mismatch (F-5)", async () => {
  const status = createLiveStatus({
    publicClient: {
      getBlockNumber: async () => 100n,
      getChainId: async () => 1,
      getCode: async () => "0x6001",
    },
    swap: "0x1111111111111111111111111111111111111111",
    relayerAddress: "0x2222222222222222222222222222222222222222",
    chainId: 8453,
  });
  const body = await status();
  assert.equal(body.live, false);
  assert.equal(body.rpc, "degraded");
  assert.equal(body.rpcError, "chain_id_mismatch");
});
