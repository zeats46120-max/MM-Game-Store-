"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { runMigrations } = require("./migrate");

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
assert.ok(databaseUrl, "MIGRATION_TEST_DATABASE_URL is required");

const parsed = new URL(databaseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
  "Refusing non-local migration test database");
assert.equal(
  decodeURIComponent(parsed.pathname.replace(/^\//, "")),
  "customer_order_migration_test",
  "Refusing unexpected migration test database"
);

function migration(version, name, sql) {
  return {
    version,
    name,
    sql,
    checksum: crypto.createHash("sha256").update(sql).digest("hex")
  };
}

async function main() {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000
  });
  let runnerClient;
  let lockClient;

  try {
    runnerClient = await pool.connect();
    lockClient = await pool.connect();

    const before = await runnerClient.query(
      "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public'"
    );
    assert.equal(before.rows[0].count, 0,
      "Migration integration database must start with zero public tables");

    const firstSql = [
      "CREATE TABLE public.migration_probe (id INTEGER PRIMARY KEY, note TEXT NOT NULL);",
      "INSERT INTO public.migration_probe(id, note) VALUES (1, 'first migration committed');"
    ].join("\n");
    const first = migration("0001", "0001_probe.sql", firstSql);

    const firstRun = await runMigrations({ client: runnerClient, migrations: [first], logger: {} });
    assert.deepEqual(firstRun, { applied: ["0001"], skipped: [] });

    const secondRun = await runMigrations({ client: runnerClient, migrations: [first], logger: {} });
    assert.deepEqual(secondRun, { applied: [], skipped: ["0001"] });

    const persisted = await runnerClient.query(
      "SELECT id, note FROM public.migration_probe ORDER BY id"
    );
    assert.deepEqual(persisted.rows, [{ id: 1, note: "first migration committed" }]);

    const changed = migration(
      "0001",
      "0001_probe.sql",
      firstSql + "\n-- changed after application"
    );
    await assert.rejects(
      runMigrations({ client: runnerClient, migrations: [changed], logger: {} }),
      /refusing checksum drift/
    );

    const brokenSql = [
      "CREATE TABLE public.migration_should_rollback (id INTEGER PRIMARY KEY);",
      "SELECT 1 / 0;"
    ].join("\n");
    const broken = migration("0002", "0002_broken.sql", brokenSql);
    await assert.rejects(
      runMigrations({ client: runnerClient, migrations: [first, broken], logger: {} }),
      /Migration 0002 failed/
    );
    const rollbackState = await runnerClient.query(
      "SELECT to_regclass('public.migration_should_rollback') AS table_name, " +
      "(SELECT COUNT(*)::int FROM public.schema_migrations) AS ledger_count"
    );
    assert.equal(rollbackState.rows[0].table_name, null,
      "Failed migration DDL must roll back");
    assert.equal(rollbackState.rows[0].ledger_count, 1,
      "Failed migration must not be written to the ledger");

    await lockClient.query(
      "SELECT pg_advisory_lock($1, $2)",
      [74125, 9001]
    );
    try {
      const blocked = migration(
        "0002",
        "0002_after_lock.sql",
        "CREATE TABLE public.migration_lock_probe (id INTEGER PRIMARY KEY);"
      );
      await assert.rejects(
        runMigrations({ client: runnerClient, migrations: [first, blocked], logger: {} }),
        /already holds the migration advisory lock/
      );
      const lockState = await runnerClient.query(
        "SELECT to_regclass('public.migration_lock_probe') AS table_name, " +
        "(SELECT COUNT(*)::int FROM public.schema_migrations) AS ledger_count"
      );
      assert.equal(lockState.rows[0].table_name, null);
      assert.equal(lockState.rows[0].ledger_count, 1);
    } finally {
      await lockClient.query(
        "SELECT pg_advisory_unlock($1, $2)",
        [74125, 9001]
      );
    }

    const finalSql = "CREATE TABLE public.migration_final_probe (id INTEGER PRIMARY KEY);";
    const finalMigration = migration("0004", "0004_final.sql", finalSql);
    const finalRun = await runMigrations({
      client: runnerClient,
      migrations: [first, finalMigration],
      logger: {}
    });
    assert.deepEqual(finalRun, { applied: ["0004"], skipped: ["0001"] });

    const finalState = await runnerClient.query(
      "SELECT version, name, checksum FROM public.schema_migrations ORDER BY version"
    );
    assert.deepEqual(finalState.rows.map(row => row.version), ["0001", "0004"]);
    assert.equal(finalState.rows[0].checksum, first.checksum);
    const finalTables = await runnerClient.query(
      "SELECT to_regclass('public.migration_probe') IS NOT NULL AS first_exists, " +
      "to_regclass('public.migration_final_probe') IS NOT NULL AS final_exists"
    );
    assert.equal(finalTables.rows[0].first_exists, true);
    assert.equal(finalTables.rows[0].final_exists, true);

    // Exercise fail-closed history checks against a real PostgreSQL ledger.
    await assert.rejects(
      runMigrations({ client: runnerClient, migrations: [finalMigration], logger: {} }),
      /missing from the repository/
    );
    const missingFileState = await runnerClient.query(
      "SELECT COUNT(*)::int AS ledger_count, " +
      "to_regclass('public.migration_final_probe') IS NOT NULL AS final_exists"
    );
    const diagnosticLedger = await runnerClient.query("SELECT version, name FROM public.schema_migrations ORDER BY version");
    process.stdout.write(`Migration ledger after missing-file refusal: ${JSON.stringify(diagnosticLedger.rows)}; count=${missingFileState.rows[0].ledger_count}\\n`);
    assert.equal(missingFileState.rows[0].ledger_count, 2, `Unexpected migration ledger rows: ${JSON.stringify(diagnosticLedger.rows)}`);
    assert.equal(missingFileState.rows[0].final_exists, true);

    const outOfOrder = migration(
      "0003",
      "0003_out_of_order.sql",
      "CREATE TABLE public.migration_out_of_order_probe (id INTEGER PRIMARY KEY);"
    );
    await assert.rejects(
      runMigrations({
        client: runnerClient,
        migrations: [first, outOfOrder, finalMigration],
        logger: {}
      }),
      /refusing out-of-order migration/
    );
    const outOfOrderState = await runnerClient.query(
      "SELECT COUNT(*)::int AS ledger_count, " +
      "to_regclass('public.migration_out_of_order_probe') AS out_of_order_table"
    );
    assert.equal(outOfOrderState.rows[0].ledger_count, 2);
    assert.equal(outOfOrderState.rows[0].out_of_order_table, null);

    process.stdout.write(
      "Migration PostgreSQL integration: PASS (fresh DB, apply, idempotency, checksum drift, " +
      "transaction rollback, advisory-lock contention, ordered ledger, missing-file rejection, " +
      "and out-of-order rejection)\n"
    );
  } finally {
    lockClient?.release();
    runnerClient?.release();
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write("Migration PostgreSQL integration: FAIL\n");
  process.stderr.write((error.stack || error.message) + "\n");
  process.exitCode = 1;
});
