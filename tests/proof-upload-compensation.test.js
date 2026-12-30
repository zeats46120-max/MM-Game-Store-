"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ORPHAN_PROOF_RECORD_ID, compensateProofUpload } = require("../proof-upload-compensation");

test("proof upload compensation deletes immediately when the storage backend is available", async () => {
  const calls = [];
  const result = await compensateProofUpload({
    storage: { async deleteReference(reference) { calls.push(reference); } },
    pool: { async query() { assert.fail("outbox must not be used after successful deletion"); } },
    reference: "s3:v1:proofs/v1/" + "a".repeat(48) + ".jpg",
    logger: { error() { assert.fail("successful deletion must not log an error"); } }
  });
  assert.deepEqual(result, { status: "deleted" });
  assert.equal(calls.length, 1);
});

test("failed immediate deletion is persisted to the proof deletion outbox for retry", async () => {
  const reference = "s3:v1:proofs/v1/" + "b".repeat(48) + ".png";
  const queries = [];
  const logs = [];
  const result = await compensateProofUpload({
    storage: {
      async deleteReference() {
        const error = new Error("provider timeout");
        error.code = "ETIMEDOUT";
        throw error;
      }
    },
    pool: {
      async query(sql, values) {
        queries.push({ sql, values });
        return { rowCount: 1 };
      }
    },
    reference,
    logger: { error(...args) { logs.push(args); } }
  });

  assert.deepEqual(result, { status: "queued" });
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /INSERT INTO proof_deletion_outbox/);
  assert.match(queries[0].sql, /ON CONFLICT\(source_table,source_record_id,storage_ref\) DO NOTHING/);
  assert.deepEqual(queries[0].values, [ORPHAN_PROOF_RECORD_ID, reference]);
  assert.equal(logs[0][1].errorCode, "ETIMEDOUT");
});

test("outbox enqueue failure is reported without leaking provider error messages", async () => {
  const logs = [];
  const result = await compensateProofUpload({
    storage: {
      async deleteReference() {
        const error = new Error("secret endpoint or response body");
        error.code = "ETIMEDOUT";
        throw error;
      }
    },
    pool: {
      async query() {
        const error = new Error("database unavailable");
        error.code = "ECONNRESET";
        throw error;
      }
    },
    reference: "legacy-proof.jpg",
    logger: { error(...args) { logs.push(args); } }
  });

  assert.deepEqual(result, { status: "deferred" });
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0][1], {
    deleteErrorCode: "ETIMEDOUT",
    queueErrorCode: "ECONNRESET"
  });
  assert.equal(JSON.stringify(logs).includes("secret endpoint"), false);
});
