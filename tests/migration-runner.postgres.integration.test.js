"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { computeMigrationChecksum } = require("../src/db/migrations/manifest-utils");
const { runMigrations } = require("../src/db/migrations/runner");

const connectionString = process.env.TEST_DATABASE_URL;
const LOCK_KEY_FOR_TESTS_ONLY = Object.freeze([2147483000, 2147483001]);

test("PostgreSQL keeps bigint and two-integer advisory key spaces distinct", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  let pairHeld = false;
  let bigintHeld = false;
  try {
    await client.query("SELECT pg_advisory_lock(74126, 1)");
    pairHeld = true;
    await client.query("SELECT pg_advisory_lock(((74126::bigint << 32) | 1::bigint))");
    bigintHeld = true;

    const locks = await client.query(
      "SELECT objsubid::int AS key_form FROM pg_locks " +
      "WHERE pid = pg_backend_pid() AND locktype = 'advisory' " +
      "AND classid::bigint = 74126 AND objid::bigint = 1 " +
      "AND objsubid IN (1, 2) ORDER BY objsubid"
    );
    assert.deepEqual(locks.rows, [{ key_form: 1 }, { key_form: 2 }]);
  } finally {
    try {
      if (bigintHeld) {
        const unlocked = await client.query(
          "SELECT pg_advisory_unlock(((74126::bigint << 32) | 1::bigint)) AS unlocked"
        );
        assert.equal(unlocked.rows[0].unlocked, true);
      }
    } finally {
      try {
        if (pairHeld) {
          const unlocked = await client.query(
            "SELECT pg_advisory_unlock(74126, 1) AS unlocked"
          );
          assert.equal(unlocked.rows[0].unlocked, true);
        }
      } finally {
        client.release();
        await pool.end();
      }
    }
  }
});

