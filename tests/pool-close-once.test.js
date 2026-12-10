"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPoolCloseOnce } = require("../pool-close-once");

test("concurrent pool close requests share one pool.end call", async () => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const closePool = createPoolCloseOnce({
    async end() {
      calls += 1;
      await gate;
    }
  });

  const first = closePool();
  const second = closePool();
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test("a rejected pool close promise is not retried implicitly", async () => {
  let calls = 0;
  const failure = new Error("pool close failed");
  const closePool = createPoolCloseOnce({
    async end() {
      calls += 1;
      throw failure;
    }
  });

  const first = closePool();
  const second = closePool();
  await assert.rejects(first, error => error === failure);
  await assert.rejects(second, error => error === failure);
  assert.equal(calls, 1);
});

test("invalid pool input is rejected", () => {
  assert.throws(() => createPoolCloseOnce(null), /PostgreSQL pool/);
  assert.throws(() => createPoolCloseOnce({}), /PostgreSQL pool/);
});
