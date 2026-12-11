"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { reconcileProofStorage } = require("../proof-storage/reconcile");

const key = (hex) => "proofs/v1/" + hex.repeat(48) + ".jpg";

test("read-only reconciliation detects missing, unreferenced, duplicate and malformed references across pages", async () => {
  const present = key("a");
  const missing = key("b");
  const orphan = key("c");
  const rows = {
    orders: [
      { id: 1, proof_file: "legacy.jpg" },
      { id: 2, proof_file: "s3:v1:" + present },
      { id: 3, proof_file: "s3:v1:" + missing },
      { id: 4, proof_file: "../bad.jpg" }
    ],
    wallet_deposits: [
      { id: 5, proof_file: "s3:v1:" + present }
    ]
  };
  const databaseCalls = [];
  const pool = {
    async query(sql, params) {
      const table = sql.includes("FROM orders ") ? "orders" : "wallet_deposits";
      const afterId = Number(params[0]);
      const limit = Number(params[1]);
      databaseCalls.push({ table, afterId, limit });
      const page = rows[table].filter(row => row.id > afterId).slice(0, limit);
      return { rows: page, rowCount: page.length };
    }
  };
  const calls = [];
  const storage = {
    async list({ continuationToken, maxKeys }) {
      calls.push({ continuationToken: continuationToken || null, maxKeys });
      if (!continuationToken) {
        return { objects: [{ key: present }, { key: orphan }], isTruncated: true, nextContinuationToken: "page-2" };
      }
      return { objects: [{ key: "proofs/v1/invalid-key" }], isTruncated: false };
    }
  };
  const result = await reconcileProofStorage({ pool, storage, pageSize: 2 });
  assert.deepEqual(result, {
    databaseReferences: 5,
    localReferences: 1,
    s3References: 3,
    invalidReferences: 1,
    duplicateReferences: 1,
    listedObjects: 3,
    unreferencedObjects: 1,
    missingObjects: 1,
    unsupportedObjects: 1,
    pages: 2,
    databasePages: 3,
    mode: "read-only",
    destructiveActions: 0
  });
  assert.deepEqual(calls, [
    { continuationToken: null, maxKeys: 2 },
    { continuationToken: "page-2", maxKeys: 2 }
  ]);
  assert.deepEqual(databaseCalls, [
    { table: "orders", afterId: 0, limit: 2 },
    { table: "orders", afterId: 2, limit: 2 },
    { table: "orders", afterId: 4, limit: 2 },
    { table: "wallet_deposits", afterId: 0, limit: 2 }
  ]);
});

test("reconciliation rejects a truncated listing without a continuation token", async () => {
  const pool = { async query() { return { rows: [], rowCount: 0 }; } };
  const storage = {
    async list() { return { objects: [], isTruncated: true }; }
  };
  await assert.rejects(
    reconcileProofStorage({ pool, storage }),
    { code: "PROOF_STORAGE_LIST_TOKEN_MISSING" }
  );
});

test("reconciliation rejects repeated continuation tokens rather than looping forever", async () => {
  const pool = { async query() { return { rows: [], rowCount: 0 }; } };
  const storage = {
    async list() { return { objects: [], isTruncated: true, nextContinuationToken: "same" }; }
  };
  await assert.rejects(
    reconcileProofStorage({ pool, storage }),
    { code: "PROOF_STORAGE_LIST_PAGINATION_LOOP" }
  );
});

test("reconciliation rejects malformed object listing responses", async () => {
  const pool = { async query() { return { rows: [], rowCount: 0 }; } };
  const storage = { async list() { return { objects: null, isTruncated: false }; } };
  await assert.rejects(
    reconcileProofStorage({ pool, storage }),
    { code: "PROOF_STORAGE_LIST_RESPONSE_INVALID" }
  );
});

test("reconciliation rejects continuation tokens on a completed listing", async () => {
  const pool = { async query() { return { rows: [], rowCount: 0 }; } };
  const storage = {
    async list() {
      return { objects: [], isTruncated: false, nextContinuationToken: "unexpected" };
    }
  };
  await assert.rejects(
    reconcileProofStorage({ pool, storage }),
    { code: "PROOF_STORAGE_LIST_TOKEN_UNEXPECTED" }
  );
});


test("reconciliation stops at configured database reference limits without returning partial counts", async () => {
  const pool = { async query() { return { rows: [{ id: 1, proof_file: "legacy.jpg" }], rowCount: 1 }; } };
  const storage = { async list() { throw new Error("bucket listing must not start after the database limit is exceeded"); } };
  await assert.rejects(
    reconcileProofStorage({ pool, storage, pageSize: 1, maxReferences: 1 }),
    { code: "PROOF_RECONCILE_REFERENCE_LIMIT" }
  );
});

test("reconciliation stops at configured bucket object limits without returning partial counts", async () => {
  const pool = { async query() { return { rows: [], rowCount: 0 }; } };
  const storage = {
    async list() { return { objects: [{ key: key("a") }, { key: key("b") }], isTruncated: false }; }
  };
  await assert.rejects(
    reconcileProofStorage({ pool, storage, maxObjects: 1 }),
    { code: "PROOF_RECONCILE_OBJECT_LIMIT" }
  );
});


test("unsupported bucket objects also count toward the total reconciliation limit", async () => {
  const pool = { async query() { return { rows: [], rowCount: 0 }; } };
  const storage = {
    async list() {
      return { objects: [{ key: "proofs/v1/not-a-valid-key" }, { key: "proofs/v1/also-invalid" }], isTruncated: false };
    }
  };
  await assert.rejects(
    reconcileProofStorage({ pool, storage, maxObjects: 1 }),
    { code: "PROOF_RECONCILE_OBJECT_LIMIT" }
  );
});
