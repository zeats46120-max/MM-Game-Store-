"use strict";

const { CATALOG_QUERIES, getStartupProbeDefinition } = require("./startup-probe-registry");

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
        !Array.isArray(relation.sequences) || !Object.isFrozen(relation.sequences) ||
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
          !(column.collation === null || (
            column.collation && Object.isFrozen(column.collation) &&
            typeof column.collation.name === "string" &&
            typeof column.collation.schema === "string" &&
            ["d", "c", "i", "b"].includes(column.collation.provider) &&
            typeof column.collation.deterministic === "boolean"
          )) ||
          columnNames.has(column.name)) {
        throw new TypeError("Invalid frozen expected column catalog");
      }
      columnNames.add(column.name);
    }

    const sequenceNames = new Set();
    for (const sequence of relation.sequences) {
      if (!sequence || !Object.isFrozen(sequence) ||
          typeof sequence.name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(sequence.name) ||
          typeof sequence.column !== "string" || !/^[a-z_][a-z0-9_]*$/.test(sequence.column) ||
          !["smallint", "integer", "bigint"].includes(sequence.dataType) ||
          !["a", "i"].includes(sequence.ownershipKind) ||
          !["startValue", "incrementBy", "minValue", "maxValue", "cacheSize"].every(key =>
            typeof sequence[key] === "string" && /^-?[0-9]+$/.test(sequence[key])) ||
          typeof sequence.cycle !== "boolean" || sequenceNames.has(sequence.name)) {
        throw new TypeError("Invalid frozen expected sequence catalog");
      }
      sequenceNames.add(sequence.name);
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
  // Use one query at a time: pg clients serialize queries, and concurrent
  // query() calls on a single checked-out client are deprecated by node-postgres.
  const relations = await client.query(getStartupProbeDefinition("catalog-relations-v1").query, params);
  const columns = await client.query(getStartupProbeDefinition("catalog-columns-v1").query, params);
  const sequences = await client.query(getStartupProbeDefinition("catalog-sequences-v1").query, params);
  const constraints = await client.query(getStartupProbeDefinition("catalog-constraints-v1").query, params);
  const indexes = await client.query(getStartupProbeDefinition("catalog-indexes-v1").query, params);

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
    default_expression: column.defaultExpression,
    collation_name: column.collation?.name ?? null,
    collation_schema: column.collation?.schema ?? null,
    collation_provider: column.collation?.provider ?? null,
    collation_deterministic: column.collation?.deterministic ?? null
  })));
  const expectedSequences = expected.relations.flatMap(relation => relation.sequences.map(sequence => ({
    name: sequence.name,
    relation: relation.name,
    column_name: sequence.column,
    data_type: sequence.dataType,
    start_value: sequence.startValue,
    increment_by: sequence.incrementBy,
    min_value: sequence.minValue,
    max_value: sequence.maxValue,
    cache_size: sequence.cacheSize,
    cycle: sequence.cycle,
    ownership_kind: sequence.ownershipKind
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
      ["relation", "name", "data_type", "not_null", "identity_kind", "generated_kind", "default_expression",
        "collation_name", "collation_schema", "collation_provider", "collation_deterministic"],
      ["default_expression"]) &&
    sameRows(sequences.rows, expectedSequences,
      ["name", "relation", "column_name", "data_type", "start_value", "increment_by", "min_value",
        "max_value", "cache_size", "cycle", "ownership_kind"]) &&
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
