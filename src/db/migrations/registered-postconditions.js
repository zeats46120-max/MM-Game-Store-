"use strict";

const { assertReadOnlyQuery } = require("./read-only-client");
const { freezePostconditions } = require("./postconditions");

const QUERY_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REGISTRY_FORMAT = "mmgs-code-owned-postcondition-registry-v1";
const MAX_QUERY_DEFINITIONS = 256;
const MAX_QUERY_BYTES = 16 * 1024;

function createPostconditionQueryRegistry(definitions) {
  if (!definitions || typeof definitions !== "object" || Array.isArray(definitions) ||
      Object.getPrototypeOf(definitions) !== Object.prototype) {
    throw new TypeError("Postcondition query registry must be a plain code-owned object");
  }
  const keys = Reflect.ownKeys(definitions);
  if (keys.length < 1 || keys.length > MAX_QUERY_DEFINITIONS ||
      keys.some(key => typeof key !== "string" || !QUERY_ID_PATTERN.test(key))) {
    throw new TypeError("Postcondition query registry must contain stable query IDs only");
  }
  const registry = Object.create(null);
  for (const queryId of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(definitions, queryId);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true || typeof descriptor.value !== "string" ||
        !descriptor.value.trim() || Buffer.byteLength(descriptor.value, "utf8") > MAX_QUERY_BYTES) {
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

function resolveRegisteredPostconditions(probes, registry) {
  if (!registry || typeof registry !== "object" || Object.getPrototypeOf(registry) !== null ||
      !Object.isFrozen(registry)) {
    throw new TypeError("A frozen code-owned postcondition query registry is required");
  }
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
        !Object.prototype.hasOwnProperty.call(registry, probe.queryId)) {
      throw new TypeError("POSTCONDITION_QUERY_ID_UNKNOWN");
    }
    const definition = registry[probe.queryId];
    if (!definition || typeof definition.query !== "string") {
      throw new TypeError("POSTCONDITION_QUERY_REGISTRY_INVALID");
    }
    resolved.push(Object.freeze({
      id: probe.id,
      query: definition.query,
      params: probe.params
    }));
  }
  return freezePostconditions(resolved);
}

async function executeRegisteredPostconditions(client, probes, registry) {
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    throw new TypeError("A checked-out PostgreSQL client with query() and release() is required");
  }
  const resolved = resolveRegisteredPostconditions(probes, registry);
  return require("./postconditions").executePostconditions(client, resolved);
}

module.exports = Object.freeze({
  REGISTRY_FORMAT,
  createPostconditionQueryRegistry,
  resolveRegisteredPostconditions,
  executeRegisteredPostconditions
});
