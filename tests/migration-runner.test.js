"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { computeMigrationChecksum } = require("../src/db/migrations/manifest-utils");
const { runMigrations: runMigrationsCore } = require("../src/db/migrations/runner");

function runMigrations(options) {
  return runMigrationsCore({ schema: "public", ...options });
}

function makeMigration(version, name, sql, options = {}) {
  const postconditions = Object.freeze([
    Object.freeze({
      id: "schema-probe",
      query: options.verifySql || (
        !Object.prototype.hasOwnProperty.call(options, "verifyResult") || options.verifyResult === true
          ? "SELECT true AS ok"
          : "SELECT false AS ok"
      ),
      params: Object.freeze([])
    })
  ]);
  const fields = {
    version,
    name,
    transactional: options.transactional !== false,
    payloads: Object.freeze(["EXECUTE " + sql]),
    postconditions
  };
  const checksum = computeMigrationChecksum(fields);
  if (options.omitPostconditions) {
    const { postconditions: ignored, ...withoutPostconditions } = fields;
    return Object.freeze({ ...withoutPostconditions, checksum });
  }
  return Object.freeze({ ...fields, checksum });
}

class FakeClient {
  constructor(options = {}) {
    this.options = options;
    this.events = [];
    this.ledger = [...(options.ledger || [])];
    this.ledgerExists = options.ledgerExists !== false;
    this.snapshot = null;
    this.locked = false;
    this.releaseError = undefined;
  }

  async query(sql, params = []) {
    const normalized = String(sql).trim();
    this.events.push({ sql: normalized, params });

    if (normalized.startsWith("SELECT pg_advisory_lock")) {
      assert.equal(this.locked, false);
      this.locked = true;
      return { rows: [{ pg_advisory_lock: null }] };
    }
    if (normalized.startsWith("SELECT pg_advisory_unlock")) {
      if (this.options.failUnlock) return { rows: [{ unlocked: false }] };
      this.locked = false;
      return { rows: [{ unlocked: true }] };
    }
    if (normalized.startsWith('CREATE TABLE IF NOT EXISTS "public"."mmgs_schema_migrations"')) {
      this.ledgerExists = true;
      return { rows: [] };
    }
    if (normalized.startsWith("SELECT to_regclass")) {
      assert.deepEqual(params, ["public.mmgs_schema_migrations"]);
      return { rows: [{ present: this.ledgerExists }] };
    }
    if (normalized.startsWith("SELECT version::text AS version")) {
      return {
        rows: this.ledger.map(row => ({
          version: String(row.version),
          name: row.name,
          checksum: row.checksum,
          execution_ms: String(row.execution_ms ?? 0)
        }))
      };
    }
    if (normalized === "BEGIN") {
      assert.equal(this.snapshot, null);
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
    if (normalized === "SELECT true AS ok" || normalized === "SELECT false AS ok") {
      return {
        fields: [{ name: "ok", dataTypeID: 16 }],
        rows: [{ ok: normalized === "SELECT true AS ok" }]
      };
    }
    if (normalized.startsWith('INSERT INTO "public"."mmgs_schema_migrations"')) {
      if (this.options.failLedgerInsert) throw new Error("injected ledger insert failure");
      this.ledger.push({
        version: params[0],
        name: params[1],
        checksum: params[2],
        execution_ms: params[3]
      });
      return { rows: [], rowCount: 1 };
    }
    if (this.options.failQuery && normalized === this.options.failQuery) {
      throw new Error("injected migration statement failure");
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

const LOCK_KEY_FOR_TESTS_ONLY = Object.freeze([2147483000, 2147483001]);

test("runner serializes apply, commits each migration with its ledger row, and releases the same session lock", async () => {
  const client = new FakeClient();
  const pool = makePool(client);
  const manifest = Object.freeze([
    makeMigration(1, "first-schema", "FIRST", { verify: true }),
    makeMigration(2, "second-schema", "SECOND")
  ]);

  const result = await runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY });

  assert.equal(result.complete, true);
  assert.equal(result.applied, 2);
  assert.deepEqual(result.appliedNow.map(row => row.version), [1, 2]);
  assert.deepEqual(client.ledger.map(row => row.version), [1, 2]);
  const statements = client.events.map(event => event.sql);
  assert.deepEqual(statements.filter(sql => sql.startsWith("EXECUTE ")), ["EXECUTE FIRST", "EXECUTE SECOND"]);
  assert.ok(statements.findIndex(sql => sql.startsWith("SELECT pg_advisory_lock(")) <
    statements.findIndex(sql => sql.startsWith('CREATE TABLE IF NOT EXISTS "public"."mmgs_schema_migrations"')));
  assert.equal(statements.filter(sql => sql === "BEGIN").length, 2);
  assert.equal(statements.filter(sql => sql === "COMMIT").length, 2);
  assert.equal(statements.filter(sql => sql.startsWith("SET LOCAL search_path TO \"public\", pg_temp")).length, 2);
  assert.equal(statements.some(sql => sql.startsWith("SET search_path TO ")), false);
  assert.ok(statements.indexOf("SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked") >
    statements.lastIndexOf("COMMIT"));
  assert.equal(client.locked, false);
  assert.equal(client.releaseError, undefined);
});

test("second apply is a no-op and report mode is read-only without a session lock", async () => {
  const client = new FakeClient();
  const pool = makePool(client);
  const manifest = Object.freeze([makeMigration(1, "first-schema", "FIRST")]);

  await runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY });
  const before = client.events.length;
  const result = await runMigrations({ pool, manifest, mode: "report" });

  assert.equal(result.complete, true);
  assert.deepEqual(result.pending, []);
  const secondEvents = client.events.slice(before).map(event => event.sql);
  assert.equal(secondEvents.some(sql => /CREATE TABLE|pg_advisory_|^(BEGIN|COMMIT|ROLLBACK)$|^INSERT INTO/i.test(sql)), false);
});