function migration(version, name, sql, query = "SELECT true AS ok", params = []) {
  const fields = {
    version,
    name,
    transactional: true,
    payloads: Object.freeze(Array.isArray(sql) ? [...sql] : [sql]),
    postconditions: Object.freeze([
      Object.freeze({ id: "schema-probe", query, params: Object.freeze([...params]) })
    ])
  };
  return Object.freeze({
    ...fields,
    checksum: computeMigrationChecksum(fields)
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

test("migration search path resolves PostgreSQL built-ins before same-named objects in the target schema", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "migration_search_path_test_" + crypto.randomBytes(6).toString("hex");
  const admin = await pool.connect();
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
  } finally {
    admin.release();
  }

  try {
    await setSearchPath(pool, schema);
    const setup = await pool.connect();
    try {
      await setup.query("CREATE FUNCTION lower(text) RETURNS text LANGUAGE sql IMMUTABLE AS $body$ SELECT 'shadowed'::text $body$");
    } finally {
      setup.release();
    }

    const item = migration(
      1,
      "search-path-builtin-precedence",
      "CREATE TABLE search_path_probe AS SELECT lower('ABC') AS value",
      "SELECT value = 'abc' AS ok FROM search_path_probe"
    );
    const result = await runMigrations({
      pool,
      manifest: Object.freeze([item]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    assert.equal(result.appliedNow.length, 1);

    const verify = await pool.connect();
    try {
      const row = await verify.query("SELECT value FROM search_path_probe");
      assert.deepEqual(row.rows, [{ value: "abc" }]);
    } finally {
      verify.release();
    }
  } finally {
    const cleanup = await pool.connect();
    try {
      await cleanup.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      cleanup.release();
      await pool.end();
    }
  }
});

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
      "SELECT to_regclass('runner_sample') IS NOT NULL AS ok"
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
      "SELECT to_regclass('isolated_target') = to_regclass('" + target + ".isolated_target') AS ok"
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
      ["CREATE TABLE rollback_sample(id INTEGER)", "SELECT 1 / 0"],
      "SELECT true AS ok"
    );
    const manifest = Object.freeze([failing]);
    await assert.rejects(
      runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema }),
      /division by zero/i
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
      "SELECT to_regclass('rollback_sample') IS NOT NULL AS ok"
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

test("postcondition verifier failure rolls back migration DDL and ledger, then retry succeeds", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "migration_verify_rollback_" + crypto.randomBytes(6).toString("hex");
  const admin = await pool.connect();
  try {
    await admin.query('CREATE SCHEMA "' + schema + '" ');
  } finally {
    admin.release();
  }

  try {
    const toggle = await pool.connect();
    try {
      await toggle.query('CREATE TABLE "' + schema + '".verification_toggle (ok BOOLEAN NOT NULL)');
      await toggle.query('INSERT INTO "' + schema + '".verification_toggle(ok) VALUES (false)');
    } finally {
      toggle.release();
    }
    await setSearchPath(pool, schema);
    const item = migration(
      1,
      "verify-rollback-sample",
      "CREATE TABLE verify_rollback_sample(id INTEGER PRIMARY KEY)",
      'SELECT ok FROM "' + schema + '".verification_toggle'
    );
    const manifest = Object.freeze([item]);

    await assert.rejects(
      runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY, schema }),
      /MIGRATION_SCHEMA_VERIFICATION_FAILED/
    );

    const check = await pool.connect();
    try {
      const state = await check.query(
        "SELECT to_regclass('verify_rollback_sample') IS NOT NULL AS table_present, " +
        "(SELECT COUNT(*)::int FROM mmgs_schema_migrations) AS ledger_count"
      );
      assert.deepEqual(state.rows[0], { table_present: false, ledger_count: 0 });
    } finally {
      check.release();
    }

    const enableProbe = await pool.connect();
    try {
      await enableProbe.query('UPDATE "' + schema + '".verification_toggle SET ok = true');
    } finally {
      enableProbe.release();
    }
    const retry = await runMigrations({
      pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY, schema
    });
    assert.equal(retry.appliedNow.length, 1);

    const verify = await pool.connect();
    try {
      const state = await verify.query(
        "SELECT to_regclass('verify_rollback_sample') IS NOT NULL AS table_present, " +
        "(SELECT COUNT(*)::int FROM mmgs_schema_migrations) AS ledger_count"
      );
      assert.deepEqual(state.rows[0], { table_present: true, ledger_count: 1 });
    } finally {
      verify.release();
    }
  } finally {
    const cleanup = await pool.connect();
    try {
      await cleanup.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      cleanup.release();
      await pool.end();
    }
  }
});

test("PostgreSQL ledger insert failure rolls back migration DDL and retry succeeds", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "migration_ledger_atomicity_" + crypto.randomBytes(6).toString("hex");
  const admin = await pool.connect();
  try {
    await admin.query('CREATE SCHEMA "' + schema + '" ');
    await admin.query('SET search_path TO "' + schema + '" ');
    await admin.query(
      "CREATE TABLE mmgs_schema_migrations (" +
      "version BIGINT PRIMARY KEY, name TEXT NOT NULL UNIQUE, " +
      "checksum CHAR(64) NOT NULL CHECK (length(checksum) = 64), " +
      "applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), " +
      "execution_ms BIGINT NOT NULL CHECK (execution_ms >= 0))"
    );
    await admin.query(
      "CREATE FUNCTION reject_migration_ledger_insert() RETURNS trigger " +
      "LANGUAGE plpgsql AS $body$ BEGIN RAISE EXCEPTION 'injected ledger write failure'; END; $body$"
    );
    await admin.query(
      "CREATE TRIGGER reject_migration_ledger_insert BEFORE INSERT " +
      "ON mmgs_schema_migrations FOR EACH ROW EXECUTE FUNCTION reject_migration_ledger_insert()"
    );
  } finally {
    admin.release();
  }

  try {
    await setSearchPath(pool, schema);
    const item = migration(
      1,
      "ledger-atomicity-sample",
      "CREATE TABLE ledger_atomicity_sample(id INTEGER PRIMARY KEY)",
      "SELECT to_regclass('ledger_atomicity_sample') IS NOT NULL AS ok"
    );
    const manifest = Object.freeze([item]);

    await assert.rejects(
      runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY, schema }),
      /injected ledger write failure/
    );

    const check = await pool.connect();
    try {
      const state = await check.query(
        "SELECT to_regclass('ledger_atomicity_sample') IS NOT NULL AS table_present, " +
        "(SELECT COUNT(*)::int FROM mmgs_schema_migrations) AS ledger_count"
      );
      assert.deepEqual(state.rows[0], { table_present: false, ledger_count: 0 });
      await check.query("DROP TRIGGER reject_migration_ledger_insert ON mmgs_schema_migrations");
      await check.query("DROP FUNCTION reject_migration_ledger_insert()");
    } finally {
      check.release();
    }

    const retry = await runMigrations({
      pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY, schema
    });
    assert.equal(retry.appliedNow.length, 1);

    const verify = await pool.connect();
    try {
      const state = await verify.query(
        "SELECT to_regclass('ledger_atomicity_sample') IS NOT NULL AS table_present, " +
        "(SELECT COUNT(*)::int FROM mmgs_schema_migrations) AS ledger_count"
      );
      assert.deepEqual(state.rows[0], { table_present: true, ledger_count: 1 });
    } finally {
      verify.release();
    }
  } finally {
    const cleanup = await pool.connect();
    try {
      await cleanup.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      cleanup.release();
      await pool.end();
    }
  }
});

