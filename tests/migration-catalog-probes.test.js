"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CATALOG_QUERIES,
  verifySchemaCatalog
} = require("../src/db/migrations/catalog-probes");
const { assertReadOnlyQuery } = require("../src/db/migrations/readiness");

function freezeExpected() {
  const relation = Object.freeze({
    name: "catalog_probe",
    kind: "r",
    persistence: "p",
    sequences: Object.freeze([]),
    columns: Object.freeze([
      Object.freeze({
        name: "id", dataType: "integer", notNull: true,
        identityKind: "", generatedKind: "", defaultExpression: null, collation: null
      }),
      Object.freeze({
        name: "label", dataType: "text", notNull: false,
        identityKind: "", generatedKind: "", defaultExpression: "'ok'::text",
        collation: Object.freeze({ name: "default", schema: "pg_catalog", provider: "d", deterministic: true })
      })
    ]),
    constraints: Object.freeze([
      Object.freeze({
        name: "catalog_probe_pkey", type: "p", definition: "PRIMARY KEY (id)",
        validated: true, deferrable: false, initiallyDeferred: false, noInherit: false
      }),
      Object.freeze({
        name: "catalog_probe_label_check", type: "c", definition: "CHECK ((label <> ''::text))",
        validated: true, deferrable: false, initiallyDeferred: false, noInherit: false
      })
    ]),
    indexes: Object.freeze([
      Object.freeze({
        name: "catalog_probe_pkey",
        definition: "CREATE UNIQUE INDEX catalog_probe_pkey ON catalog_probe USING btree (id)",
        valid: true, ready: true, live: true, uniqueIndex: true, primaryIndex: true,
        exclusionIndex: false, nullsNotDistinct: false
      })
    ])
  });
  return Object.freeze({ relations: Object.freeze([relation]) });
}

function createClient(overrides = {}) {
  const calls = [];
  const rows = {
    relations: [{ name: "catalog_probe", kind: "r", persistence: "p" }],
    sequences: [],
    columns: [
      { relation: "catalog_probe", name: "id", data_type: "integer", not_null: true,
        identity_kind: "", generated_kind: "", default_expression: null, collation_name: null,
        collation_schema: null, collation_provider: null, collation_deterministic: null },
      { relation: "catalog_probe", name: "label", data_type: "text", not_null: false,
        identity_kind: "", generated_kind: "", default_expression: "'ok'::text", collation_name: "default",
        collation_schema: "pg_catalog", collation_provider: "d", collation_deterministic: true }
    ],
    constraints: [
      { relation: "catalog_probe", name: "catalog_probe_pkey", type: "p",
        definition: "PRIMARY KEY (id)", validated: true, deferrable: false,
        initially_deferred: false, no_inherit: false },
      { relation: "catalog_probe", name: "catalog_probe_label_check", type: "c",
        definition: "CHECK ((label <> ''::text))", validated: true, deferrable: false,
        initially_deferred: false, no_inherit: false }
    ],
    indexes: [
      { relation: "catalog_probe", name: "catalog_probe_pkey",
        definition: "CREATE UNIQUE INDEX catalog_probe_pkey ON catalog_probe USING btree (id)",
        valid: true, ready: true, live: true, unique_index: true, primary_index: true,
        exclusion_index: false, nulls_not_distinct: false }
    ],
    ...overrides
  };
  return {
    calls,
    async query(sql, params) {
      const entry = Object.entries(CATALOG_QUERIES).find(([, query]) => query === sql);
      assert.ok(entry, "query must be one of the static catalog SELECTs");
      calls.push({ name: entry[0], params });
      return { rows: rows[entry[0]] };
    }
  };
}

test("catalog verifier compares exact relations, columns, constraints, and indexes", async () => {
  const client = createClient();
  assert.equal(await verifySchemaCatalog({
    client, schema: "public", expected: freezeExpected()
  }), true);
  assert.deepEqual(client.calls.map(call => call.name).sort(),
    ["columns", "constraints", "indexes", "relations", "sequences"]);
  for (const call of client.calls) {
    assert.deepEqual(call.params, ["public", ["catalog_probe"]]);
    assertReadOnlyQuery(CATALOG_QUERIES[call.name]);
  }
});

test("catalog verifier fails closed when any catalog property drifts", async () => {
  const expected = freezeExpected();
  const cases = [
    { relations: [] },
    { columns: [{ relation: "catalog_probe", name: "id", data_type: "bigint", not_null: true,
      identity_kind: "", generated_kind: "", default_expression: null, collation_name: null,
      collation_schema: null, collation_provider: null, collation_deterministic: null }] },
    { columns: [
      { relation: "catalog_probe", name: "id", data_type: "integer", not_null: true,
        identity_kind: "", generated_kind: "", default_expression: null, collation_name: null,
        collation_schema: null, collation_provider: null, collation_deterministic: null },
      { relation: "catalog_probe", name: "label", data_type: "text", not_null: false,
        identity_kind: "", generated_kind: "", default_expression: "'ok'::text", collation_name: "C",
        collation_schema: "pg_catalog", collation_provider: "c", collation_deterministic: true }
    ] },
    { sequences: [{ name: "catalog_probe_id_seq", relation: "catalog_probe", column_name: "id",
      data_type: "integer", start_value: "1", increment_by: "2", min_value: "1", max_value: "2147483647",
      cache_size: "1", cycle: false, ownership_kind: "a" }] },
    { constraints: [] },
    { indexes: [{ relation: "catalog_probe", name: "catalog_probe_pkey", definition: "CREATE INDEX wrong",
      valid: true, ready: true, live: true, unique_index: true, primary_index: true,
      exclusion_index: false, nulls_not_distinct: false }] }
  ];
  for (const change of cases) {
    const client = createClient(change);
    assert.equal(await verifySchemaCatalog({ client, schema: "public", expected }), false);
  }
});

test("catalog verifier rejects mutable expectations and unsafe schema identifiers", async () => {
  const client = createClient();
  await assert.rejects(
    verifySchemaCatalog({
      client, schema: "public; DROP SCHEMA public", expected: freezeExpected()
    }),
    /explicit schema name/
  );
  await assert.rejects(
    verifySchemaCatalog({ client, schema: "public", expected: { relations: [] } }),
    /frozen expected relation catalog/
  );
  const mutable = { ...freezeExpected(), relations: [...freezeExpected().relations] };
  await assert.rejects(
    verifySchemaCatalog({ client, schema: "public", expected: mutable }),
    /frozen expected relation catalog/
  );
});

test("catalog SQL is static SELECT-only and binds schema and relation names", () => {
  for (const sql of Object.values(CATALOG_QUERIES)) {
    assertReadOnlyQuery(sql);
    assert.match(sql, /\$1/);
    assert.match(sql, /\$2::text\[\]/);
  }
});
