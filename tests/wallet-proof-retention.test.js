"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  cleanupExpiredDepositProofs,
  cleanupExpiredOrderProofs,
  drainProofDeletionOutbox,
  runProofRetentionMigration
} = require("../wallet-proof-retention");

function fakePool(rows, { failReferenceUpdate = false } = {}) {
  const calls = [];
  const pending = rows.slice();
  const outbox = [];
  let nextId = 1;
  let snapshot = null;
  const client = {
    async query(sql, values = []) {
      const query = String(sql).trim();
      calls.push({ sql: query, values });
      if (query === "BEGIN") {
        snapshot = { pending: pending.slice(), outbox: outbox.map(row => ({ ...row })) };
        return { rowCount: null, rows: [] };
      }
      if (query === "COMMIT") {
        snapshot = null;
        return { rowCount: null, rows: [] };
      }
      if (query === "ROLLBACK") {
        if (snapshot) {
          pending.splice(0, pending.length, ...snapshot.pending);
          outbox.splice(0, outbox.length, ...snapshot.outbox);
        }
        snapshot = null;
        return { rowCount: null, rows: [] };
      }
      if (/^SELECT id, proof_file/.test(query)) {
        const row = pending.shift();
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (query.startsWith("INSERT INTO proof_deletion_outbox")) {
        if (!outbox.some(row => row.source_table === values[0] &&
          String(row.source_record_id) === String(values[1]) &&
          row.storage_ref === values[2])) {
          outbox.push({
            id: nextId++,
            source_table: values[0],
            source_record_id: values[1],
            storage_ref: values[2],
            attempts: 0,
            retry: false
          });
        }
        return { rowCount: 1, rows: [] };
      }
      if (/^UPDATE (orders|wallet_deposits) SET proof_file=''/i.test(query)) {
        if (failReferenceUpdate) throw new Error("injected reference update failure");
        return { rowCount: 1, rows: [] };
      }
      if (query.startsWith("SELECT id,source_table,source_record_id,storage_ref")) {
        const row = outbox.find(item => !item.retry);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (query.startsWith("DELETE FROM proof_deletion_outbox")) {
        const index = outbox.findIndex(row => String(row.id) === String(values[0]));
        if (index >= 0) outbox.splice(index, 1);
        return { rowCount: index >= 0 ? 1 : 0, rows: [] };
      }
      if (query.startsWith("UPDATE proof_deletion_outbox SET attempts=")) {
        const row = outbox.find(item => String(item.id) === String(values[0]));
        if (row) {
          row.attempts++;
          row.last_error_code = values[1];
          row.retry = true;
        }
        return { rowCount: row ? 1 : 0, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return {
    calls,
    pending,
    outbox,
    async connect() { return client; },
    async query(sql) { calls.push({ sql: String(sql).trim(), values: [] }); return { rowCount: 1, rows: [] }; }
  };
}

test("retention migration creates the durable deletion outbox and index", async () => {
  const pool = fakePool([]);
  await runProofRetentionMigration(pool);
  assert.match(pool.calls[0].sql, /CREATE TABLE IF NOT EXISTS proof_deletion_outbox/);
  assert.match(pool.calls[1].sql, /ADD COLUMN IF NOT EXISTS next_attempt_at/);
  assert.match(pool.calls[2].sql, /CREATE INDEX IF NOT EXISTS proof_deletion_outbox_created_idx/);
});

test("15-day deposit retention commits deletion intents before unlinking and preserves ledger rows", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  try {
    await fs.writeFile(path.join(dir, "completed.jpg"), "proof");
    await fs.writeFile(path.join(dir, "rejected.png"), "proof");
    const pool = fakePool([
      { id: 11, proof_file: "completed.jpg" },
      { id: 12, proof_file: "rejected.png" },
      { id: 13, proof_file: "already-missing.webp" }
    ]);

    const result = await cleanupExpiredDepositProofs(pool, dir);
    assert.deepEqual(result, { removed: 3, queued: 3, failed: 0 });
    await assert.rejects(fs.access(path.join(dir, "completed.jpg")));
    await assert.rejects(fs.access(path.join(dir, "rejected.png")));
    const select = pool.calls.find(x => x.sql.includes("SELECT id, proof_file"));
    assert.match(select.sql, /FROM wallet_deposits/);
    assert.match(select.sql, /status <> 'Pending'/);
    assert.match(select.sql, /COALESCE\(reviewed_at, created_at\)/);
    assert.match(select.sql, /INTERVAL '15 days'/);
    assert.match(select.sql, /FOR UPDATE SKIP LOCKED/);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("INSERT INTO proof_deletion_outbox")).length, 3);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits SET proof_file=''")).length, 3);
    assert.equal(pool.outbox.length, 0);
    assert.ok(pool.calls.some(x => x.sql === "RELEASE"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("pending deposits are excluded and their screenshot references are untouched", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  const pool = fakePool([]);
  try {
    await cleanupExpiredDepositProofs(pool, dir);
    const select = pool.calls.find(x => x.sql.includes("SELECT id, proof_file"));
    assert.match(select.sql, /status <> 'Pending'/);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("INSERT INTO proof_deletion_outbox")).length, 0);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits")).length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("15-day order retention queues and deletes proof files for non-pending orders only", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-order-proof-retention-"));
  try {
    await fs.writeFile(path.join(dir, "order-proof.jpg"), "proof");
    const pool = fakePool([{ id: 51, proof_file: "order-proof.jpg" }]);
    const result = await cleanupExpiredOrderProofs(pool, dir);
    assert.deepEqual(result, { removed: 1, queued: 1, failed: 0 });
    await assert.rejects(fs.access(path.join(dir, "order-proof.jpg")));
    const select = pool.calls.find(x => x.sql.includes("SELECT id, proof_file"));
    assert.match(select.sql, /FROM orders/);
    assert.match(select.sql, /status <> 'Pending'/);
    assert.match(select.sql, /created_at <= NOW\(\) - INTERVAL '15 days'/);
    assert.match(select.sql, /FOR UPDATE SKIP LOCKED/);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("INSERT INTO proof_deletion_outbox")).length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("unsafe proof references abort before changing the source row or deleting a file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  const pool = fakePool([{ id: 99, proof_file: "../outside.jpg" }]);
  try {
    await assert.rejects(
      cleanupExpiredDepositProofs(pool, dir),
      /Unsafe wallet_deposits proof reference/
    );
    assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
    assert.equal(pool.outbox.length, 0);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits")).length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("failed source-reference update rolls back the outbox intent and leaves the original file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  try {
    const filename = "must-remain.jpg";
    await fs.writeFile(path.join(dir, filename), "proof");
    const pool = fakePool([{ id: 101, proof_file: filename }], { failReferenceUpdate: true });
    await assert.rejects(cleanupExpiredDepositProofs(pool, dir), /injected reference update failure/);
    assert.equal(pool.outbox.length, 0);
    assert.equal(pool.pending.length, 1);
    assert.equal(await fs.readFile(path.join(dir, filename), "utf8"), "proof");
    assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("failed file deletion keeps a durable outbox row for a later retry", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  try {
    await fs.mkdir(path.join(dir, "blocked.jpg"));
    const pool = fakePool([{ id: 102, proof_file: "blocked.jpg" }]);
    const result = await cleanupExpiredDepositProofs(pool, dir, { batchSize: 10, logger: { error() {} } });
    assert.deepEqual(result, { removed: 0, queued: 1, failed: 1 });
    assert.equal(pool.outbox.length, 1);
    assert.equal(pool.outbox[0].storage_ref, "blocked.jpg");
    assert.equal(pool.outbox[0].attempts, 1);
    assert.ok(pool.calls.some(x => x.sql.startsWith("UPDATE wallet_deposits SET proof_file=''")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("outbox retry treats an already-unlinked file as success after a crash", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  try {
    const pool = fakePool([]);
    pool.outbox.push({
      id: 77, source_table: "orders", source_record_id: 77,
      storage_ref: "already-unlinked.jpg", attempts: 0, retry: false
    });
    const result = await drainProofDeletionOutbox(pool, dir);
    assert.deepEqual(result, { deleted: 1, failed: 0, processed: 1 });
    assert.equal(pool.outbox.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
