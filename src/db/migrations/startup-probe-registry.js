"use strict";

const BASELINE_RELATIONS = Object.freeze(["customers", "games", "packages", "orders"]);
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

const CATALOG_QUERIES = Object.freeze({
  relations: [
    "SELECT c.relname AS name, c.relkind AS kind, c.relpersistence AS persistence",
    "FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = ANY($2::text[])",
    "ORDER BY c.relname"
  ].join(" "),
  columns: [
    "SELECT c.relname AS relation, a.attname AS name,",
    "pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,",
    "a.attnotnull AS not_null, a.attidentity AS identity_kind,",
    "a.attgenerated AS generated_kind,",
    "pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expression,",
    "coll.collname AS collation_name, cn.nspname AS collation_schema,",
    "coll.collprovider AS collation_provider, coll.collisdeterministic AS collation_deterministic",
    "FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid",
    "LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = c.oid AND d.adnum = a.attnum",
    "LEFT JOIN pg_catalog.pg_collation AS coll ON coll.oid = a.attcollation",
    "LEFT JOIN pg_catalog.pg_namespace AS cn ON cn.oid = coll.collnamespace",
    "WHERE n.nspname = $1 AND c.relname = ANY($2::text[])",
    "AND a.attnum > 0 AND NOT a.attisdropped",
    "ORDER BY c.relname, a.attnum"
  ].join(" "),
  sequences: [
    "SELECT seq.relname AS name, tbl.relname AS relation, att.attname AS column_name,",
    "pg_catalog.format_type(ps.seqtypid, NULL) AS data_type,",
    "ps.seqstart::text AS start_value, ps.seqincrement::text AS increment_by,",
    "ps.seqmin::text AS min_value, ps.seqmax::text AS max_value,",
    "ps.seqcache::text AS cache_size, ps.seqcycle AS cycle, dep.deptype AS ownership_kind",
    "FROM pg_catalog.pg_class AS seq",
    "JOIN pg_catalog.pg_namespace AS sn ON sn.oid = seq.relnamespace",
    "JOIN pg_catalog.pg_sequence AS ps ON ps.seqrelid = seq.oid",
    "JOIN pg_catalog.pg_depend AS dep ON dep.classid = 'pg_catalog.pg_class'::regclass",
    "AND dep.objid = seq.oid AND dep.refclassid = 'pg_catalog.pg_class'::regclass",
    "AND dep.deptype IN ('a', 'i')",
    "JOIN pg_catalog.pg_class AS tbl ON tbl.oid = dep.refobjid",
    "JOIN pg_catalog.pg_namespace AS tn ON tn.oid = tbl.relnamespace",
    "JOIN pg_catalog.pg_attribute AS att ON att.attrelid = tbl.oid AND att.attnum = dep.refobjsubid",
    "WHERE sn.nspname = $1 AND tn.nspname = $1 AND tbl.relname = ANY($2::text[])",
    "AND seq.relkind = 'S'",
    "ORDER BY tbl.relname, att.attname, seq.relname"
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

const DATA_INVARIANT_QUERY_TEMPLATE = [
  "SELECT pg_catalog.to_regnamespace($1) IS NOT NULL AND pg_catalog.current_schema()::text = $1 AS expected_schema,",
  "  (SELECT COUNT(*) = 2 FROM __TARGET_SCHEMA__.store_settings",
  "   WHERE key IN ('usd_mmk_rate', 'profit_margin_percent')) AS pricing_settings_present,",
  "  (SELECT COUNT(*) = 3 FROM __TARGET_SCHEMA__.supplier_providers",
  "   WHERE code IN ('HEXZ', 'PACKETUP', 'IMOTOP')) AS supplier_slots_present,",
  "  (SELECT COUNT(*) = 2 FROM __TARGET_SCHEMA__.wallet_payment_settings",
  "   WHERE payment_method IN ('KBZPay', 'WavePay')) AS payment_methods_present,",
  "  NOT EXISTS (SELECT 1 FROM __TARGET_SCHEMA__.packages WHERE price_usd IS NULL) AS package_usd_prices_complete,",
  "  NOT EXISTS (",
  "    SELECT 1 FROM __TARGET_SCHEMA__.games AS g",
  "    LEFT JOIN __TARGET_SCHEMA__.game_topup_settings AS s ON s.game_id = g.id",
  "    WHERE s.game_id IS NULL",
  "  ) AS game_topup_settings_complete"
].join(" ");

function quoteTargetSchema(schema) {
  if (typeof schema !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) ||
      schema.startsWith("pg_") || schema === "information_schema") {
    throw new TypeError("An explicit lowercase PostgreSQL schema identifier is required");
  }
  return '"' + schema + '"';
}

const STARTUP_PROBE_QUERY_REGISTRY = Object.freeze({
  "baseline-relations-v1": Object.freeze({ query: BASELINE_QUERY }),
  "catalog-relations-v1": Object.freeze({ query: CATALOG_QUERIES.relations }),
  "catalog-columns-v1": Object.freeze({ query: CATALOG_QUERIES.columns }),
  "catalog-sequences-v1": Object.freeze({ query: CATALOG_QUERIES.sequences }),
  "catalog-constraints-v1": Object.freeze({ query: CATALOG_QUERIES.constraints }),
  "catalog-indexes-v1": Object.freeze({ query: CATALOG_QUERIES.indexes }),
  "startup-data-invariants-v1": Object.freeze({
    buildQuery(schema) {
      return DATA_INVARIANT_QUERY_TEMPLATE.replaceAll("__TARGET_SCHEMA__", quoteTargetSchema(schema));
    }
  })
});

function getStartupProbeDefinition(queryId) {
  if (typeof queryId !== "string" ||
      !Object.prototype.hasOwnProperty.call(STARTUP_PROBE_QUERY_REGISTRY, queryId)) {
    throw new TypeError("STARTUP_PROBE_QUERY_ID_UNKNOWN");
  }
  return STARTUP_PROBE_QUERY_REGISTRY[queryId];
}

module.exports = Object.freeze({
  BASELINE_RELATIONS,
  BASELINE_QUERY,
  CATALOG_QUERIES,
  DATA_INVARIANT_QUERY_TEMPLATE,
  STARTUP_PROBE_QUERY_REGISTRY,
  getStartupProbeDefinition,
  quoteTargetSchema
});
