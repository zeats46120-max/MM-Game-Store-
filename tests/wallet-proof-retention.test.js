"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { compensateProofUpload, ORPHAN_PROOF_RECORD_ID } = require("../proof-upload-compensation");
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
      if (query.startsWith("UPDATE proof_deletion_outbox SET next_attempt_at=")) {
        const row = outbox.find(item => String(item.id) === String(values[0]));
        if (row) row.retry = true;
        return { rowCount: row ? 1 : 0, rows: [] };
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
    async query(sql, values = []) {
      const query = String(sql).trim();
      calls.push({ sql: query, values });
      if (query.startsWith("DELETE FROM proof_deletion_outbox")) {
        const index = outbox.findIndex(row => String(row.id) === String(values[0]) && row.storage_ref === values[1]);
        if (index >= 0) outbox.splice(index, 1);
        return { rowCount: index >= 0 ? 1 : 0, rows: [] };
      }
      if (query.startsWith("UPDATE proof_deletion_outbox SET attempts=")) {
        const row = outbox.find(item => String(item.id) === String(values[0]));
        if (row) { row.attempts++; row.last_error_code = values[1]; row.retry = true; }
        return { rowCount: row ? 1 : 0, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    }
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

test("local proof references must match the strict legacy basename allowlist", async () => {
  const invalidReferences = ["bad name.jpg", "proof.svg", "proof.jpg?x=1", "bad:name.jpg"];
  for (const reference of invalidReferences) {
    const pool = fakePool([{ id: 98, proof_file: reference }]);
    await assert.rejects(
      cleanupExpiredDepositProofs(pool, "/unused-local-dir"),
      /Unsafe wallet_deposits proof reference/
    );
    assert.equal(pool.outbox.length, 0);
    assert.equal(pool.calls.filter(x => x.sql.startsWith("UPDATE wallet_deposits")).length, 0);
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


test("R2 proof references are accepted by retention and deleted through the selected storage adapter", async () => {
  const reference = "s3:v1:proofs/v1/" + "f".repeat(48) + ".jpg";
  const pool = fakePool([{ id: 205, proof_file: reference }]);
  const deleted = [];
  const storage = {
    async deleteReference(value) { deleted.push(value); }
  };
  const result = await cleanupExpiredDepositProofs(pool, "/unused-local-dir", { storage });
  assert.deepEqual(result, { removed: 1, queued: 1, failed: 0 });
  assert.deepEqual(deleted, [reference]);
  assert.equal(pool.outbox.length, 0);
});

test("failed object-storage deletion remains in the durable outbox for retry", async () => {
  const reference = "s3:v1:proofs/v1/" + "9".repeat(48) + ".png";
  const pool = fakePool([{ id: 206, proof_file: reference }]);
  const storage = {
    async deleteReference() {
      const error = new Error("provider timeout");
      error.code = "ETIMEDOUT";
      throw error;
    }
  };
  const result = await cleanupExpiredOrderProofs(pool, "/unused-local-dir", {
    storage, logger: { error() {} }
  });
  assert.deepEqual(result, { removed: 0, queued: 1, failed: 1 });
  assert.equal(pool.outbox.length, 1);
  assert.equal(pool.outbox[0].storage_ref, reference);
  assert.equal(pool.outbox[0].attempts, 1);
});


const crypto = require("node:crypto");
const { Pool } = require("pg");

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) {
  test("proof retention PostgreSQL integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_proof_retention_" + crypto.randomBytes(6).toString("hex");
  let adminPool;
  let appPool;
  let integrationDir;

  test.before(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
    await adminPool.query("CREATE SCHEMA " + schema);
    appPool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 4
    });
    integrationDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-retention-pg-"));
    await appPool.query(`
      CREATE TABLE wallet_deposits (
        id BIGSERIAL PRIMARY KEY,
        proof_file TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      )
    `);
    await appPool.query(`
      CREATE TABLE orders (
        id BIGSERIAL PRIMARY KEY,
        proof_file TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await runProofRetentionMigration(appPool);
    await runProofRetentionMigration(appPool);
  });

  test.after(async () => {
    if (appPool) await appPool.end();
    if (adminPool) {
      try { await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
      finally { await adminPool.end(); }
    }
    if (integrationDir) await fs.rm(integrationDir, { recursive: true, force: true });
  });

  test("PostgreSQL drains an orphan proof compensation intent using the reserved sentinel", async () => {
    const reference = "s3:v1:proofs/v1/" + "c".repeat(48) + ".jpg";
    const failedStorage = {
      async deleteReference() {
        const error = new Error("injected provider timeout");
        error.code = "ETIMEDOUT";
        throw error;
      }
    };
    const queued = await compensateProofUpload({
      storage: failedStorage,
      pool: appPool,
      reference,
      logger: { error() {} }
    });
    assert.deepEqual(queued, { status: "queued" });

    const inserted = await appPool.query(
      "SELECT source_table,source_record_id,storage_ref FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(inserted.rowCount, 1);
    assert.equal(inserted.rows[0].source_table, "wallet_deposits");
    assert.equal(String(inserted.rows[0].source_record_id), String(ORPHAN_PROOF_RECORD_ID));

    const deleted = [];
    const drained = await drainProofDeletionOutbox(appPool, integrationDir, {
      storage: { async deleteReference(value) { deleted.push(value); } }
    });
    assert.deepEqual(drained, { deleted: 1, failed: 0, processed: 1 });
    assert.deepEqual(deleted, [reference]);
    const remaining = await appPool.query(
      "SELECT count(*)::int AS count FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(remaining.rows[0].count, 0);
  });

  test("PostgreSQL proof outbox migration is repeatable and has retry metadata", async () => {
    const columns = await appPool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='proof_deletion_outbox'",
      [schema]
    );
    const names = columns.rows.map(row => row.column_name);
    for (const required of ["source_table", "source_record_id", "storage_ref", "attempts", "last_error_code", "next_attempt_at"]) {
      assert.ok(names.includes(required), "missing outbox column " + required);
    }
  });

  test("PostgreSQL commits the deletion intent before removing an expired deposit proof", async () => {
    const filename = "pg-deposit-proof.jpg";
    await fs.writeFile(path.join(integrationDir, filename), "proof");
    const inserted = await appPool.query(
      "INSERT INTO wallet_deposits(proof_file,status,created_at,reviewed_at) VALUES($1,'Completed',NOW()-INTERVAL '30 days',NOW()-INTERVAL '20 days') RETURNING id",
      [filename]
    );
    const result = await cleanupExpiredDepositProofs(appPool, integrationDir);
    assert.deepEqual(result, { removed: 1, queued: 1, failed: 0 });
    const source = await appPool.query("SELECT proof_file FROM wallet_deposits WHERE id=$1", [inserted.rows[0].id]);
    assert.equal(source.rows[0].proof_file, "");
    const outbox = await appPool.query("SELECT count(*)::int AS count FROM proof_deletion_outbox");
    assert.equal(outbox.rows[0].count, 0);
    await assert.rejects(fs.access(path.join(integrationDir, filename)));
  });

  test("PostgreSQL retains failed deletions and drains them safely on retry", async () => {
    const blocked = "pg-blocked-proof.jpg";
    await fs.mkdir(path.join(integrationDir, blocked));
    const inserted = await appPool.query(
      "INSERT INTO orders(proof_file,status,created_at) VALUES($1,'Completed',NOW()-INTERVAL '30 days') RETURNING id",
      [blocked]
    );
    const first = await cleanupExpiredOrderProofs(appPool, integrationDir, { logger: { error() {} } });
    assert.deepEqual(first, { removed: 0, queued: 1, failed: 1 });
    const source = await appPool.query("SELECT proof_file FROM orders WHERE id=$1", [inserted.rows[0].id]);
    assert.equal(source.rows[0].proof_file, "");
    const pending = await appPool.query("SELECT attempts FROM proof_deletion_outbox");
    assert.equal(pending.rows[0].attempts, 1);

    await fs.rm(path.join(integrationDir, blocked), { recursive: true, force: true });
    await appPool.query("UPDATE proof_deletion_outbox SET next_attempt_at=NOW()");
    const retried = await drainProofDeletionOutbox(appPool, integrationDir);
    assert.deepEqual(retried, { deleted: 1, failed: 0, processed: 1 });
    const remaining = await appPool.query("SELECT count(*)::int AS count FROM proof_deletion_outbox");
    assert.equal(remaining.rows[0].count, 0);
  });

  test("PostgreSQL rolls back the outbox intent when clearing the source reference fails", async () => {
    const filename = "pg-rollback-proof.jpg";
    await fs.writeFile(path.join(integrationDir, filename), "proof");
    await appPool.query(`
      CREATE FUNCTION reject_proof_reference_clear() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.proof_file = '' THEN
          RAISE EXCEPTION 'injected proof reference update failure';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await appPool.query(`
      CREATE TRIGGER reject_proof_reference_clear
      BEFORE UPDATE ON wallet_deposits
      FOR EACH ROW EXECUTE FUNCTION reject_proof_reference_clear()
    `);
    const inserted = await appPool.query(
      "INSERT INTO wallet_deposits(proof_file,status,created_at,reviewed_at) VALUES($1,'Rejected',NOW()-INTERVAL '30 days',NOW()-INTERVAL '20 days') RETURNING id",
      [filename]
    );
    try {
      await assert.rejects(
        cleanupExpiredDepositProofs(appPool, integrationDir),
        /injected proof reference update failure/
      );
      const source = await appPool.query("SELECT proof_file FROM wallet_deposits WHERE id=$1", [inserted.rows[0].id]);
      assert.equal(source.rows[0].proof_file, filename);
      const outbox = await appPool.query("SELECT count(*)::int AS count FROM proof_deletion_outbox");
      assert.equal(outbox.rows[0].count, 0);
      assert.equal(await fs.readFile(path.join(integrationDir, filename), "utf8"), "proof");
    } finally {
      await appPool.query("DROP TRIGGER reject_proof_reference_clear ON wallet_deposits");
      await appPool.query("DROP FUNCTION reject_proof_reference_clear()");
    }
  });
}
