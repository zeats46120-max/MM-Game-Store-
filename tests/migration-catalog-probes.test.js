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
    columns: Object.freeze([
      Object.freeze({
        name: "id",
        dataType: "integer",
        notNull: true,
        defaultExpression: null
      }),
      Object.freeze({
        name: "label",
        dataType: "text",
        notNull: false,
        defaultExpression: "'ok'::text"
      })
    ]),
    constraints: Object.freeze([
      Object.freeze({
        name: "catalog_probe_pkey",
        type: "p",
        definition: "PRIMARY KEY (id)",
        validated: true
      }),
      Object.freeze({
        name: "catalog_probe_label_check",
        type: "c",
        definition: "CHECK ((label <> ''::text))",
        validated: true
      })
    ]),
    indexes: Object.freeze([
      Object.freeze({
        name: "catalog_probe_pkey",
        definition: "CREATE UNIQUE INDEX catalog_probe_pkey ON catalog_probe USING btree (id)",
        valid: true,
        ready: true
      })
    ])
  });
  return Object.freeze({ relations: Object.freeze([relation]) });
}

function createClient(overrides = {}) {
  const calls = [];
  const rows = {
    relations: [{ name: "catalog_probe", kind: "r" }],
    columns: [
      { relation: "catalog_probe", name: "id", data_type: "integer", not_null: true, default_expression: null },
      { relation: "catalog_probe", name: "label", data_type: "text", not_null: false, default_expression: "'ok'::text" }
    ],
    constraints: [
      { relation: "catalog_probe", name: "catalog_probe_pkey", type: "p", definition: "PRIMARY KEY (id)", validated: true },
      { relation: "catalog_probe", name: "catalog_probe_label_check", type: "c", definition: "CHECK ((label <> ''::text))", validated: true }
    ],
    indexes: [
      { relation: "catalog_probe", name: "catalog_probe_pkey", definition: "CREATE UNIQUE INDEX catalog_probe_pkey ON catalog_probe USING btree (id)", valid: true, ready: true }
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
    client,
    schema: "public",
    expected: freezeExpected()
  }), true);
  assert.deepEqual(client.calls.map(call => call.name).sort(),
    ["columns", "constraints", "indexes", "relations"]);
  for (const call of client.calls) {
    assert.deepEqual(call.params, ["public", ["catalog_probe"]]);
    assertReadOnlyQuery(CATALOG_QUERIES[call.name]);
  }
});

test("catalog verifier fails closed when any catalog property drifts", async () => {
  const expected = freezeExpected();
  const cases = [
    { relations: [] },
    { columns: [{ relation: "catalog_probe", name: "id", data_type: "bigint", not_null: true, default_expression: null }] },
    { constraints: [] },
    { indexes: [{ relation: "catalog_probe", name: "catalog_probe_pkey", definition: "CREATE INDEX wrong", valid: true, ready: true }] }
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
      client,
      schema: "public; DROP SCHEMA public",
      expected: freezeExpected()
    }),
    /explicit schema name/
  );
  await assert.rejects(
    verifySchemaCatalog({
      client,
      schema: "public",
      expected: { relations: [] }
    }),
    /non-empty expected relation catalog/
  );
});

test("catalog SQL is static SELECT-only and binds schema and relation names", () => {
  for (const sql of Object.values(CATALOG_QUERIES)) {
    assertReadOnlyQuery(sql);
    assert.match(sql, /\$1/);
    assert.match(sql, /\$2::text\[\]/);
  }
});
