"use strict";

const crypto = require("node:crypto");
const { assertReadOnlyQuery, createReadOnlyClient } = require("./read-only-client");

const POSTCONDITION_FORMAT = "mmgs-postcondition-engine-v1";
const BOOLEAN_OID = 16;
const PROBE_KEYS = Object.freeze(["id", "query", "params"]);
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_PROBES = 256;
const MAX_QUERY_BYTES = 16 * 1024;
const MAX_PARAMS = 64;
const MAX_STRING_PARAM_BYTES = 64 * 1024;

function ownDataObject(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype || !Object.isFrozen(value)) {
    throw new TypeError(label + " must be a frozen plain object");
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length ||
      !keys.every((key, index) => ownKeys[index] === key)) {
    throw new TypeError(label + " contains missing, unsupported, or non-canonical keys");
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError(label + " must contain own enumerable data properties");
    }
  }
}

function freezePostconditions(input) {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype ||
      input.length < 1 || input.length > MAX_PROBES) {
    throw new TypeError("Parsed postconditions must be a non-empty ordinary array within the probe limit");
  }
  const inputKeys = Reflect.ownKeys(input);
  if (inputKeys.length !== input.length + 1 || !inputKeys.includes("length")) {
    throw new TypeError("Parsed postconditions must be dense and contain no extra properties");
  }

  const frozen = [];
  for (let index = 0; index < input.length; index += 1) {
    const itemDescriptor = Object.getOwnPropertyDescriptor(input, String(index));
    if (!itemDescriptor || !Object.prototype.hasOwnProperty.call(itemDescriptor, "value") ||
        itemDescriptor.enumerable !== true) {
      throw new TypeError("Parsed postconditions must contain own data elements");
    }
    const item = itemDescriptor.value;
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        Object.getPrototypeOf(item) !== Object.prototype) {
      throw new TypeError("Parsed postcondition probe must be a plain object");
    }
    const itemKeys = Reflect.ownKeys(item);
    if (itemKeys.length !== PROBE_KEYS.length ||
        PROBE_KEYS.some(key => !itemKeys.includes(key))) {
      throw new TypeError("Parsed postcondition probe contains missing or unsupported keys");
    }
    const values = {};
    for (const key of PROBE_KEYS) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
          descriptor.enumerable !== true) {
        throw new TypeError("Parsed postcondition probe must contain own enumerable data properties");
      }
      values[key] = descriptor.value;
    }
    if (!Array.isArray(values.params) || Object.getPrototypeOf(values.params) !== Array.prototype) {
      throw new TypeError("Parsed postcondition params must be an ordinary array");
    }
    const paramKeys = Reflect.ownKeys(values.params);
    if (paramKeys.length !== values.params.length + 1 || !paramKeys.includes("length") ||
        values.params.length > MAX_PARAMS) {
      throw new TypeError("Parsed postcondition params must be dense and contain no extra properties");
    }
    const params = [];
    for (let paramIndex = 0; paramIndex < values.params.length; paramIndex += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(values.params, String(paramIndex));
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
          descriptor.enumerable !== true) {
        throw new TypeError("Parsed postcondition params must contain own data elements");
      }
      params.push(descriptor.value);
    }
    frozen.push(Object.freeze({
      id: values.id,
      query: values.query,
      params: Object.freeze(params)
    }));
  }
  const result = Object.freeze(frozen);
  validatePostconditions(result);
  return result;
}

function validateParams(params, label) {
  if (!Array.isArray(params) || Object.getPrototypeOf(params) !== Array.prototype ||
      !Object.isFrozen(params) || params.length > MAX_PARAMS) {
    throw new TypeError(label + " must be a frozen parameter array of at most " + MAX_PARAMS + " values");
  }
  const keys = Reflect.ownKeys(params);
  if (keys.length !== params.length + 1 || !keys.includes("length")) {
    throw new TypeError(label + " must be dense and contain no extra properties");
  }
  for (let index = 0; index < params.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(params, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError(label + " must contain only own data elements");
    }
    const value = descriptor.value;
    if (!(value === null || typeof value === "string" || typeof value === "boolean" ||
        (Number.isSafeInteger(value) && !Object.is(value, -0)))) {
      throw new TypeError(label + " values must be strings, booleans, null, or safe integers other than negative zero");
    }
    if (typeof value === "string" && Buffer.byteLength(value, "utf8") > MAX_STRING_PARAM_BYTES) {
      throw new TypeError(label + " string parameter exceeds the byte limit");
    }
  }
}

