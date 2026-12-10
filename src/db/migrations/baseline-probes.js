"use strict";

const BASELINE_RELATIONS = Object.freeze([
  "customers",
  "games",
  "packages",
  "orders"
]);

const BASELINE_QUERY = [
  "SELECT c.relname AS name, c.relkind AS kind, c.relpersistence AS persistence,",
  "a.attname AS column_name, a.attnotnull AS not_null,",
  "EXISTS (",
  "  SELECT 1 FROM pg_catalog.pg_index AS ix",
  "  WHERE ix.indrelid = c.oid AND ix.indisunique AND ix.indisvalid",
  "    AND ix.indisready AND ix.indislive AND ix.indpred IS NULL AND ix.indexprs IS NULL AND ix.indnkeyatts = 1",
  "    AND ix.indkey[0] = a.attnum",
  ") AS has_unique_key",
  "FROM pg_catalog.pg_class AS c",
  "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
  "JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid",
  "WHERE n.nspname = $1 AND c.relname = ANY($2::text[])",
  "  AND c.relkind IN ('r', 'p') AND c.relpersistence IN ('p', 'u')",
  "  AND a.attname = 'id' AND a.attnum > 0 AND NOT a.attisdropped",
  "ORDER BY c.relname"
].join(" ");

async function verifyBaselineRelations({ client, schema }) {
  if (!client || typeof client.query !== "function" ||
      typeof schema !== "string" || !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new TypeError("A query client and explicit schema name are required");
  }

  const result = await client.query(BASELINE_QUERY, [schema, BASELINE_RELATIONS]);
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
