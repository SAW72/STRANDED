import { parseQuoteBody } from "../quoteRequest.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createRelayerApp } from "../app.mjs";
import {
  ChainModeMismatchError,
  MAINNET_CHAIN_IDS,
  TESTNET_CHAIN_IDS,
  getSupportedChainIds,
  resolveChainConfig,
  wrongChainMessage,
} from "../chains.mjs";
import { createKillSwitch } from "../killSwitch.mjs";

test("chain lists keep testnet and mainnet strictly disjoint", () => {
  for (const id of TESTNET_CHAIN_IDS) {
    assert.equal(MAINNET_CHAIN_IDS.includes(id), false, `testnet id ${id} must not be in mainnet list`);
  }
  assert.deepEqual([...getSupportedChainIds("testnet")], [421614, 84532]);
  assert.deepEqual([...getSupportedChainIds("mainnet")], [1, 8453, 42161]);
});

test("resolveChainConfig selects matching viem chain for every supported testnet and mainnet", () => {
  const arbSep = resolveChainConfig(421614, { networkMode: "testnet" });
  assert.equal(arbSep.viemChain.id, 421614);
  assert.equal(arbSep.name, "Arbitrum Sepolia");

  const baseSep = resolveChainConfig(84532, { networkMode: "testnet" });
  assert.equal(baseSep.viemChain.id, 84532);
  assert.equal(baseSep.name, "Base Sepolia");

  const eth = resolveChainConfig(1, { networkMode: "mainnet" });
  assert.equal(eth.viemChain.id, 1);
  assert.equal(eth.name, "Ethereum Mainnet");

  const baseMain = resolveChainConfig(8453, { networkMode: "mainnet" });
  assert.equal(baseMain.viemChain.id, 8453);
  assert.equal(baseMain.name, "Base");

  const arbOne = resolveChainConfig(42161, { networkMode: "mainnet" });
  assert.equal(arbOne.viemChain.id, 42161);
  assert.equal(arbOne.name, "Arbitrum One");
});

test("resolveChainConfig fails loudly when testnet and mainnet chain IDs cross", () => {
  for (const mainnetId of [1, 8453, 42161]) {
    assert.throws(
      () => resolveChainConfig(mainnetId, { networkMode: "testnet" }),
      (err) => err instanceof ChainModeMismatchError && /forbidden in testnet mode/i.test(err.message),
    );
  }
  for (const testnetId of [84532, 421614, 11155111]) {
    assert.throws(
      () => resolveChainConfig(testnetId, { networkMode: "mainnet" }),
      (err) => err instanceof ChainModeMismatchError && /forbidden in mainnet mode/i.test(err.message),
    );
  }
  assert.throws(() => resolveChainConfig(137, { networkMode: "mainnet" }), ChainModeMismatchError);
  assert.throws(() => resolveChainConfig(8453, { networkMode: "staging" }), ChainModeMismatchError);
});

test("app.mjs wrong_chain response reflects active chain config (not hardcoded Arbitrum Sepolia)", async () => {
  for (const [chainId, expectedName] of [
    [84532, "Base Sepolia"],
    [8453, "Base"],
    [42161, "Arbitrum One"],
    [1, "Ethereum Mainnet"],
  ]) {
    assert.equal(wrongChainMessage(chainId), `This rescue only works on ${expectedName}.`);

    const server = createRelayerApp({
      killSwitch: createKillSwitch({ supportedChains: [chainId] }),
      allowedOrigins: ["http://localhost:5173"],
      liveStatus: async () => ({ ok: true, chainId }),
      buildQuote: async () => ({ ok: true }),
      submitRescue: async () => ({ ok: true }),
      chainId,
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address();
      const wrongId = chainId === 1 ? 8453 : 1;

      const qRes = await fetch(`http://127.0.0.1:${port}/v1/quotes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user: "0x0000000000000000000000000000000000000001",
          amountIn: "1000000",
          chainId: wrongId,
        }),
      });
      assert.equal(qRes.status, 400);
      const qBody = await qRes.json();
      assert.equal(qBody.error, "wrong_chain");
      assert.equal(qBody.message, `This rescue only works on ${expectedName}.`);

      const rRes = await fetch(`http://127.0.0.1:${port}/v1/rescues`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          order: {
            user: "0x0000000000000000000000000000000000000001",
            chainId: wrongId,
          },
        }),
      });
      assert.equal(rRes.status, 400);
      const rBody = await rRes.json();
      assert.equal(rBody.error, "wrong_chain");
      assert.equal(rBody.message, `This rescue only works on ${expectedName}.`);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }
});

test("parseQuoteBody accepts configured mainnet and Base Sepolia chainId (Item 1)", () => {
  const user = "0x0000000000000000000000000000000000000001";
  for (const cid of [1, 8453, 42161, 84532, 421614]) {
    const explicit = parseQuoteBody({ user, amountIn: "1000000", chainId: cid }, { defaultChainId: cid });
    assert.equal(explicit.chainId, cid);
    const omitted = parseQuoteBody({ user, amountIn: "1000000" }, { defaultChainId: cid });
    assert.equal(omitted.chainId, cid);
    const wrong = cid === 8453 ? 1 : 8453;
    assert.throws(
      () => parseQuoteBody({ user, amountIn: "1000000", chainId: wrong }, { defaultChainId: cid }),
      (err) => err && err.error === "wrong_chain",
    );
  }
});

test("app.mjs returns 503 relayer_paused before parseQuoteBody when chain is paused (Item 1)", async () => {
  const ks = createKillSwitch({ supportedChains: [8453] });
  ks.pause(8453);
  const server = createRelayerApp({
    killSwitch: ks,
    allowedOrigins: ["http://localhost:5173"],
    liveStatus: async () => ({ ok: true, chainId: 8453 }),
    buildQuote: async () => ({ ok: true }),
    submitRescue: async () => ({ ok: true }),
    chainId: 8453,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/v1/quotes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "0x0000000000000000000000000000000000000001", amountIn: "1000000", chainId: 8453 }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, "relayer_paused");
  } finally {
    await new Promise((r) => server.close(r));
  }
});
