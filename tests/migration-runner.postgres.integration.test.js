"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { computeMigrationChecksum } = require("../src/db/migrations/manifest-utils");
const { runMigrations } = require("../src/db/migrations/runner");

const connectionString = process.env.TEST_DATABASE_URL;
const LOCK_KEY_FOR_TESTS_ONLY = [2147483000, 2147483001];

function migration(version, name, sql, up, verify) {
  const fields = {
    version,
    name,
    transactional: true,
    payloads: Object.freeze([sql])
  };
  return Object.freeze({
    ...fields,
    checksum: computeMigrationChecksum(fields),
    up,
    verify
  });
}

async function setSearchPath(pool, schema) {
  const client = await pool.connect();
  try {
    await client.query('SET search_path TO "' + schema + '"');
  } finally {
    client.release();
  }
}

test("transactional migration runner applies once, verifies, and records atomically on PostgreSQL", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "migration_runner_test_" + crypto.randomBytes(6).toString("hex");
  const admin = await pool.connect();
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    await admin.query('SET search_path TO "' + schema + '"');
  } finally {
    admin.release();
  }

  try {
    await setSearchPath(pool, schema);
    const item = migration(
      1,
      "runner-sample-table",
      "CREATE TABLE runner_sample(id INTEGER PRIMARY KEY)",
      async client => { await client.query("CREATE TABLE runner_sample(id INTEGER PRIMARY KEY)"); },
      async client => {
        const result = await client.query("SELECT to_regclass('runner_sample') IS NOT NULL AS present");
        if (result.rows[0].present !== true) throw new Error("sample table postcondition failed");
        return true;
      }
    );
    const manifest = Object.freeze([item]);

    const first = await runMigrations({
      pool,
      manifest,
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    const second = await runMigrations({
      pool,
      manifest,
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });

    assert.equal(first.appliedNow.length, 1);
    assert.equal(second.appliedNow.length, 0);
    const client = await pool.connect();
    try {
      const rows = await client.query("SELECT version::int,name,checksum FROM mmgs_schema_migrations");
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0].version, 1);
      assert.equal(rows.rows[0].checksum, item.checksum);
      const table = await client.query("SELECT to_regclass('runner_sample') IS NOT NULL AS present");
      assert.equal(table.rows[0].present, true);
    } finally {
      client.release();
    }
  } finally {
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS \"" + schema + "\" CASCADE");
    } finally {
      client.release();
      await pool.end();
    }
  }
});


test("runner ignores a shadow ledger earlier in search_path and applies only to the explicit schema", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const target = "migration_target_" + crypto.randomBytes(6).toString("hex");
  const shadow = "migration_shadow_" + crypto.randomBytes(6).toString("hex");
  let targetCreated = false;
  let shadowCreated = false;
  try {
    const setup = await pool.connect();
    try {
      await setup.query('CREATE SCHEMA "' + target + '"');
      targetCreated = true;
      await setup.query('CREATE SCHEMA "' + shadow + '"');
      shadowCreated = true;
      await setup.query('CREATE TABLE "' + shadow + '".mmgs_schema_migrations (version BIGINT PRIMARY KEY, name TEXT UNIQUE, checksum CHAR(64), execution_ms BIGINT)');
      await setup.query('INSERT INTO "' + shadow + '".mmgs_schema_migrations VALUES (77, $1, $2, 0)', ["decoy-ledger", "d".repeat(64)]);
      await setup.query('SET search_path TO "' + shadow + '", "' + target + '"');
      await setup.query("CREATE TEMP TABLE isolated_target(id INTEGER PRIMARY KEY)");
    } finally {
      setup.release();
    }

    const item = migration(
      1,
      "isolated-target",
      "CREATE TABLE isolated_target(id INTEGER PRIMARY KEY)",
      async client => { await client.query("CREATE TABLE isolated_target(id INTEGER PRIMARY KEY)"); },
      async client => {
        const result = await client.query("SELECT to_regclass('isolated_target') = to_regclass('" + target + ".isolated_target') AS present");
        return result.rows[0].present === true;
      }
    );
    const result = await runMigrations({
      pool,
      manifest: Object.freeze([item]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema: target
    });
    assert.equal(result.appliedNow.length, 1);

    const verify = await pool.connect();
    try {
      const targetLedger = await verify.query('SELECT version::int FROM "' + target + '".mmgs_schema_migrations ORDER BY version');
      const shadowLedger = await verify.query('SELECT version::int FROM "' + shadow + '".mmgs_schema_migrations ORDER BY version');
      const targetTable = await verify.query("SELECT to_regclass('" + target + ".isolated_target') IS NOT NULL AS present");
      const shadowTable = await verify.query("SELECT to_regclass('" + shadow + ".isolated_target') IS NOT NULL AS present");
      assert.deepEqual(targetLedger.rows, [{ version: 1 }]);
      assert.deepEqual(shadowLedger.rows, [{ version: 77 }]);
      assert.equal(targetTable.rows[0].present, true);
      assert.equal(shadowTable.rows[0].present, false);
    } finally {
      verify.release();
    }
  } finally {
    const cleanup = await pool.connect();
    try {
      if (targetCreated) await cleanup.query('DROP SCHEMA IF EXISTS "' + target + '" CASCADE');
      if (shadowCreated) await cleanup.query('DROP SCHEMA IF EXISTS "' + shadow + '" CASCADE');
    } finally {
      cleanup.release();
      await pool.end();
    }
  }
});

