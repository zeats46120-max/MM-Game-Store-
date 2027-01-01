"use strict";

const { performance } = require("node:perf_hooks");
const {
  validateMigrationManifest,
  validateRegisteredMigrationManifest
} = require("./manifest-utils");
const { executePostconditions } = require("./postconditions");
const { executeRegisteredPostconditionsAsRole, validateProbeRoleOptions } = require("./probe-role-guard");

const LEDGER_TABLE = "mmgs_schema_migrations";

function validateSchema(schema) {
  if (typeof schema !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) ||
      schema.startsWith("pg_") || schema === "information_schema") {
    throw new TypeError("An explicit lowercase PostgreSQL schema identifier is required");
  }
  return '"' + schema + '"';
}

function assertPool(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A PostgreSQL pool with connect() is required");
  }
}

function validateLockKey(lockKey) {
  if (!Array.isArray(lockKey) || Object.getPrototypeOf(lockKey) !== Array.prototype ||
      lockKey.length !== 2 || !Object.isFrozen(lockKey)) {
    throw new TypeError("An explicitly reviewed frozen two-integer migration lock key is required");
  }

  const keys = Reflect.ownKeys(lockKey);
  if (keys.length !== 3 || !keys.includes("0") || !keys.includes("1") || !keys.includes("length")) {
    throw new TypeError("Migration lock key must be a dense two-element array without extra properties");
  }

  const values = [];
  for (let index = 0; index < 2; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(lockKey, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true || !Number.isInteger(descriptor.value) ||
        descriptor.value < -2147483648 || descriptor.value > 2147483647) {
      throw new TypeError("Migration lock key must contain two own integer data properties");
    }
    values.push(descriptor.value);
  }
  return Object.freeze(values);
}

async function acquireMigrationLock(client, lockKey) {
  const key = validateLockKey(lockKey);
  await client.query("SELECT pg_advisory_lock($1::integer, $2::integer)", key);
}

async function releaseMigrationLock(client, lockKey) {
  const key = validateLockKey(lockKey);
  const result = await client.query(
    "SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked",
    key
  );
  if (!result.rows || result.rows[0]?.unlocked !== true) {
    throw new Error("Migration session lock ownership was not confirmed during release");
  }
}

