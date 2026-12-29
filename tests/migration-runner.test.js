"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { discoverMigrations, runMigrations } = require("../scripts/migrate");

async function withMigrationDir(files, callback) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-migrations-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(directory, name), content);
    }
    await callback(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function fakeClient({ failOnSql, lockBusy = false } = {}) {
  const calls = [];
  const rows = [];
  return {
    calls,
    rows,
    async query(sql, params = []) {
      const normalized = String(sql).trim();
      calls.push({ sql: normalized, params });
      if (normalized.startsWith("SELECT pg_try_advisory_lock")) {
        return { rows: [{ locked: !lockBusy }] };
      }
      if (normalized.startsWith("SELECT version, name, checksum")) {
        return { rows: rows.map(row => ({ ...row })) };
      }
      if (normalized.startsWith("INSERT INTO public.schema_migrations")) {
        rows.push({ version: params[0], name: params[1], checksum: params[2] });
      }
      if (failOnSql && normalized === failOnSql) throw new Error("synthetic SQL failure");
      return { rows: [] };
    }
  };
}

test("discovers only named SQL migrations and sorts by numeric version", async () => {
  await withMigrationDir({
    "0002_wallet.sql": "SELECT 2;",
    "README.md": "not a migration",
    "0001_core.sql": "SELECT 1;",
    "bad-name.sql": "SELECT 3;"
  }, async directory => {
    const migrations = await discoverMigrations(directory);
    assert.deepEqual(migrations.map(item => item.version), ["0001", "0002"]);
    assert.equal(migrations[0].checksum, crypto.createHash("sha256").update("SELECT 1;").digest("hex"));
  });
});

test("rejects malformed SQL migration filenames instead of silently skipping them", async () => {
  await withMigrationDir({
    "0001-core.sql": "SELECT 1;",
    "0002_Uppercase_Name.sql": "SELECT 2;",
    "0003_core.SQL": "SELECT 3;"
  }, async directory => {
    await assert.rejects(discoverMigrations(directory), /Invalid migration filename/);
  });
});

test("fails closed when the migration directory is missing", async () => {
  const missing = path.join(os.tmpdir(), "mmgs-migrations-directory-that-does-not-exist");
  await assert.rejects(discoverMigrations(missing), /Migration directory does not exist/);
});

test("rejects zero and overlong migration versions before database access", async () => {
  await withMigrationDir({ "0000_invalid.sql": "SELECT 0;" }, async directory => {
    await assert.rejects(discoverMigrations(directory), /must be greater than zero/);
  });
  await withMigrationDir({
    ["1".repeat(33) + "_too_long.sql"]: "SELECT 1;"
  }, async directory => {
    await assert.rejects(discoverMigrations(directory), /exceeds the 32-character ledger limit/);
  });
});

test("rejects empty migration files and duplicate versions", async () => {
  await withMigrationDir({ "0001_empty.sql": "  \n" }, async directory => {
    await assert.rejects(discoverMigrations(directory), /is empty/);
  });
  await withMigrationDir({
    "0001_core.sql": "SELECT 1;",
    "0001_other.sql": "SELECT 2;"
  }, async directory => {
    await assert.rejects(discoverMigrations(directory), /Duplicate migration version 0001/);
  });
  await withMigrationDir({
    "0001_core.sql": "SELECT 1;",
    "00001_other.sql": "SELECT 2;"
  }, async directory => {
    await assert.rejects(discoverMigrations(directory), /Duplicate migration version/);
  });
});

test("applies migrations once, records checksums, and skips exact repeats", async () => {
  const client = fakeClient();
  const migration = {
    version: "0001",
    name: "0001_core.sql",
    sql: "CREATE TABLE example(id integer);",
    checksum: crypto.createHash("sha256").update("CREATE TABLE example(id integer);").digest("hex")
  };
  const first = await runMigrations({ client, migrations: [migration], logger: {} });
  const second = await runMigrations({ client, migrations: [migration], logger: {} });
  assert.deepEqual(first, { applied: ["0001"], skipped: [] });
  assert.deepEqual(second, { applied: [], skipped: ["0001"] });
  assert.equal(client.rows.length, 1);
  assert.equal(client.calls.filter(call => call.sql === "COMMIT").length, 1);
  assert.equal(client.calls.filter(call => call.sql === "SELECT pg_advisory_unlock($1, $2)").length, 2);
});

test("refuses a changed migration after it has been applied", async () => {
  const client = fakeClient();
  client.rows.push({ version: "0001", name: "0001_core.sql", checksum: "old-checksum" });
  await assert.rejects(
    runMigrations({
      client,
      migrations: [{
        version: "0001",
        name: "0001_core.sql",
        sql: "SELECT 1;",
        checksum: "new-checksum"
      }],
      logger: {}
    }),
    /refusing checksum drift/
  );
  assert.equal(client.calls.some(call => call.sql === "BEGIN"), false);
  assert.equal(client.calls.at(-1).sql, "SELECT pg_advisory_unlock($1, $2)");
});

test("treats zero-padded versions as the same ledger identity and refuses a renamed applied migration", async () => {
  const client = fakeClient();
  const sql = "SELECT 1;";
  client.rows.push({
    version: "0001",
    name: "0001_core.sql",
    checksum: crypto.createHash("sha256").update(sql).digest("hex")
  });
  await assert.rejects(
    runMigrations({
      client,
      migrations: [{
        version: "00001",
        name: "00001_core.sql",
        sql,
        checksum: crypto.createHash("sha256").update(sql).digest("hex")
      }],
      logger: {}
    }),
    /refusing checksum drift/
  );
  assert.equal(client.calls.some(call => call.sql === "BEGIN"), false);
});

test("rolls back a failed migration and does not record it", async () => {
  const sql = "CREATE TABLE broken(id integer);";
  const client = fakeClient({ failOnSql: sql });
  await assert.rejects(
    runMigrations({
      client,
      migrations: [{
        version: "0001",
        name: "0001_broken.sql",
        sql,
        checksum: crypto.createHash("sha256").update(sql).digest("hex")
      }],
      logger: {}
    }),
    /Migration 0001 failed: synthetic SQL failure/
  );
  assert.equal(client.calls.filter(call => call.sql === "ROLLBACK").length, 1);
  assert.equal(client.rows.length, 0);
  assert.equal(client.calls.at(-1).sql, "SELECT pg_advisory_unlock($1, $2)");
});

test("refuses an applied ledger version whose migration file is missing", async () => {
  const client = fakeClient();
  client.rows.push({
    version: "0003",
    name: "0003_missing.sql",
    checksum: "recorded-checksum"
  });
  await assert.rejects(
    runMigrations({ client, migrations: [], logger: {} }),
    /is missing from the repository; refusing incomplete migration history/
  );
  assert.equal(client.calls.some(call => call.sql === "BEGIN"), false);
  assert.equal(client.calls.at(-1).sql, "SELECT pg_advisory_unlock($1, $2)");
});

test("refuses a newly added migration older than the highest applied version", async () => {
  const client = fakeClient();
  const existingSql = "SELECT 3;";
  client.rows.push({
    version: "0003",
    name: "0003_existing.sql",
    checksum: crypto.createHash("sha256").update(existingSql).digest("hex")
  });
  const sql = "SELECT 2;";
  await assert.rejects(
    runMigrations({
      client,
      migrations: [
        {
          version: "0003",
          name: "0003_existing.sql",
          sql: existingSql,
          checksum: crypto.createHash("sha256").update(existingSql).digest("hex")
        },
        {
          version: "0002",
          name: "0002_late_arrival.sql",
          sql,
          checksum: crypto.createHash("sha256").update(sql).digest("hex")
        }
      ],
      logger: {}
    }),
    /older than already-applied version 3; refusing out-of-order migration/
  );
  assert.equal(client.calls.some(call => call.sql === "BEGIN"), false);
  assert.equal(client.calls.at(-1).sql, "SELECT pg_advisory_unlock($1, $2)");
});

test("fails fast when another migration process owns the advisory lock", async () => {
  const client = fakeClient({ lockBusy: true });
  await assert.rejects(
    runMigrations({ client, migrations: [], logger: {} }),
    /already holds the migration advisory lock/
  );
  assert.equal(client.calls.some(call => call.sql.startsWith("CREATE TABLE")), false);
  assert.equal(client.calls.some(call => call.sql === "SELECT pg_advisory_unlock($1, $2)"), false);
});
