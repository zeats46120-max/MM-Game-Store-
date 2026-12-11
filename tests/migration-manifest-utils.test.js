"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  canonicalMigrationBytes,
  computeMigrationChecksum,
  parseMigrationManifestJson,
  validateMigrationManifest
} = require("../src/db/migrations/manifest-utils");

function makeMigration(version, name, payloads = ["CREATE TABLE sample (id INTEGER)"], transactional = true) {
  const migration = {
    version,
    name,
    transactional,
    payloads: Object.freeze([...payloads]),
    postconditions: Object.freeze([
      Object.freeze({ id: "schema-probe", query: "SELECT true AS ok", params: Object.freeze([]) })
    ])
  };
  return Object.freeze({
    ...migration,
    checksum: computeMigrationChecksum(migration)
  });
}

test("migration checksum is deterministic and covers version, name, transaction mode, and exact SQL bytes", () => {
  const base = {
    version: 1,
    name: "sample-schema",
    transactional: true,
    payloads: ["CREATE TABLE sample (id INTEGER)"],
    postconditions: Object.freeze([
      Object.freeze({ id: "schema-probe", query: "SELECT true AS ok", params: Object.freeze([]) })
    ])
  };
  const checksum = computeMigrationChecksum(base);
  assert.throws(() => computeMigrationChecksum({ ...base, verify: async () => true }), /unsupported field/);
  assert.throws(() => computeMigrationChecksum({
    name: base.name,
    version: base.version,
    transactional: base.transactional,
    payloads: base.payloads,
    postconditions: base.postconditions
  }), /canonical order/);
  assert.equal(checksum, computeMigrationChecksum(base));
  assert.match(checksum, /^[a-f0-9]{64}$/);
  assert.notEqual(checksum, computeMigrationChecksum({ ...base, version: 2 }));
  assert.notEqual(checksum, computeMigrationChecksum({ ...base, name: "sample-schema-next" }));
  assert.notEqual(checksum, computeMigrationChecksum({ ...base, transactional: false }));
  assert.notEqual(checksum, computeMigrationChecksum({
    ...base,
    payloads: ["CREATE TABLE sample (id INTEGER);"]
  }));
  assert.notEqual(checksum, computeMigrationChecksum({
    ...base,
    postconditions: Object.freeze([
      Object.freeze({ id: "schema-probe", query: "SELECT false AS ok", params: Object.freeze([]) })
    ])
  }));
  assert.equal(canonicalMigrationBytes(base).toString("utf8").includes("mmgs-migration-checksum-v2"), true);
});

test("canonical manifest JSON bytes parse into a deeply frozen validated manifest", () => {
  const item = makeMigration(1, "json-loaded-schema");
  const bytes = Buffer.from(JSON.stringify([item]), "utf8");
  const manifest = parseMigrationManifestJson(bytes);
  bytes.fill(0);
  assert.equal(validateMigrationManifest(manifest), true);
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(Object.isFrozen(manifest[0]), true);
  assert.equal(Object.isFrozen(manifest[0].payloads), true);
  assert.equal(Object.isFrozen(manifest[0].postconditions), true);
  assert.equal(Object.isFrozen(manifest[0].postconditions[0]), true);
  assert.equal(Object.isFrozen(manifest[0].postconditions[0].params), true);
});

test("manifest JSON loader rejects non-canonical bytes, duplicate keys, invalid UTF-8, and oversized input", () => {
  const item = makeMigration(1, "json-strict-schema");
  const pretty = Buffer.from(JSON.stringify([item], null, 2), "utf8");
  assert.throws(() => parseMigrationManifestJson(pretty), /MIGRATION_MANIFEST_JSON_NOT_CANONICAL/);
  const reordered = {
    name: item.name,
    version: item.version,
    transactional: item.transactional,
    payloads: item.payloads,
    postconditions: item.postconditions,
    checksum: item.checksum
  };
  assert.throws(
    () => parseMigrationManifestJson(Buffer.from(JSON.stringify([reordered]), "utf8")),
    /canonical order/
  );
  assert.throws(
    () => parseMigrationManifestJson(Buffer.from('[{"version":1,"version":2}]', "utf8")),
    /MIGRATION_MANIFEST_JSON_NOT_CANONICAL/
  );
  assert.throws(() => parseMigrationManifestJson(Buffer.from([0xff, 0xfe])), /INVALID_UTF8/);
  assert.throws(() => parseMigrationManifestJson(Buffer.alloc(4 * 1024 * 1024 + 1)), /bounded UTF-8 Buffer/);
});

test("manifest validator accepts frozen, ordered descriptors with matching checksums", () => {
  const manifest = Object.freeze([
    makeMigration(1, "sample-schema"),
    makeMigration(2, "sample-seed", ["INSERT INTO sample(id) VALUES(1)"], true)
  ]);
  assert.equal(validateMigrationManifest(manifest), true);
});