test("read-only report fails closed when the migration ledger is missing and never bootstraps it", async () => {
  const client = new FakeClient({ ledgerExists: false });
  const pool = makePool(client);
  await assert.rejects(
    runMigrations({ pool, manifest: Object.freeze([makeMigration(1, "first-schema", "FIRST")]), mode: "report" }),
    /MIGRATION_LEDGER_MISSING/
  );
  assert.equal(client.events.some(event => event.sql.startsWith("CREATE TABLE")), false);
  assert.equal(client.events.some(event => event.sql.includes("pg_advisory_")), false);
});

test("failed migration rolls back and retry applies exactly once", async () => {
  const client = new FakeClient({ failQuery: "EXECUTE SECOND" });
  const pool = makePool(client);
  const manifest = Object.freeze([
    makeMigration(1, "first-schema", "FIRST"),
    makeMigration(2, "second-schema", "SECOND")
  ]);

  await assert.rejects(
    runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY }),
    /injected migration statement failure/
  );
  assert.deepEqual(client.ledger.map(row => row.version), [1]);
  assert.equal(client.events.filter(event => event.sql === "ROLLBACK").length, 1);
  assert.equal(client.locked, false);

  client.options.failQuery = null;
  const result = await runMigrations({ pool, manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY });
  assert.equal(result.applied, 2);
  assert.deepEqual(client.ledger.map(row => row.version), [1, 2]);
});

test("migration postcondition must return literal true or the transaction rolls back", async () => {
  for (const verifyResult of [false, undefined, null, 1, "true", {}]) {
    const migration = makeMigration(1, "verified-schema", "SCHEMA", {
      verifyResult
    });
    const client = new FakeClient();
    await assert.rejects(
      runMigrations({
        pool: makePool(client),
        manifest: Object.freeze([migration]),
        mode: "apply",
        lockKey: LOCK_KEY_FOR_TESTS_ONLY
      }),
      /MIGRATION_SCHEMA_VERIFICATION_FAILED/
    );
    assert.deepEqual(client.ledger, []);
    assert.equal(client.events.some(event => event.sql === "ROLLBACK"), true);
    assert.equal(client.locked, false);
  }
});