test("two independent runner pools serialize on the same session lock", {
  skip: !connectionString && "TEST_DATABASE_URL is required",
  timeout: 60000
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

  const item = migration(
    1,
    "serialized-sample",
    [
      "CREATE TABLE serialized_sample(id INTEGER PRIMARY KEY)",
      "INSERT INTO serialized_sample(id) VALUES (1)"
    ],
    "SELECT to_regclass('serialized_sample') IS NOT NULL AS ok"
  );
  const manifest = Object.freeze([item]);

  try {
    await setSearchPath(poolA, schema);
    await setSearchPath(poolB, schema);
    for (const pool of [poolA, poolB]) {
      const timeoutClient = await pool.connect();
      try {
        await timeoutClient.query("SET statement_timeout = '15000ms'");
      } finally {
        timeoutClient.release();
      }
    }
    const firstPromise = runMigrations({
      pool: poolA,
      manifest,
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    const secondPromise = runMigrations({
      pool: poolB,
      manifest,
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY,
      schema
    });
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.deepEqual([first.appliedNow.length, second.appliedNow.length].sort(), [0, 1]);
    const verify = await poolA.connect();
    try {
      const rows = await verify.query("SELECT id FROM serialized_sample ORDER BY id");
      assert.deepEqual(rows.rows, [{ id: 1 }]);
    } finally {
      verify.release();
    }
  } finally {
    const client = await poolA.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      client.release();
      await Promise.all([poolA.end(), poolB.end()]);
    }
  }
});


test("PostgreSQL bigint and two-integer advisory lock key spaces do not overlap", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 2 });
  const bigintClient = await pool.connect();
  const pairClient = await pool.connect();
  const firstKey = 74125;
  const secondKey = 1;
  const packedBigint = ((BigInt(firstKey) << 32n) | BigInt(secondKey)).toString();
  let bigintHeld = false;
  let pairHeld = false;

  try {
    const bigintLock = await bigintClient.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS locked",
      [packedBigint]
    );
    bigintHeld = bigintLock.rows[0]?.locked === true;
    assert.equal(bigintHeld, true, "64-bit advisory lock must be acquired");

    const pairLock = await pairClient.query(
      "SELECT pg_try_advisory_lock($1::integer, $2::integer) AS locked",
      [firstKey, secondKey]
    );
    pairHeld = pairLock.rows[0]?.locked === true;
    assert.equal(pairHeld, true,
      "the same high/low numeric values in the two-int key space must remain independently acquirable");

    const tags = await bigintClient.query(
      "SELECT objsubid::int AS key_space FROM pg_catalog.pg_locks " +
      "WHERE locktype='advisory' AND database=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()) " +
      "AND classid=$1::oid AND objid=$2::oid AND objsubid IN (1,2) ORDER BY objsubid",
      [firstKey, secondKey]
    );
    assert.deepEqual(tags.rows, [{ key_space: 1 }, { key_space: 2 }],
      "pg_locks must expose distinct bigint and two-int advisory lock tags");
  } finally {
    if (pairHeld) {
      await pairClient.query(
        "SELECT pg_advisory_unlock($1::integer, $2::integer)",
        [firstKey, secondKey]
      );
    }
    if (bigintHeld) {
      await bigintClient.query(
        "SELECT pg_advisory_unlock($1::bigint)",
        [packedBigint]
      );
    }
    pairClient.release();
    bigintClient.release();
    await pool.end();
  }
});


