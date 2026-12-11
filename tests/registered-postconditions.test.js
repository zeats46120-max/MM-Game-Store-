"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const registeredPostconditions = require("../src/db/migrations/registered-postconditions");
const {
  POSTCONDITION_QUERY_REGISTRY,
  resolveRegisteredPostconditions,
  executeRegisteredPostconditions
} = registeredPostconditions;

function probeWithParams(queryId, params) {\n  return Object.freeze({ id: "required-condition", queryId, params });\n}\n\nfunction probe(queryId, params = []) {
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
  assert.deepEqual(Reflect.ownKeys(POSTCONDITION_QUERY_REGISTRY), [
    "relation-present-v1",
    "relation-shape-v1",
    "column-definition-v1",
    "constraint-definition-v1",
    "index-definition-v1",
    "owned-sequence-definition-v1",
    "startup-data-invariants-v1"
  ]);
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

test("fixed catalog and startup data query IDs resolve only to module-owned SELECT templates", () => {
  const cases = [
    ["relation-shape-v1", ["public", "packages", "r", "p"]],
    ["column-definition-v1", ["public", "packages", "id", "bigint", true, "", "", null, null, null, null, null]],
    ["constraint-definition-v1", ["public", "packages", "packages_pkey", "p", "PRIMARY KEY (id)", true, false, false, false]],
    ["index-definition-v1", ["public", "packages", "packages_pkey", "CREATE UNIQUE INDEX packages_pkey ON public.packages USING btree (id)", true, true, true, true, true, false, false]],
    ["owned-sequence-definition-v1", ["public", "packages", "id", "packages_id_seq", "bigint", "1", "1", "1", "9223372036854775807", "1", false, "a"]],
    ["startup-data-invariants-v1", ["public"]]
  ];
  for (const [queryId, params] of cases) {
    const resolved = resolveRegisteredPostconditions(Object.freeze([probe(queryId, params)]));
    assert.equal(resolved[0].query, POSTCONDITION_QUERY_REGISTRY[queryId].query);
    assert.match(resolved[0].query, /^SELECT /);
    assert.equal(resolved[0].query.includes("pg_catalog.set_config"), false);
    assert.equal(resolved[0].query.includes("SECURITY DEFINER"), false);
  }
});

test("registered catalog query parameters reject malformed identifiers and invalid catalog flags", () => {
  const invalid = [
    ["relation-shape-v1", ["public", "packages", "DELETE", "p"]],
    ["column-definition-v1", ["public", "packages", "id;DROP", "bigint", true, "", "", null, null, null, null, null]],
    ["constraint-definition-v1", ["public", "packages", "x", "z", "x", true, false, false, false]],
    ["index-definition-v1", ["public", "packages", "x", "x", true, true, true, true, true, false, false]],
    ["owned-sequence-definition-v1", ["public", "packages", "id", "seq", "bigint", "1", "1", "1", "2", "1", false, "x"]],
    ["startup-data-invariants-v1", ["pg_catalog"]]
  ];
  for (const [queryId, params] of invalid) {
    assert.throws(
      () => resolveRegisteredPostconditions(Object.freeze([probe(queryId, params)])),
      /POSTCONDITION_PARAMS_INVALID/
    );
  }
});

test("registered parameter snapshots reject accessor elements without invoking getters", () => {
  let getterCalls = 0;
  const params = ["public", "packages"];
  Object.defineProperty(params, "0", {
    enumerable: true,
    configurable: false,
    get() { getterCalls += 1; return "public"; }
  });
  Object.freeze(params);
  assert.throws(
    () => resolveRegisteredPostconditions(Object.freeze([probeWithParams("relation-present-v1", params)])),
    /own data elements/
  );
  assert.equal(getterCalls, 0);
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
      /POSTCONDITION_PARAMS_INVALID/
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
    /POSTCONDITION_PARAMS_INVALID/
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
