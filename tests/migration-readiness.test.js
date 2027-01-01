"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { computeMigrationChecksum } = require("../src/db/migrations/manifest-utils");
const { verifyReadiness: verifyReadinessCore, assertReadOnlyQuery } = require("../src/db/migrations/readiness");

function verifyReadiness(options) {
  return verifyReadinessCore({ schema: "public", ...options });
}

function makeMigration(version, name, probe = "SELECT schema_probe AS ok") {
  const fields = {
    version,
    name,
    transactional: true,
    payloads: Object.freeze(["CREATE TABLE " + name + " (id INTEGER)"]),
    postconditions: Object.freeze([
      Object.freeze({ id: "schema-probe", query: probe, params: Object.freeze([]) })
    ])
  };
  return Object.freeze({
    ...fields,
    checksum: computeMigrationChecksum(fields)
  });
}

class ReadinessClient {
  constructor(options = {}) {
    this.options = options;
    this.calls = [];
    this.releaseCalls = 0;
  }

  release() {
    this.releaseCalls += 1;
  }

  async query(sql, params = []) {
    this.calls.push({ sql, params });
    if (sql === "SELECT current_setting('transaction_read_only')::boolean AS read_only") {
      return { rows: [{ read_only: this.options.readOnly !== false }] };
    }
    if (sql === "SELECT 1") return { rows: [{ "?column?": 1 }] };
    if (sql.startsWith("SELECT to_regclass")) {
      assert.deepEqual(params, ["public.mmgs_schema_migrations"]);
      return { rows: [{ present: this.options.ledgerExists !== false }] };
    }
    if (sql.startsWith("SELECT version::text AS version")) {
      return { rows: this.options.ledger || [] };
    }
    if (sql === "SELECT schema_probe AS ok") {
      const value = Object.prototype.hasOwnProperty.call(this.options, "probeResult")
        ? this.options.probeResult
        : this.options.probeFails ? false : true;
      return { fields: [{ name: "ok", dataTypeID: 16 }], rows: [{ ok: value }] };
    }
    return { rows: [] };
  }
}

function ledgerRow(migration) {
  return {
    version: String(migration.version),
    name: migration.name,
    checksum: migration.checksum,
    execution_ms: "0"
  };
}

test("readiness rejects a Pool-shaped query object before its first query", async () => {
  let calls = 0;
  const poolShaped = {
    async query() {
      calls += 1;
      return { rows: [] };
    }
  };
  const migration = makeMigration(1, "pool-not-client");
  const result = await verifyReadiness({
    client: poolShaped,
    manifest: Object.freeze([migration])
  });
  assert.deepEqual(result, {
    ready: false,
    code: "READINESS_DEDICATED_CLIENT_REQUIRED"
  });
  assert.equal(calls, 0);
});

test("readiness succeeds only when ledger and every read-only schema probe pass", async () => {
  const migration = makeMigration(1, "sample-schema", "SELECT schema_probe AS ok");
  const client = new ReadinessClient({ ledger: [ledgerRow(migration)] });
  const result = await verifyReadiness({ client, manifest: Object.freeze([migration]) });
  assert.deepEqual(result, { ready: true, code: "READY", appliedCount: 1 });
  assert.ok(client.calls.every(call => /^\s*SELECT\b/i.test(call.sql)));
  assert.equal(client.releaseCalls, 0, "readiness leaves checked-out client ownership to its caller");
});

test("readiness fails closed before reading the ledger unless PostgreSQL transaction_read_only is true", async () => {
  const migration = makeMigration(1, "read-only-required");
  const client = new ReadinessClient({
    readOnly: false,
    ledger: [ledgerRow(migration)]
  });
  const result = await verifyReadiness({
    client,
    manifest: Object.freeze([migration])
  });
  assert.deepEqual(result, {
    ready: false,
    code: "READINESS_TRANSACTION_NOT_READ_ONLY"
  });
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls.some(call => call.sql.startsWith("SELECT to_regclass")), false);
});

test("readiness reports pending migrations without attempting to apply them", async () => {
  const migration = makeMigration(1, "sample-schema");
  const client = new ReadinessClient({ ledger: [] });
  const result = await verifyReadiness({ client, manifest: Object.freeze([migration]) });
  assert.deepEqual(result, { ready: false, code: "MIGRATIONS_PENDING", pendingCount: 1 });
  assert.equal(client.calls.some(call => /CREATE|INSERT|UPDATE|DELETE|pg_advisory/i.test(call.sql)), false);
});

test("readiness fails closed when ledger is missing, corrupt, or schema probe fails", async () => {
  const migration = makeMigration(1, "sample-schema", "SELECT schema_probe AS ok");
  const manifest = Object.freeze([migration]);

  const missing = await verifyReadiness({
    client: new ReadinessClient({ ledgerExists: false }),
    manifest
  });
  assert.equal(missing.code, "MIGRATION_LEDGER_MISSING");

  const mismatch = await verifyReadiness({
    client: new ReadinessClient({ ledger: [{ ...ledgerRow(migration), checksum: "a".repeat(64) }] }),
    manifest
  });
  assert.equal(mismatch.code, "MIGRATION_LEDGER_CHECKSUM_MISMATCH");

  const failedProbe = await verifyReadiness({
    client: new ReadinessClient({ ledger: [ledgerRow(migration)], probeFails: true }),
    manifest
  });
  assert.deepEqual(failedProbe, {
    ready: false,
    code: "SCHEMA_PROBE_FAILED",
    migrationVersion: 1
  });
});

