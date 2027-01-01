"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  STARTUP_PROBE_QUERY_REGISTRY,
  getStartupProbeDefinition
} = require("../src/db/migrations/startup-probe-registry");
const { assertReadOnlyQuery } = require("../src/db/migrations/read-only-client");

const EXPECTED_IDS = Object.freeze([
  "baseline-relations-v1",
  "catalog-relations-v1",
  "catalog-columns-v1",
  "catalog-sequences-v1",
  "catalog-constraints-v1",
  "catalog-indexes-v1",
  "startup-data-invariants-v1"
]);

test("startup query registry exposes only the reviewed fixed query IDs", () => {
  assert.deepEqual(Object.keys(STARTUP_PROBE_QUERY_REGISTRY).sort(), [...EXPECTED_IDS].sort());
  assert.equal(Object.isFrozen(STARTUP_PROBE_QUERY_REGISTRY), true);
  for (const id of EXPECTED_IDS) {
    assert.equal(Object.isFrozen(getStartupProbeDefinition(id)), true);
  }
  assert.throws(() => getStartupProbeDefinition("arbitrary-sql-v1"), /STARTUP_PROBE_QUERY_ID_UNKNOWN/);
  assert.throws(() => getStartupProbeDefinition("toString"), /STARTUP_PROBE_QUERY_ID_UNKNOWN/);
});

test("fixed startup catalog and baseline SQL is read-only and parameterized", () => {
  for (const id of EXPECTED_IDS.slice(0, 6)) {
    const definition = getStartupProbeDefinition(id);
    assert.equal(typeof definition.query, "string");
    assertReadOnlyQuery(definition.query);
    assert.match(definition.query, /pg_catalog\./);
    assert.match(definition.query, /\$1/);
  }
});

test("startup data invariant registry quotes only validated schema identifiers", () => {
  const definition = getStartupProbeDefinition("startup-data-invariants-v1");
  const query = definition.buildQuery("tenant_data");
  assert.match(query, /FROM "tenant_data"\.store_settings/);
  assert.match(query, /FROM "tenant_data"\.supplier_providers/);
  assertReadOnlyQuery(query);
  for (const unsafe of ["public; DROP SCHEMA public", "pg_catalog", "information_schema", "a\".b"]) {
    assert.throws(() => definition.buildQuery(unsafe), /schema identifier/);
  }
});
