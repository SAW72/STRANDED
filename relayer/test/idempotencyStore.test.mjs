import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  IDEMPOTENCY_STATE,
  PERMIT_NONCE_STATUS,
  checkPermitNonceConsumed,
  createIdempotencyStore,
  reconcileRescueIntent,
} from "../idempotencyStore.mjs";

const USER = "0x1111111111111111111111111111111111111111";
const HASH_1 = `0x${"aa".repeat(32)}`;
const HASH_2 = `0x${"bb".repeat(32)}`;
const DIGEST_1 = `0x${"11".repeat(32)}`;
const DIGEST_2 = `0x${"22".repeat(32)}`;

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "stranded-idem-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("fail-closed permitNonceConsumed", () => {
  it("returns confirmed on true and absent on false", async () => {
    const used = await checkPermitNonceConsumed({
      readUsedNonce: async () => true,
      user: USER,
      nonce: 7n,
      timeoutMs: 200,
    });
    assert.equal(used, PERMIT_NONCE_STATUS.CONFIRMED);

    const unused = await checkPermitNonceConsumed({
      readUsedNonce: async () => false,
      user: USER,
      nonce: 8n,
      timeoutMs: 200,
    });
    assert.equal(unused, PERMIT_NONCE_STATUS.ABSENT);
  });

  it("fails closed (pending, NEVER false) on RPC error, timeout, or non-boolean response", async () => {
    const onError = await checkPermitNonceConsumed({
      readUsedNonce: async () => {
        throw new Error("RPC 503 upstream failure");
      },
      user: USER,
      nonce: 9n,
      timeoutMs: 200,
    });
    assert.equal(onError, PERMIT_NONCE_STATUS.PENDING);
    assert.notEqual(onError, false);
    assert.notEqual(onError, PERMIT_NONCE_STATUS.ABSENT);

    const onTimeout = await checkPermitNonceConsumed({
      readUsedNonce: () => new Promise(() => {}),
      user: USER,
      nonce: 10n,
      timeoutMs: 100,
    });
    assert.equal(onTimeout, PERMIT_NONCE_STATUS.PENDING);
    assert.notEqual(onTimeout, false);
    assert.notEqual(onTimeout, PERMIT_NONCE_STATUS.ABSENT);

    const onNonBool = await checkPermitNonceConsumed({
      readUsedNonce: async () => undefined,
      user: USER,
      nonce: 11n,
      timeoutMs: 200,
    });
    assert.equal(onNonBool, PERMIT_NONCE_STATUS.PENDING);
  });
});

