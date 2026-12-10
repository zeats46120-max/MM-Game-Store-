"use strict";

const { validateMigrationManifest } = require("./manifest-utils");
const { readLedger, compareLedgerToManifest, validateSchema } = require("./runner");

const FORBIDDEN_SQL = /\b(?:INSERT|UPDATE|DELETE|MERGE|UPSERT|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|COPY|INTO|VACUUM|ANALYZE|REFRESH|REINDEX|CLUSTER|COMMENT|SET|RESET|DISCARD|PREPARE|EXECUTE|DEALLOCATE|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|LOCK|UNLOCK|NEXTVAL|SETVAL|PG_ADVISORY_[A-Z_]+|PG_NOTIFY|PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|PG_RELOAD_CONF|SET_CONFIG)\b/i;
const FORBIDDEN_FUNCTION_CALL = /\b(?:PG_SLEEP(?:_FOR|_UNTIL)?|PG_READ_FILE|PG_READ_BINARY_FILE|PG_LS_DIR|PG_STAT_FILE|PG_LOG_BACKEND_MEMORY_CONTEXTS|PG_LOG_STANDBY_SNAPSHOT|PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|PG_RELOAD_CONF|PG_ROTATE_LOGFILE|PG_PROMOTE|PG_WAL_REPLAY_PAUSE|PG_WAL_REPLAY_RESUME|PG_CREATE_RESTORE_POINT|PG_SWITCH_WAL|PG_CREATE_PHYSICAL_REPLICATION_SLOT|PG_DROP_REPLICATION_SLOT|PG_CREATE_LOGICAL_REPLICATION_SLOT|PG_LOGICAL_EMIT_MESSAGE|PG_LOGICAL_SLOT_PEEK_CHANGES|PG_LOGICAL_SLOT_GET_CHANGES|PG_REPLICATION_ORIGIN_CREATE|PG_REPLICATION_ORIGIN_DROP|PG_REPLICATION_ORIGIN_SESSION_SETUP|PG_REPLICATION_ORIGIN_SESSION_RESET|PG_REPLICATION_ORIGIN_ADVANCE|PG_REPLICATION_ORIGIN_PROGRESS|PG_REPLICATION_ORIGIN_XACT_SETUP|PG_REPLICATION_ORIGIN_XACT_RESET|PG_BACKUP_START|PG_BACKUP_STOP|PG_STAT_RESET(?:_SHARED|_SINGLE_TABLE_COUNTERS|_SINGLE_FUNCTION_COUNTERS)?|PG_STAT_FORCE_NEXT_FLUSH|PG_STAT_STATEMENTS_RESET|DBLINK(?:_CONNECT|_CONNECT_U|_DISCONNECT|_EXEC|_SEND_QUERY|_GET_RESULT)?|LO_IMPORT|LO_EXPORT|LO_CREATE|LO_UNLINK|LO_TRUNCATE|LO_PUT|LO_WRITE|LO_OPEN|LO_CLOSE|LO_LSEEK|LO_TELL|LO_GET|LO_READ)"?\s*\(/i;

function assertReadOnlyQuery(sql) {
  if (typeof sql !== "string" || !/^\s*SELECT\b/i.test(sql) ||
      FORBIDDEN_SQL.test(sql) || FORBIDDEN_FUNCTION_CALL.test(sql) || /\bFOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|SHARE|UPDATE)\b/i.test(sql) || /;\s*\S/.test(sql) ||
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
  const { client, manifest, schema } = options || {};
  let readonlyClient;

  try {
    if (Array.isArray(manifest)) {
      const missingProbe = manifest.find(migration => !migration || typeof migration.verify !== "function");
      if (missingProbe) {
        return Object.freeze({
          ready: false,
          code: "READINESS_PROBE_MISSING",
          migrationVersion: Number.isSafeInteger(missingProbe.version) ? missingProbe.version : null
        });
      }
    }
    validateMigrationManifest(manifest);
    validateSchema(schema);
    readonlyClient = createReadOnlyClient(client);
    await readonlyClient.query("SELECT 1");

    const rows = await readLedger(readonlyClient, schema);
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
      if (result !== true) {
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
