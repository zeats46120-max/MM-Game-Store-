"use strict";

const assert = require("node:assert/strict");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function assertDisposableTestDatabase(connectionString, expectedDatabaseName) {
  assert.equal(typeof connectionString, "string", "A disposable PostgreSQL URL is required");
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("Refusing malformed PostgreSQL test database URL");
  }
  assert.ok(
    parsed.protocol === "postgres:" || parsed.protocol === "postgresql:",
    "Refusing non-PostgreSQL test database URL"
  );
  assert.ok(LOOPBACK_HOSTS.has(parsed.hostname),
    "Refusing non-loopback PostgreSQL test database");
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\\/+/, ""));
  assert.equal(databaseName, expectedDatabaseName,
    "Refusing unexpected database; only the named disposable CI database is allowed");
  return connectionString;
}

module.exports = { assertDisposableTestDatabase };
