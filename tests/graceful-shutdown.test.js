"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { installGracefulShutdown } = require("../graceful-shutdown");

function setup({ closeError = null, closeNever = false, poolError = null, timeoutMs = 1000, stopTasks = null } = {}) {
  const processRef = new EventEmitter();
  const calls = [];
  const server = {
    close(callback) {
      calls.push("server.close");
      if (!closeNever) setImmediate(() => callback(closeError));
    },
    closeAllConnections() {
      calls.push("server.closeAllConnections");
    }
  };
  const pool = {
    async end() {
      calls.push("pool.end");
      if (poolError) throw poolError;
    }
  };
  const exits = [];
  const logger = { info() {}, error() {} };
  const controller = installGracefulShutdown({
    server,
    pool,
    stopTasks: stopTasks || [() => calls.push("task.stop")],
    processRef,
    logger,
    timeoutMs,
    exit: code => exits.push(code)
  });
  return { processRef, calls, exits, controller };
}

test("SIGTERM stops tasks, closes HTTP before PostgreSQL, and exits successfully", async () => {
  const state = setup();
  state.processRef.emit("SIGTERM");
  await state.controller.shutdown("duplicate");
  assert.deepEqual(state.calls, ["task.stop", "server.close", "pool.end"]);
  assert.deepEqual(state.exits, [0]);
});

test("repeated shutdown signals share one shutdown operation", async () => {
  const state = setup();
  state.processRef.emit("SIGTERM");
  state.processRef.emit("SIGINT");
  await state.controller.shutdown("duplicate");
  assert.equal(state.calls.filter(call => call === "server.close").length, 1);
  assert.equal(state.calls.filter(call => call === "pool.end").length, 1);
  assert.deepEqual(state.exits, [0]);
});

test("HTTP close errors still close PostgreSQL and return a failure exit code", async () => {
  const state = setup({ closeError: new Error("close failed") });
  await state.controller.shutdown("SIGTERM");
  assert.ok(state.calls.includes("pool.end"));
  assert.deepEqual(state.exits, [1]);
});

test("shutdown timeout closes remaining connections and still closes PostgreSQL", async () => {
  const state = setup({ closeNever: true, timeoutMs: 20 });
  await state.controller.shutdown("SIGTERM");
  assert.ok(state.calls.includes("server.closeAllConnections"));
  assert.ok(state.calls.includes("pool.end"));
  assert.deepEqual(state.exits, [1]);
});

test("PostgreSQL shutdown errors produce a failure exit code", async () => {
  const state = setup({ poolError: new Error("pool failed") });
  await state.controller.shutdown("SIGTERM");
  assert.deepEqual(state.exits, [1]);
});


test("asynchronous background task stops settle before HTTP and PostgreSQL close", async () => {
  const calls = [];
  const state = setup({
    stopTasks: [async () => {
      calls.push("task.stop.begin");
      await new Promise(resolve => setImmediate(resolve));
      calls.push("task.stop.end");
    }]
  });
  state.calls.length = 0;
  state.processRef.emit("SIGTERM");
  await state.controller.shutdown("duplicate");
  assert.deepEqual(calls, ["task.stop.begin", "task.stop.end"]);
  assert.deepEqual(state.calls, ["server.close", "pool.end"]);
  assert.deepEqual(state.exits, [0]);
});

test("background task stop rejection still closes HTTP and PostgreSQL and exits unsuccessfully", async () => {
  const state = setup({
    stopTasks: [async () => { throw new Error("task stop failed"); }]
  });
  state.processRef.emit("SIGTERM");
  await state.controller.shutdown("duplicate");
  assert.deepEqual(state.calls, ["server.close", "pool.end"]);
  assert.deepEqual(state.exits, [1]);
});

test("invalid server and timeout configuration are rejected", () => {
  assert.throws(() => installGracefulShutdown({ server: {}, pool: { end() {} } }), /HTTP server/);
  assert.throws(() => installGracefulShutdown({
    server: { close() {} }, pool: { end() {} }, timeoutMs: 0
  }), /timeout/);
});
