import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { createPublicClient } from "viem";
import { arbitrumSepolia } from "viem/chains";
import { isTransientBroadcastError } from "../retry.mjs";
import {
  DEFAULT_HEALTH_RPC_TIMEOUT_MS,
  DEFAULT_RPC_TIMEOUT_MS,
  RpcTimeoutError,
  createBoundedTransport,
  createLiveStatus,
  parseHealthRpcTimeoutMs,
  parseRpcTimeoutMs,
  withRpcTimeout,
} from "../rpcTimeout.mjs";
import { req, withServer } from "./harness.mjs";

describe("bounded RPC timeouts", () => {
  it("parses RPC_TIMEOUT_MS and HEALTH_RPC_TIMEOUT_MS with safe defaults and caps", () => {
    assert.equal(parseRpcTimeoutMs(undefined), DEFAULT_RPC_TIMEOUT_MS);
    assert.ok(DEFAULT_RPC_TIMEOUT_MS <= 4000);
    assert.equal(parseRpcTimeoutMs("not-a-number"), DEFAULT_RPC_TIMEOUT_MS);
    assert.equal(parseRpcTimeoutMs("0"), DEFAULT_RPC_TIMEOUT_MS);
    assert.equal(parseRpcTimeoutMs("2500"), 2500);
    assert.equal(parseRpcTimeoutMs("50"), 100);
    assert.equal(parseRpcTimeoutMs("999999"), 30000);

    assert.equal(parseHealthRpcTimeoutMs(undefined), DEFAULT_HEALTH_RPC_TIMEOUT_MS);
    assert.ok(parseHealthRpcTimeoutMs("9000", 8000) <= 4000);
    assert.equal(parseHealthRpcTimeoutMs("1500", 3500), 1500);
  });

  it("withRpcTimeout rejects hanging calls with transient RpcTimeoutError", async () => {
    const fast = await withRpcTimeout(async () => "ok", 200, "fast");
    assert.equal(fast, "ok");

    const started = Date.now();
    await assert.rejects(
      () => withRpcTimeout(() => new Promise(() => {}), 120, "hang_probe"),
      (err) => {
        assert.ok(err instanceof RpcTimeoutError);
        assert.equal(err.code, "ETIMEDOUT");
        assert.equal(err.status, 503);
        assert.equal(isTransientBroadcastError(err), true);
        return true;
      },
    );
    assert.ok(Date.now() - started < 1000);
  });

  it("viem bounded transport times out without retrying upstream hangs", async () => {
    let hits = 0;
    const sockets = new Set();
    const hangingRpc = http.createServer((_req, res) => {
      hits += 1;
      void res;
      // Intentionally never respond to simulate an upstream RPC hang.
    });
    hangingRpc.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise((resolve) => hangingRpc.listen(0, "127.0.0.1", resolve));
    const { port } = hangingRpc.address();
    try {
      const transport = createBoundedTransport(`http://127.0.0.1:${port}`, { timeoutMs: 150 });
      const client = createPublicClient({ chain: arbitrumSepolia, transport });
      const started = Date.now();
      await assert.rejects(() => client.getBlockNumber());
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1500, `expected fast bounded timeout, took ${elapsed}ms`);
      assert.equal(hits, 1, "viem transport must use retryCount: 0 so retry.mjs owns retries");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => hangingRpc.close(resolve));
    }
  });

  it("hanging upstream RPC does not stall /health", async () => {
    const never = () => new Promise(() => {});
    const liveStatus = createLiveStatus({
      publicClient: {
        getBlockNumber: never,
        getChainId: never,
        getCode: never,
      },
      swap: "0x65e712222745A8FCCbF038A90Fa75caB0867993D",
      relayerAddress: "0x0000000000000000000000000000000000000001",
      chainId: 421614,
      healthTimeoutMs: 120,
    });

    await withServer({ liveStatus }, async ({ url }) => {
      const started = Date.now();
      const health = await req(url, "/health");
      const elapsed = Date.now() - started;
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);
      assert.equal(health.body.live, false);
      assert.equal(health.body.rpc, "degraded");
      assert.equal(health.body.rpcError, "rpc_timeout");
      assert.ok(elapsed < 1000, `/health must return promptly on RPC hang, took ${elapsed}ms`);
    });
  });
});