test("readiness fails closed unless every schema probe returns literal true", async () => {
  for (const probeResult of [undefined, null, 0, 1, "true", {}]) {
    const migration = makeMigration(1, "strict-probe", "SELECT schema_probe AS ok");
    const descriptor = Object.freeze({ ...migration });
    const result = await verifyReadiness({
      client: new ReadinessClient({ ledger: [ledgerRow(descriptor)], probeResult }),
      manifest: Object.freeze([descriptor])
    });
    assert.deepEqual(result, {
      ready: false,
      code: "SCHEMA_PROBE_FAILED",
      migrationVersion: 1
    });
  }
});

test("readiness requires an explicit probe for every manifest migration", async () => {
  const valid = makeMigration(1, "sample-schema");
  const migration = Object.freeze({ ...valid, postconditions: undefined });
  const result = await verifyReadiness({
    client: new ReadinessClient({ ledger: [ledgerRow(migration)] }),
    manifest: Object.freeze([migration])
  });
  assert.deepEqual(result, {
    ready: false,
    code: "READINESS_PROBE_MISSING",
    migrationVersion: 1
  });
});

test("readiness detects accessor-backed missing probes without invoking getters or connecting", async () => {
  const valid = makeMigration(1, "accessor-probe");
  let getterCalled = false;
  const descriptor = {
    version: valid.version,
    name: valid.name,
    transactional: valid.transactional,
    payloads: valid.payloads,
    checksum: valid.checksum
  };
  Object.defineProperty(descriptor, "postconditions", {
    enumerable: true,
    get() {
      getterCalled = true;
      throw new Error("postconditions getter must not run");
    }
  });
  Object.freeze(descriptor);
  const client = new ReadinessClient();
  const result = await verifyReadiness({
    client,
    manifest: Object.freeze([descriptor])
  });
  assert.deepEqual(result, {
    ready: false,
    code: "READINESS_PROBE_MISSING",
    migrationVersion: 1
  });
  assert.equal(getterCalled, false);
  assert.equal(client.calls.length, 0);
});

test("readiness query wrapper rejects mutation, transaction, lock, sequence, and multi-statement SQL", () => {
  for (const sql of [
    "INSERT INTO sample VALUES(1)",
    "SELECT 1; DELETE FROM sample",
    "SELECT nextval('sample_id_seq')",
    "SELECT pg_advisory_lock(1,2)",
    "SELECT pg_sleep(30)",
    'SELECT pg_catalog."pg_sleep"(30)',
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT pg_stat_file('/etc/passwd')",
    "SELECT pg_ls_logdir()",
    'SELECT pg_catalog."pg_ls_waldir"()',
    "SELECT pg_ls_logicalmapdir()",
    "SELECT pg_ls_logicalsnapdir()",
    "SELECT pg_ls_replslotdir('slot')",
    "SELECT pg_ls_archive_statusdir()",
    "SELECT pg_ls_tmpdir()",
    "SELECT pg_logdir_ls()",
    "SELECT dblink_exec('host=localhost', 'DROP TABLE sample')",
    "SELECT lo_import('/tmp/secret')",
    "SELECT pg_terminate_backend(123)",
    "SELECT pg_catalog.pg_reload_conf()",
    "SELECT pg_wal_replay_pause()",
    "SELECT pg_create_restore_point('probe')",
    "SELECT pg_replication_origin_advance('origin', '0/0')",
    "SELECT pg_log_backend_memory_contexts(123)",
    "SELECT lo_unlink(123)",
    "SELECT lo_create(123)",
    "SELECT lo_truncate(123, 0)",
    "SELECT 1 INTO TEMP TABLE readiness_side_effect",
    "SELECT * FROM sample FOR SHARE",
    "SELECT * FROM sample FOR KEY SHARE",
    "SELECT pg_sleep_for('1 second')",
    "SELECT pg_sleep_until(clock_timestamp())",
    "SELECT lo_open(123, 131072)",
    "SELECT lo_close(123)",
    "SELECT lo_lseek(123, 0, 0)",
    "SELECT lo_tell(123)",
    "SELECT pg_stat_reset()",
    "SELECT pg_stat_reset_shared('bgwriter')",
    "SELECT pg_stat_force_next_flush()",
    "SELECT pg_stat_statements_reset()",
    "SELECT pg_replication_origin_xact_setup('origin', '0/0')",
    "SELECT pg_backup_start('readiness', true)",
    "UPDATE sample SET id=2",
    "BEGIN",
    "SELECT 1 -- hidden SQL",
    "SELECT 1 /* hidden SQL */"
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /READINESS_QUERY_NOT_READ_ONLY/, sql);
  }
  assert.doesNotThrow(() => assertReadOnlyQuery("SELECT column_name FROM information_schema.columns"));
});

test("readiness requires an explicit schema before querying the ledger", async () => {
  const migration = makeMigration(1, "explicit-schema");
  const client = new ReadinessClient({ ledger: [ledgerRow(migration)] });
  const result = await verifyReadinessCore({ client, manifest: Object.freeze([migration]) });
  assert.deepEqual(result, { ready: false, code: "READINESS_CHECK_FAILED" });
  assert.equal(client.calls.length, 0);
});
