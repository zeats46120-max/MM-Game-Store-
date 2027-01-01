"use strict";

const crypto = require("node:crypto");
const {
  POSTCONDITION_FORMAT,
  validatePostconditions
} = require("./postconditions");
const {
  REGISTRY_FORMAT,
  resolveRegisteredPostconditions
} = require("./registered-postconditions");

const CHECKSUM_FORMAT = "mmgs-migration-checksum-v2";
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;
const DESCRIPTOR_KEYS = new Set([
  "version", "name", "transactional", "payloads", "postconditions", "checksum"
]);
const REQUIRED_DESCRIPTOR_KEYS = Object.freeze([
  "version", "name", "transactional", "payloads", "postconditions", "checksum"
]);

function assertPlainDataProperties(value, requiredKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(label + " must be a plain object");
  }
  for (const key of requiredKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError(label + " must contain own enumerable data properties");
    }
  }
}

function validateDenseArray(array, label, requireFrozen) {
  if (!Array.isArray(array) || Object.getPrototypeOf(array) !== Array.prototype ||
      array.length < 1 || (requireFrozen && !Object.isFrozen(array))) {
    throw new TypeError(label + (requireFrozen
      ? " must be a non-empty frozen array with an ordinary prototype"
      : " must be a non-empty ordinary array"));
  }

  const keys = Reflect.ownKeys(array);
  if (keys.length !== array.length + 1 || !keys.includes("length")) {
    throw new TypeError(label + " must not contain holes or extra properties");
  }
  for (let index = 0; index < array.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError(label + " must be dense and contain only data elements");
    }
  }
}

function validatePayloadFields(migration) {
  assertPlainDataProperties(
    migration,
    ["version", "name", "transactional", "payloads"],
    "Migration descriptor"
  );
  if (!Number.isSafeInteger(migration.version) || migration.version < 1) {
    throw new TypeError("Migration version must be a positive safe integer");
  }
  if (typeof migration.name !== "string" || !NAME_PATTERN.test(migration.name)) {
    throw new TypeError("Migration name must use stable kebab-case");
  }
  if (typeof migration.transactional !== "boolean") {
    throw new TypeError("Migration transaction mode must be explicit");
  }
  validateDenseArray(migration.payloads, "Migration payloads", false);
  if (migration.payloads.some(payload => typeof payload !== "string" || payload.trim().length < 1)) {
    throw new TypeError("Migration payloads must be a non-empty array of SQL strings");
  }
}

const MAX_MANIFEST_JSON_BYTES = 4 * 1024 * 1024;

function deepFreezeJson(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeJson(item);
    return Object.freeze(value);
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreezeJson(value[key]);
    return Object.freeze(value);
  }
  return value;
}

function parseMigrationManifestJson(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 2 ||
      bytes.length > MAX_MANIFEST_JSON_BYTES) {
    throw new TypeError("Migration manifest must be a bounded UTF-8 Buffer");
  }
  const sourceBytes = Buffer.from(bytes);
  const text = sourceBytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(sourceBytes)) {
    throw new TypeError("MIGRATION_MANIFEST_JSON_INVALID_UTF8");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError("MIGRATION_MANIFEST_JSON_INVALID");
  }
  const canonicalBytes = Buffer.from(JSON.stringify(parsed), "utf8");
  if (!canonicalBytes.equals(sourceBytes)) {
    throw new TypeError("MIGRATION_MANIFEST_JSON_NOT_CANONICAL");
  }

  const manifest = deepFreezeJson(parsed);
  validateMigrationManifest(manifest);
  return manifest;
}