function validateProbe(probe, index) {
  const label = "Postcondition probe " + index;
  ownDataObject(probe, PROBE_KEYS, label);
  if (typeof probe.id !== "string" || !ID_PATTERN.test(probe.id)) {
    throw new TypeError(label + " ID must use stable kebab-case");
  }
  if (typeof probe.query !== "string" || !probe.query.trim() ||
      Buffer.byteLength(probe.query, "utf8") > MAX_QUERY_BYTES) {
    throw new TypeError(label + " query must be a non-empty SQL string within the byte limit");
  }
  assertReadOnlyQuery(probe.query);
  validateParams(probe.params, label + " params");

  const placeholders = [...probe.query.matchAll(/\$([1-9][0-9]*)/g)]
    .map(match => Number(match[1]));
  const maxPlaceholder = placeholders.length ? Math.max(...placeholders) : 0;
  if (maxPlaceholder !== probe.params.length ||
      Array.from({ length: maxPlaceholder }, (_, index) => index + 1)
        .some(number => !placeholders.includes(number))) {
    throw new TypeError(label + " positional placeholders must match the parameter array exactly");
  }
  return true;
}

function validatePostconditions(postconditions) {
  if (!Array.isArray(postconditions) || Object.getPrototypeOf(postconditions) !== Array.prototype ||
      !Object.isFrozen(postconditions) || postconditions.length < 1 ||
      postconditions.length > MAX_PROBES) {
    throw new TypeError("Postconditions must be a non-empty frozen array within the probe limit");
  }
  const keys = Reflect.ownKeys(postconditions);
  if (keys.length !== postconditions.length + 1 || !keys.includes("length")) {
    throw new TypeError("Postconditions must be dense and contain no extra properties");
  }
  const ids = new Set();
  for (let index = 0; index < postconditions.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(postconditions, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError("Postconditions must contain only own data elements");
    }
    validateProbe(descriptor.value, index);
    if (ids.has(descriptor.value.id)) {
      throw new TypeError("Postcondition probe IDs must be unique");
    }
    ids.add(descriptor.value.id);
  }
  return true;
}

function canonicalPostconditionBytes(postconditions) {
  validatePostconditions(postconditions);
  const canonical = postconditions.map(probe => [probe.id, probe.query, probe.params]);
  return Buffer.from(JSON.stringify([POSTCONDITION_FORMAT, canonical]), "utf8");
}

function computePostconditionChecksum(postconditions) {
  return crypto.createHash("sha256").update(canonicalPostconditionBytes(postconditions)).digest("hex");
}

async function executePostconditions(client, postconditions) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("A read-only PostgreSQL query client is required");
  }
  validatePostconditions(postconditions);
  const readonlyClient = createReadOnlyClient(client);
  for (const probe of postconditions) {
    const result = await readonlyClient.query(probe.query, probe.params);
    if (!Array.isArray(result?.fields) || result.fields.length !== 1 ||
        result.fields[0]?.name !== "ok" || result.fields[0]?.dataTypeID !== BOOLEAN_OID ||
        !Array.isArray(result.rows) || result.rows.length !== 1 ||
        !result.rows[0] || Reflect.ownKeys(result.rows[0]).length !== 1 ||
        result.rows[0].ok !== true) {
      return false;
    }
  }
  return true;
}

module.exports = Object.freeze({
  POSTCONDITION_FORMAT,
  canonicalPostconditionBytes,
  computePostconditionChecksum,
  executePostconditions,
  freezePostconditions,
  validatePostconditions
});
