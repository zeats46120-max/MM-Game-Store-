"use strict";

const CATALOG_QUERIES = Object.freeze({
  relations: [
    "SELECT c.relname AS name, c.relkind AS kind, c.relpersistence AS persistence",
    "FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = ANY($2::text[])"
  ].join(" "),
  columns: [
    "SELECT c.relname AS relation, a.attname AS name,",
    "pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,",
    "a.attnotnull AS not_null, a.attidentity AS identity_kind,",
    "a.attgenerated AS generated_kind,",
    "pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expression",
    "FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid",
    "LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = c.oid AND d.adnum = a.attnum",
    "WHERE n.nspname = $1 AND c.relname = ANY($2::text[])",
    "AND a.attnum > 0 AND NOT a.attisdropped",
    "ORDER BY c.relname, a.attnum"
  ].join(" "),
  constraints: [
    "SELECT c.relname AS relation, con.conname AS name, con.contype AS type,",
    "pg_catalog.pg_get_constraintdef(con.oid, true) AS definition,",
    "con.convalidated AS validated, con.condeferrable AS deferrable,",
    "con.condeferred AS initially_deferred, con.connoinherit AS no_inherit",
    "FROM pg_catalog.pg_constraint AS con",
    "JOIN pg_catalog.pg_class AS c ON c.oid = con.conrelid",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = ANY($2::text[])",
    "ORDER BY c.relname, con.conname"
  ].join(" "),
  indexes: [
    "SELECT t.relname AS relation, i.relname AS name,",
    "pg_catalog.pg_get_indexdef(ix.indexrelid, 0, true) AS definition,",
    "ix.indisvalid AS valid, ix.indisready AS ready, ix.indislive AS live,",
    "ix.indisunique AS unique_index, ix.indisprimary AS primary_index,",
    "ix.indisexclusion AS exclusion_index, ix.indnullsnotdistinct AS nulls_not_distinct",
    "FROM pg_catalog.pg_index AS ix",
    "JOIN pg_catalog.pg_class AS t ON t.oid = ix.indrelid",
    "JOIN pg_catalog.pg_class AS i ON i.oid = ix.indexrelid",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace",
    "WHERE n.nspname = $1 AND t.relname = ANY($2::text[])",
    "ORDER BY t.relname, i.relname"
  ].join(" ")
});

function normalizeCatalogSql(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value;
}

function assertExpectedCatalog(expected) {
  if (!expected || !Object.isFrozen(expected) ||
      !Array.isArray(expected.relations) || !Object.isFrozen(expected.relations) ||
      expected.relations.length < 1) {
    throw new TypeError("A non-empty frozen expected relation catalog is required");
  }

  const names = new Set();
  for (const relation of expected.relations) {
    if (!relation || !Object.isFrozen(relation) ||
        typeof relation.name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(relation.name) ||
        !["r", "p"].includes(relation.kind) ||
        !["p", "u"].includes(relation.persistence) ||
        !Array.isArray(relation.columns) || !Object.isFrozen(relation.columns) ||
        !Array.isArray(relation.constraints) || !Object.isFrozen(relation.constraints) ||
        !Array.isArray(relation.indexes) || !Object.isFrozen(relation.indexes) ||
        names.has(relation.name)) {
      throw new TypeError("Invalid frozen expected relation catalog");
    }
    names.add(relation.name);

    const columnNames = new Set();
    for (const column of relation.columns) {
      if (!column || !Object.isFrozen(column) ||
          typeof column.name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(column.name) ||
          typeof column.dataType !== "string" || typeof column.notNull !== "boolean" ||
          !["", "a", "d"].includes(column.identityKind) ||
          !["", "s"].includes(column.generatedKind) ||
          !(column.defaultExpression === null || typeof column.defaultExpression === "string") ||
          columnNames.has(column.name)) {
        throw new TypeError("Invalid frozen expected column catalog");
      }
      columnNames.add(column.name);
    }

    const constraintNames = new Set();
    for (const item of relation.constraints) {
      if (!item || !Object.isFrozen(item) ||
          typeof item.name !== "string" || typeof item.type !== "string" ||
          typeof item.definition !== "string" || item.validated !== true ||
          typeof item.deferrable !== "boolean" ||
          typeof item.initiallyDeferred !== "boolean" ||
          typeof item.noInherit !== "boolean" || constraintNames.has(item.name)) {
        throw new TypeError("Invalid frozen expected constraint catalog");
      }
      constraintNames.add(item.name);
    }

    const indexNames = new Set();
    for (const item of relation.indexes) {
      if (!item || !Object.isFrozen(item) ||
          typeof item.name !== "string" || typeof item.definition !== "string" ||
          item.valid !== true || item.ready !== true || item.live !== true ||
          typeof item.uniqueIndex !== "boolean" || typeof item.primaryIndex !== "boolean" ||
          typeof item.exclusionIndex !== "boolean" ||
          typeof item.nullsNotDistinct !== "boolean" || indexNames.has(item.name)) {
        throw new TypeError("Invalid frozen expected index catalog");
      }
      indexNames.add(item.name);
    }
  }
  return [...names];
}

