"use strict";

const {
  validateMigrationManifest,
  validateRegisteredMigrationManifest
} = require("./manifest-utils");
const { readLedger, compareLedgerToManifest, validateSchema } = require("./runner");
const { assertReadOnlyQuery, createReadOnlyClient } = require("./read-only-client");
const { executePostconditions } = require("./postconditions");
const { executeRegisteredPostconditionsAsRole, validateProbeRoleOptions } = require("./probe-role-guard");

function findMissingPostcondition(manifest) {
  if (!Array.isArray(manifest)) return null;
  for (let index = 0; index < manifest.length; index += 1) {
    const itemDescriptor = Object.getOwnPropertyDescriptor(manifest, String(index));
    if (!itemDescriptor || !Object.prototype.hasOwnProperty.call(itemDescriptor, "value")) {
      return { migrationVersion: null };
    }
    const migration = itemDescriptor.value;
    if (!migration || typeof migration !== "object") {
      return { migrationVersion: null };
    }
    const probesDescriptor = Object.getOwnPropertyDescriptor(migration, "postconditions");
    if (!probesDescriptor ||
        !Object.prototype.hasOwnProperty.call(probesDescriptor, "value") ||
        !Array.isArray(probesDescriptor.value) || probesDescriptor.value.length < 1) {
      const versionDescriptor = Object.getOwnPropertyDescriptor(migration, "version");
      return {
        migrationVersion: versionDescriptor &&
          Object.prototype.hasOwnProperty.call(versionDescriptor, "value") &&
          Number.isSafeInteger(versionDescriptor.value)
          ? versionDescriptor.value
          : null
      };
    }
  }
  return null;
}

async function verifyReadinessWithContract(options, validateManifest, executeProbes) {
  const { client, manifest, schema } = options || {};
  let readonlyClient;

  try {
    const missingProbe = findMissingPostcondition(manifest);
    if (missingProbe) {
      return Object.freeze({
        ready: false,
        code: "READINESS_PROBE_MISSING",
        migrationVersion: missingProbe.migrationVersion
      });
    }
    validateManifest(manifest);
    validateSchema(schema);
    if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
      throw new TypeError("READINESS_DEDICATED_CLIENT_REQUIRED");
    }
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
      const result = await executeProbes(client, readonlyClient, migration.postconditions);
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
      /^(?:MIGRATION|READINESS|POSTCONDITION)_[A-Z_]+$/.test(error.message)
      ? error.message
      : "READINESS_CHECK_FAILED";
    return Object.freeze({ ready: false, code });
  }
}

function verifyReadiness(options) {
  return verifyReadinessWithContract(
    options,
    validateMigrationManifest,
    (_client, readonlyClient, probes) => executePostconditions(readonlyClient, probes)
  );
}

function verifyRegisteredReadiness(options) {
  const { schema } = validateProbeRoleOptions(options);
  let searchPathPrepared = false;
  return verifyReadinessWithContract(
    options,
    manifest => {
      validateRegisteredMigrationManifest(manifest);
      validateProbeRoleOptions(options);
    },
    async (client, _readonlyClient, probes) => {
      if (!searchPathPrepared) {
        await client.query('SET LOCAL search_path TO "' + schema + '", pg_temp');
        const identity = await client.query(
          "SELECT pg_catalog.current_schema()::text AS schema, pg_catalog.pg_backend_pid() AS backend_pid"
        );
        if (identity.rows?.length !== 1 || identity.rows[0].schema !== schema ||
            !Number.isInteger(identity.rows[0].backend_pid)) {
          throw new Error("POSTCONDITION_READINESS_SEARCH_PATH_FAILED");
        }
        searchPathPrepared = true;
      }
      return executeRegisteredPostconditionsAsRole(client, probes, options);
    }
  );
}

module.exports = Object.freeze({
  assertReadOnlyQuery,
  createReadOnlyClient,
  verifyReadiness,
  verifyRegisteredReadiness
});
