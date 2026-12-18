import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  IDEMPOTENCY_STATE,
  PERMIT_NONCE_STATUS,
  checkPermitNonceConsumed,
  createIdempotencyStore,
  reconcileRescueIntent,
  withRescueIntentClaim,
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

describe("idempotency security regressions", () => {
  it("prevents concurrent same-intent race: only one signs/broadcasts and duplicate gets 503 rescue_pending", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 501n };
      const store = createIdempotencyStore({ dataDir: dir });

      let simulateCalls = 0;
      let signCalls = 0;
      let broadcastCalls = 0;
      let releaseFirst;
      const firstGate = new Promise((resolve) => {
        releaseFirst = resolve;
      });

      const runRescue = (orderDigest, holdGate) =>
        withRescueIntentClaim(
          {
            store,
            intent,
            orderDigest,
            getReceipt: async () => {
              throw new Error("TransactionReceiptNotFoundError");
            },
            isReceiptNotFound: () => true,
            receiptSucceeded: () => false,
            checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
            timeoutMs: 200,
          },
          async (reconciled) => {
            simulateCalls += 1;
            if (holdGate) await firstGate;
            await store.recordPending(intent, {
              orderDigest,
              allowExistingPending: Boolean(reconciled.allowExistingPending),
            });
            signCalls += 1;
            await store.recordSignedHash(intent, HASH_1);
            broadcastCalls += 1;
            return { ok: true, txHash: HASH_1 };
          },
        );

      // Start request 1 (holds inside delayed simulation RPC)
      const p1 = runRescue(DIGEST_1, true);
      // Wait a tick so p1 has acquired the in-flight claim and entered simulation
      await new Promise((r) => setTimeout(r, 20));

      // Concurrent duplicate with same digest => 503 rescue_pending before any RPC
      await assert.rejects(
        () => runRescue(DIGEST_1, false),
        (err) => err.status === 503 && err.error === "rescue_pending",
      );

      // Concurrent duplicate with different digest => 409 idempotency_conflict before any RPC
      await assert.rejects(
        () => runRescue(DIGEST_2, false),
        (err) => err.status === 409 && err.error === "idempotency_conflict",
      );

      releaseFirst();
      const r1 = await p1;
      assert.equal(r1.ok, true);
      assert.equal(r1.txHash, HASH_1);
      assert.equal(simulateCalls, 1);
      assert.equal(signCalls, 1);
      assert.equal(broadcastCalls, 1);

      // After broadcast completes, durable pending record still blocks subsequent duplicate
      await assert.rejects(
        () => runRescue(DIGEST_1, false),
        (err) => err.status === 503 && err.error === "rescue_pending",
      );
      assert.equal(signCalls, 1);
      assert.equal(broadcastCalls, 1);
    });
  });

  it("releases in-flight claim on pre-broadcast simulation failure so a valid retry can succeed", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 502n };
      const store = createIdempotencyStore({ dataDir: dir });

      await assert.rejects(
        () =>
          withRescueIntentClaim(
            {
              store,
              intent,
              orderDigest: DIGEST_1,
              getReceipt: async () => {
                throw new Error("TransactionReceiptNotFoundError");
              },
              isReceiptNotFound: () => true,
              receiptSucceeded: () => false,
              checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
              timeoutMs: 200,
            },
            async () => {
              throw new Error("simulated pre-broadcast revert");
            },
          ),
        /simulated pre-broadcast revert/,
      );

      // No broadcast occurred: state stays absent and retry succeeds
      assert.equal(store.get(intent).state, IDEMPOTENCY_STATE.ABSENT);
      const ok = await withRescueIntentClaim(
        {
          store,
          intent,
          orderDigest: DIGEST_1,
          getReceipt: async () => {
            throw new Error("TransactionReceiptNotFoundError");
          },
          isReceiptNotFound: () => true,
          receiptSucceeded: () => false,
          checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
          timeoutMs: 200,
        },
        async () => {
          await store.recordPending(intent, { orderDigest: DIGEST_1 });
          await store.recordSignedHash(intent, HASH_1);
          return { ok: true, txHash: HASH_1 };
        },
      );
      assert.equal(ok.txHash, HASH_1);
    });
  });

  it("fails closed with 503 if initialized marker exists but idempotency state file is missing", async () => {
    await withTempDir(async (dir) => {
      const intent = { chainId: 421614, user: USER, nonce: 503n };
      const store1 = createIdempotencyStore({ dataDir: dir });
      assert.equal(store1.isFailedClosed(), false);
      assert.equal(existsSync(store1.filePath), true);
      assert.equal(existsSync(store1.markerPath), true);

      // Delete state file while initialized marker remains
      unlinkSync(store1.filePath);

      const store2 = createIdempotencyStore({ dataDir: dir });
      assert.equal(store2.isFailedClosed(), true);
      assert.equal(store2.getFailureReason(), "missing_state_file");

      await assert.rejects(
        () =>
          withRescueIntentClaim(
            {
              store: store2,
              intent,
              orderDigest: DIGEST_1,
              getReceipt: async () => {
                throw new Error("should not call RPC");
              },
              isReceiptNotFound: () => true,
              receiptSucceeded: () => false,
              checkPermitNonce: async () => PERMIT_NONCE_STATUS.ABSENT,
              timeoutMs: 200,
            },
            async () => ({ ok: true }),
          ),
        (err) => err.status === 503 && err.error === "rescue_pending",
      );
    });
  });
});