test("fixed startup probe registry executes all seven reviewed queries against an isolated PostgreSQL schema", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "startup_probe_registry_" + crypto.randomBytes(6).toString("hex");
  const client = await pool.connect();
  try {
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET search_path TO "' + schema + '"');
    await client.query("CREATE TABLE customers(id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE games(id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE packages(id INTEGER PRIMARY KEY, price_usd NUMERIC NOT NULL)");
    await client.query("CREATE TABLE orders(id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE store_settings(key TEXT PRIMARY KEY, value NUMERIC NOT NULL)");
    await client.query("INSERT INTO store_settings(key, value) VALUES ('usd_mmk_rate', 6000), ('profit_margin_percent', 3.5)");
    await client.query("CREATE TABLE supplier_providers(code TEXT PRIMARY KEY)");
    await client.query("INSERT INTO supplier_providers(code) VALUES ('HEXZ'), ('PACKETUP'), ('IMOTOP')");
    await client.query("CREATE TABLE wallet_payment_settings(payment_method TEXT PRIMARY KEY)");
    await client.query("INSERT INTO wallet_payment_settings(payment_method) VALUES ('KBZPay'), ('WavePay')");
    await client.query("CREATE TABLE game_topup_settings(game_id INTEGER PRIMARY KEY REFERENCES games(id))");
    await client.query("INSERT INTO games(id) VALUES (1)");
    await client.query("INSERT INTO packages(id, price_usd) VALUES (1, 1.00)");
    await client.query("INSERT INTO game_topup_settings(game_id) VALUES (1)");

    const {
      BASELINE_RELATIONS,
      getStartupProbeDefinition
    } = require("../src/db/migrations/startup-probe-registry");
    const { verifyBaselineRelations } = require("../src/db/migrations/baseline-probes");
    const { verifyStartupDataInvariants } = require("../src/db/migrations/data-invariants");

    assert.equal(await verifyBaselineRelations({ client, schema }), true);

    const relationNames = [
      ...BASELINE_RELATIONS,
      "store_settings",
      "supplier_providers",
      "wallet_payment_settings",
      "game_topup_settings"
    ];
    const params = [schema, relationNames];
    const queryIds = [
      "catalog-relations-v1",
      "catalog-columns-v1",
      "catalog-sequences-v1",
      "catalog-constraints-v1",
      "catalog-indexes-v1"
    ];
    for (const queryId of queryIds) {
      const result = await client.query(getStartupProbeDefinition(queryId).query, params);
      assert.ok(Array.isArray(result.rows), queryId + " must return catalog rows");
      assert.ok(Array.isArray(result.fields) && result.fields.length > 0,
        queryId + " must return the documented catalog projection");
    }

    assert.equal(
      await verifyStartupDataInvariants(client, schema),
      true,
      "the fixed data-invariant query must verify the isolated target schema"
    );
  } finally {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    try {
      await client.query("RESET search_path");
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      if (roleCreated) {
        await client.query("REVOKE " + probeId + " FROM CURRENT_USER");
        await client.query("DROP ROLE " + probeId);
      }
    } finally {
      client.release();
      await pool.end();
    }
  }
});


