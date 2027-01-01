"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  computeRegisteredMigrationChecksum
} = require("../src/db/migrations/manifest-utils");
const {
  runRegisteredMigrations
} = require("../src/db/migrations/runner");
const { verifyRegisteredReadiness } = require("../src/db/migrations/readiness");
const {
  POSTCONDITION_QUERY_REGISTRY
} = require("../src/db/migrations/registered-postconditions");

const LOCK_KEY_FOR_TESTS_ONLY = Object.freeze([2147483000, 2147483001]);

function makeMigration(options = {}) {
  const descriptor = {
    version: 1,
    name: "registered-runner-probe",
    transactional: true,
    payloads: Object.freeze(["SELECT 1"]),
    postconditions: Object.freeze([
      Object.freeze({
        id: "required-packages-relation",
        queryId: "relation-present-v1",
        params: Object.freeze(["public", "packages"])
      })
    ])
  };
  return Object.freeze({
    ...descriptor,
    checksum: computeRegisteredMigrationChecksum(descriptor)
  });
}

class RegisteredRunnerClient {
  constructor(options = {}) {
    this.options = options;
    this.events = [];
    this.ledger = [];
    this.ledgerExists = true;
    this.snapshot = null;
    this.locked = false;
    this.releaseError = undefined;
    this.transactionReadOnly = options.transactionReadOnly !== false;
    this.probeRoleActive = false;
  }

