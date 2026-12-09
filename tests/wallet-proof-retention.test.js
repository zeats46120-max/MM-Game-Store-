"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  cleanupExpiredDepositProofs,
  cleanupExpiredOrderProofs
} = require("../wallet-proof-retention");

function fakePool(rows) {
  const calls = [];
  const pending = rows.slice();
  const client = {
    async query(sql, values) {
      const query = String(sql);
      calls.push({ sql: query, values });
      if (/^SELECT id, proof_file/.test(query.trim())) {
        const row = pending.shift();
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return { calls, async connect() { return client; } };
}

test("15-day deposit retention removes reviewed proofs but keeps deposit ledger rows", async () => {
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

    assert.deepEqual(result, { removed: 3 });
    await assert.rejects(fs.access(path.join(dir, "completed.jpg")));
    await assert.rejects(fs.access(path.join(dir, "rejected.png")));
    const select = pool.calls.find(x => x.sql.includes("SELECT id, proof_file"));
    assert.match(select.sql, /FROM wallet_deposits/);
    assert.match(select.sql, /status <> 'Pending'/);
    assert.match(select.sql, /COALESCE\(reviewed_at, created_at\)/);
    assert.match(select.sql, /INTERVAL '15 days'/);
    assert.match(select.sql, /FOR UPDATE SKIP LOCKED/);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits SET proof_file=''")).length, 3);
    assert.equal(pool.calls.filter(x => x.sql === "COMMIT").length, 4);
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
    assert.doesNotMatch(select.sql, /status IN/);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits")).length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("15-day order retention deletes proof files for non-pending orders only", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-order-proof-retention-"));
  try {
    await fs.writeFile(path.join(dir, "order-proof.jpg"), "proof");
    const pool = fakePool([{ id: 51, proof_file: "order-proof.jpg" }]);
    const result = await cleanupExpiredOrderProofs(pool, dir);
    assert.deepEqual(result, { removed: 1 });
    await assert.rejects(fs.access(path.join(dir, "order-proof.jpg")));
    const select = pool.calls.find(x => x.sql.includes("SELECT id, proof_file"));
    assert.match(select.sql, /FROM orders/);
    assert.match(select.sql, /status <> 'Pending'/);
    assert.match(select.sql, /created_at <= NOW\(\) - INTERVAL '15 days'/);
    assert.match(select.sql, /FOR UPDATE SKIP LOCKED/);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE orders SET proof_file=''")).length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("unsafe proof filenames abort cleanup without changing the database row", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  const pool = fakePool([{ id: 99, proof_file: "../outside.jpg" }]);
  try {
    await assert.rejects(
      cleanupExpiredDepositProofs(pool, dir),
      /Unsafe wallet_deposits proof filename/
    );
    assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
    assert.ok(!pool.calls.some(x => x.sql.startsWith("UPDATE wallet_deposits")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a later file deletion failure does not roll back earlier committed cleanup rows", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-"));
  try {
    await fs.writeFile(path.join(dir, "first.jpg"), "proof");
    await fs.mkdir(path.join(dir, "second.jpg"));
    const pool = fakePool([
      { id: 101, proof_file: "first.jpg" },
      { id: 102, proof_file: "second.jpg" }
    ]);

    await assert.rejects(
      cleanupExpiredDepositProofs(pool, dir, { batchSize: 10 }),
      error => ["EISDIR", "EPERM", "EACCES"].includes(error.code)
    );

    await assert.rejects(fs.access(path.join(dir, "first.jpg")));
    assert.ok(pool.calls.some(x => x.sql === "COMMIT"));
    assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
    assert.equal(
      pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits SET proof_file=''")).length,
      1
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