function sameRows(actual, expected, fields, normalizeFields = []) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const key = row => fields.map(field => {
    const value = row[field];
    return normalizeFields.includes(field) ? normalizeCatalogSql(value) : value;
  });
  const left = actual.map(key).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const right = expected.map(key).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return left.every((row, index) => JSON.stringify(row) === JSON.stringify(right[index]));
}

async function verifySchemaCatalog({ client, schema, expected }) {
  if (!client || typeof client.query !== "function" ||
      typeof schema !== "string" || !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new TypeError("A query client and explicit schema name are required");
  }

  const relationNames = assertExpectedCatalog(expected);
  const params = [schema, relationNames];
  const [relations, columns, constraints, indexes] = await Promise.all([
    client.query(CATALOG_QUERIES.relations, params),
    client.query(CATALOG_QUERIES.columns, params),
    client.query(CATALOG_QUERIES.constraints, params),
    client.query(CATALOG_QUERIES.indexes, params)
  ]);

  const expectedRelations = expected.relations.map(item => ({
    name: item.name, kind: item.kind, persistence: item.persistence
  }));
  const expectedColumns = expected.relations.flatMap(relation => relation.columns.map(column => ({
    relation: relation.name,
    name: column.name,
    data_type: column.dataType,
    not_null: column.notNull,
    identity_kind: column.identityKind,
    generated_kind: column.generatedKind,
    default_expression: column.defaultExpression
  })));
  const expectedConstraints = expected.relations.flatMap(relation => relation.constraints.map(item => ({
    relation: relation.name,
    name: item.name,
    type: item.type,
    definition: item.definition,
    validated: item.validated,
    deferrable: item.deferrable,
    initially_deferred: item.initiallyDeferred,
    no_inherit: item.noInherit
  })));
  const expectedIndexes = expected.relations.flatMap(relation => relation.indexes.map(item => ({
    relation: relation.name,
    name: item.name,
    definition: item.definition,
    valid: item.valid,
    ready: item.ready,
    live: item.live,
    unique_index: item.uniqueIndex,
    primary_index: item.primaryIndex,
    exclusion_index: item.exclusionIndex,
    nulls_not_distinct: item.nullsNotDistinct
  })));

  return sameRows(relations.rows, expectedRelations, ["name", "kind", "persistence"]) &&
    sameRows(columns.rows, expectedColumns,
      ["relation", "name", "data_type", "not_null", "identity_kind", "generated_kind", "default_expression"],
      ["default_expression"]) &&
    sameRows(constraints.rows, expectedConstraints,
      ["relation", "name", "type", "definition", "validated", "deferrable", "initially_deferred", "no_inherit"],
      ["definition"]) &&
    sameRows(indexes.rows, expectedIndexes,
      ["relation", "name", "definition", "valid", "ready", "live", "unique_index", "primary_index",
        "exclusion_index", "nulls_not_distinct"], ["definition"]);
}

module.exports = Object.freeze({
  CATALOG_QUERIES,
  normalizeCatalogSql,
  verifySchemaCatalog
});