test("registered postcondition catalog and data probes execute on PostgreSQL 16 against an isolated schema", {
  skip: !connectionString && "TEST_DATABASE_URL is required",
  timeout: 60000
}, async t => {
  const pool = new Pool({ connectionString, max: 1 });
  const suffix = crypto.randomBytes(6).toString("hex");
  const schema = "registered_catalog_" + suffix;
  const probeRole = "mmgs_registry_reader_" + suffix;
  const probeId = '"' + probeRole + '"';
  const client = await pool.connect();
  let roleCreated = false;
  let transactionOpen = false;
  try {
    const { executeRegisteredPostconditionsAsRole } =
      require("../src/db/migrations/probe-role-guard");
    const superuser = await client.query("SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = session_user");
    if (superuser.rows[0]?.rolsuper !== true) {
      t.skip("TEST_DATABASE_URL must connect as a disposable PostgreSQL 16 superuser");
      return;
    }
    await client.query("CREATE ROLE " + probeId + " NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");
    roleCreated = true;
    await client.query("GRANT " + probeId + " TO CURRENT_USER WITH INHERIT FALSE, SET TRUE");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET search_path TO "' + schema + '", pg_temp');
    await client.query('CREATE TABLE catalog_probe (id INTEGER NOT NULL)');
    await client.query('ALTER TABLE catalog_probe ADD CONSTRAINT catalog_probe_id_positive CHECK (id > 0)');
    await client.query('CREATE UNIQUE INDEX catalog_probe_id_unique ON catalog_probe USING btree (id)');
    await client.query('CREATE SEQUENCE catalog_probe_id_seq AS BIGINT START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1');
    await client.query('ALTER SEQUENCE catalog_probe_id_seq OWNED BY catalog_probe.id');

    await client.query('CREATE TABLE store_settings (key TEXT NOT NULL)');
    await client.query("INSERT INTO store_settings(key) VALUES ('usd_mmk_rate'), ('profit_margin_percent')");
    await client.query('CREATE TABLE supplier_providers (code TEXT NOT NULL)');
    await client.query("INSERT INTO supplier_providers(code) VALUES ('HEXZ'), ('PACKETUP'), ('IMOTOP')");
    await client.query('CREATE TABLE wallet_payment_settings (payment_method TEXT NOT NULL)');
    await client.query("INSERT INTO wallet_payment_settings(payment_method) VALUES ('KBZPay'), ('WavePay')");
    await client.query('CREATE TABLE packages (id INTEGER PRIMARY KEY, price_usd NUMERIC)');
    await client.query('CREATE TABLE games (id INTEGER PRIMARY KEY)');
    await client.query('CREATE TABLE game_topup_settings (game_id INTEGER PRIMARY KEY)');
    await client.query('INSERT INTO packages(id, price_usd) VALUES (1, 1.25)');
    await client.query('INSERT INTO games(id) VALUES (1)');
    await client.query('INSERT INTO game_topup_settings(game_id) VALUES (1)');
    await client.query("GRANT USAGE ON SCHEMA \"" + schema + "\" TO " + probeId);
    await client.query("GRANT SELECT ON ALL TABLES IN SCHEMA \"" + schema + "\" TO " + probeId);
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL statement_timeout = '15000ms'");
    await client.query("SET LOCAL lock_timeout = '5000ms'");

    const indexResult = await client.query(
      "SELECT pg_catalog.pg_get_indexdef(i.indexrelid, 0, true) AS definition " +
      "FROM pg_catalog.pg_index AS i " +
      "JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid " +
      "JOIN pg_catalog.pg_namespace AS ns ON ns.oid = idx.relnamespace " +
      "WHERE ns.nspname = $1 AND idx.relname = 'catalog_probe_id_unique'",
      [schema]
    );
    const probes = Object.freeze([
      Object.freeze({ id: "relation-exists", queryId: "relation-present-v1", params: Object.freeze([schema, "catalog_probe"]) }),
      Object.freeze({ id: "relation-shape", queryId: "relation-shape-v1", params: Object.freeze([schema, "catalog_probe", "r", "p"]) }),
      Object.freeze({ id: "column-definition", queryId: "column-definition-v1", params: Object.freeze([schema, "catalog_probe", "id", "integer", true, "", "", null, null, null, null, null]) }),
      Object.freeze({ id: "constraint-definition", queryId: "constraint-definition-v1", params: Object.freeze([schema, "catalog_probe", "catalog_probe_id_positive", "c", "CHECK (id > 0)", true, false, false, false]) }),
      Object.freeze({ id: "index-definition", queryId: "index-definition-v1", params: Object.freeze([schema, "catalog_probe", "catalog_probe_id_unique", indexResult.rows[0].definition, true, true, true, true, false, false, false]) }),
      Object.freeze({ id: "owned-sequence-definition", queryId: "owned-sequence-definition-v1", params: Object.freeze([schema, "catalog_probe", "id", "catalog_probe_id_seq", "bigint", "1", "1", "1", "9223372036854775807", "1", false, "a"]) }),
      Object.freeze({ id: "startup-data-invariants", queryId: "startup-data-invariants-v1", params: Object.freeze([schema]) })
    ]);
    assert.equal(await executeRegisteredPostconditionsAsRole(client, probes, { schema, probeRole }), true);
    await client.query("COMMIT");
    transactionOpen = false;
  } finally {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    try {
      await client.query("RESET search_path");
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      if (roleCreated) {
        await client.query("REVOKE " + probeId + " FROM CURRENT_USER");
        await client.query("DROP ROLE " + probeId);
      }
    } finally {
      client.release();
      await pool.end();
    }
  }
});

