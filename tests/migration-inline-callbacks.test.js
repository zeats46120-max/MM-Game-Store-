"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fixtures = require("./fixtures/startup-inline-sql.json");
const { applyInlineStartupStatement } = require("../src/db/migrations/legacy-inline-callbacks");

test("inline executor runs each of the 42 WEB fixture statements exactly on the supplied client", async () => {
  assert.equal(fixtures.fixtureCount, 42);
  for (const fixture of fixtures.fixtures) {
    const calls = [];
    const client = {
      release() { throw new Error("callback must not release the caller-owned connection"); },
      async query(sql) {
        calls.push(sql);
        return { rowCount: 0, rows: [] };
      }
    };
    await applyInlineStartupStatement(client, fixture.id);
    assert.deepEqual(calls, [fixture.payload.sql], fixture.id);
  }
});

test("inline executor rejects helper and unknown fixture IDs without querying", async () => {
  let calls = 0;
  const client = { release() { throw new Error("callback must not release the caller-owned connection"); }, async query() { calls += 1; } };
  for (const id of ["OUT-001", "WAL-001", "WEB-000", "WEB-999", "__proto__", "toString"]) {
    await assert.rejects(applyInlineStartupStatement(client, id), {
      name: "TypeError",
      message: "Unknown inline startup SQL fixture ID"
    });
  }
  assert.equal(calls, 0);
});

test("inline executor requires a caller-owned transaction client", async () => {
  await assert.rejects(applyInlineStartupStatement(null, "WEB-001"), {
    name: "TypeError",
    message: "A checked-out PostgreSQL client with query() and release() is required"
  });
});

test("inline executor rejects a pool object without a checked-out client release capability", async () => {
  let calls = 0;
  await assert.rejects(applyInlineStartupStatement({
    async query() { calls += 1; },
    connect() {},
    end() {}
  }, "WEB-001"), {
    name: "TypeError",
    message: "A checked-out PostgreSQL client with query() and release() is required"
  });
  assert.equal(calls, 0);
});
