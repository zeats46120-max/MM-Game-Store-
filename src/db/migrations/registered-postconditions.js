"use strict";

const { assertReadOnlyQuery } = require("./read-only-client");
const { freezePostconditions, executePostconditions } = require("./postconditions");

const REGISTRY_FORMAT = "mmgs-code-owned-postcondition-registry-v2";
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const SYSTEM_SCHEMA = value => value.startsWith("pg_") || value === "information_schema";

function createPostconditionQueryRegistry(definitions) {
  if (!definitions || typeof definitions !== "object" || Array.isArray(definitions) ||
      Object.getPrototypeOf(definitions) !== Object.prototype) {
    throw new TypeError("Postcondition query registry must be a plain code-owned object");
  }
  const keys = Reflect.ownKeys(definitions);
  if (keys.length < 1 || keys.some(key => typeof key !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key))) {
    throw new TypeError("Postcondition query registry must contain stable query IDs only");
  }
  const registry = Object.create(null);
  for (const queryId of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(definitions, queryId);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true || typeof descriptor.value !== "string" ||
        !descriptor.value.trim()) {
      throw new TypeError("Postcondition registry entries must be own SQL string values");
    }
    assertReadOnlyQuery(descriptor.value);
    Object.defineProperty(registry, queryId, {
      value: Object.freeze({ query: descriptor.value }),
      enumerable: true,
      writable: false,
      configurable: false
    });
  }
  return Object.freeze(registry);
}

const POSTCONDITION_QUERY_REGISTRY = createPostconditionQueryRegistry({
  "relation-present-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = $2",
    "AND c.relkind IN ('r', 'p', 'v', 'm', 'f')",
    ") AS ok"
  ].join(" "),
  "relation-shape-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = $2",
    "AND c.relkind = $3 AND c.relpersistence = $4",
    ") AS ok"
  ].join(" "),
  "column-definition-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid",
    "LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = c.oid AND d.adnum = a.attnum",
    "LEFT JOIN pg_catalog.pg_collation AS coll ON coll.oid = a.attcollation",
    "LEFT JOIN pg_catalog.pg_namespace AS cn ON cn.oid = coll.collnamespace",
    "WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3",
    "AND a.attnum > 0 AND NOT a.attisdropped",
    "AND pg_catalog.format_type(a.atttypid, a.atttypmod) = $4",
    "AND a.attnotnull = $5 AND a.attidentity = $6 AND a.attgenerated = $7",
    "AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) IS NOT DISTINCT FROM $8",
    "AND coll.collname IS NOT DISTINCT FROM $9",
    "AND cn.nspname IS NOT DISTINCT FROM $10",
    "AND coll.collprovider IS NOT DISTINCT FROM $11",
    "AND coll.collisdeterministic IS NOT DISTINCT FROM $12",
    ") AS ok"
  ].join(" "),
  "constraint-definition-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_constraint AS con",
    "JOIN pg_catalog.pg_class AS c ON c.oid = con.conrelid",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = $2 AND con.conname = $3",
    "AND con.contype = $4",
    "AND pg_catalog.pg_get_constraintdef(con.oid, true) = $5",
    "AND con.convalidated = $6 AND con.condeferrable = $7",
    "AND con.condeferred = $8 AND con.connoinherit = $9",
    ") AS ok"
  ].join(" "),
  "index-definition-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_index AS ix",
    "JOIN pg_catalog.pg_class AS t ON t.oid = ix.indrelid",
    "JOIN pg_catalog.pg_class AS i ON i.oid = ix.indexrelid",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = t.relnamespace",
    "WHERE n.nspname = $1 AND t.relname = $2 AND i.relname = $3",
    "AND pg_catalog.pg_get_indexdef(ix.indexrelid, 0, true) = $4",
    "AND ix.indisvalid = $5 AND ix.indisready = $6 AND ix.indislive = $7",
    "AND ix.indisunique = $8 AND ix.indisprimary = $9",
    "AND ix.indisexclusion = $10 AND ix.indnullsnotdistinct = $11",
    ") AS ok"
  ].join(" "),
  "owned-sequence-definition-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_class AS seq",
    "JOIN pg_catalog.pg_namespace AS sn ON sn.oid = seq.relnamespace",
    "JOIN pg_catalog.pg_sequence AS ps ON ps.seqrelid = seq.oid",
    "JOIN pg_catalog.pg_depend AS dep ON dep.classid = 'pg_catalog.pg_class'::regclass",
    "AND dep.objid = seq.oid AND dep.refclassid = 'pg_catalog.pg_class'::regclass",
    "AND dep.deptype IN ('a', 'i')",
    "JOIN pg_catalog.pg_class AS tbl ON tbl.oid = dep.refobjid",
    "JOIN pg_catalog.pg_namespace AS tn ON tn.oid = tbl.relnamespace",
    "JOIN pg_catalog.pg_attribute AS att ON att.attrelid = tbl.oid AND att.attnum = dep.refobjsubid",
    "WHERE sn.nspname = $1 AND tn.nspname = $1 AND tbl.relname = $2",
    "AND att.attname = $3 AND seq.relname = $4 AND seq.relkind = 'S'",
    "AND pg_catalog.format_type(ps.seqtypid, NULL) = $5",
    "AND ps.seqstart::text = $6 AND ps.seqincrement::text = $7",
    "AND ps.seqmin::text = $8 AND ps.seqmax::text = $9",
    "AND ps.seqcache::text = $10 AND ps.seqcycle = $11 AND dep.deptype = $12",
    ") AS ok"
  ].join(" "),
  "startup-data-invariants-v1": [
    "SELECT (",
    "pg_catalog.current_schema()::text = $1",
    "AND (SELECT COUNT(*) = 2 FROM store_settings",
    "WHERE key IN ('usd_mmk_rate', 'profit_margin_percent'))",
    "AND (SELECT COUNT(*) = 3 FROM supplier_providers",
    "WHERE code IN ('HEXZ', 'PACKETUP', 'IMOTOP'))",
    "AND (SELECT COUNT(*) = 2 FROM wallet_payment_settings",
    "WHERE payment_method IN ('KBZPay', 'WavePay'))",
    "AND NOT EXISTS (SELECT 1 FROM packages WHERE price_usd IS NULL)",
    "AND NOT EXISTS (SELECT 1 FROM games AS g",
    "LEFT JOIN game_topup_settings AS s ON s.game_id = g.id",
    "WHERE s.game_id IS NULL)",
    ") AS ok"
  ].join(" ")
});