  async query(sql, params = []) {
    const normalized = String(sql).trim();
    this.events.push({ sql: normalized, params });
    if (normalized.startsWith("SELECT pg_advisory_lock")) {
      this.locked = true;
      return { rows: [{ pg_advisory_lock: null }] };
    }
    if (normalized.startsWith("SELECT pg_advisory_unlock")) {
      this.locked = false;
      return { rows: [{ unlocked: true }] };
    }
    if (normalized.startsWith('CREATE TABLE IF NOT EXISTS "public"."mmgs_schema_migrations"')) {
      this.ledgerExists = true;
      return { rows: [] };
    }
    if (normalized.includes("FROM pg_catalog.pg_roles AS r")) {
      return { rows: [{
        backend_pid: 42,
        current_schema: "public",
        session_user: "mmgs_executor",
        current_user: "mmgs_executor",
        rolname: params[1],
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        rolinherit: false,
        config_clean: true,
        executor_can_set: true,
        schema_usage: true,
        schema_create: false,
        database_create: false,
        has_role_memberships: false,
        owns_schema: false,
        owns_relations: false,
        owns_functions: false,
        owns_types: false,
        executable_security_definer: this.options.securityDefiner === true,
        rls_enabled: false,
        temp_name_collision: false
      }] };
    }
    if (normalized.startsWith("WITH RECURSIVE target_relations AS")) {
      return { rows: params[2].map(relname => ({
        relation_schema: params[0],
        relname,
        relkind: "r",
        relpersistence: "p",
        is_owner: false,
        rls_enabled: false,
        rls_forced: false,
        can_select: true,
        can_insert: false,
        can_update: this.options.mutatingPrivilege === true,
        can_delete: false,
        can_truncate: false,
        can_reference: false,
        can_trigger: false
      })).concat(this.options.partitionRows || []) };
    }
    if (normalized.startsWith("SET LOCAL ROLE ")) {
      this.probeRoleActive = true;
      return { rows: [] };
    }
    if (normalized === "RESET ROLE") {
      this.probeRoleActive = false;
      return { rows: [] };
    }
    if (normalized.startsWith("SELECT pg_catalog.pg_backend_pid() AS backend_pid")) {
      return { rows: [{
        backend_pid: 42,
        current_schema: "public",
        session_user: "mmgs_executor",
        current_user: this.probeRoleActive ? "mmgs_probe" : "mmgs_executor"
      }] };
    }
    if (normalized.startsWith("SELECT pg_catalog.current_schema()::text AS schema")) {
      return { rows: [{ schema: "public", backend_pid: 42 }] };
    }
    if (normalized.startsWith("SELECT current_setting('transaction_read_only')")) {
      return { rows: [{ read_only: this.transactionReadOnly }] };
    }
    if (normalized === "SELECT 1") return { rows: [{ "?column?": 1 }] };
    if (normalized.startsWith("SELECT to_regclass")) {
      return { rows: [{ present: this.ledgerExists }] };
    }
    if (normalized.startsWith("SELECT version::text AS version")) {
      return {
        rows: this.ledger.map(row => ({
          version: String(row.version),
          name: row.name,
          checksum: row.checksum,
          execution_ms: String(row.execution_ms)
        }))
      };
    }
    if (normalized === "BEGIN") {
      this.snapshot = structuredClone(this.ledger);
      return { rows: [] };
    }
    if (normalized === "COMMIT") {
      this.snapshot = null;
      return { rows: [] };
    }
    if (normalized === "ROLLBACK") {
      if (this.snapshot) this.ledger = this.snapshot;
      this.snapshot = null;
      return { rows: [] };
    }
    if (normalized.startsWith("SELECT EXISTS (")) {
      return {
        fields: [{ name: "ok", dataTypeID: 16 }],
        rows: [{ ok: this.options.probeResult !== false }]
      };
    }
    if (normalized.startsWith('INSERT INTO "public"."mmgs_schema_migrations"')) {
      this.ledger.push({
        version: params[0],
        name: params[1],
        checksum: params[2],
        execution_ms: params[3]
      });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  release(error) {
    this.releaseError = error;
    this.events.push({ sql: "RELEASE", error: error || null });
  }
}

function makePool(client) {
  let connects = 0;
  return {
    async connect() {
      connects += 1;
      return client;
    },
    get connects() { return connects; }
  };
}

test("registered runner validates v4 manifest before connect and executes only fixed registry SQL", async () => {
  const client = new RegisteredRunnerClient();
  const pool = makePool(client);
  const manifest = Object.freeze([makeMigration()]);
  const result = await runRegisteredMigrations({
    pool,
    manifest,
    mode: "apply",
    schema: "public",
    probeRole: "mmgs_probe",
    lockKey: LOCK_KEY_FOR_TESTS_ONLY
  });

  assert.equal(result.complete, true);
  assert.equal(result.applied, 1);
  assert.equal(client.ledger.length, 1);
  const probeEvents = client.events.filter(event => event.sql.startsWith("SELECT EXISTS ("));
  assert.equal(probeEvents.length, 1);
  assert.equal(probeEvents[0].sql, POSTCONDITION_QUERY_REGISTRY["relation-present-v1"].query);
  assert.deepEqual(probeEvents[0].params, ["public", "packages"]);
  assert.equal(client.events.some(event => event.sql.includes("queryId")), false);
  assert.equal(client.locked, false);
  assert.equal(client.releaseError, undefined);
  assert.equal(client.probeRoleActive, false);
  const roleSwitchIndex = client.events.findIndex(event => event.sql === 'SET LOCAL ROLE "mmgs_probe"');
  const switchedSearchPathIndex = client.events.findIndex((event, index) =>
    index > roleSwitchIndex && event.sql.startsWith("SET LOCAL search_path TO")
  );
  const resetIndex = client.events.findIndex(event => event.sql === "RESET ROLE");
  const resetSearchPathIndex = client.events.findIndex((event, index) =>
    index > resetIndex && event.sql.startsWith("SET LOCAL search_path TO")
  );
  const ledgerInsertIndex = client.events.findIndex(event =>
    event.sql.startsWith('INSERT INTO "public"."mmgs_schema_migrations"')
  );
  assert.ok(roleSwitchIndex >= 0 && switchedSearchPathIndex > roleSwitchIndex &&
    switchedSearchPathIndex < resetIndex && resetIndex >= 0 &&
    resetSearchPathIndex > resetIndex && resetSearchPathIndex < ledgerInsertIndex,
    "probe role must be reset before ledger insertion");
});

test("registered readiness uses the v4 manifest and the same checked-out read-only client", async () => {
  const migration = makeMigration();
  const client = new RegisteredRunnerClient();
  client.ledger.push({
    version: migration.version,
    name: migration.name,
    checksum: migration.checksum,
    execution_ms: 1
  });
  const result = await verifyRegisteredReadiness({
    client,
    manifest: Object.freeze([migration]),
    schema: "public",
    probeRole: "mmgs_probe"
  });
  assert.deepEqual(result, {
    ready: true,
    code: "READY",
    appliedCount: 1
  });
  const statements = client.events.map(event => event.sql);
  assert.ok(statements.indexOf("SELECT current_setting('transaction_read_only')::boolean AS read_only") <
    statements.indexOf("SELECT to_regclass($1) IS NOT NULL AS present"));
  assert.ok(statements.some(sql => sql.startsWith("SELECT EXISTS (")));
  assert.ok(statements.indexOf('SET LOCAL search_path TO "public", pg_temp') <
    statements.indexOf('SET LOCAL ROLE "mmgs_probe"'));
  assert.equal(client.events.some(event => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(event.sql)), false);
});

test("registered readiness fails closed when the session is not read-only or a fixed probe fails", async () => {
  const migration = makeMigration();
  const writableClient = new RegisteredRunnerClient({ transactionReadOnly: false });
  writableClient.ledger.push({
    version: migration.version,
    name: migration.name,
    checksum: migration.checksum,
    execution_ms: 1
  });
  const writable = await verifyRegisteredReadiness({
    client: writableClient,
    manifest: Object.freeze([migration]),
    schema: "public",
    probeRole: "mmgs_probe"
  });
  assert.equal(writable.code, "READINESS_TRANSACTION_NOT_READ_ONLY");
  assert.equal(writableClient.events.some(event => event.sql.startsWith("SELECT to_regclass")), false);

  const failedProbeClient = new RegisteredRunnerClient({ probeResult: false });
  failedProbeClient.ledger.push({
    version: migration.version,
    name: migration.name,
    checksum: migration.checksum,
    execution_ms: 1
  });
  const failedProbe = await verifyRegisteredReadiness({
    client: failedProbeClient,
    manifest: Object.freeze([migration]),
    schema: "public",
    probeRole: "mmgs_probe"
  });
  assert.equal(failedProbe.code, "SCHEMA_PROBE_FAILED");

  const unsafeRoleClient = new RegisteredRunnerClient({ securityDefiner: true });
  unsafeRoleClient.ledger.push({
    version: migration.version,
    name: migration.name,
    checksum: migration.checksum,
    execution_ms: 1
  });
  const unsafeRole = await verifyRegisteredReadiness({
    client: unsafeRoleClient,
    manifest: Object.freeze([migration]),
    schema: "public",
    probeRole: "mmgs_probe"
  });
  assert.equal(unsafeRole.code, "POSTCONDITION_PROBE_ROLE_PRIVILEGE_BOUNDARY_FAILED");
  assert.equal(unsafeRoleClient.events.some(event => event.sql.startsWith("SET LOCAL ROLE")), false);

  const missingRoleClient = new RegisteredRunnerClient();
  const missingRole = await verifyRegisteredReadiness({
    client: missingRoleClient,
    manifest: Object.freeze([migration]),
    schema: "public"
  });
  assert.equal(missingRole.ready, false);
  assert.equal(missingRoleClient.events.length, 0,
    "missing probe-role configuration must be rejected before the first database query");
});

test("registered runner rolls back before probing when the probe role can reach a SECURITY DEFINER function", async () => {
  const client = new RegisteredRunnerClient({ securityDefiner: true });
  await assert.rejects(
    runRegisteredMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration()]),
      mode: "apply",
      schema: "public",
      probeRole: "mmgs_probe",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /POSTCONDITION_PROBE_ROLE_PRIVILEGE_BOUNDARY_FAILED/
  );
  assert.equal(client.ledger.length, 0);
  assert.equal(client.probeRoleActive, false);
  assert.equal(client.events.some(event => event.sql.startsWith("SET LOCAL ROLE")), false);
  assert.equal(client.events.some(event => event.sql === "ROLLBACK"), true);
});

