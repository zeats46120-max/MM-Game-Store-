"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const registeredPostconditions = require("../src/db/migrations/registered-postconditions");
const {
  POSTCONDITION_QUERY_REGISTRY,
  resolveRegisteredPostconditions,
  executeRegisteredPostconditions
} = registeredPostconditions;

function probe(queryId, params = []) {
  return Object.freeze({
    id: "required-condition",
    queryId,
    params: Object.freeze([...params])
  });
}

test("module exports no registry-construction or registry-replacement API", () => {
  assert.deepEqual(
    Object.keys(registeredPostconditions).sort(),
    [
      "POSTCONDITION_QUERY_REGISTRY",
      "REGISTRY_FORMAT",
      "executeRegisteredPostconditions",
      "resolveRegisteredPostconditions"
    ].sort()
  );
});

test("postcondition query registry is module-owned, frozen, and contains only fixed SQL", () => {
  assert.equal(Object.isFrozen(POSTCONDITION_QUERY_REGISTRY), true);
  assert.equal(Object.getPrototypeOf(POSTCONDITION_QUERY_REGISTRY), null);
  assert.equal(Object.isFrozen(POSTCONDITION_QUERY_REGISTRY["relation-present-v1"]), true);
  assert.deepEqual(Reflect.ownKeys(POSTCONDITION_QUERY_REGISTRY), ["relation-present-v1"]);
  assert.match(
    POSTCONDITION_QUERY_REGISTRY["relation-present-v1"].query,
    /^SELECT EXISTS \( SELECT 1 FROM pg_catalog\.pg_class/
  );
  assert.throws(
    () => resolveRegisteredPostconditions(
      Object.freeze([probe("attacker-query-v1")])
    ),
    /POSTCONDITION_QUERY_ID_UNKNOWN/
  );
  assert.equal(Object.isFrozen(POSTCONDITION_QUERY_REGISTRY["relation-present-v1"]), true);
});

test("manifest probes cannot smuggle SQL alongside a query ID", () => {
  const malicious = Object.freeze({
    id: "required-condition",
    queryId: "relation-present-v1",
    query: "SELECT pg_catalog.set_config('x', 'y', false)",
    params: Object.freeze(["public", "packages"])
  });
  assert.throws(
    () => resolveRegisteredPostconditions(Object.freeze([malicious])),
    /only id, queryId and params/
  );
});

test("registered probes reject unsafe schema and relation parameters", () => {
  for (const params of [
    ["pg_catalog", "pg_class"],
    ["information_schema", "tables"],
    ["BadSchema", "packages"],
    ["public", "BadTable"],
    ["public", "table.name"]
  ]) {
    assert.throws(
      () => resolveRegisteredPostconditions(
        Object.freeze([probe("relation-present-v1", params)])
      ),
      /POSTCONDITION_RELATION_PARAMS_INVALID/
    );
  }
});

test("registered probes reject accessor-backed fields without invoking getters", () => {
  let getterCalls = 0;
  const accessor = {};
  Object.defineProperty(accessor, "id", {
    enumerable: true,
    get() { getterCalls += 1; return "unsafe"; }
  });
  Object.defineProperty(accessor, "queryId", {
    enumerable: true,
    value: "relation-present-v1"
  });
  Object.defineProperty(accessor, "params", {
    enumerable: true,
    value: Object.freeze(["public", "packages"])
  });
  Object.freeze(accessor);
  assert.throws(
    () => resolveRegisteredPostconditions(Object.freeze([accessor])),
    /own enumerable data properties/
  );
  assert.equal(getterCalls, 0);
});

test("registered postcondition arrays reject holes and extra properties", () => {
  const extended = [probe("relation-present-v1", ["public", "packages"])];
  Object.defineProperty(extended, "unreviewed", { value: true, enumerable: true });
  Object.freeze(extended);
  assert.throws(
    () => resolveRegisteredPostconditions(extended),
    /no extra array properties/
  );
  const sparse = new Array(1);
  Object.freeze(sparse);
  assert.throws(
    () => resolveRegisteredPostconditions(sparse),
    /no extra array properties/
  );
});

test("registered probes resolve to fixed SQL and retain only validated parameters", () => {
  const resolved = resolveRegisteredPostconditions(
    Object.freeze([probe("relation-present-v1", ["public", "packages"])])
  );
  assert.equal(resolved[0].query, POSTCONDITION_QUERY_REGISTRY["relation-present-v1"].query);
  assert.deepEqual(resolved[0].params, ["public", "packages"]);
  assert.equal(Object.isFrozen(resolved), true);
  assert.equal(Object.isFrozen(resolved[0]), true);
  assert.equal(Object.isFrozen(resolved[0].params), true);
  assert.throws(
    () => resolveRegisteredPostconditions(
      Object.freeze([probe("relation-present-v1", ["public", "packages", "extra"])])
    ),
    /POSTCONDITION_RELATION_PARAMS_INVALID/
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
      Object.freeze([probe("relation-present-v1", ["public", "packages"])])
    ),
    /checked-out PostgreSQL client/
  );
  assert.equal(queryCalls, 0);
});

test("registered postconditions execute only module-owned SQL and require a boolean true result", async () => {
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
    Object.freeze([probe("relation-present-v1", ["public", "packages"])])
  );
  assert.equal(ok, true);
  assert.deepEqual(events, [{
    sql: POSTCONDITION_QUERY_REGISTRY["relation-present-v1"].query,
    params: ["public", "packages"]
  }]);
});
