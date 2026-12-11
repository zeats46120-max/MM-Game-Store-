"use strict";

const { validateSchema } = require("./runner");

const {
  DATA_INVARIANT_QUERY_TEMPLATE,
  getStartupProbeDefinition
} = require("./startup-probe-registry");

function buildDataInvariantQuery(schema) {
  return getStartupProbeDefinition("startup-data-invariants-v1").buildQuery(schema);
}

const DATA_INVARIANT_QUERY = buildDataInvariantQuery("public");

const REQUIRED_INVARIANTS = Object.freeze([
  "pricing_settings_present",
  "supplier_slots_present",
  "payment_methods_present",
  "package_usd_prices_complete",
  "game_topup_settings_complete",
  "expected_schema"
]);

async function verifyStartupDataInvariants(client, schema) {
  if (!client || typeof client.query !== "function" ||
      typeof schema !== "string") {
    throw new TypeError("A query client and explicit schema name are required");
  }
  const query = buildDataInvariantQuery(schema);
  const result = await client.query(query, [schema]);
  if (!Array.isArray(result?.rows) || result.rows.length !== 1) return false;
  return REQUIRED_INVARIANTS.every(key => result.rows[0][key] === true);
}

module.exports = Object.freeze({
  DATA_INVARIANT_QUERY,
  DATA_INVARIANT_QUERY_TEMPLATE,
  buildDataInvariantQuery,
  REQUIRED_INVARIANTS,
  verifyStartupDataInvariants
});
