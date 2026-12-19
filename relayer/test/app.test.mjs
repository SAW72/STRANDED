import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { req, withServer } from "./harness.mjs";
import { createKillSwitch } from "../killSwitch.mjs";

describe("relayer HTTP kill switch", () => {
  it("refuses quotes and rescues when paused; health stays 200 with paused=true", async () => {
    await withServer({ killSwitch: createKillSwitch({ initial: true }) }, async ({ url, quoteCalls, rescueCalls }) => {
      const health = await req(url, "/health");
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);
      assert.equal(health.body.paused, true);
      assert.equal(health.body.chainId, 421614);

      const quote = await req(url, "/v1/quotes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:5173",
        },
        body: JSON.stringify({ user: "0x1", tokenIn: "0x2", amountIn: "1" }),
      });
      assert.equal(quote.status, 503);
      assert.equal(quote.body.error, "relayer_paused");
      assert.equal(quote.body.message, "Rescues are paused right now. Please try again later.");
      assert.equal(quote.headers.get("access-control-allow-origin"), "http://localhost:5173");
      assert.equal(quoteCalls(), 0);

      const rescue = await req(url, "/v1/rescues", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:5173" },
        body: JSON.stringify({ order: { user: "0x1", nonce: "1" } }),
      });
      assert.equal(rescue.status, 503);
      assert.equal(rescue.body.error, "relayer_paused");
      assert.equal(rescue.body.message, "Rescues are paused right now. Please try again later.");
      assert.equal(rescue.headers.get("access-control-allow-origin"), "http://localhost:5173");
      assert.equal(rescueCalls(), 0);
    });
  });

  it("admin pause/unpause requires the secret and does not exist without one", async () => {
    await withServer({ adminSecret: "" }, async ({ url }) => {
      const missing = await req(url, "/v1/admin/pause", { method: "POST" });
      assert.equal(missing.status, 404);
    });

    await withServer({ adminSecret: "s3cret", killSwitch: createKillSwitch({ initial: false }) }, async ({ url }) => {
      const wrong = await req(url, "/v1/admin/pause", {
        method: "POST",
        headers: { "x-admin-secret": "nope" },
      });
      assert.equal(wrong.status, 401);

      const pause = await req(url, "/v1/admin/pause", {
        method: "POST",
        headers: { "x-admin-secret": "s3cret" },
      });
      assert.equal(pause.status, 200);
      assert.equal(pause.body.paused, true);

      const health = await req(url, "/v1/health");
      assert.equal(health.body.paused, true);

      const unpause = await req(url, "/v1/admin/unpause", {
        method: "POST",
        headers: { authorization: "Bearer s3cret" },
      });
      assert.equal(unpause.status, 200);
      assert.equal(unpause.body.paused, false);
    });
  });
});

