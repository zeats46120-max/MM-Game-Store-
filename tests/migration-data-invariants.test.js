"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildDataInvariantQuery,
  REQUIRED_INVARIANTS,
  verifyStartupDataInvariants
} = require("../src/db/migrations/data-invariants");

test("data invariant query requires the requested schema to be the active schema", () => {
  const query = buildDataInvariantQuery("tenant_data");

  assert.match(
    query,
    /pg_catalog\.to_regnamespace\(\$1\) IS NOT NULL AND pg_catalog\.current_schema\(\)::text = \$1 AS expected_schema/
  );
  assert.match(query, /FROM "tenant_data"\\.store_settings/);
  assert.match(query, /FROM "tenant_data"\\.supplier_providers/);
  assert.match(query, /FROM "tenant_data"\\.wallet_payment_settings/);
});

test("data invariant verifier fails when the requested schema is not active", async () => {
  const schema = "tenant_data";
  let received;

  const client = {
    async query(sql, params) {
      received = { sql, params };
      return {
        rows: [{
          expected_schema: false,
          pricing_settings_present: true,
          supplier_slots_present: true,
          payment_methods_present: true,
          package_usd_prices_complete: true,
          game_topup_settings_complete: true
        }]
      };
    }
  };

  assert.equal(await verifyStartupDataInvariants(client, schema), false);
  assert.deepEqual(received.params, [schema]);
  assert.match(received.sql, /current_schema\(\)::text = \$1/);
});

test("data invariant verifier accepts only literal true for every required invariant", async () => {
  const rows = Object.fromEntries(REQUIRED_INVARIANTS.map(key => [key, true]));
  const client = { async query() { return { rows: [rows] }; } };

  assert.equal(await verifyStartupDataInvariants(client, "public"), true);

  rows.expected_schema = "true";
  assert.equal(await verifyStartupDataInvariants(client, "public"), false);
});
