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
    payloads: Object.freeze(["CREATE TABLE readiness_probe (id INTEGER)"]),
    postconditions: Object.freeze([
      Object.freeze({ id: "readiness-probe", query: "SELECT true AS ok", params: Object.freeze([]) })
    ])
  };
  const migration = Object.freeze({
    ...fields,
    checksum: computeMigrationChecksum(fields)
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
    await admin.query('CREATE ROLE "' + role + '" LOGIN PASSWORD \'' + password + '\'');
    roleCreated = true;
    await admin.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + role);
    await admin.query('GRANT SELECT ON "' + schema + '".mmgs_schema_migrations TO "' + role + '"');

    await admin.query('SET search_path TO "' + schema + '"');
    await admin.query('SET ROLE ' + role);

    await admin.query("SET default_transaction_read_only TO off");
    const writableResult = await verifyReadiness({ client: admin, manifest, schema });
    assert.deepEqual(writableResult, {
      ready: false,
      code: "READINESS_TRANSACTION_NOT_READ_ONLY"
    });

    await admin.query("SET default_transaction_read_only TO on");
    const result = await verifyReadiness({ client: admin, manifest, schema });
    assert.deepEqual(result, { ready: true, code: "READY", appliedCount: 1 });

    await admin.query("SET default_transaction_read_only TO off");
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
      if (schemaCreated) await admin.query('DROP SCHEMA ' + schema + ' CASCADE').catch(() => {});
      if (roleCreated) await admin.query('DROP ROLE ' + role).catch(() => {});
      admin.release();
    }
    await adminPool.end();
  }
});


test("catalog verifier checks real PostgreSQL metadata through a SELECT-only role", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const { CATALOG_QUERIES, verifySchemaCatalog } = require("../src/db/migrations/catalog-probes");
  const { createReadOnlyClient } = require("../src/db/migrations/readiness");
  const adminPool = new Pool({ connectionString, max: 1 });
  let admin;
  let schemaCreated = false;
  let roleCreated = false;
  const suffix = crypto.randomBytes(6).toString("hex");
  const schema = "catalog_ro_" + suffix;
  const role = "catalog_ro_role_" + suffix;
  const password = crypto.randomBytes(24).toString("hex");

  function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  }

  try {
    admin = await adminPool.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    schemaCreated = true;
    await admin.query(
      "CREATE TABLE " + schema + ".catalog_probe (" +
      "id BIGSERIAL PRIMARY KEY, label TEXT NOT NULL DEFAULT 'ok', " +
      "CONSTRAINT catalog_probe_label_check CHECK (label <> ''))"
    );
    await admin.query(
      "CREATE INDEX catalog_probe_label_idx ON " + schema + ".catalog_probe(label)"
    );
    await admin.query("CREATE ROLE " + role + " LOGIN PASSWORD $$" + password + "$$");
    roleCreated = true;
    await admin.query('GRANT USAGE ON SCHEMA "' + schema + '" TO "' + role + '"');
    await admin.query('GRANT SELECT ON ALL TABLES IN SCHEMA ' + schema + ' TO ' + role);

    const params = [schema, ["catalog_probe"]];
    // node-postgres clients serialize queries; keep catalog reads sequential.
    const relations = await admin.query(CATALOG_QUERIES.relations, params);
    const columns = await admin.query(CATALOG_QUERIES.columns, params);
    const sequences = await admin.query(CATALOG_QUERIES.sequences, params);
    const constraints = await admin.query(CATALOG_QUERIES.constraints, params);
    const indexes = await admin.query(CATALOG_QUERIES.indexes, params);
    const expected = deepFreeze({
      relations: relations.rows.map(relation => ({
        name: relation.name,
        kind: relation.kind,
        persistence: relation.persistence,
        sequences: sequences.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          column: row.column_name,
          dataType: row.data_type,
          startValue: row.start_value,
          incrementBy: row.increment_by,
          minValue: row.min_value,
          maxValue: row.max_value,
          cacheSize: row.cache_size,
          cycle: row.cycle,
          ownershipKind: row.ownership_kind
        })),
        columns: columns.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          dataType: row.data_type,
          notNull: row.not_null,
          identityKind: row.identity_kind,
          generatedKind: row.generated_kind,
          defaultExpression: row.default_expression,
          collation: row.collation_name === null ? null : {
            name: row.collation_name,
            schema: row.collation_schema,
            provider: row.collation_provider,
            deterministic: row.collation_deterministic
          }
        })),
        constraints: constraints.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          type: row.type,
          definition: row.definition,
          validated: row.validated,
          deferrable: row.deferrable,
          initiallyDeferred: row.initially_deferred,
          noInherit: row.no_inherit
        })),
        indexes: indexes.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          definition: row.definition,
          valid: row.valid,
          ready: row.ready,
          live: row.live,
          uniqueIndex: row.unique_index,
          primaryIndex: row.primary_index,
          exclusionIndex: row.exclusion_index,
          nullsNotDistinct: row.nulls_not_distinct
        }))
      }))
    });

    await admin.query('SET ROLE "' + role + '"');
    const readonlyClient = createReadOnlyClient(admin);
    assert.equal(await verifySchemaCatalog({ client: readonlyClient, schema, expected }), true);
    await admin.query("RESET ROLE");
    await admin.query('ALTER SEQUENCE "' + schema + '".catalog_probe_id_seq INCREMENT BY 2');
    await admin.query('SET ROLE "' + role + '"');
    assert.equal(await verifySchemaCatalog({ client: readonlyClient, schema, expected }), false);
    await admin.query("RESET ROLE");
    await admin.query('ALTER SEQUENCE "' + schema + '".catalog_probe_id_seq INCREMENT BY 1');
    await admin.query(
      'ALTER TABLE "' + schema + '".catalog_probe ALTER COLUMN label TYPE TEXT COLLATE "C"'
    );
    await admin.query('SET ROLE "' + role + '"');
    assert.equal(await verifySchemaCatalog({ client: readonlyClient, schema, expected }), false);
    await admin.query("RESET ROLE");
    await admin.query(
      'ALTER TABLE "' + schema + '".catalog_probe ALTER COLUMN label TYPE VARCHAR(20)'
    );
    await admin.query('SET ROLE "' + role + '"');
    assert.equal(await verifySchemaCatalog({ client: readonlyClient, schema, expected }), false);
  } finally {
    if (admin) {
      await admin.query("RESET ROLE").catch(() => {});
      if (schemaCreated) await admin.query('DROP SCHEMA "' + schema + '" CASCADE').catch(() => {});
      if (roleCreated) await admin.query('DROP ROLE "' + role + '"').catch(() => {});
      admin.release();
    }
    await adminPool.end();
  }
});