test("registered postcondition resolver rejects manifest SQL that would invoke SECURITY DEFINER before PostgreSQL execution", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const schema = "registered_postcondition_" + crypto.randomBytes(6).toString("hex");
  const client = await pool.connect();
  try {
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('CREATE TABLE "' + schema + '".guarded(value INTEGER NOT NULL)');
    await client.query('INSERT INTO "' + schema + '".guarded(value) VALUES (0)');
    await client.query(
      'CREATE FUNCTION "' + schema + '".dangerous() RETURNS BOOLEAN ' +
      'LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$ ' +
      'BEGIN UPDATE "' + schema + '".guarded SET value = value + 1; RETURN true; END $body$'
    );

    const { resolveRegisteredPostconditions } =
      require("../src/db/migrations/registered-postconditions");

    const maliciousProbe = Object.freeze({
      id: "guarded-table-present",
      queryId: "relation-present-v1",
      query: 'SELECT "' + schema + '".dangerous() AS ok',
      params: Object.freeze([schema, "guarded"])
    });
    assert.throws(
      () => resolveRegisteredPostconditions(Object.freeze([maliciousProbe])),
      /only id, queryId and params/
    );

    const stateAfterRejection = await client.query(
      'SELECT value FROM "' + schema + '".guarded'
    );
    assert.deepEqual(stateAfterRejection.rows, [{ value: 0 }],
      "rejected manifest SQL must not invoke the SECURITY DEFINER function");

    const allowedProbe = Object.freeze({
      id: "guarded-table-present",
      queryId: "relation-present-v1",
      params: Object.freeze([schema, "guarded"])
    });
    const resolvedAllowedProbe = resolveRegisteredPostconditions(Object.freeze([allowedProbe]));
    assert.equal(resolvedAllowedProbe.length, 1);
    assert.match(resolvedAllowedProbe[0].query, /^SELECT EXISTS/);

    const finalState = await client.query('SELECT value FROM "' + schema + '".guarded');
    assert.deepEqual(finalState.rows, [{ value: 0 }],
      "only the code-owned read-only registry query may execute");
  } finally {
    try {
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      client.release();
      await pool.end();
    }
  }
});
