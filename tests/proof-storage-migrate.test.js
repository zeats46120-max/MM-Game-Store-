"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { migrateLocalProofReferences } = require("../proof-storage/migrate");
const { sameDatabaseTarget } = require("../proof-storage/database-target");

test("staging migration guard rejects equivalent production database URLs", () => {
  assert.equal(sameDatabaseTarget(
    "postgres://app:one@db.example.test:5432/store?sslmode=require",
    "postgresql://other:two@db.example.test/store?sslmode=disable"
  ), true);
  assert.equal(sameDatabaseTarget(
    "postgres://app:one@db.example.test:5432/store",
    "postgres://app:one@db.example.test:5432/staging"
  ), false);
  assert.equal(sameDatabaseTarget(
    "postgres://app:one@db-a.example.test/store",
    "postgres://app:one@db-b.example.test/store"
  ), false);
  assert.equal(sameDatabaseTarget("not-a-url", "not-a-url"), true);
});

function jpegBytes() {
  return Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]);
}

function fakePool(orderRows, {
  updateCount = 1,
  updateErrorAfterCommit = false,
  confirmationError = false
} = {}) {
  const updates = [];
  const orphanRows = [];
  const pool = {
    updates,
    orphanRows,
    async query(sql, values = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) return { rowCount: 1, rows: [] };
      if (sql.startsWith("SELECT 1 FROM orders WHERE id=$1 AND proof_file=$2")) {
        if (confirmationError) throw new Error("confirmation database unavailable");
        const found = orderRows.some(row => String(row.id) === String(values[0]) &&
          row.proof_file === values[1]);
        return { rowCount: found ? 1 : 0, rows: found ? [{ "?column?": 1 }] : [] };
      }
      if (sql.includes("FROM orders ")) {
        const rows = orderRows.filter(row => BigInt(row.id) > BigInt(values[0] || 0))
          .slice(0, values[1] || 100);
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("FROM wallet_deposits ")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("UPDATE orders SET proof_file=")) {
        updates.push(values);
        if (updateCount === 1) {
          const row = orderRows.find(item => String(item.id) === String(values[1]) &&
            item.proof_file === values[2]);
          if (row) row.proof_file = values[0];
        }
        if (updateErrorAfterCommit) throw new Error("connection lost after commit");
        return { rowCount: updateCount, rows: [] };
      }
      if (sql.startsWith("INSERT INTO proof_storage_orphan_outbox")) {
        orphanRows.push(values[0]);
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected query in migration test");
    }
  };
  pool.connect = async () => ({
    query: (...args) => pool.query(...args),
    release() {}
  });
  return pool;
}

