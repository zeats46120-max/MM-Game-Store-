"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { computeMigrationChecksum } = require("../src/db/migrations/manifest-utils");
const { verifyReadiness } = require("../src/db/migrations/readiness");

const connectionString = process.env.TEST_DATABASE_URL;

test("readiness verifier succeeds with SELECT-only role and cannot mutate schema or ledger", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const adminPool = new Pool({ connectionString, max: 1 });
  let admin;
  let schemaCreated = false;
  let roleCreated = false;
  const suffix = crypto.randomBytes(6).toString("hex");
  const schema = "readiness_ro_" + suffix;
  const role = "readiness_ro_role_" + suffix;
  const password = crypto.randomBytes(24).toString("hex");

  const fields = {
    version: 1,
    name: "readiness-probe",
    transactional: true,
    payloads: Object.freeze(["CREATE TABLE readiness_probe (id INTEGER)"])
  };
  const migration = Object.freeze({
    ...fields,
    checksum: computeMigrationChecksum(fields),
    up: async () => {},
    verify: async client => {
      const result = await client.query("SELECT 1 AS ready");
      return result.rows[0].ready === 1;
    }
  });
  const manifest = Object.freeze([migration]);

  try {
    admin = await adminPool.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    schemaCreated = true;
    await admin.query('CREATE TABLE "' + schema + '".mmgs_schema_migrations (' +
      'version BIGINT PRIMARY KEY, name TEXT NOT NULL UNIQUE, checksum CHAR(64) NOT NULL, ' +
      'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), execution_ms BIGINT NOT NULL CHECK (execution_ms >= 0))');
    await admin.query(
      'INSERT INTO "' + schema + '".mmgs_schema_migrations(version,name,checksum,execution_ms) VALUES($1,$2,$3,0)',
      [migration.version, migration.name, migration.checksum]
    );
    await admin.query('CREATE ROLE "' + role + '" LOGIN PASSWORD \' ' + password + ' \'' .replace(/ /g, ""));
    roleCreated = true;
    await admin.query('GRANT USAGE ON SCHEMA "' + schema + '" TO "' + role + '"');
    await admin.query('GRANT SELECT ON "' + schema + '".mmgs_schema_migrations TO "' + role + '"');

    await admin.query('SET search_path TO "' + schema + '"');
    await admin.query('SET ROLE "' + role + '"');

    const result = await verifyReadiness({ client: admin, manifest });
    assert.deepEqual(result, { ready: true, code: "READY", appliedCount: 1 });

    await assert.rejects(
      admin.query("CREATE TABLE should_not_exist(id INTEGER)"),
      /permission denied/
    );
    await assert.rejects(
      admin.query("INSERT INTO mmgs_schema_migrations(version,name,checksum,execution_ms) VALUES(2,'blocked','" +
        "b".repeat(64) + "',0)"),
      /permission denied/
    );

    const after = await admin.query(
      "SELECT version::text,name,checksum,execution_ms::text FROM mmgs_schema_migrations ORDER BY version"
    );
    assert.equal(after.rows.length, 1);
    assert.equal(after.rows[0].version, "1");
  } finally {
    if (admin) {
      await admin.query("RESET ROLE").catch(() => {});
      await admin.query("RESET search_path").catch(() => {});
      if (schemaCreated) await admin.query('DROP SCHEMA "' + schema + '" CASCADE').catch(() => {});
      if (roleCreated) await admin.query('DROP ROLE "' + role + '"').catch(() => {});
      admin.release();
    }
    await adminPool.end();
  }
});