test("ledger insert failure rolls back migration work and does not leave an applied row", async () => {
  const client = new FakeClient({ failLedgerInsert: true });
  await assert.rejects(
    runMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration(1, "first-schema", "FIRST")]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /injected ledger insert failure/
  );
  assert.deepEqual(client.ledger, []);
  assert.equal(client.events.some(event => event.sql === "ROLLBACK"), true);
});

test("runner rejects ledger gaps, unknown versions, and checksum drift before executing payloads", async () => {
  const migration = makeMigration(1, "first-schema", "FIRST");
  const second = makeMigration(2, "second-schema", "SECOND");
  const cases = [
    { ledger: [{ version: 2, name: second.name, checksum: second.checksum, execution_ms: 0 }], error: /MIGRATION_LEDGER_GAP/ },
    { ledger: [{ version: 9, name: "unknown-schema", checksum: "a".repeat(64), execution_ms: 0 }], error: /MIGRATION_LEDGER_UNKNOWN_VERSION/ },
    { ledger: [{ version: 1, name: migration.name, checksum: "b".repeat(64), execution_ms: 0 }], error: /MIGRATION_LEDGER_CHECKSUM_MISMATCH/ }
  ];

  for (const item of cases) {
    const client = new FakeClient({ ledger: item.ledger });
    await assert.rejects(
      runMigrations({
        pool: makePool(client),
        manifest: Object.freeze([migration, second]),
        mode: "apply",
        lockKey: LOCK_KEY_FOR_TESTS_ONLY
      }),
      item.error
    );
    assert.equal(client.events.some(event => event.sql.startsWith("EXECUTE ")), false);
    assert.equal(client.locked, false);
  }
});

test("runner refuses a migration without a schema postcondition before any SQL is applied", async () => {
  const migration = makeMigration(1, "unverified-schema", "UNVERIFIED", { omitPostconditions: true });
  const client = new FakeClient();
  await assert.rejects(
    runMigrations({ pool: makePool(client), manifest: Object.freeze([migration]), mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY }),
    /own enumerable data properties/
  );
  assert.equal(client.events.length, 0);
});

test("runner requires an explicit safe schema and rejects identifier injection before connecting", async () => {
  let connects = 0;
  const pool = { async connect() { connects += 1; throw new Error("must not connect"); } };
  const manifest = Object.freeze([makeMigration(1, "schema-check", "SCHEMA")]);
  for (const schema of [undefined, "", "public; DROP SCHEMA public", "MixedCase", "x".repeat(64), "pg_catalog", "pg_temp_3", "information_schema"]) {
    await assert.rejects(
      runMigrationsCore({ pool, manifest, mode: "report", schema }),
      /explicit lowercase PostgreSQL schema identifier/
    );
  }
  assert.equal(connects, 0);
});

test("runner refuses a non-transactional migration and requires an explicit lock key", async () => {
  const manifest = Object.freeze([makeMigration(1, "non-transactional", "SELECT 1", { transactional: false })]);
  const client = new FakeClient();
  await assert.rejects(
    runMigrations({ pool: makePool(client), manifest, mode: "apply" }),
    /explicitly reviewed frozen two-integer migration lock key/
  );
  assert.equal(client.events.length, 0);

  await assert.rejects(
    runMigrations({ pool: makePool(client), manifest, mode: "apply", lockKey: LOCK_KEY_FOR_TESTS_ONLY }),
    /NON_TRANSACTIONAL_MIGRATIONS_NOT_SUPPORTED/
  );
  assert.equal(client.ledger.length, 0);
  assert.equal(client.locked, false);
});

test("apply rejects mutable, sparse, accessor, subclass, and extended advisory lock keys before connecting", async () => {
  const client = new FakeClient();
  const pool = makePool(client);
  const manifest = Object.freeze([makeMigration(1, "lock-key-validation", "SELECT 1")]);
  const sparse = new Array(2);
  Object.freeze(sparse);
  const accessor = [0, 1];
  Object.defineProperty(accessor, "0", { get() { return 0; }, enumerable: true });
  Object.freeze(accessor);
  class LockKey extends Array {}
  const subclass = new LockKey(0, 1);
  Object.freeze(subclass);
  const extended = [0, 1];
  Object.defineProperty(extended, "reviewed", { value: true, enumerable: true });
  Object.freeze(extended);

  for (const lockKey of [
    [0, 1],
    sparse,
    accessor,
    subclass,
    extended,
    Object.freeze([0, 2147483648]),
    Object.freeze([0, 1.5])
  ]) {
    await assert.rejects(
      runMigrations({ pool, manifest, mode: "apply", lockKey }),
      /Migration lock key|explicitly reviewed frozen two-integer/
    );
  }
  assert.equal(pool.connects, 0);
  assert.equal(client.events.length, 0);
});