async function ensureLedger(client, schema) {
  const qualifiedLedger = validateSchema(schema) + '."'+ LEDGER_TABLE + '"';
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${qualifiedLedger} (
      version BIGINT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      checksum CHAR(64) NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      execution_ms BIGINT NOT NULL CHECK (execution_ms >= 0)
    )
  `);
}

async function readLedger(client, schema) {
  const qualifiedLedger = validateSchema(schema) + '."'+ LEDGER_TABLE + '"';
  const ledgerRegclass = schema + "." + LEDGER_TABLE;
  const exists = await client.query(
    "SELECT to_regclass($1) IS NOT NULL AS present",
    [ledgerRegclass]
  );
  if (exists.rows?.[0]?.present !== true) {
    throw new Error("MIGRATION_LEDGER_MISSING");
  }

  const result = await client.query(
    "SELECT version::text AS version, name, checksum, execution_ms::text AS execution_ms " +
    "FROM " + qualifiedLedger + " ORDER BY version"
  );
  const seenVersions = new Set();
  const seenNames = new Set();
  const rows = [];

  for (const row of result.rows || []) {
    if (!/^[1-9][0-9]*$/.test(String(row.version)) ||
        !Number.isSafeInteger(Number(row.version)) ||
        typeof row.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name) ||
        typeof row.checksum !== "string" || !/^[a-f0-9]{64}$/.test(row.checksum.trim()) ||
        !/^(0|[1-9][0-9]*)$/.test(String(row.execution_ms)) ||
        !Number.isSafeInteger(Number(row.execution_ms))) {
      throw new Error("MIGRATION_LEDGER_CORRUPT");
    }
    const version = Number(row.version);
    if (seenVersions.has(version) || seenNames.has(row.name)) {
      throw new Error("MIGRATION_LEDGER_DUPLICATE");
    }
    seenVersions.add(version);
    seenNames.add(row.name);
    rows.push({
      version,
      name: row.name,
      checksum: row.checksum.trim(),
      executionMs: Number(row.execution_ms)
    });
  }
  return rows;
}

function compareLedgerToManifest(rows, manifest) {
  const byVersion = new Map(manifest.map(migration => [migration.version, migration]));
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const migration = byVersion.get(row.version);
    if (!migration) throw new Error("MIGRATION_LEDGER_UNKNOWN_VERSION");
    if (row.version !== manifest[index]?.version) throw new Error("MIGRATION_LEDGER_GAP");
    if (migration.name !== row.name || migration.checksum !== row.checksum) {
      throw new Error("MIGRATION_LEDGER_CHECKSUM_MISMATCH");
    }
  }

  return manifest.slice(rows.length);
}

async function applyOne(client, migration, schema, executeProbes = executePostconditions) {
  const qualifiedLedger = validateSchema(schema) + '."'+ LEDGER_TABLE + '"';
  if (migration.transactional !== true) {
    throw new Error("NON_TRANSACTIONAL_MIGRATIONS_NOT_SUPPORTED");
  }
  const started = performance.now();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    // Keep PostgreSQL built-ins ahead of the migration schema so a same-named
    // object in that schema cannot shadow trusted catalog functions during DDL.
    // Leave pg_catalog implicit: PostgreSQL searches it before the configured path,
    // while the target schema remains first for unqualified CREATE statements.
    await client.query("SET LOCAL search_path TO " + validateSchema(schema) + ", pg_temp");
    for (const payload of migration.payloads) {
      await client.query(payload);
    }
    if (await executeProbes(client, migration.postconditions) !== true) {
      throw new Error("MIGRATION_SCHEMA_VERIFICATION_FAILED");
    }
    const executionMs = Math.max(0, Math.floor(performance.now() - started));
    await client.query(
      "INSERT INTO " + qualifiedLedger + " (version, name, checksum, execution_ms) " +
      "VALUES ($1, $2, $3, $4)",
      [migration.version, migration.name, migration.checksum, executionMs]
    );
    await client.query("COMMIT");
    transactionOpen = false;
    return { version: migration.version, name: migration.name, executionMs };
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Migration failed and rollback could not be confirmed");
      }
    }
    throw error;
  }
}

async function runMigrationsWithContract(options, validateManifest, executeProbes) {
  const { pool, manifest, mode = "report", lockKey, schema } = options || {};
  validateSchema(schema);
  assertPool(pool);
  validateManifest(manifest);
  if (!["apply", "report", "status"].includes(mode)) {
    throw new TypeError("Migration mode must be apply, report, or status");
  }
  const reviewedLockKey = mode === "apply" ? validateLockKey(lockKey) : null;

  const client = await pool.connect();
  let lockHeld = false;
  let lockAttempted = false;
  let releaseError = null;
  let primaryError = null;

  try {
    if (mode === "apply") {
      lockAttempted = true;
      await acquireMigrationLock(client, reviewedLockKey);
      lockHeld = true;
      await ensureLedger(client, schema);
    }

    const rows = await readLedger(client, schema);
    const pending = compareLedgerToManifest(rows, manifest);
    if (mode !== "apply") {
      return Object.freeze({
        mode,
        applied: rows.length,
        pending: pending.map(item => ({ version: item.version, name: item.name })),
        complete: pending.length === 0
      });
    }

    const appliedNow = [];
    for (const migration of pending) {
      appliedNow.push(await applyOne(client, migration, schema, executeProbes));
    }
    return Object.freeze({
      mode,
      applied: rows.length + appliedNow.length,
      pending: [],
      complete: true,
      appliedNow
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (lockHeld) {
      try {
        await releaseMigrationLock(client, reviewedLockKey);
      } catch (error) {
        releaseError = error;
      }
    }
    try {
      client.release(releaseError || (lockAttempted && !lockHeld && primaryError ? primaryError : undefined));
    } catch (error) {
      if (releaseError) {
        releaseError = new AggregateError([releaseError, error], "Lock release and client close both failed");
      } else {
        releaseError = error;
      }
    }
    if (releaseError) {
      if (primaryError) {
        // Preserve both failures without hiding the migration/ledger failure.
        throw new AggregateError([primaryError, releaseError], "Migration failed and cleanup also failed");
      }
      throw releaseError;
    }
  }
}

function runMigrations(options) {
  return runMigrationsWithContract(options, validateMigrationManifest, executePostconditions);
}

function runRegisteredMigrations(options) {
  const { mode = "report", schema, probeRole } = options || {};
  if (mode === "apply") validateProbeRoleOptions({ schema, probeRole });
  return runMigrationsWithContract(
    options,
    validateRegisteredMigrationManifest,
    (client, probes) => executeRegisteredPostconditionsAsRole(client, probes, { schema, probeRole })
  );
}

module.exports = Object.freeze({
  LEDGER_TABLE,
  validateSchema,
  acquireMigrationLock,
  releaseMigrationLock,
  ensureLedger,
  readLedger,
  compareLedgerToManifest,
  runMigrations,
  runRegisteredMigrations
});