describe("durable three-state idempotency store", () => {
  it("tracks absent -> pending -> confirmed with write-ahead persistence across restarts", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 100n };
      const store1 = createIdempotencyStore({ dataDir: dir });

      assert.equal(store1.get(intent).state, IDEMPOTENCY_STATE.ABSENT);

      // Write-ahead BEFORE broadcast
      const pending = await store1.recordPending(intent, { orderDigest: DIGEST_1, sentBlock: "12345" });
      assert.equal(pending.state, IDEMPOTENCY_STATE.PENDING);
      assert.equal(pending.txHash, null);

      // Signed hash recorded before/at broadcast
      await store1.recordSignedHash(intent, HASH_1);

      // Simulate restart by creating a brand new store from the same DATA_DIR
      const store2 = createIdempotencyStore({ dataDir: dir });
      const recovered = store2.get(intent);
      assert.equal(recovered.state, IDEMPOTENCY_STATE.PENDING);
      assert.equal(recovered.txHash, HASH_1);
      assert.deepEqual(recovered.signedHashes, [HASH_1]);
      assert.equal(recovered.orderDigest, DIGEST_1);

      // Confirm inclusion and verify restart durability + no downgrade
      await store2.recordConfirmed(intent, { txHash: HASH_1, orderDigest: DIGEST_1 });
      const store3 = createIdempotencyStore({ dataDir: dir });
      assert.equal(store3.get(intent).state, IDEMPOTENCY_STATE.CONFIRMED);
      assert.equal(store3.get(intent).txHash, HASH_1);

      const afterPendingCall = await store3.recordPending(intent, { orderDigest: DIGEST_1 });
      assert.equal(afterPendingCall.state, IDEMPOTENCY_STATE.CONFIRMED);
    });
  });

  it("rejects conflicting orderDigest for the same (chainId, user, nonce)", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 200n };
      const store = createIdempotencyStore({ dataDir: dir });
      await store.recordPending(intent, { orderDigest: DIGEST_1 });
      await assert.rejects(
        () => store.recordPending(intent, { orderDigest: DIGEST_2 }),
        (err) => err.status === 409 && err.error === "idempotency_conflict",
      );
    });
  });

  it("fails closed on startup if persisted idempotency file is corrupt", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "idempotency.json"), "{corrupt-json", "utf8");
      assert.throws(() => createIdempotencyStore({ dataDir: dir }));
    });
  });

  it("reconciles pending intents across restarts without blindly re-signing", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 300n };
      const store1 = createIdempotencyStore({ dataDir: dir });
      await store1.recordPending(intent, { orderDigest: DIGEST_1 });
      await store1.recordSignedHash(intent, HASH_1);

      // Restart: receipt not found + RPC error on nonce check => fail closed (503 rescue_pending)
      const store2 = createIdempotencyStore({ dataDir: dir });
      await assert.rejects(
        () =>
          reconcileRescueIntent({
            store: store2,
            intent,
            orderDigest: DIGEST_1,
            getReceipt: async () => {
              throw new Error("TransactionReceiptNotFoundError");
            },
            isReceiptNotFound: (e) => String(e.message).includes("TransactionReceiptNotFoundError"),
            receiptSucceeded: (r) => r && r.status === "success",
            checkPermitNonce: async () => PERMIT_NONCE_STATUS.PENDING,
            timeoutMs: 200,
          }),
        (err) => err.status === 503 && err.error === "rescue_pending",
      );

      // Restart: receipt not found + nonce absent, but signedHash already exists => fail closed (never double-broadcast)
      await assert.rejects(
        () =>
          reconcileRescueIntent({
            store: store2,
            intent,
            orderDigest: DIGEST_1,
            getReceipt: async () => {
              throw new Error("TransactionReceiptNotFoundError");
            },
            isReceiptNotFound: (e) => String(e.message).includes("TransactionReceiptNotFoundError"),
            receiptSucceeded: (r) => r && r.status === "success",
            checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
            timeoutMs: 200,
          }),
        (err) => err.status === 503 && err.error === "rescue_pending",
      );

      // Restart: previously signed hash mined => transitions to confirmed and returns txHash
      const resolved = await reconcileRescueIntent({
        store: store2,
        intent,
        orderDigest: DIGEST_1,
        getReceipt: async (hash) => ({ transactionHash: hash, status: "success" }),
        isReceiptNotFound: () => false,
        receiptSucceeded: (r) => r && r.status === "success",
        checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
        timeoutMs: 200,
      });
      assert.equal(resolved.action, "return_confirmed");
      assert.equal(resolved.txHash, HASH_1);

      // Reload after confirmation => returns confirmed immediately without RPC calls
      const store3 = createIdempotencyStore({ dataDir: dir });
      const cached = await reconcileRescueIntent({
        store: store3,
        intent,
        orderDigest: DIGEST_1,
        getReceipt: async () => {
          throw new Error("should not call RPC for confirmed intent");
        },
        isReceiptNotFound: () => false,
        receiptSucceeded: () => false,
        checkPermitNonce: async () => {
          throw new Error("should not call RPC for confirmed intent");
        },
        timeoutMs: 200,
      });
      assert.equal(cached.action, "return_confirmed");
      assert.equal(cached.txHash, HASH_1);
    });
  });

  it("allows proceeding if write-ahead pending record had no signed hash before restart", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 400n };
      const store1 = createIdempotencyStore({ dataDir: dir });
      await store1.recordPending(intent, { orderDigest: DIGEST_1 });

      const store2 = createIdempotencyStore({ dataDir: dir });
      const res = await reconcileRescueIntent({
        store: store2,
        intent,
        orderDigest: DIGEST_1,
        getReceipt: async () => {
          throw new Error("unused");
        },
        isReceiptNotFound: () => true,
        receiptSucceeded: () => false,
        checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
        timeoutMs: 200,
      });
      assert.equal(res.action, "proceed");

      // Also verify nonce consumed on-chain with no txHash throws used_nonce
      await assert.rejects(
        () =>
          reconcileRescueIntent({
            store: store2,
            intent,
            orderDigest: DIGEST_1,
            getReceipt: async () => {
              throw new Error("unused");
            },
            isReceiptNotFound: () => true,
            receiptSucceeded: () => false,
            checkPermitNonce: async () => PERMIT_NONCE_STATUS.CONFIRMED,
            timeoutMs: 200,
          }),
        (err) => err.status === 400 && err.error === "used_nonce",
      );
      assert.equal(store2.get(intent).state, IDEMPOTENCY_STATE.CONFIRMED);
      void HASH_2;
    });
  });
});
