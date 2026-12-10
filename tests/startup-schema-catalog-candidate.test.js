"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE,
  verifyStartupSchemaCatalogCandidate
} = require("../src/db/migrations/startup-schema-catalog-candidate");

function assertDeepFrozen(value) {
  if (!value || typeof value !== "object") return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertDeepFrozen(child);
}

test("startup schema catalog candidate is deeply immutable and complete", () => {
  const catalog = EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE;
  assertDeepFrozen(catalog);
  assert.equal(catalog.relations.length, 24);
  assert.equal(catalog.relations.reduce((n, r) => n + r.columns.length, 0), 188);
  assert.equal(catalog.relations.reduce((n, r) => n + r.sequences.length, 0), 18);
  assert.equal(catalog.relations.reduce((n, r) => n + r.constraints.length, 0), 103);
  assert.equal(catalog.relations.reduce((n, r) => n + r.indexes.length, 0), 63);
  assert.equal(new Set(catalog.relations.map(r => r.name)).size, 24);
  assert.ok(catalog.relations.every(r =>
    Object.isFrozen(r.columns) && Object.isFrozen(r.sequences) &&
    Object.isFrozen(r.constraints) && Object.isFrozen(r.indexes)
  ));
});

test("startup schema candidate verifier requires an explicit safe schema", async () => {
  await assert.rejects(
    verifyStartupSchemaCatalogCandidate(null, "public"),
    /query client/
  );
  await assert.rejects(
    verifyStartupSchemaCatalogCandidate({ query: async () => ({ rows: [] }) }, "public;DROP"),
    /explicit schema name/
  );
});