describe("relayer HTTP per-chain kill switch", () => {
  it("supports per-chain pause/unpause for 421614 and 84532, refuses mainnet, and exposes status on /health", async () => {
    await withServer(
      { adminSecret: "s3cret", killSwitch: createKillSwitch({ initial: false }) },
      async ({ url, quoteCalls, rescueCalls }) => {
        const pauseBase = await req(url, "/v1/admin/pause", {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-secret": "s3cret" },
          body: JSON.stringify({ chainId: 84532 }),
        });
        assert.equal(pauseBase.status, 200);
        assert.equal(pauseBase.body.paused, false);
        assert.equal(pauseBase.body.chainId, 84532);
        assert.equal(pauseBase.body.chainPaused, true);
        assert.equal(pauseBase.body.killSwitch.chains["84532"], true);
        assert.equal(pauseBase.body.killSwitch.chains["421614"], false);

        // Arb Sepolia still works while only Base Sepolia is paused
        const quoteArb = await req(url, "/v1/quotes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user: "0x1111111111111111111111111111111111111111",
            amountIn: "1000",
            chainId: 421614,
          }),
        });
        assert.equal(quoteArb.status, 200);
        assert.equal(quoteCalls(), 1);

        // Pause Arb Sepolia -> returns 503 for Arb Sepolia quotes & rescues
        const pauseArb = await req(url, "/v1/admin/pause?chainId=421614", {
          method: "POST",
          headers: { "x-admin-secret": "s3cret" },
        });
        assert.equal(pauseArb.status, 200);
        assert.equal(pauseArb.body.chainPaused, true);

        const health = await req(url, "/health");
        assert.equal(health.status, 200);
        assert.equal(health.body.paused, false);
        assert.equal(health.body.killSwitch.chains["421614"], true);
        assert.equal(health.body.killSwitch.chains["84532"], true);

        const pausedRescue = await req(url, "/v1/rescues", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            order: { user: "0x1111111111111111111111111111111111111111", chainId: 421614, nonce: "1" },
          }),
        });
        assert.equal(pausedRescue.status, 503);
        assert.equal(pausedRescue.body.error, "relayer_paused");
        assert.equal(rescueCalls(), 0);

        // Mainnet chain IDs refused on both admin and rescue routes
        const pauseMainnet = await req(url, "/v1/admin/pause", {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-secret": "s3cret" },
          body: JSON.stringify({ chainId: 8453 }),
        });
        assert.equal(pauseMainnet.status, 400);
        assert.equal(pauseMainnet.body.error, "wrong_chain");

        const rescueMainnet = await req(url, "/v1/rescues", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            order: { user: "0x1111111111111111111111111111111111111111", chainId: 1, nonce: "1" },
          }),
        });
        assert.equal(rescueMainnet.status, 400);
        assert.equal(rescueMainnet.body.error, "wrong_chain");

        // Unpause Arb Sepolia
        const unpauseArb = await req(url, "/v1/admin/unpause", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer s3cret" },
          body: JSON.stringify({ chainId: 421614 }),
        });
        assert.equal(unpauseArb.status, 200);
        assert.equal(unpauseArb.body.chainPaused, false);
      },
    );
  });
});

describe("cross-testnet per-chain pause regression", () => {
  it("rejects other testnet chainId with 400 wrong_chain (paused or unpaused) and blocks paused process chainId with 503 without RPC simulation", async () => {
    await withServer(
      { adminSecret: "s3cret", chainId: 421614, killSwitch: createKillSwitch({ initial: false }) },
      async ({ url, rescueCalls }) => {
        // Unpaused process (421614): request carrying Base Sepolia (84532) => 400 wrong_chain, 0 RPC calls
        const wrongUnpaused = await req(url, "/v1/rescues", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            order: { user: "0x1111111111111111111111111111111111111111", chainId: 84532, nonce: "1" },
          }),
        });
        assert.equal(wrongUnpaused.status, 400);
        assert.equal(wrongUnpaused.body.error, "wrong_chain");
        assert.equal(rescueCalls(), 0);

        // Pause process chain (421614) while leaving 84532 unpaused
        const pauseArb = await req(url, "/v1/admin/pause", {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-secret": "s3cret" },
          body: JSON.stringify({ chainId: 421614 }),
        });
        assert.equal(pauseArb.status, 200);
        assert.equal(pauseArb.body.chainPaused, true);

        // Request carrying Base Sepolia (84532) CANNOT bypass paused 421614 => 400 wrong_chain, 0 RPC calls
        const wrongPaused = await req(url, "/v1/rescues", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            order: { user: "0x1111111111111111111111111111111111111111", chainId: 84532, nonce: "2" },
          }),
        });
        assert.equal(wrongPaused.status, 400);
        assert.equal(wrongPaused.body.error, "wrong_chain");
        assert.equal(rescueCalls(), 0);

        // Matching process chain (421614) is blocked with 503 relayer_paused, 0 RPC calls
        const pausedArb = await req(url, "/v1/rescues", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            order: { user: "0x1111111111111111111111111111111111111111", chainId: 421614, nonce: "3" },
          }),
        });
        assert.equal(pausedArb.status, 503);
        assert.equal(pausedArb.body.error, "relayer_paused");
        assert.equal(rescueCalls(), 0);
      },
    );
  });
});
