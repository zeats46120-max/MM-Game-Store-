"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  POSTCONDITION_FORMAT,
  canonicalPostconditionBytes,
  computePostconditionChecksum,
  executePostconditions,
  freezePostconditions,
  validatePostconditions
} = require("../src/db/migrations/postconditions");

function probe(id = "table-exists", query = "SELECT true AS ok", params = []) {
  return Object.freeze({ id, query, params: Object.freeze([...params]) });
}

function probes(...items) {
  return Object.freeze(items);
}

function pgBoolean(value, extra = {}) {
  return {
    fields: [{ name: "ok", dataTypeID: 16 }],
    rows: [{ ok: value, ...extra }]
  };
}

test("data-only postcondition descriptors are frozen, deterministic, and checksummed", () => {
  const first = probes(probe());
  const second = probes(probe("table-exists", "SELECT $1::boolean AS ok", [true]));
  assert.equal(validatePostconditions(first), true);
  assert.match(computePostconditionChecksum(first), /^[a-f0-9]{64}$/);
  assert.equal(computePostconditionChecksum(first), computePostconditionChecksum(first));
  assert.notEqual(computePostconditionChecksum(first), computePostconditionChecksum(second));
  assert.equal(
    canonicalPostconditionBytes(first).toString("utf8").includes(POSTCONDITION_FORMAT),
    true
  );
});

test("JSON-parsed postconditions are copied into immutable data before use", () => {
  const parsed = JSON.parse(JSON.stringify([
    { id: "table-exists", query: "SELECT $1::boolean AS ok", params: [true] }
  ]));
  const frozen = freezePostconditions(parsed);
  parsed[0].params[0] = false;
  parsed[0].query = "DELETE FROM protected_table";
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen[0]), true);
  assert.equal(Object.isFrozen(frozen[0].params), true);
  assert.equal(frozen[0].params[0], true);
  assert.equal(frozen[0].query, "SELECT $1::boolean AS ok");
  assert.equal(validatePostconditions(frozen), true);
});

test("JSON freezer rejects accessors, sparse arrays, and unknown descriptor keys without invoking getters", () => {
  const accessor = {};
  Object.defineProperty(accessor, "id", { enumerable: true, get() { throw new Error("getter invoked"); } });
  Object.defineProperty(accessor, "query", { enumerable: true, value: "SELECT true AS ok" });
  Object.defineProperty(accessor, "params", { enumerable: true, value: [] });
  assert.throws(() => freezePostconditions([accessor]), /own enumerable data properties/);
  const sparse = new Array(1);
  assert.throws(() => freezePostconditions(sparse), /dense/);
  assert.throws(() => freezePostconditions([{ id: "ok", query: "SELECT true AS ok", params: [], extra: true }]), /unsupported keys/);
});

test("checksum changes for probe ID, SQL bytes, parameter values, and probe order", () => {
  const baseline = probes(
    probe("first-probe", "SELECT $1::boolean AS ok", [true]),
    probe("second-probe", "SELECT true AS ok")
  );
  const baselineHash = computePostconditionChecksum(baseline);
  assert.notEqual(computePostconditionChecksum(probes(
    probe("renamed-probe", "SELECT $1::boolean AS ok", [true]),
    probe("second-probe", "SELECT true AS ok")
  )), baselineHash);
  assert.notEqual(computePostconditionChecksum(probes(
    probe("first-probe", "SELECT $1::boolean AS ok ", [true]),
    probe("second-probe", "SELECT true AS ok")
  )), baselineHash);
  assert.notEqual(computePostconditionChecksum(probes(
    probe("first-probe", "SELECT $1::boolean AS ok", [false]),
    probe("second-probe", "SELECT true AS ok")
  )), baselineHash);
  assert.notEqual(computePostconditionChecksum(probes(
    probe("second-probe", "SELECT true AS ok"),
    probe("first-probe", "SELECT $1::boolean AS ok", [true])
  )), baselineHash);
});

