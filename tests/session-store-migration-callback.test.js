"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { applySessionStoreSchema } = require("../src/db/migrations/session-store-callback");

test("session store schema callback provisions the adapter-compatible table and expiry index", async () => {
  const calls = [];
  await applySessionStoreSchema({
    release() { throw new Error("callback must not release the caller-owned connection"); },
    async query(sql) {
      calls.push(sql);
      return { rowCount: 0, rows: [] };
    }
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /CREATE TABLE IF NOT EXISTS "session"/);
  assert.match(calls[0], /"sid" varchar NOT NULL COLLATE "default"/);
  assert.match(calls[0], /"sess" json NOT NULL/);
  assert.match(calls[0], /"expire" timestamp\(6\) NOT NULL/);
  assert.match(calls[0], /CONSTRAINT "session_pkey" PRIMARY KEY \("sid"\)/);
  assert.match(calls[1], /CREATE INDEX IF NOT EXISTS "IDX_session_expire"/);
  assert.match(calls[1], /ON "session" \("expire"\)/);
  assert.doesNotMatch(calls.join("\n"), /WITH \(OIDS=FALSE\)/i);
  assert.equal(calls.some(sql => /^\s*(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(sql)), false);
});

test("session store callback stops on a failed schema statement", async () => {
  let calls = 0;
  await assert.rejects(applySessionStoreSchema({
    release() { throw new Error("callback must not release the caller-owned connection"); },
    async query() {
      calls += 1;
      throw new Error("session DDL rejected");
    }
  }), /session DDL rejected/);
  assert.equal(calls, 1);
});

test("session store callback requires a caller-owned query client", async () => {
  await assert.rejects(applySessionStoreSchema(null), {
    name: "TypeError",
    message: "A checked-out PostgreSQL client with query() and release() is required"
  });
});

test("session store callback rejects a pool object instead of a checked-out client", async () => {
  let calls = 0;
  await assert.rejects(applySessionStoreSchema({
    async query() { calls += 1; },
    connect() {},
    end() {}
  }), {
    name: "TypeError",
    message: "A checked-out PostgreSQL client with query() and release() is required"
  });
  assert.equal(calls, 0);
});

test("session store callback stops when the second schema statement fails", async () => {
  const calls = [];
  await assert.rejects(applySessionStoreSchema({
    release() { throw new Error("callback must not release the caller-owned connection"); },
    async query(sql) {
      calls.push(sql);
      if (calls.length === 2) throw new Error("session index DDL rejected");
      return { rowCount: 0, rows: [] };
    }
  }), /session index DDL rejected/);
  assert.equal(calls.length, 2);
});
