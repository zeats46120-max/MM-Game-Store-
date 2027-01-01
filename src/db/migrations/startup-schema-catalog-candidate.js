"use strict";

const { verifySchemaCatalog } = require("./catalog-probes");
const { verifyBaselineRelations } = require("./baseline-probes");
const { verifyStartupDataInvariants } = require("./data-invariants");
const EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE = require("./startup-schema-catalog-candidate.json");

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// Generated from a PostgreSQL 16 replay of the exact frozen startup fixtures.
// This remains a review candidate until compared with an approved staging baseline.
deepFreeze(EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE);

async function verifyStartupSchemaCatalogCandidate(client, schema) {
  if (!await verifyBaselineRelations({ client, schema })) return false;
  if (!await verifySchemaCatalog({
    client,
    schema,
    expected: EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE
  })) return false;
  return verifyStartupDataInvariants(client, schema);
}

module.exports = Object.freeze({
  EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE,
  verifyStartupSchemaCatalogCandidate
});