function canonicalMigrationBytes(migration) {
  validatePayloadFields(migration);
  assertPlainDataProperties(
    migration,
    ["version", "name", "transactional", "payloads", "postconditions"],
    "Migration checksum descriptor"
  );
  const checksumKeys = new Set([
    "version", "name", "transactional", "payloads", "postconditions", "checksum"
  ]);
  const ownKeys = Reflect.ownKeys(migration);
  for (const key of ownKeys) {
    if (typeof key !== "string" || !checksumKeys.has(key)) {
      throw new TypeError("Migration checksum descriptor contains an unsupported field");
    }
  }
  const expectedKeys = ownKeys.includes("checksum")
    ? REQUIRED_DESCRIPTOR_KEYS
    : REQUIRED_DESCRIPTOR_KEYS.slice(0, -1);
  if (ownKeys.length !== expectedKeys.length ||
      !expectedKeys.every((key, index) => ownKeys[index] === key)) {
    throw new TypeError("Migration checksum descriptor keys must use canonical order");
  }
  for (const key of ownKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(migration, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError("Migration checksum descriptor must contain own enumerable data properties");
    }
  }
  validatePostconditions(migration.postconditions);
  const postconditions = migration.postconditions.map(probe => [
    probe.id,
    probe.query,
    probe.params
  ]);
  return Buffer.from(JSON.stringify([
    CHECKSUM_FORMAT,
    POSTCONDITION_FORMAT,
    migration.version,
    migration.name,
    migration.transactional,
    migration.payloads,
    postconditions
  ]), "utf8");
}

function computeMigrationChecksum(migration) {
  return crypto.createHash("sha256").update(canonicalMigrationBytes(migration)).digest("hex");
}

function validateMigrationManifest(manifest) {
  validateDenseArray(manifest, "Migration manifest", true);

  const versions = new Set();
  const names = new Set();
  let previousVersion = 0;

  for (const migration of manifest) {
    validatePayloadFields(migration);
    if (!Object.isFrozen(migration)) {
      throw new TypeError("Migration descriptors and payload arrays must be frozen");
    }
    assertPlainDataProperties(migration, REQUIRED_DESCRIPTOR_KEYS, "Migration descriptor");
    for (const key of Reflect.ownKeys(migration)) {
      if (typeof key !== "string" || !DESCRIPTOR_KEYS.has(key)) {
        throw new TypeError("Migration descriptor contains an unsupported field");
      }
    }
    if (Reflect.ownKeys(migration).length !== REQUIRED_DESCRIPTOR_KEYS.length ||
        !Object.isFrozen(migration.payloads)) {
      throw new TypeError("Migration descriptors and payload arrays must be frozen and complete");
    }
    validateDenseArray(migration.payloads, "Migration payloads", true);
    validatePostconditions(migration.postconditions);
    if (!CHECKSUM_PATTERN.test(migration.checksum || "")) {
      throw new TypeError("Migration checksum must be lowercase SHA-256 hex");
    }
    if (versions.has(migration.version) || names.has(migration.name)) {
      throw new TypeError("Migration versions and names must be unique");
    }
    if (migration.version <= previousVersion) {
      throw new TypeError("Migration manifest must be in strictly ascending version order");
    }
    if (computeMigrationChecksum(migration) !== migration.checksum) {
      throw new TypeError("Migration checksum does not match its canonical payload");
    }
    versions.add(migration.version);
    names.add(migration.name);
    previousVersion = migration.version;
  }

  return true;
}

const REGISTERED_CHECKSUM_FORMAT = "mmgs-migration-checksum-v3";

function canonicalRegisteredMigrationBytes(migration) {
  validatePayloadFields(migration);
  assertPlainDataProperties(
    migration,
    ["version", "name", "transactional", "payloads", "postconditions"],
    "Registered migration checksum descriptor"
  );
  const ownKeys = Reflect.ownKeys(migration);
  const expectedKeys = ownKeys.includes("checksum")
    ? REQUIRED_DESCRIPTOR_KEYS
    : REQUIRED_DESCRIPTOR_KEYS.slice(0, -1);
  if (ownKeys.length !== expectedKeys.length ||
      !expectedKeys.every((key, index) => ownKeys[index] === key)) {
    throw new TypeError("Registered migration checksum descriptor keys must use canonical order");
  }
  for (const key of ownKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(migration, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
        descriptor.enumerable !== true) {
      throw new TypeError("Registered migration descriptor must contain own enumerable data properties");
    }
  }
  resolveRegisteredPostconditions(migration.postconditions);
  const postconditions = migration.postconditions.map(probe => [
    Object.getOwnPropertyDescriptor(probe, "id").value,
    Object.getOwnPropertyDescriptor(probe, "queryId").value,
    Object.getOwnPropertyDescriptor(probe, "params").value
  ]);
  return Buffer.from(JSON.stringify([
    REGISTERED_CHECKSUM_FORMAT,
    REGISTRY_FORMAT,
    migration.version,
    migration.name,
    migration.transactional,
    migration.payloads,
    postconditions
  ]), "utf8");
}

