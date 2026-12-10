"use strict";

const crypto = require("node:crypto");

const CHECKSUM_FORMAT = "mmgs-migration-checksum-v1";
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;
const DESCRIPTOR_KEYS = new Set(["version", "name", "transactional", "payloads", "checksum", "verify"]);

function validatePayloadFields(migration) {
  if (!migration || typeof migration !== "object" || Array.isArray(migration)) {
    throw new TypeError("Migration descriptor must be an object");
  }
  if (!Number.isSafeInteger(migration.version) || migration.version < 1) {
    throw new TypeError("Migration version must be a positive safe integer");
  }
  if (typeof migration.name !== "string" || !NAME_PATTERN.test(migration.name)) {
    throw new TypeError("Migration name must use stable kebab-case");
  }
  if (typeof migration.transactional !== "boolean") {
    throw new TypeError("Migration transaction mode must be explicit");
  }
  if (!Array.isArray(migration.payloads) || migration.payloads.length < 1 ||
      migration.payloads.some(payload => typeof payload !== "string" || payload.trim().length < 1)) {
    throw new TypeError("Migration payloads must be a non-empty array of SQL strings");
  }
}

function canonicalMigrationBytes(migration) {
  validatePayloadFields(migration);
  return Buffer.from(JSON.stringify([
    CHECKSUM_FORMAT,
    migration.version,
    migration.name,
    migration.transactional,
    migration.payloads
  ]), "utf8");
}

function computeMigrationChecksum(migration) {
  return crypto.createHash("sha256").update(canonicalMigrationBytes(migration)).digest("hex");
}

function validateMigrationManifest(manifest) {
  if (!Array.isArray(manifest) || manifest.length < 1 || !Object.isFrozen(manifest)) {
    throw new TypeError("Migration manifest must be a non-empty frozen array");
  }

  const versions = new Set();
  const names = new Set();
  let previousVersion = 0;

  for (const migration of manifest) {
    validatePayloadFields(migration);
    if (!Object.isFrozen(migration) || !Object.isFrozen(migration.payloads)) {
      throw new TypeError("Migration descriptors and payload arrays must be frozen");
    }
    for (const key of Reflect.ownKeys(migration)) {
      if (typeof key !== "string" || !DESCRIPTOR_KEYS.has(key)) {
        throw new TypeError("Migration descriptor contains an unsupported field");
      }
    }
    if (typeof migration.verify !== "function") {
      throw new TypeError("Migration verify(client) postcondition callback is required");
    }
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

module.exports = Object.freeze({
  canonicalMigrationBytes,
  computeMigrationChecksum,
  validateMigrationManifest
});
