"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { computeMigrationChecksum } = require("../src/db/migrations/manifest-utils");
const { runMigrations } = require("../src/db/migrations/runner");

const connectionString = process.env.TEST_DATABASE_URL;

function quoteIdentifier(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

test("PostgreSQL 16 proves PUBLIC TEMP and SECURITY DEFINER execution can exceed table SELECT grants", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async t => {
  const adminPool = new Pool({ connectionString, max: 1 });
  const admin = await adminPool.connect();
  const suffix = crypto.randomBytes(6).toString("hex");
  const executor = "mmgs_probe_executor_" + suffix;
  const probeRole = "mmgs_probe_reader_" + suffix;
  const schema = "mmgs_probe_boundary_" + suffix;
  const executorPassword = crypto.randomBytes(24).toString("base64url");
  const executorId = quoteIdentifier(executor);
  const probeId = quoteIdentifier(probeRole);
  const schemaId = quoteIdentifier(schema);
  let executorCreated = false;
  let probeCreated = false;
  let schemaCreated = false;
  let runnerPool;
  let runner;
  let transactionOpen = false;

  try {
    const superuser = await admin.query(
      "SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = session_user"
    );
    if (superuser.rows[0]?.rolsuper !== true) {
      t.skip("TEST_DATABASE_URL must connect as a disposable PostgreSQL 16 superuser");
      return;
    }

    await admin.query(
      "CREATE ROLE " + executorId + " LOGIN PASSWORD '" + executorPassword + "' " +
      "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
    );
    executorCreated = true;
    await admin.query(
      "CREATE ROLE " + probeId +
      " NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
    );
    probeCreated = true;
    await admin.query(
      "GRANT " + probeId + " TO " + executorId +
      " WITH INHERIT FALSE, SET TRUE"
    );

    await admin.query("CREATE SCHEMA " + schemaId);
    schemaCreated = true;
    await admin.query(
      "CREATE TABLE " + schemaId + ".protected_rows " +
      "(id INTEGER PRIMARY KEY, touched BOOLEAN NOT NULL DEFAULT FALSE)"
    );
    await admin.query(
      "INSERT INTO " + schemaId + ".protected_rows(id) VALUES (1)"
    );
    await admin.query(
      "CREATE FUNCTION " + schemaId + ".security_definer_touch() " +
      "RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER " +
      "SET search_path = pg_catalog AS $body$ " +
      "BEGIN UPDATE " + schemaId + ".protected_rows SET touched = TRUE WHERE id = 1; " +
      "RETURN TRUE; END $body$"
    );
    await admin.query("GRANT USAGE ON SCHEMA " + schemaId + " TO " + probeId);
    await admin.query(
      "GRANT SELECT ON " + schemaId + ".protected_rows TO " + probeId
    );

    const roleState = await admin.query(
      "SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, " +
      "rolbypassrls, rolinherit FROM pg_catalog.pg_roles WHERE rolname = $1",
      [probeRole]
    );
    assert.deepEqual(roleState.rows, [{
      rolcanlogin: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      rolinherit: false
    }]);

    const membership = await admin.query(
      "SELECT set_option, inherit_option, admin_option " +
      "FROM pg_catalog.pg_auth_members " +
      "WHERE roleid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1) " +
      "AND member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $2)",
      [probeRole, executor]
    );
    assert.deepEqual(membership.rows, [{
      set_option: true,
      inherit_option: false,
      admin_option: false
    }]);

    const functionName = schema + ".security_definer_touch()";
    const publicCapabilities = await admin.query(
      "SELECT " +
      "has_database_privilege($1, current_database(), 'TEMP') AS temp_via_public, " +
      "has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS function_execute_via_public, " +
      "has_function_privilege($1, 'pg_catalog.pg_sleep(double precision)', 'EXECUTE') AS pg_catalog_execute",
      [probeRole, functionName]
    );
    assert.deepEqual(publicCapabilities.rows, [{
      temp_via_public: true,
      function_execute_via_public: true,
      pg_catalog_execute: true
    }]);

    await admin.query(
      "REVOKE TEMP ON DATABASE " +
      quoteIdentifier((await admin.query("SELECT current_database() AS name")).rows[0].name) +
      " FROM " + probeId
    );
    const inheritedTemp = await admin.query(
      "SELECT has_database_privilege($1, current_database(), 'TEMP') AS temp_via_public",
      [probeRole]
    );
    assert.equal(inheritedTemp.rows[0].temp_via_public, true,
      "revoking TEMP directly from the role must not hide the inherited PUBLIC grant");

    const executorConnection = new URL(connectionString);
    executorConnection.username = executor;
    executorConnection.password = executorPassword;
    runnerPool = new Pool({
      connectionString: executorConnection.toString(),
      max: 1
    });
    runner = await runnerPool.connect();
    await runner.query("BEGIN");
    transactionOpen = true;
    await runner.query("SET LOCAL ROLE " + probeId);

    const identity = await runner.query(
      "SELECT current_user AS effective_role, session_user AS login_role, " +
      "pg_backend_pid() AS backend_pid, txid_current() AS transaction_id"
    );
    assert.equal(identity.rows[0].effective_role, probeRole);
    assert.equal(identity.rows[0].login_role, executor);
    assert.ok(Number.isInteger(identity.rows[0].backend_pid));

    await runner.query("SAVEPOINT direct_write_denied");
    await assert.rejects(
      runner.query("UPDATE " + schemaId + ".protected_rows SET touched = TRUE WHERE id = 1"),
      /permission denied/i
    );
    await runner.query("ROLLBACK TO SAVEPOINT direct_write_denied");

    const invoked = await runner.query(
      "SELECT " + schemaId + ".security_definer_touch() AS ok"
    );
    assert.equal(invoked.rows[0].ok, true);

    await runner.query("RESET ROLE");
    const restored = await runner.query(
      "SELECT current_user AS effective_role, session_user AS login_role"
    );
    assert.deepEqual(restored.rows[0], {
      effective_role: executor,
      login_role: executor
    });
    await runner.query("COMMIT");
    transactionOpen = false;
    runner.release();
    runner = null;
    await runnerPool.end();
    runnerPool = null;

    const changed = await admin.query(
      "SELECT touched FROM " + schemaId + ".protected_rows WHERE id = 1"
    );
    assert.equal(changed.rows[0].touched, true,
      "a PUBLIC-executable SECURITY DEFINER function changed a table despite the probe role having only SELECT");

    // Prove the current candidate runner has not yet installed this role switch:
    // its SELECT postcondition runs as the same executor role that performed DDL.
    await admin.query(
      "UPDATE " + schemaId + ".protected_rows SET touched = FALSE WHERE id = 1"
    );
    await admin.query("GRANT USAGE, CREATE ON SCHEMA " + schemaId + " TO " + executorId);
    runnerPool = new Pool({
      connectionString: (() => {
        const url = new URL(connectionString);
        url.username = executor;
        url.password = executorPassword;
        return url.toString();
      })(),
      max: 1
    });

    const fields = {
      version: 1,
      name: "security-definer-probe-escape",
      transactional: true,
      payloads: Object.freeze([
        "CREATE TABLE runner_probe_created(id INTEGER PRIMARY KEY)"
      ]),
      postconditions: Object.freeze([
        Object.freeze({
          id: "invoke-security-definer",
          query: "SELECT " + schemaId + ".security_definer_touch() AS ok",
          params: Object.freeze([])
        })
      ])
    };
    const migration = Object.freeze({
      ...fields,
      checksum: computeMigrationChecksum(fields)
    });
    const applied = await runMigrations({
      pool: runnerPool,
      manifest: Object.freeze([migration]),
      mode: "apply",
      lockKey: Object.freeze([2147483000, 2147483001]),
      schema
    });
    assert.equal(applied.appliedNow.length, 1);

    const runnerEscape = await admin.query(
      "SELECT touched, " +
      "(SELECT COUNT(*)::int FROM " + schemaId + ".mmgs_schema_migrations) AS ledger_count, " +
      "to_regclass($1) IS NOT NULL AS migration_table_present " +
      "FROM " + schemaId + ".protected_rows WHERE id = 1",
      [schema + ".runner_probe_created"]
    );
    assert.deepEqual(runnerEscape.rows[0], {
      touched: true,
      ledger_count: 1,
      migration_table_present: true
    });
    await runnerPool.end();
    runnerPool = null;
  } finally {
    if (runner && transactionOpen) {
      try { await runner.query("ROLLBACK"); } catch {}
    }
    if (runner) {
      try { runner.release(); } catch {}
    }
    if (runnerPool) {
      try { await runnerPool.end(); } catch {}
    }
    if (schemaCreated) {
      try { await admin.query("DROP SCHEMA IF EXISTS " + schemaId + " CASCADE"); } catch {}
    }
    if (probeCreated && executorCreated) {
      try { await admin.query("REVOKE " + probeId + " FROM " + executorId); } catch {}
    }
    if (probeCreated) {
      try { await admin.query("DROP ROLE IF EXISTS " + probeId); } catch {}
    }
    if (executorCreated) {
      try { await admin.query("DROP ROLE IF EXISTS " + executorId); } catch {}
    }
    admin.release();
    await adminPool.end();
  }
});
