"use strict";

const { validateMigrationManifest } = require("./manifest-utils");
const { readLedger, compareLedgerToManifest } = require("./runner");

const FORBIDDEN_SQL = /\b(?:INSERT|UPDATE|DELETE|MERGE|UPSERT|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|COPY|VACUUM|ANALYZE|REFRESH|REINDEX|CLUSTER|COMMENT|SET|RESET|DISCARD|PREPARE|EXECUTE|DEALLOCATE|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|LOCK|UNLOCK|NEXTVAL|SETVAL|PG_ADVISORY_[A-Z_]+|PG_NOTIFY|PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|PG_RELOAD_CONF|SET_CONFIG)\b/i;

function assertReadOnlyQuery(sql) {
  if (typeof sql !== "string" || !/^\s*SELECT\b/i.test(sql) ||
      FORBIDDEN_SQL.test(sql) || /;\s*\S/.test(sql) ||
      /--|\/\*/.test(sql)) {
    throw new Error("READINESS_QUERY_NOT_READ_ONLY");
  }
}

function createReadOnlyClient(client) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required");
  }
  return Object.freeze({
    query(sql, params) {
      assertReadOnlyQuery(sql);
      return client.query(sql, params);
    }
  });
}

async function verifyReadiness(options) {
  const { client, manifest } = options || {};
  let readonlyClient;

  try {
    validateMigrationManifest(manifest);
    readonlyClient = createReadOnlyClient(client);
    await readonlyClient.query("SELECT 1");

    const rows = await readLedger(readonlyClient);
    const pending = compareLedgerToManifest(rows, manifest);
    if (pending.length > 0) {
      return Object.freeze({
        ready: false,
        code: "MIGRATIONS_PENDING",
        pendingCount: pending.length
      });
    }

    for (const migration of manifest) {
      if (typeof migration.verify !== "function") {
        return Object.freeze({
          ready: false,
          code: "READINESS_PROBE_MISSING",
          migrationVersion: migration.version
        });
      }
    }

    for (const migration of manifest) {
      const result = await migration.verify(readonlyClient);
      if (result === false) {
        return Object.freeze({
          ready: false,
          code: "SCHEMA_PROBE_FAILED",
          migrationVersion: migration.version
        });
      }
    }

    return Object.freeze({
      ready: true,
      code: "READY",
      appliedCount: rows.length
    });
  } catch (error) {
    const code = typeof error?.message === "string" &&
      /^MIGRATION_[A-Z_]+$/.test(error.message)
      ? error.message
      : error?.message === "READINESS_QUERY_NOT_READ_ONLY"
        ? "READINESS_QUERY_NOT_READ_ONLY"
        : "READINESS_CHECK_FAILED";
    return Object.freeze({ ready: false, code });
  }
}

module.exports = Object.freeze({
  assertReadOnlyQuery,
  createReadOnlyClient,
  verifyReadiness
});
