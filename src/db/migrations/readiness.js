"use strict";

const { validateMigrationManifest } = require("./manifest-utils");
const { readLedger, compareLedgerToManifest, validateSchema } = require("./runner");
const { assertReadOnlyQuery, createReadOnlyClient } = require("./read-only-client");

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
    const transactionMode = await readonlyClient.query(
      "SELECT current_setting('transaction_read_only')::boolean AS read_only"
    );
    if (transactionMode.rows?.length !== 1 ||
        transactionMode.rows[0].read_only !== true) {
      return Object.freeze({
        ready: false,
        code: "READINESS_TRANSACTION_NOT_READ_ONLY"
      });
    }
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
