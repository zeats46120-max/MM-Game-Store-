"use strict";

const {
  BASELINE_RELATIONS,
  BASELINE_QUERY,
  getStartupProbeDefinition
} = require("./startup-probe-registry");

async function verifyBaselineRelations({ client, schema }) {
  if (!client || typeof client.query !== "function" ||
      typeof schema !== "string" || !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new TypeError("A query client and explicit schema name are required");
  }

  const query = getStartupProbeDefinition("baseline-relations-v1").query;
  const result = await client.query(query, [schema, BASELINE_RELATIONS]);
  if (!Array.isArray(result?.rows) || result.rows.length !== BASELINE_RELATIONS.length) {
    return false;
  }

  const expectedNames = [...BASELINE_RELATIONS].sort();
  return result.rows.every((row, index) =>
    row.name === expectedNames[index] &&
    ["r", "p"].includes(row.kind) &&
    ["p", "u"].includes(row.persistence) &&
    row.column_name === "id" &&
    row.not_null === true &&
    row.has_unique_key === true
  );
}

module.exports = Object.freeze({
  BASELINE_RELATIONS,
  BASELINE_QUERY,
  verifyBaselineRelations
});