test("lock release failure is reported and the dedicated client is still closed", async () => {
  const client = new FakeClient({ failUnlock: true });
  await assert.rejects(
    runMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration(1, "first-schema", "FIRST")]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /Migration session lock ownership was not confirmed/
  );
  assert.ok(client.releaseError instanceof Error);
});


test("ambiguous session-lock acquisition failure discards the dedicated client", async () => {
  const client = new FakeClient();
  client.query = async function(sql, params = []) {
    this.events.push({ sql: String(sql).trim(), params });
    if (String(sql).includes("pg_advisory_lock")) {
      throw new Error("connection lost during lock acquisition");
    }
    return { rows: [] };
  };
  await assert.rejects(
    runMigrations({
      pool: makePool(client),
      manifest: Object.freeze([makeMigration(1, "first-schema", "FIRST")]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /connection lost during lock acquisition/
  );
  assert.ok(client.releaseError instanceof Error);
});


test("runner rejects duplicate or malformed ledger rows before applying anything", async () => {
  const migration = makeMigration(1, "first-schema", "FIRST");
  const malformedCases = [
    {
      ledger: [
        { version: 1, name: migration.name, checksum: migration.checksum, execution_ms: 0 },
        { version: 1, name: migration.name, checksum: migration.checksum, execution_ms: 0 }
      ],
      error: /MIGRATION_LEDGER_DUPLICATE/
    },
    {
      ledger: [{ version: "bad", name: migration.name, checksum: migration.checksum, execution_ms: 0 }],
      error: /MIGRATION_LEDGER_CORRUPT/
    },
    {
      ledger: [{ version: 1, name: migration.name, checksum: "bad", execution_ms: 0 }],
      error: /MIGRATION_LEDGER_CORRUPT/
    },
    {
      ledger: [{ version: 1, name: migration.name, checksum: migration.checksum, execution_ms: -1 }],
      error: /MIGRATION_LEDGER_CORRUPT/
    }
  ];

  for (const item of malformedCases) {
    const client = new FakeClient({ ledger: item.ledger });
    await assert.rejects(
      runMigrations({
        pool: makePool(client),
        manifest: Object.freeze([migration]),
        mode: "apply",
        lockKey: LOCK_KEY_FOR_TESTS_ONLY
      }),
      item.error
    );
    assert.equal(client.events.some(event => event.sql.startsWith("EXECUTE ")), false);
    assert.equal(client.locked, false);
  }
});

test("manifest validation happens before the runner opens a database connection", async () => {
  let connects = 0;
  const pool = { async connect() { connects += 1; throw new Error("must not connect"); } };
  await assert.rejects(
    runMigrations({ pool, manifest: [], mode: "report" }),
    /frozen array/
  );
  assert.equal(connects, 0);
});

test("apply postconditions receive a SELECT-only client and cannot mutate inside the migration transaction", async () => {
  const migration = makeMigration(1, "readonly-postcondition", "SCHEMA", {
    verifySql: "INSERT INTO sample(id) VALUES (1)"
  });
  const client = new FakeClient();
  await assert.rejects(
    runMigrations({
      pool: makePool(client),
      manifest: Object.freeze([migration]),
      mode: "apply",
      lockKey: LOCK_KEY_FOR_TESTS_ONLY
    }),
    /READINESS_QUERY_NOT_READ_ONLY/
  );
  assert.deepEqual(client.ledger, []);
  assert.equal(client.events.some(event => event.sql === "ROLLBACK"), true);
  assert.equal(client.locked, false);
});
