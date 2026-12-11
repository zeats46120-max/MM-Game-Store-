"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const connectionString = process.env.TEST_DATABASE_URL;

function quoteIdentifier(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

test("PostgreSQL 16 proves PUBLIC TEMP and SECURITY DEFINER execution can exceed table SELECT grants", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async t => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const suffix = crypto.randomBytes(6).toString("hex");
  const executor = "mmgs_probe_executor_" + suffix;
  const probeRole = "mmgs_probe_reader_" + suffix;
  const schema = "mmgs_probe_boundary_" + suffix;
  const executorId = quoteIdentifier(executor);
  const probeId = quoteIdentifier(probeRole);
  const schemaId = quoteIdentifier(schema);
  const sessionRole = (await client.query("SELECT session_user AS name")).rows[0].name;
  const sessionRoleId = quoteIdentifier(sessionRole);
  let executorCreated = false;
  let probeCreated = false;
  let schemaCreated = false;
  let sessionAuthorizationChanged = false;
  let transactionOpen = false;

  try {
    const superuser = await client.query(
      "SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = session_user"
    );
    if (superuser.rows[0]?.rolsuper !== true) {
      t.skip("TEST_DATABASE_URL must connect as a disposable PostgreSQL 16 superuser");
      return;
    }

    await client.query(
      "CREATE ROLE " + executorId +
      " NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
    );
    executorCreated = true;
    await client.query(
      "CREATE ROLE " + probeId +
      " NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
    );
    probeCreated = true;
    await client.query(
      "GRANT " + executorId + " TO " + sessionRoleId +
      " WITH INHERIT FALSE, SET TRUE"
    );
    await client.query(
      "GRANT " + probeId + " TO " + executorId +
      " WITH INHERIT FALSE, SET TRUE"
    );

    await client.query("CREATE SCHEMA " + schemaId);
    schemaCreated = true;
    await client.query(
      "CREATE TABLE " + schemaId + ".protected_rows " +
      "(id INTEGER PRIMARY KEY, touched BOOLEAN NOT NULL DEFAULT FALSE)"
    );
    await client.query(
      "INSERT INTO " + schemaId + ".protected_rows(id) VALUES (1)"
    );
    await client.query(
      "CREATE FUNCTION " + schemaId + ".security_definer_touch() " +
      "RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER " +
      "SET search_path = pg_catalog AS $body$ " +
      "BEGIN UPDATE " + schemaId + ".protected_rows SET touched = TRUE WHERE id = 1; " +
      "RETURN TRUE; END $body$"
    );
    await client.query("GRANT USAGE ON SCHEMA " + schemaId + " TO " + probeId);
    await client.query(
      "GRANT SELECT ON " + schemaId + ".protected_rows TO " + probeId
    );

    const roleState = await client.query(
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

    const membership = await client.query(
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
    const publicCapabilities = await client.query(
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

    await client.query(
      "REVOKE TEMP ON DATABASE " +
      quoteIdentifier((await client.query("SELECT current_database() AS name")).rows[0].name) +
      " FROM " + probeId
    );
    const inheritedTemp = await client.query(
      "SELECT has_database_privilege($1, current_database(), 'TEMP') AS temp_via_public",
      [probeRole]
    );
    assert.equal(inheritedTemp.rows[0].temp_via_public, true,
      "revoking TEMP directly from the role must not hide the inherited PUBLIC grant");

    await client.query("SET SESSION AUTHORIZATION " + executorId);
    sessionAuthorizationChanged = true;
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL ROLE " + probeId);

    const identity = await client.query(
      "SELECT current_user AS effective_role, session_user AS login_role, " +
      "pg_backend_pid() AS backend_pid, txid_current() AS transaction_id"
    );
    assert.equal(identity.rows[0].effective_role, probeRole);
    assert.equal(identity.rows[0].login_role, executor);
    assert.ok(Number.isInteger(identity.rows[0].backend_pid));

    await client.query("SAVEPOINT direct_write_denied");
    await assert.rejects(
      client.query("UPDATE " + schemaId + ".protected_rows SET touched = TRUE WHERE id = 1"),
      /permission denied/i
    );
    await client.query("ROLLBACK TO SAVEPOINT direct_write_denied");

    const invoked = await client.query(
      "SELECT " + schemaId + ".security_definer_touch() AS ok"
    );
    assert.equal(invoked.rows[0].ok, true);

    await client.query("RESET ROLE");
    const restored = await client.query(
      "SELECT current_user AS effective_role, session_user AS login_role"
    );
    assert.deepEqual(restored.rows[0], {
      effective_role: executor,
      login_role: executor
    });
    await client.query("COMMIT");
    transactionOpen = false;

    await client.query("RESET SESSION AUTHORIZATION");
    sessionAuthorizationChanged = false;

    const changed = await client.query(
      "SELECT touched FROM " + schemaId + ".protected_rows WHERE id = 1"
    );
    assert.equal(changed.rows[0].touched, true,
      "a PUBLIC-executable SECURITY DEFINER function changed a table despite the probe role having only SELECT");
  } finally {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    if (sessionAuthorizationChanged) {
      try { await client.query("RESET SESSION AUTHORIZATION"); } catch {}
    }
    if (schemaCreated) {
      try { await client.query("DROP SCHEMA IF EXISTS " + schemaId + " CASCADE"); } catch {}
    }
    if (probeCreated && executorCreated) {
      try { await client.query("REVOKE " + probeId + " FROM " + executorId); } catch {}
    }
    if (executorCreated) {
      try { await client.query("REVOKE " + executorId + " FROM " + sessionRoleId); } catch {}
    }
    if (probeCreated) {
      try { await client.query("DROP ROLE IF EXISTS " + probeId); } catch {}
    }
    if (executorCreated) {
      try { await client.query("DROP ROLE IF EXISTS " + executorId); } catch {}
    }
    client.release();
    await pool.end();
  }
});