test("baseline relation probe requires all external id keys through SELECT-only access", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const { verifyBaselineRelations } = require("../src/db/migrations/baseline-probes");
  const { createReadOnlyClient } = require("../src/db/migrations/readiness");
  const adminPool = new Pool({ connectionString, max: 1 });
  let admin;
  let schemaCreated = false;
  let roleCreated = false;
  const suffix = crypto.randomBytes(6).toString("hex");
  const schema = "baseline_ro_" + suffix;
  const role = "baseline_ro_role_" + suffix;
  const password = crypto.randomBytes(24).toString("hex");

  try {
    admin = await adminPool.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    schemaCreated = true;
    for (const name of ["customers", "games", "orders", "packages"]) {
      await admin.query('CREATE TABLE "' + schema + '"."' + name + '" (id INTEGER PRIMARY KEY)');
    }
    await admin.query('CREATE ROLE "' + role + '" LOGIN PASSWORD $$' + password + '$$');
    roleCreated = true;
    await admin.query('GRANT USAGE ON SCHEMA "' + schema + '" TO "' + role + '"');
    await admin.query('GRANT SELECT ON ALL TABLES IN SCHEMA "' + schema + '" TO "' + role + '"');
    await admin.query('SET search_path TO "' + schema + '"');
    await admin.query('SET ROLE "' + role + '"');
    const readonlyClient = createReadOnlyClient(admin);
    assert.equal(await verifyBaselineRelations({ client: readonlyClient, schema }), true);

    await admin.query("RESET ROLE");
    await admin.query('ALTER TABLE "' + schema + '".customers DROP CONSTRAINT customers_pkey');
    await admin.query('CREATE UNIQUE INDEX customers_id_partial_idx ON "' + schema + '".customers(id) WHERE id IS NOT NULL');
    await admin.query('SET ROLE "' + role + '"');
    assert.equal(await verifyBaselineRelations({ client: readonlyClient, schema }), false);
    await admin.query("RESET ROLE");
    await admin.query('DROP INDEX "' + schema + '".customers_id_partial_idx');
    await admin.query('ALTER TABLE "' + schema + '".customers ADD PRIMARY KEY (id)');
    await admin.query('DROP TABLE "' + schema + '".orders');
    await admin.query('SET ROLE "' + role + '"');
    assert.equal(await verifyBaselineRelations({ client: readonlyClient, schema }), false);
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