test("registered runner rejects unsafe inherited partition relations before switching roles", async () => {
  const client = new RegisteredRunnerClient({
    partitionRows: [{
      relation_schema: "public",
      relname: "packages_foreign_partition",
      relkind: "f",
      relpersistence: "p",
      is_owner: false,
      rls_enabled: false,
      rls_forced: false,
      can_select: true,
      can_insert: false,
      can_update: false,
      can_delete: false,
      can_truncate: false,
      can_reference: false,
      can_trigger: false
    }]
  });
  await assert.rejects(
    runRegisteredMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration()]),
      mode: "apply",
      schema: "public",
      probeRole: "mmgs_probe",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /POSTCONDITION_PROBE_RELATION_PRIVILEGE_BOUNDARY_FAILED/
  );
  assert.equal(client.ledger.length, 0);
  assert.equal(client.events.some(event => event.sql.startsWith("SET LOCAL ROLE")), false);
});

test("registered runner rolls back when probe role has a mutating table privilege", async () => {
  const client = new RegisteredRunnerClient({ mutatingPrivilege: true });
  await assert.rejects(
    runRegisteredMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration()]),
      mode: "apply",
      schema: "public",
      probeRole: "mmgs_probe",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /POSTCONDITION_PROBE_RELATION_PRIVILEGE_BOUNDARY_FAILED/
  );
  assert.equal(client.ledger.length, 0);
  assert.equal(client.probeRoleActive, false);
  assert.equal(client.events.some(event => event.sql.startsWith("SET LOCAL ROLE")), false);
});

