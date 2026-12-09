"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { healthUrlFromBase, runHealthSmokeCheck } = require("../scripts/health-smoke-check");

test("builds the health endpoint from an HTTP or HTTPS origin", () => {
  assert.equal(healthUrlFromBase("https://example.com/app").href, "https://example.com/health");
  assert.equal(healthUrlFromBase("http://localhost:3000").href, "http://localhost:3000/health");
});

test("rejects a missing or malformed base URL", () => {
  assert.throws(() => healthUrlFromBase(""), /SMOKE_BASE_URL is required/);
  assert.throws(() => healthUrlFromBase("not a URL"));
});

test("rejects non-HTTP protocols", () => {
  assert.throws(() => healthUrlFromBase("ftp://example.com"), /HTTP or HTTPS/);
});

test("rejects credentials, query strings, and fragments", () => {
  for (const value of [
    "https://user:pass@example.com",
    "https://example.com?token=secret",
    "https://example.com#fragment"
  ]) {
    assert.throws(() => healthUrlFromBase(value), /credentials, query, or fragment/);
  }
});

test("accepts a healthy JSON response and sends the expected request", async () => {
  let request;
  const messages = [];
  const result = await runHealthSmokeCheck({
    baseUrl: "https://example.com/shop",
    timeoutValue: 1000,
    fetchImpl: async (url, options) => {
      request = { url: url.href, options };
      return {
        ok: true,
        status: 200,
        headers: { get: name => name === "content-type" ? "application/json; charset=utf-8" : null },
        async json() { return { ok: true }; }
      };
    },
    logger: { log: (...args) => messages.push(args) }
  });

  assert.equal(request.url, "https://example.com/health");
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.headers.accept, "application/json");
  assert.ok(request.options.signal);
  assert.equal(result.ok, true);
  assert.equal(result.url.href, "https://example.com/health");
  assert.equal(messages.length, 1);
});

test("rejects non-success HTTP responses", async () => {
  await assert.rejects(runHealthSmokeCheck({
    baseUrl: "https://example.com",
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      headers: { get: () => "application/json" },
      async json() { return { ok: false }; }
    }),
    logger: { log() {} }
  }), /HTTP 503/);
});

test("rejects non-JSON and unhealthy JSON responses", async () => {
  const response = body => ({
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    async json() { return body; }
  });
  await assert.rejects(runHealthSmokeCheck({
    baseUrl: "https://example.com",
    fetchImpl: async () => response({ ok: true }),
    logger: { log() {} }
  }), /did not return JSON/);

  await assert.rejects(runHealthSmokeCheck({
    baseUrl: "https://example.com",
    fetchImpl: async () => ({
      ...response({ ok: false }),
      headers: { get: () => "application/json" }
    }),
    logger: { log() {} }
  }), /did not report ok=true/);
});

test("rejects invalid timeout values before making a request", async () => {
  let called = false;
  await assert.rejects(runHealthSmokeCheck({
    baseUrl: "https://example.com",
    timeoutValue: 999,
    fetchImpl: async () => { called = true; },
    logger: { log() {} }
  }), /between 1000 and 60000/);
  assert.equal(called, false);
});
