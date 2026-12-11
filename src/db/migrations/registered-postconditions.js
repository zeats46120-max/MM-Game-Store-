"use strict";

const { assertReadOnlyQuery } = require("./read-only-client");
const { freezePostconditions, executePostconditions } = require("./postconditions");

const QUERY_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REGISTRY_FORMAT = "mmgs-code-owned-postcondition-registry-v1";

function createPostconditionQueryRegistry(definitions) {
  if (!definitions || typeof definitions !== "object" || Array.isArray(definitions) ||
      Object.getPrototypeOf(definitions) !== Object.prototype) {
    throw new TypeError("Postcondition query registry must be a plain code-owned object");
  }
  const keys = Reflect.ownKeys(definitions);
  if (keys.length < 1 || keys.some(key => typeof key !== "string" || !QUERY_ID_PATTERN.test(key))) {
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

// This registry is deliberately constructed inside the trusted module and is
// not replaceable by manifest data or caller-supplied definitions.
const POSTCONDITION_QUERY_REGISTRY = createPostconditionQueryRegistry({
  "relation-present-v1": [
    "SELECT EXISTS (",
    "SELECT 1 FROM pg_catalog.pg_class AS c",
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
    "WHERE n.nspname = $1 AND c.relname = $2",
    "AND c.relkind IN ('r', 'p', 'v', 'm', 'f')",
    ") AS ok"
  ].join(" ")
});

function resolveRegisteredPostconditions(probes) {
  if (!Array.isArray(probes) || probes.length < 1 || !Object.isFrozen(probes)) {
    throw new TypeError("Registered postconditions must be a non-empty frozen array");
  }
  const probeArrayKeys = Reflect.ownKeys(probes);
  if (probeArrayKeys.length !== probes.length + 1 || !probeArrayKeys.includes("length")) {
    throw new TypeError("Registered postconditions must be dense and contain no extra array properties");
  }
  const resolved = [];
  for (let index = 0; index < probes.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(probes, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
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
    if (typeof probe.queryId !== "string" ||
        !Object.prototype.hasOwnProperty.call(POSTCONDITION_QUERY_REGISTRY, probe.queryId)) {
      throw new TypeError("POSTCONDITION_QUERY_ID_UNKNOWN");
    }
    const definition = POSTCONDITION_QUERY_REGISTRY[probe.queryId];
    if (probe.queryId === "relation-present-v1" &&
        (!Array.isArray(probe.params) || probe.params.length !== 2 ||
         typeof probe.params[0] !== "string" ||
         !/^[a-z_][a-z0-9_]{0,62}$/.test(probe.params[0]) ||
         probe.params[0].startsWith("pg_") || probe.params[0] === "information_schema" ||
         typeof probe.params[1] !== "string" ||
         !/^[a-z_][a-z0-9_]{0,62}$/.test(probe.params[1]))) {
      throw new TypeError("POSTCONDITION_RELATION_PARAMS_INVALID");
    }
    resolved.push(Object.freeze({
      id: probe.id,
      query: definition.query,
      params: probe.params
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