test("migration failure rolls back schema and ledger together, then retry succeeds", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "migration_rollback_test_" + crypto.randomBytes(6).toString("hex");
  const admin = await pool.connect();
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    await admin.query('SET search_path TO "' + schema + '"');
  } finally {
    admin.release();
  }

  try {
    await setSearchPath(pool, schema);
    const failing = migration(
      1,
      "rollback-sample-table",
      "CREATE TABLE rollback_sample(id INTEGER)",
      async client => {
        await client.query("CREATE TABLE rollback_sample(id INTEGER)");
        throw new Error("injected failure after DDL");
      },
      async () => true
    );
    const manifest = Object.freeze([failing]);
    await assert.rejects(
      runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema }),
      /injected failure after DDL/
    );

    const client = await pool.connect();
    try {
      const state = await client.query(
        "SELECT to_regclass('rollback_sample') IS NOT NULL AS table_present, " +
        "(SELECT COUNT(*)::int FROM mmgs_schema_migrations) AS ledger_count"
      );
      assert.deepEqual(state.rows[0], { table_present: false, ledger_count: 0 });
    } finally {
      client.release();
    }

    const retry = migration(
      1,
      "rollback-sample-table",
      "CREATE TABLE rollback_sample(id INTEGER)",
      async client => { await client.query("CREATE TABLE rollback_sample(id INTEGER)"); },
      async client => {
        const result = await client.query("SELECT to_regclass('rollback_sample') IS NOT NULL AS present");
        if (!result.rows[0].present) throw new Error("retry postcondition failed");
        return true;
      }
    );
    const result = await runMigrations({
      pool,
      manifest: Object.freeze([retry]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    assert.equal(result.appliedNow.length, 1);
  } finally {
    const client = await pool.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      client.release();
      await pool.end();
    }
  }
});

test("two independent runner pools serialize on the same session lock", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const poolA = new Pool({ connectionString, max: 1 });
  const poolB = new Pool({ connectionString, max: 1 });
  const schema = "migration_lock_test_" + crypto.randomBytes(6).toString("hex");
  const admin = await poolA.connect();
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
  } finally {
    admin.release();
  }

  let signalEntered;
  let releaseFirst;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let upCount = 0;

  const item = migration(
    1,
    "serialized-sample",
    "CREATE TABLE serialized_sample(id INTEGER)",
    async client => {
      upCount += 1;
      await client.query("CREATE TABLE serialized_sample(id INTEGER)");
      signalEntered();
      await gate;
    },
    async client => {
      const result = await client.query("SELECT to_regclass('serialized_sample') IS NOT NULL AS present");
      if (!result.rows[0].present) throw new Error("serialized migration postcondition failed");
      return true;
    }
  );
  const manifest = Object.freeze([item]);

  try {
    await setSearchPath(poolA, schema);
    await setSearchPath(poolB, schema);
    const firstPromise = runMigrations({
      pool: poolA,
      manifest,
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    await entered;
    const secondPromise = runMigrations({
      pool: poolB,
      manifest,
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    releaseFirst();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(upCount, 1);
    assert.deepEqual([first.appliedNow.length, second.appliedNow.length].sort(), [0, 1]);
  } finally {
    releaseFirst();
    const client = await poolA.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      client.release();
      await Promise.all([poolA.end(), poolB.end()]);
    }
  }
});