test("migration dry-run validates candidates without writing objects or database references", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-"));
  try {
    await fs.writeFile(path.join(dir, "dry-run.jpg"), jpegBytes());
    const pool = fakePool([{ id: 1, proof_file: "dry-run.jpg" }]);
    let puts = 0;
    const summary = await migrateLocalProofReferences({
      pool,
      uploadDir: dir,
      dryRun: true,
      storage: { async put() { puts++; } }
    });
    assert.equal(summary.eligible, 1);
    assert.equal(summary.migrated, 0);
    assert.equal(summary.localFilesKept, true);
    assert.equal(puts, 0);
    assert.equal(pool.updates.length, 0);
    assert.equal(await fs.readFile(path.join(dir, "dry-run.jpg")).then(b => b.length), jpegBytes().length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("apply mode uploads, verifies, and conditionally switches only the proof reference", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-"));
  try {
    const body = jpegBytes();
    await fs.writeFile(path.join(dir, "legacy.jpg"), body);
    const pool = fakePool([{ id: 2, proof_file: "legacy.jpg" }]);
    const puts = [];
    const storage = {
      async put(input) { puts.push(input); },
      async head() { return { contentType: "image/jpeg", contentLength: body.length }; },
      async delete() { throw new Error("should not delete a verified object"); }
    };
    const summary = await migrateLocalProofReferences({
      pool,
      uploadDir: dir,
      storage,
      dryRun: false,
      randomBytes: () => Buffer.alloc(24, 0xab)
    });
    const expectedKey = "proofs/v1/" + "ab".repeat(24) + ".jpg";
    assert.equal(summary.migrated, 1);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].key, expectedKey);
    assert.deepEqual(pool.updates, [["s3:v1:" + expectedKey, 2, "legacy.jpg"]]);
    assert.equal(await fs.readFile(path.join(dir, "legacy.jpg")).then(b => b.equals(body)), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("conditional reference conflicts delete the newly uploaded object and preserve the local original", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-"));
  try {
    await fs.writeFile(path.join(dir, "conflict.jpg"), jpegBytes());
    const pool = fakePool([{ id: 3, proof_file: "conflict.jpg" }], { updateCount: 0 });
    const deleted = [];
    const storage = {
      async put() {},
      async head() { return { contentType: "image/jpeg", contentLength: jpegBytes().length }; },
      async delete(input) { deleted.push(input.key); }
    };
    const summary = await migrateLocalProofReferences({
      pool, uploadDir: dir, storage, dryRun: false,
      randomBytes: () => Buffer.alloc(24, 0xcd)
    });
    assert.equal(summary.conflicts, 1);
    assert.deepEqual(deleted, ["proofs/v1/" + "cd".repeat(24) + ".jpg"]);
    assert.equal(await fs.readFile(path.join(dir, "conflict.jpg")).then(b => b.length), jpegBytes().length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ambiguous upload failure queues an orphan when idempotent delete also fails", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-"));
  try {
    await fs.writeFile(path.join(dir, "timeout.jpg"), jpegBytes());
    const pool = fakePool([{ id: 4, proof_file: "timeout.jpg" }]);
    const deleted = [];
    const storage = {
      async put() { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); },
      async head() { throw new Error("should not head"); },
      async delete(input) {
        deleted.push(input.key);
        throw Object.assign(new Error("delete timeout"), { code: "ETIMEDOUT" });
      }
    };
    const summary = await migrateLocalProofReferences({
      pool, uploadDir: dir, storage, dryRun: false,
      randomBytes: () => Buffer.alloc(24, 0xef)
    });
    const key = "proofs/v1/" + "ef".repeat(24) + ".jpg";
    assert.equal(summary.failed, 1);
    assert.equal(summary.orphanQueued, 1);
    assert.deepEqual(deleted, [key]);
    assert.deepEqual(pool.orphanRows, ["s3:v1:" + key]);
    assert.equal(await fs.readFile(path.join(dir, "timeout.jpg")).then(b => b.length), jpegBytes().length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("migration paginates beyond the first batch without skipping or rescanning earlier rows", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-pages-"));
  try {
    const rows = [];
    for (let id = 1; id <= 5; id++) {
      const filename = "page-" + id + ".jpg";
      await fs.writeFile(path.join(dir, filename), jpegBytes());
      rows.push({ id, proof_file: filename });
    }
    const pool = fakePool(rows);
    const summary = await migrateLocalProofReferences({
      pool,
      uploadDir: dir,
      dryRun: true,
      limit: 2
    });
    assert.equal(summary.scanned, 5);
    assert.equal(summary.eligible, 5);
    assert.equal(summary.invalidFiles, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ambiguous database update preserves the uploaded object without a racy confirmation query", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-ambiguous-"));
  try {
    await fs.writeFile(path.join(dir, "ambiguous.jpg"), jpegBytes());
    const pool = fakePool(
      [{ id: 8, proof_file: "ambiguous.jpg" }],
      { updateErrorAfterCommit: true }
    );
    let deletes = 0;
    const storage = {
      async put() {},
      async head() { return { contentType: "image/jpeg", contentLength: jpegBytes().length }; },
      async delete() { deletes++; }
    };
    const summary = await migrateLocalProofReferences({
      pool, uploadDir: dir, storage, dryRun: false,
      randomBytes: () => Buffer.alloc(24, 0x12)
    });
    assert.equal(summary.uncertain, 1);
    assert.equal(summary.migrated, 0);
    assert.equal(summary.failed, 0);
    assert.equal(deletes, 0);
    assert.equal(pool.updates.length, 1);
    assert.equal(await fs.readFile(path.join(dir, "ambiguous.jpg")).then(b => b.length), jpegBytes().length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("unverifiable database update outcome preserves the uploaded object for reconciliation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-uncertain-"));
  try {
    await fs.writeFile(path.join(dir, "uncertain.jpg"), jpegBytes());
    const pool = fakePool(
      [{ id: 9, proof_file: "uncertain.jpg" }],
      { updateErrorAfterCommit: true, confirmationError: true }
    );
    let deletes = 0;
    const storage = {
      async put() {},
      async head() { return { contentType: "image/jpeg", contentLength: jpegBytes().length }; },
      async delete() { deletes++; }
    };
    const summary = await migrateLocalProofReferences({
      pool, uploadDir: dir, storage, dryRun: false,
      randomBytes: () => Buffer.alloc(24, 0x34)
    });
    assert.equal(summary.uncertain, 1);
    assert.equal(summary.failed, 0);
    assert.equal(deletes, 0);
    assert.equal(await fs.readFile(path.join(dir, "uncertain.jpg")).then(b => b.length), jpegBytes().length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("migration rejects symlinked local proof files without reading their targets", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-symlink-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-migrate-outside-"));
  try {
    const target = path.join(outside, "private.jpg");
    await fs.writeFile(target, jpegBytes());
    await fs.symlink(target, path.join(dir, "linked.jpg"));
    const summary = await migrateLocalProofReferences({
      pool: fakePool([{ id: 11, proof_file: "linked.jpg" }]),
      uploadDir: dir,
      dryRun: true,
      limit: 10
    });
    assert.equal(summary.scanned, 1);
    assert.equal(summary.invalidFiles, 1);
    assert.equal(summary.eligible, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});