function computeRegisteredMigrationChecksum(migration) {
  return crypto.createHash("sha256")
    .update(canonicalRegisteredMigrationBytes(migration))
    .digest("hex");
}

function validateRegisteredMigrationManifest(manifest) {
  validateDenseArray(manifest, "Registered migration manifest", true);
  const versions = new Set();
  const names = new Set();
  let previousVersion = 0;
  for (const migration of manifest) {
    validatePayloadFields(migration);
    if (!Object.isFrozen(migration)) {
      throw new TypeError("Registered migration descriptors and payload arrays must be frozen");
    }
    assertPlainDataProperties(migration, REQUIRED_DESCRIPTOR_KEYS, "Registered migration descriptor");
    for (const key of Reflect.ownKeys(migration)) {
      if (typeof key !== "string" || !DESCRIPTOR_KEYS.has(key)) {
        throw new TypeError("Registered migration descriptor contains an unsupported field");
      }
    }
    if (Reflect.ownKeys(migration).length !== REQUIRED_DESCRIPTOR_KEYS.length ||
        !Object.isFrozen(migration.payloads) || !Object.isFrozen(migration.postconditions)) {
      throw new TypeError("Registered migration descriptors, payloads, and postconditions must be frozen and complete");
    }
    validateDenseArray(migration.payloads, "Registered migration payloads", true);
    resolveRegisteredPostconditions(migration.postconditions);
    if (!CHECKSUM_PATTERN.test(migration.checksum || "")) {
      throw new TypeError("Registered migration checksum must be lowercase SHA-256 hex");
    }
    if (versions.has(migration.version) || names.has(migration.name)) {
      throw new TypeError("Registered migration versions and names must be unique");
    }
    if (migration.version <= previousVersion) {
      throw new TypeError("Registered migration manifest must be in strictly ascending version order");
    }
    if (computeRegisteredMigrationChecksum(migration) !== migration.checksum) {
      throw new TypeError("Registered migration checksum does not match its canonical payload");
    }
    versions.add(migration.version);
    names.add(migration.name);
    previousVersion = migration.version;
  }
  return true;
}

function parseRegisteredMigrationManifestJson(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 2 ||
      bytes.length > MAX_MANIFEST_JSON_BYTES) {
    throw new TypeError("Registered migration manifest must be a bounded UTF-8 Buffer");
  }
  const sourceBytes = Buffer.from(bytes);
  const text = sourceBytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(sourceBytes)) {
    throw new TypeError("REGISTERED_MIGRATION_MANIFEST_JSON_INVALID_UTF8");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError("REGISTERED_MIGRATION_MANIFEST_JSON_INVALID");
  }
  if (!Buffer.from(JSON.stringify(parsed), "utf8").equals(sourceBytes)) {
    throw new TypeError("REGISTERED_MIGRATION_MANIFEST_JSON_NOT_CANONICAL");
  }
  const manifest = deepFreezeJson(parsed);
  validateRegisteredMigrationManifest(manifest);
  return manifest;
}

module.exports = Object.freeze({
  REGISTERED_CHECKSUM_FORMAT,
  canonicalRegisteredMigrationBytes,
  computeRegisteredMigrationChecksum,
  parseRegisteredMigrationManifestJson,
  validateRegisteredMigrationManifest,
  canonicalMigrationBytes,
  parseMigrationManifestJson,
  computeMigrationChecksum,
  validateMigrationManifest
});
