"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createPostconditionQueryRegistry,
  resolveRegisteredPostconditions,
  executeRegisteredPostconditions
} = require("../src/db/migrations/registered-postconditions");

const REGISTRY = createPostconditionQueryRegistry({
  "table-present-v1": "SELECT $1::boolean AS ok",
  "row-count-valid-v1": "SELECT ($1::integer >= 0) AS ok"
});

function probe(queryId, params = []) {
  return Object.freeze({
    id: "required-condition",
    queryId,
    params: Object.freeze([...params])
  });
}

test("code-owned postcondition registry is frozen and resolves only registered query IDs", () => {
  assert.equal(Object.isFrozen(REGISTRY), true);
  assert.equal(Object.getPrototypeOf(REGISTRY), null);
  const resolved = resolveRegisteredPostconditions(
    Object.freeze([probe("table-present-v1", [true])]),
    REGISTRY
  );
  assert.equal(resolved[0].query, "SELECT $1::boolean AS ok");
  assert.deepEqual(resolved[0].params, [true]);
  assert.throws(
    () => resolveRegisteredPostconditions(
      Object.freeze([probe("attacker-query-v1")]),
      REGISTRY
    ),
    /POSTCONDITION_QUERY_ID_UNKNOWN/
  );
});

test("manifest probes cannot smuggle SQL alongside a query ID", () => {
  const malicious = Object.freeze({
    id: "required-condition",
    queryId: "table-present-v1",
    query: "SELECT pg_catalog.set_config('x', 'y', false)",
    params: Object.freeze([])
  });
  assert.throws(
    () => resolveRegisteredPostconditions(Object.freeze([malicious]), REGISTRY),
    /only id, queryId and params/
  );
});

test("registry bounds the number of fixed query definitions and SQL bytes", () => {
  assert.throws(
    () => createPostconditionQueryRegistry({
      "oversized-query-v1": "SELECT " + "x".repeat(16 * 1024) + " AS ok"
    }),
    /own SQL string values/
  );
  const many = {};
  for (let index = 0; index < 257; index += 1) {
    many["fixed-query-" + index] = "SELECT true AS ok";
  }
  assert.throws(
    () => createPostconditionQueryRegistry(many),
    /stable query IDs only/
  );
});

test("registered postcondition arrays reject holes and extra properties", () => {
  const extended = [probe("table-present-v1")];
  Object.defineProperty(extended, "unreviewed", { value: true, enumerable: true });
  Object.freeze(extended);
  assert.throws(
    () => resolveRegisteredPostconditions(extended, REGISTRY),
    /no extra array properties/
  );
  const sparse = new Array(1);
  Object.freeze(sparse);
  assert.throws(
    () => resolveRegisteredPostconditions(sparse, REGISTRY),
    /no extra array properties/
  );
});

test("registry construction rejects non-read-only SQL and mutable/accessor definitions", () => {
  assert.throws(
    () => createPostconditionQueryRegistry({
      "dangerous-query-v1": "SELECT pg_catalog.set_config('x', 'y', false)"
    }),
    /READINESS_QUERY_NOT_READ_ONLY/
  );
  const accessor = {};
  Object.defineProperty(accessor, "table-present-v1", {
    enumerable: true,
    get() { return "SELECT true AS ok"; }
  });
  assert.throws(
    () => createPostconditionQueryRegistry(accessor),
    /own SQL string values/
  );
});

test("registered postconditions reject Pool-shaped clients before issuing SQL", async () => {
  let queryCalls = 0;
  const poolLike = {
    async query() { queryCalls += 1; return { fields: [], rows: [] }; }
  };
  await assert.rejects(
    executeRegisteredPostconditions(
      poolLike,
      Object.freeze([probe("table-present-v1", [true])]),
      REGISTRY
    ),
    /checked-out PostgreSQL client/
  );
  assert.equal(queryCalls, 0);
});

test("registered postconditions execute only the code-owned SQL and require a boolean true result", async () => {
  const events = [];
  const client = {
    release() {},
    async query(sql, params) {
      events.push({ sql, params });
      return {
        fields: [{ name: "ok", dataTypeID: 16 }],
        rows: [{ ok: true }]
      };
    }
  };
  const ok = await executeRegisteredPostconditions(
    client,
    Object.freeze([probe("table-present-v1", [true])]),
    REGISTRY
  );
  assert.equal(ok, true);
  assert.deepEqual(events, [{
    sql: "SELECT $1::boolean AS ok",
    params: [true]
  }]);
});
