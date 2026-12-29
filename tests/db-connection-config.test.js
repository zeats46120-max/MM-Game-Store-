"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeDatabaseConnectionString } = require("../db-connection-config");

test("normalizes deprecated SSL aliases to explicit verify-full", () => {
  for (const mode of ["prefer", "require", "verify-ca", "REQUIRE"]) {
    const input = `postgresql://app:secret@db.example.test:5432/mmgs?sslmode=${mode}`;
    const output = new URL(normalizeDatabaseConnectionString(input));
    assert.equal(output.searchParams.get("sslmode"), "verify-full");
    assert.equal(output.username, "app");
    assert.equal(output.password, "secret");
    assert.equal(output.hostname, "db.example.test");
    assert.equal(output.pathname, "/mmgs");
  }
});

test("preserves unrelated connection options when normalizing SSL mode", () => {
  const input = "postgres://app:p%40ss@db.example.test/mmgs?application_name=mmgs&sslmode=require&connect_timeout=8";
  const output = new URL(normalizeDatabaseConnectionString(input));
  assert.equal(output.searchParams.get("sslmode"), "verify-full");
  assert.equal(output.searchParams.get("application_name"), "mmgs");
  assert.equal(output.searchParams.get("connect_timeout"), "8");
  assert.equal(output.password, "p%40ss");
});

test("leaves already explicit or non-legacy SSL modes unchanged", () => {
  for (const mode of ["verify-full", "disable", "no-verify"]) {
    const input = `postgres://app@db.example.test/mmgs?sslmode=${mode}`;
    assert.equal(normalizeDatabaseConnectionString(input), input);
  }
});

test("leaves connection strings without an SSL mode unchanged", () => {
  const input = "postgres://app@db.example.test/mmgs?application_name=mmgs";
  assert.equal(normalizeDatabaseConnectionString(input), input);
});

test("leaves non-PostgreSQL and malformed values unchanged for driver validation", () => {
  for (const input of ["https://example.test/path?sslmode=require", "not-a-url"]) {
    assert.equal(normalizeDatabaseConnectionString(input), input);
  }
});
