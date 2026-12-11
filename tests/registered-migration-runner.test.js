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
    if (normalized.startsWith("SELECT current_setting('transaction_read_only')")) {\n      return { rows: [{ read_only: this.transactionReadOnly }] };\n    }\n    if (normalized === "SELECT 1") return { rows: [{ "?column?": 1 }] };\n    if (normalized.startsWith("SELECT to_regclass")) {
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

test("registered runner validates v3 manifest before connect and executes only fixed registry SQL", async () => {
  const client = new RegisteredRunnerClient();
  const pool = makePool(client);
  const manifest = Object.freeze([makeMigration()]);
  const result = await runRegisteredMigrations({
    pool,
    manifest,
    mode: "apply",
    schema: "public",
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
});

test("registered readiness uses the v3 manifest and the same checked-out read-only client", async () => {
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
    schema: "public"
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
  assert.equal(client.events.some(event => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\\b/i.test(event.sql)), false);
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
    schema: "public"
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
    schema: "public"
  });
  assert.equal(failedProbe.code, "SCHEMA_PROBE_FAILED");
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
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /MIGRATION_SCHEMA_VERIFICATION_FAILED/
  );
  assert.equal(client.ledger.length, 0);
  assert.equal(client.events.some(event => event.sql === "ROLLBACK"), true);
  assert.equal(client.locked, false);
});