function snapshotParams(value) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      !Object.isFrozen(value)) {
    throw new TypeError("Registered postcondition params must be a frozen ordinary array");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1 || !keys.includes("length") || value.length > 64) {
    throw new TypeError("Registered postcondition params must be dense and contain no extra properties");
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError("Registered postcondition params must contain own data elements");
    }
    result.push(descriptor.value);
  }
  return result;
}

function validSchema(value) {
  return typeof value === "string" && IDENTIFIER.test(value) && !SYSTEM_SCHEMA(value);
}

function validRelation(value) {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function validateQueryParams(queryId, params) {
  const schemaRelation = () => params.length >= 2 && validSchema(params[0]) && validRelation(params[1]);
  switch (queryId) {
    case "relation-present-v1":
      if (params.length !== 2 || !schemaRelation()) break;
      return;
    case "relation-shape-v1":
      if (params.length !== 4 || !schemaRelation() ||
          !["r", "p", "v", "m", "f", "S"].includes(params[2]) ||
          !["p", "u", "t", "x"].includes(params[3])) break;
      return;
    case "column-definition-v1":
      if (params.length !== 12 || !schemaRelation() || !validRelation(params[2]) ||
          typeof params[3] !== "string" || !params[3] ||
          typeof params[4] !== "boolean" ||
          !["", "a", "d"].includes(params[5]) ||
          !["", "s", "v"].includes(params[6]) ||
          !(params[7] === null || typeof params[7] === "string") ||
          !(params[8] === null || typeof params[8] === "string") ||
          !(params[9] === null || typeof params[9] === "string") ||
          !(params[10] === null || typeof params[10] === "string") ||
          !(params[11] === null || typeof params[11] === "boolean")) break;
      return;
    case "constraint-definition-v1":
      if (params.length !== 9 || !schemaRelation() || !validRelation(params[2]) ||
          !["c", "f", "n", "p", "u", "t", "x"].includes(params[3]) ||
          typeof params[4] !== "string" || !params[4] ||
          params.slice(5).some(value => typeof value !== "boolean")) break;
      return;
    case "index-definition-v1":
      if (params.length !== 11 || !schemaRelation() || !validRelation(params[2]) ||
          typeof params[3] !== "string" || !params[3] ||
          params.slice(4).some(value => typeof value !== "boolean")) break;
      return;
    case "owned-sequence-definition-v1":
      if (params.length !== 12 || !schemaRelation() || !validRelation(params[2]) ||
          !validRelation(params[3]) || typeof params[4] !== "string" || !params[4] ||
          params.slice(5, 10).some(value => typeof value !== "string" || !/^-?[0-9]+$/.test(value)) ||
          typeof params[10] !== "boolean" || !["a", "i"].includes(params[11])) break;
      return;
    case "startup-data-invariants-v1":
      if (params.length !== 1 || !validSchema(params[0])) break;
      return;
    default:
      throw new TypeError("POSTCONDITION_QUERY_ID_UNKNOWN");
  }
  throw new TypeError("POSTCONDITION_PARAMS_INVALID");
}

function resolveRegisteredPostconditions(probes) {
  if (!Array.isArray(probes) || Object.getPrototypeOf(probes) !== Array.prototype ||
      probes.length < 1 || !Object.isFrozen(probes)) {
    throw new TypeError("Registered postconditions must be a non-empty frozen ordinary array");
  }
  const probeArrayKeys = Reflect.ownKeys(probes);
  if (probeArrayKeys.length !== probes.length + 1 || !probeArrayKeys.includes("length")) {
    throw new TypeError("Registered postconditions must be dense and contain no extra array properties");
  }
  const resolved = [];
  for (let index = 0; index < probes.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(probes, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError("Registered postconditions must be dense own-data arrays");
    }
    const probe = descriptor.value;
    if (!probe || typeof probe !== "object" || Array.isArray(probe) ||
        Object.getPrototypeOf(probe) !== Object.prototype || !Object.isFrozen(probe)) {
      throw new TypeError("Registered postcondition probe must be a frozen plain object");
    }
    const keys = Reflect.ownKeys(probe);
    if (keys.length !== 3 || !["id", "queryId", "params"].every(key => keys.includes(key))) {
      throw new TypeError("Registered postcondition probe must contain only id, queryId and params");
    }
    for (const key of keys) {
      const property = Object.getOwnPropertyDescriptor(probe, key);
      if (!property || !Object.prototype.hasOwnProperty.call(property, "value") ||
          property.enumerable !== true) {
        throw new TypeError("Registered postcondition probe must contain own enumerable data properties");
      }
    }
    const id = Object.getOwnPropertyDescriptor(probe, "id").value;
    const queryId = Object.getOwnPropertyDescriptor(probe, "queryId").value;
    const params = snapshotParams(Object.getOwnPropertyDescriptor(probe, "params").value);
    if (typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw new TypeError("Registered postcondition ID must use stable kebab-case");
    }
    if (typeof queryId !== "string" ||
        !Object.prototype.hasOwnProperty.call(POSTCONDITION_QUERY_REGISTRY, queryId)) {
      throw new TypeError("POSTCONDITION_QUERY_ID_UNKNOWN");
    }
    validateQueryParams(queryId, params);
    resolved.push(Object.freeze({
      id,
      query: POSTCONDITION_QUERY_REGISTRY[queryId].query,
      params: Object.freeze(params)
    }));
  }
  return freezePostconditions(resolved);
}

async function executeRegisteredPostconditions(client, probes) {
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    throw new TypeError("A checked-out PostgreSQL client with query() and release() is required");
  }
  const resolved = resolveRegisteredPostconditions(probes);
  return executePostconditions(client, resolved);
}

module.exports = Object.freeze({
  REGISTRY_FORMAT,
  POSTCONDITION_QUERY_REGISTRY,
  resolveRegisteredPostconditions,
  executeRegisteredPostconditions
});
