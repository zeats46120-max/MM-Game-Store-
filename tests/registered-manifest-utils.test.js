"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  REGISTERED_CHECKSUM_FORMAT,
  canonicalRegisteredMigrationBytes,
  computeRegisteredMigrationChecksum,
  parseRegisteredMigrationManifestJson,
  validateRegisteredMigrationManifest
} = require("../src/db/migrations/manifest-utils");
const { REGISTRY_FORMAT, POSTCONDITION_QUERY_REGISTRY } =
  require("../src/db/migrations/registered-postconditions");

function makeProbe(queryId = "relation-present-v1", params = ["public", "packages"]) {
  return Object.freeze({
    id: "required-relation",
    queryId,
    params: Object.freeze([...params])
  });
}

function makeMigration(version = 1, name = "registered-probe") {
  const descriptor = {
    version,
    name,
    transactional: true,
    payloads: Object.freeze(["CREATE TABLE registered_probe (id INTEGER PRIMARY KEY)"]),
    postconditions: Object.freeze([makeProbe()])
  };
  return Object.freeze({
    ...descriptor,
    checksum: computeRegisteredMigrationChecksum(descriptor)
  });
}

test("registered checksum v3 binds registry format, query IDs, params, and exact payload bytes", () => {
  const migration = makeMigration();
  const bytes = canonicalRegisteredMigrationBytes(migration);
  const canonical = JSON.parse(bytes.toString("utf8"));
  assert.equal(canonical[0], REGISTERED_CHECKSUM_FORMAT);
  assert.equal(canonical[1], REGISTRY_FORMAT);
  assert.equal(canonical[6][0][0], "required-relation");
  assert.equal(canonical[6][0][1], "relation-present-v1");
  assert.deepEqual(canonical[6][0][2], ["public", "packages"]);
  assert.equal(bytes.includes(Buffer.from(POSTCONDITION_QUERY_REGISTRY["relation-present-v1"].query)), false);
  assert.equal(validateRegisteredMigrationManifest(Object.freeze([migration])), true);
});

test("registered checksum changes when query ID or typed params change", () => {
  const base = makeMigration();
  const withDifferentParams = {
    version: base.version,
    name: base.name,
    transactional: base.transactional,
    payloads: base.payloads,
    postconditions: Object.freeze([makeProbe("relation-present-v1", ["public", "games"])])
  };
  const withDifferentId = {
    version: base.version,
    name: base.name,
    transactional: base.transactional,
    payloads: base.payloads,
    postconditions: Object.freeze([makeProbe("relation-shape-v1", ["public", "packages", "r", "p"])])
  };
  assert.notEqual(
    computeRegisteredMigrationChecksum(base),
    computeRegisteredMigrationChecksum(withDifferentParams)
  );
  assert.notEqual(
    computeRegisteredMigrationChecksum(base),
    computeRegisteredMigrationChecksum(withDifferentId)
  );
});

test("registered manifest rejects unknown query IDs and SQL smuggling", () => {
  const unknown = {
    version: 1,
    name: "unknown-query",
    transactional: true,
    payloads: Object.freeze(["SELECT 1"]),
    postconditions: Object.freeze([makeProbe("unreviewed-query-v1")])
  };
  assert.throws(() => computeRegisteredMigrationChecksum(unknown), /POSTCONDITION_QUERY_ID_UNKNOWN/);

  const smuggled = Object.freeze({
    id: "required-relation",
    queryId: "relation-present-v1",
    query: "SELECT pg_catalog.set_config('x', 'y', false)",
    params: Object.freeze(["public", "packages"])
  });
  const invalid = {
    version: 1,
    name: "sql-smuggling",
    transactional: true,
    payloads: Object.freeze(["SELECT 1"]),
    postconditions: Object.freeze([smuggled])
  };
  assert.throws(() => computeRegisteredMigrationChecksum(invalid), /only id, queryId and params/);
});

test("registered manifest parser requires canonical JSON bytes and deep-freezes the result", () => {
  const manifest = Object.freeze([makeMigration()]);
  const bytes = Buffer.from(JSON.stringify(manifest), "utf8");
  const parsed = parseRegisteredMigrationManifestJson(bytes);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed[0]), true);
  assert.equal(Object.isFrozen(parsed[0].postconditions), true);
  assert.equal(Object.isFrozen(parsed[0].postconditions[0]), true);
  assert.equal(validateRegisteredMigrationManifest(parsed), true);
  assert.throws(
    () => parseRegisteredMigrationManifestJson(Buffer.from(" " + bytes.toString("utf8"))),
    /NOT_CANONICAL/
  );
  assert.throws(
    () => parseRegisteredMigrationManifestJson(Buffer.from('[{"x":1,"x":2}]')),
    /NOT_CANONICAL/
  );
  assert.throws(
    () => parseRegisteredMigrationManifestJson(Buffer.from([0xc3, 0x28])),
    /INVALID_UTF8/
  );
});

test("registered manifest rejects descriptor extras and checksum drift", () => {
  const valid = makeMigration();
  const extra = Object.freeze({ ...valid, verify: true });
  assert.throws(
    () => validateRegisteredMigrationManifest(Object.freeze([extra])),
    /unsupported field/
  );
  const drifted = Object.freeze({
    ...valid,
    payloads: Object.freeze(["DROP TABLE registered_probe"])
  });
  assert.throws(
    () => validateRegisteredMigrationManifest(Object.freeze([drifted])),
    /checksum does not match/
  );
});
