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

test("baseline probe requires all four external id columns to be non-null unique keys", async () => {
  const { BASELINE_QUERY, BASELINE_RELATIONS, verifyBaselineRelations } =
    require("../src/db/migrations/baseline-probes");
  const { assertReadOnlyQuery } = require("../src/db/migrations/readiness");
  const expectedNames = [...BASELINE_RELATIONS].sort();
  const rows = expectedNames.map(name => ({
    name,
    kind: "r",
    persistence: "p",
    column_name: "id",
    not_null: true,
    has_unique_key: true
  }));
  let calls = 0;
  const client = {
    async query(sql, params) {
      calls += 1;
      assert.equal(sql, BASELINE_QUERY);
      assert.deepEqual(params, ["public", BASELINE_RELATIONS]);
      return { rows };
    }
  };
  assertReadOnlyQuery(BASELINE_QUERY);
  assert.equal(await verifyBaselineRelations({ client, schema: "public" }), true);
  assert.equal(calls, 1);

  assert.equal(await verifyBaselineRelations({
    client: { query: async () => ({ rows: rows.slice(1) }) },
    schema: "public"
  }), false);
  assert.equal(await verifyBaselineRelations({
    client: { query: async () => ({ rows: rows.map((row, i) =>
      i === 0 ? { ...row, has_unique_key: false } : row
    ) }) },
    schema: "public"
  }), false);
});

test("startup data invariant probe is bounded, SELECT-only, and literal-true", async () => {
  const { DATA_INVARIANT_QUERY, REQUIRED_INVARIANTS, verifyStartupDataInvariants } =
    require("../src/db/migrations/data-invariants");
  const { assertReadOnlyQuery } = require("../src/db/migrations/readiness");
  assertReadOnlyQuery(DATA_INVARIANT_QUERY);
  assert.equal(REQUIRED_INVARIANTS.length, 6);
  assert.match(DATA_INVARIANT_QUERY, /"public"\.store_settings/);
  assert.match(DATA_INVARIANT_QUERY, /pg_catalog\.current_schema\(\)::text = \$1/);
  const tenantQuery = require("../src/db/migrations/data-invariants").buildDataInvariantQuery("tenant_data");
  assert.match(tenantQuery, /"tenant_data"\.store_settings/);
  assert.match(tenantQuery, /"tenant_data"\.game_topup_settings/);
  assert.equal(await verifyStartupDataInvariants({
    query: async (sql, params) => {
      assert.equal(sql, DATA_INVARIANT_QUERY);
      assert.deepEqual(params, ["public"]);
      return { rows: [{
        expected_schema: true,
        pricing_settings_present: true,
        supplier_slots_present: true,
        payment_methods_present: true,
        package_usd_prices_complete: true,
        game_topup_settings_complete: true
      }] };
    }
  }, "public"), true);
  assert.equal(await verifyStartupDataInvariants({
    query: async () => ({ rows: [{
      expected_schema: true,
      pricing_settings_present: true,
      supplier_slots_present: true,
      payment_methods_present: true,
      package_usd_prices_complete: false,
      game_topup_settings_complete: true
    }] })
  }, "public"), false);
  assert.equal(await verifyStartupDataInvariants({
    query: async () => ({ rows: [{ ...Object.fromEntries(REQUIRED_INVARIANTS.map(k => [k, 1])) }] })
  }, "public"), false);
  await assert.rejects(verifyStartupDataInvariants({ query: async () => ({ rows: [] }) }, "bad;schema"),
    /explicit lowercase PostgreSQL schema identifier/);
});

test("startup data invariants query only the explicitly named non-public schema", async () => {
  const { verifyStartupDataInvariants, REQUIRED_INVARIANTS } =
    require("../src/db/migrations/data-invariants");
  let observed = false;
  const result = await verifyStartupDataInvariants({
    query: async (sql, params) => {
      observed = true;
      assert.deepEqual(params, ["tenant_data"]);
      assert.match(sql, /"tenant_data"\.store_settings/);
      assert.match(sql, /"tenant_data"\.supplier_providers/);
      assert.match(sql, /"tenant_data"\.wallet_payment_settings/);
      assert.match(sql, /"tenant_data"\.packages/);
      assert.match(sql, /"tenant_data"\.games/);
      assert.match(sql, /"tenant_data"\.game_topup_settings/);
      return { rows: [Object.fromEntries(REQUIRED_INVARIANTS.map(key => [key, true]))] };
    }
  }, "tenant_data");
  assert.equal(observed, true);
  assert.equal(result, true);
});