test("manifest validator rejects mutable manifests and descriptors", () => {
  const valid = makeMigration(1, "sample-schema");
  assert.throws(() => validateMigrationManifest([valid]), /frozen array/);
  const mutablePayloads = ["CREATE TABLE sample (id INTEGER)"];
  const mutableDescriptor = Object.freeze({
    version: 1,
    name: "sample-schema",
    transactional: true,
    payloads: mutablePayloads,
    postconditions: valid.postconditions,
    checksum: valid.checksum
  });
  assert.throws(() => validateMigrationManifest(Object.freeze([mutableDescriptor])), /payload arrays must be frozen/);
});

test("manifest validator rejects duplicate IDs/names and non-ascending versions", () => {
  const first = makeMigration(1, "sample-schema");
  const duplicateVersion = makeMigration(1, "sample-seed");
  const duplicateName = makeMigration(2, "sample-schema");
  const descending = makeMigration(3, "sample-next");
  assert.throws(() => validateMigrationManifest(Object.freeze([first, duplicateVersion])), /must be unique/);
  assert.throws(() => validateMigrationManifest(Object.freeze([first, duplicateName])), /must be unique/);
  assert.throws(() => validateMigrationManifest(Object.freeze([descending, makeMigration(2, "sample-old")])), /ascending version order/);
});

test("manifest validator rejects checksum drift, missing declarative probes, and malformed fields", () => {
  const valid = makeMigration(1, "sample-schema");
  const drifted = Object.freeze({ ...valid, payloads: Object.freeze(["DROP TABLE sample"]) });
  assert.throws(() => validateMigrationManifest(Object.freeze([drifted])), /checksum does not match/);
  const noPostconditions = Object.freeze({ ...valid, postconditions: undefined });
  assert.throws(() => validateMigrationManifest(Object.freeze([noPostconditions])), /Postconditions must be a non-empty frozen array/);
  assert.throws(() => computeMigrationChecksum({
    version: 0,
    name: "bad name",
    transactional: true,
    payloads: []
  }), /positive safe integer/);
  assert.throws(() => computeMigrationChecksum({
    version: 1,
    name: "Bad_Name",
    transactional: true,
    payloads: ["SELECT 1"]
  }), /stable kebab-case/);
  assert.throws(() => computeMigrationChecksum({
    version: 1,
    name: "sample",
    transactional: "true",
    payloads: ["SELECT 1"]
  }), /transaction mode must be explicit/);
  assert.throws(() => computeMigrationChecksum({
    version: 1,
    name: "sample",
    transactional: true,
    payloads: ["   "]
  }), /non-empty array of SQL strings/);
});

test("manifest validator rejects executable callbacks and unknown descriptor fields", () => {
  const valid = makeMigration(1, "sample-schema");
  const executableCallback = Object.freeze({ ...valid, verify: async () => true });
  assert.throws(
    () => validateMigrationManifest(Object.freeze([executableCallback])),
    /unsupported field/
  );
});


test("manifest validation rejects sparse payload arrays instead of hashing implicit null entries", () => {
  const sparsePayloads = new Array(1);
  assert.throws(() => computeMigrationChecksum({
    version: 1,
    name: "sparse-payload",
    transactional: true,
    payloads: sparsePayloads
  }), /holes or extra properties/);
});

test("manifest validation rejects payload arrays with unchecksummed custom properties", () => {
  const payloads = ["SELECT 1"];
  Object.defineProperty(payloads, "extra", { value: "not checksummed", enumerable: true });
  assert.throws(() => computeMigrationChecksum({
    version: 1,
    name: "extra-payload-property",
    transactional: true,
    payloads
  }), /holes or extra properties/);
});

test("manifest validation rejects accessor-backed descriptor fields", () => {
  const descriptor = {
    name: "accessor-schema",
    transactional: true,
    payloads: Object.freeze(["SELECT 1"]),
    postconditions: Object.freeze([
      Object.freeze({ id: "schema-probe", query: "SELECT true AS ok", params: Object.freeze([]) })
    ])
  };
  Object.defineProperty(descriptor, "version", {
    enumerable: true,
    get() {
      throw new Error("descriptor getter must not run");
    }
  });
  Object.defineProperty(descriptor, "checksum", {
    enumerable: true,
    value: "0".repeat(64)
  });
  Object.freeze(descriptor);
  assert.throws(() => validateMigrationManifest(Object.freeze([descriptor])), /own enumerable data properties/);
});

test("manifest validation rejects sparse frozen manifest arrays", () => {
  const sparseManifest = new Array(1);
  Object.freeze(sparseManifest);
  assert.throws(() => validateMigrationManifest(sparseManifest), /holes or extra properties/);
});


test("manifest validation rejects a non-enumerable postconditions descriptor", () => {
  const valid = makeMigration(1, "non-enumerable-verifier");
  const descriptor = {
    version: valid.version,
    name: valid.name,
    transactional: valid.transactional,
    payloads: valid.payloads,
    checksum: valid.checksum
  };
  Object.defineProperty(descriptor, "postconditions", {
    value: valid.postconditions,
    enumerable: false
  });
  Object.freeze(descriptor);
  assert.throws(
    () => validateMigrationManifest(Object.freeze([descriptor])),
    /own enumerable data properties/
  );
});