test("registered runner rejects unsafe probe-role identifiers before opening a connection", async () => {
  const client = new RegisteredRunnerClient();
  const pool = makePool(client);
  assert.throws(
    () => runRegisteredMigrations({
      pool,
      manifest: Object.freeze([makeMigration()]),
      mode: "apply",
      schema: "public",
      probeRole: 'reader"; DROP ROLE postgres; --',
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /safe explicit target schema and non-system probe role/
  );
  assert.equal(pool.connects, 0);
  assert.equal(client.events.length, 0);
});

test("registered runner rejects probes bound to a different schema before switching roles", async () => {
  const client = new RegisteredRunnerClient();
  const migration = makeMigration();
  const descriptor = {
    version: migration.version,
    name: migration.name,
    transactional: migration.transactional,
    payloads: migration.payloads,
    postconditions: Object.freeze([
      Object.freeze({
        id: "required-condition",
        queryId: "relation-present-v1",
        params: Object.freeze(["other_schema", "packages"])
      })
    ])
  };
  const wrongSchema = Object.freeze([Object.freeze({
    ...descriptor,
    checksum: computeRegisteredMigrationChecksum(descriptor)
  })]);
  await assert.rejects(
    runRegisteredMigrations({
      pool: makePool(client),
      manifest: wrongSchema,
      mode: "apply",
      schema: "public",
      probeRole: "mmgs_probe",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /REGISTERED_PROBE_SCHEMA_MISMATCH/
  );
  assert.equal(client.events.some(event => event.sql.startsWith("SET LOCAL ROLE")), false);
});

test("registered runner rejects legacy SQL-string manifests before opening a connection", async () => {
  const client = new RegisteredRunnerClient();
  const pool = makePool(client);
  const legacy = Object.freeze([Object.freeze({
    version: 1,
    name: "legacy-sql",
    transactional: true,
    payloads: Object.freeze(["SELECT 1"]),
    postconditions: Object.freeze([
      Object.freeze({
        id: "legacy-probe",
        query: "SELECT true AS ok",
        params: Object.freeze([])
      })
    ]),
    checksum: "0".repeat(64)
  })]);
  await assert.rejects(
    runRegisteredMigrations({ pool, manifest: legacy, mode: "report", schema: "public" }),
    /unsupported field|only id, queryId and params/
  );
  assert.equal(pool.connects, 0);
  assert.equal(client.events.length, 0);
});

test("registered runner rolls back and withholds the ledger row when a fixed probe is false", async () => {
  const client = new RegisteredRunnerClient({ probeResult: false });
  await assert.rejects(
    runRegisteredMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration()]),
      mode: "apply",
      schema: "public",
      probeRole: "mmgs_probe",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /MIGRATION_SCHEMA_VERIFICATION_FAILED/
  );
  assert.equal(client.ledger.length, 0);
  assert.equal(client.events.some(event => event.sql === "ROLLBACK"), true);
  assert.equal(client.locked, false);
});
