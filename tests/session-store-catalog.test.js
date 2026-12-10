"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SESSION_STORE_CATALOG,
  verifySessionStoreCatalog
} = require("../src/db/migrations/session-store-catalog");

function assertDeepFrozen(value) {
  if (!value || typeof value !== "object") return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertDeepFrozen(child);
}

test("session store expected catalog is immutable and complete", () => {
  assertDeepFrozen(SESSION_STORE_CATALOG);
  assert.deepEqual(SESSION_STORE_CATALOG.relations.map(relation => relation.name), ["session"]);
  const [session] = SESSION_STORE_CATALOG.relations;
  assert.deepEqual(session.columns.map(column => column.name), ["sid", "sess", "expire"]);
  assert.deepEqual(session.indexes.map(index => index.name).sort(),
    ["IDX_session_expire", "session_pkey"].sort());
  assert.equal(session.sequences.length, 0);
});

test("session store verifier requires explicit client and schema", async () => {
  await assert.rejects(verifySessionStoreCatalog(null, "public"), /query client/);
  await assert.rejects(verifySessionStoreCatalog({ query: async () => ({ rows: [] }) }, "bad;schema"),
    /explicit schema name/);
});
