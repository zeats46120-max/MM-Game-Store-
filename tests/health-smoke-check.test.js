"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { healthUrlFromBase } = require("../scripts/health-smoke-check");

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
