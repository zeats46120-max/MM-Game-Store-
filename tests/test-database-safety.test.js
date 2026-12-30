"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { assertDisposableTestDatabase } = require("./test-database-safety");

test("accepts only the expected loopback disposable PostgreSQL database", () => {
  const url = "postgresql://ci@127.0.0.1:5432/customer_order_privacy_test";
  assert.equal(assertDisposableTestDatabase(url, "customer_order_privacy_test"), url);
});

test("rejects remote database hosts", () => {
  assert.throws(
    () => assertDisposableTestDatabase("postgres://ci@db.example.com/customer_order_privacy_test", "customer_order_privacy_test"),
    /non-loopback/
  );
});

test("rejects an unexpected database name", () => {
  assert.throws(
    () => assertDisposableTestDatabase("postgres://ci@127.0.0.1/staging", "customer_order_privacy_test"),
    /unexpected database/
  );
});

test("rejects non-PostgreSQL URLs", () => {
  assert.throws(
    () => assertDisposableTestDatabase("https://127.0.0.1/customer_order_privacy_test", "customer_order_privacy_test"),
    /non-PostgreSQL/
  );
});