test("postcondition validation rejects malformed, mutable, duplicate, and accessor-backed descriptors", () => {
  assert.throws(() => validatePostconditions([]), /non-empty frozen array/);
  assert.throws(() => validatePostconditions([probe()]), /non-empty frozen array/);
  assert.throws(() => validatePostconditions(probes(probe(), probe())), /IDs must be unique/);
  assert.throws(() => validatePostconditions(probes(Object.freeze({
    id: "Bad_ID", query: "SELECT true AS ok", params: Object.freeze([])
  }))), /stable kebab-case/);
  assert.throws(() => validatePostconditions(probes(probe("bad id"))), /stable kebab-case/);
  assert.throws(() => validatePostconditions(probes(Object.freeze({
    query: "SELECT true AS ok",
    id: "non-canonical-order",
    params: Object.freeze([])
  }))), /non-canonical keys/);
  assert.throws(() => validatePostconditions(probes(probe("bad-query", "DELETE FROM t"))), /READINESS_QUERY_NOT_READ_ONLY/);
  assert.throws(() => validatePostconditions(probes(probe("multi", "SELECT 1; SELECT 2"))), /READINESS_QUERY_NOT_READ_ONLY/);
  assert.throws(() => validatePostconditions(probes(probe("unicode-escaped-function", 'SELECT U&"\\\\0070g_sleep"(1) AS ok'))), /READINESS_QUERY_NOT_READ_ONLY/);
  assert.throws(() => validatePostconditions(probes(probe("unbound", "SELECT $1::int AS ok"))), /placeholders must match/);
  assert.throws(() => validatePostconditions(probes(probe("extra", "SELECT true AS ok", [1]))), /placeholders must match/);
  assert.throws(() => validatePostconditions(probes(probe("bad-param", "SELECT $1::int AS ok", [1.5]))), /safe integers/);
  assert.throws(() => validatePostconditions(probes(probe("negative-zero", "SELECT $1::int AS ok", [-0]))), /negative zero/);
  assert.throws(() => validatePostconditions(probes(probe("bad-param", "SELECT $1::int AS ok", [undefined]))), /safe integers/);

  const accessor = {};
  Object.defineProperty(accessor, "id", { enumerable: true, get() { throw new Error("getter ran"); } });
  Object.defineProperty(accessor, "query", { enumerable: true, value: "SELECT true AS ok" });
  Object.defineProperty(accessor, "params", { enumerable: true, value: Object.freeze([]) });
  Object.freeze(accessor);
  assert.throws(() => validatePostconditions(probes(accessor)), /own enumerable data properties/);

  const sparse = new Array(1);
  Object.freeze(sparse);
  assert.throws(() => validatePostconditions(sparse), /dense/);
});

test("engine validates every probe before issuing the first database query", async () => {
  let calls = 0;
  const invalidLaterProbe = probe("invalid-later", "DELETE FROM protected_table");
  await assert.rejects(
    executePostconditions({
      async query() {
        calls += 1;
        return pgBoolean(true);
      }
    }, probes(probe("valid-first"), invalidLaterProbe)),
    /READINESS_QUERY_NOT_READ_ONLY/
  );
  assert.equal(calls, 0);
});

test("postcondition engine accepts exactly one PostgreSQL boolean true result", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      return pgBoolean(true);
    }
  };
  assert.equal(await executePostconditions(client, probes(
    probe("one", "SELECT $1::boolean AS ok", [true]),
    probe("two")
  )), true);
  assert.deepEqual(calls, [
    { sql: "SELECT $1::boolean AS ok", params: [true] },
    { sql: "SELECT true AS ok", params: [] }
  ]);
});

test("postcondition engine rejects false, non-boolean, extra rows/columns, and wrong result metadata", async () => {
  for (const result of [
    pgBoolean(false),
    { fields: [{ name: "ok", dataTypeID: 23 }], rows: [{ ok: true }] },
    { fields: [{ name: "wrong", dataTypeID: 16 }], rows: [{ ok: true }] },
    { fields: [{ name: "ok", dataTypeID: 16 }, { name: "extra", dataTypeID: 16 }], rows: [{ ok: true, extra: true }] },
    { fields: [{ name: "ok", dataTypeID: 16 }], rows: [{ ok: true }, { ok: true }] },
    { fields: [{ name: "ok", dataTypeID: 16 }], rows: [{ ok: 1 }] },
    { fields: [{ name: "ok", dataTypeID: 16 }], rows: [] }
  ]) {
    assert.equal(await executePostconditions({ query: async () => result }, probes(probe())), false);
  }
});

test("postcondition engine stops at the first failed probe and propagates query errors", async () => {
  let calls = 0;
  const client = {
    async query() {
      calls += 1;
      return pgBoolean(false);
    }
  };
  assert.equal(await executePostconditions(client, probes(probe("first"), probe("second"))), false);
  assert.equal(calls, 1);
  await assert.rejects(
    executePostconditions({ query: async () => { throw new Error("database unavailable"); } }, probes(probe())),
    /database unavailable/
  );
});

test("postcondition engine requires a query client and validates before executing", async () => {
  let calls = 0;
  await assert.rejects(executePostconditions(null, probes(probe())), /query client/);
  await assert.rejects(executePostconditions({ query: async () => { calls += 1; } }, probes(probe("bad", "SELECT 1; DELETE FROM x"))), /READINESS_QUERY_NOT_READ_ONLY/);
  assert.equal(calls, 0);
});
