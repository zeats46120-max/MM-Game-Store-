"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");

test("order refund ledger migration is idempotent and imports legacy order refunds", () => {
  assert.match(server, /CREATE TABLE IF NOT EXISTS order_refund_ledger/);
  assert.match(server, /PRIMARY KEY REFERENCES orders\(id\)/);
  assert.match(server, /wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions\(id\)/);
  assert.match(server, /INSERT INTO order_refund_ledger/);
  assert.ok(server.includes("reference_id LIKE 'ORDER_REFUND:%'"));
  assert.ok(server.includes("translate(split_part(reference_id"));
  assert.match(server, /ON CONFLICT\(order_id\) DO NOTHING/);
});

test("admin rejection claims a unique refund before crediting wallet", () => {
  const routeStart = server.indexOf('app.patch("/api/admin/orders/:id"');
  assert.notEqual(routeStart, -1);
  const routeEnd = server.indexOf("// Admin reconciliation for unknown supplier attempts.", routeStart);
  const route = server.slice(routeStart, routeEnd === -1 ? undefined : routeEnd);
  const claim = route.indexOf("INSERT INTO order_refund_ledger");
  const wallet = route.indexOf("UPDATE wallets SET balance=balance+$1");
  const transaction = route.indexOf("INSERT INTO wallet_transactions");
  const link = route.indexOf("UPDATE order_refund_ledger SET wallet_transaction_id");
  assert.ok(claim >= 0);
  assert.ok(wallet > claim);
  assert.ok(transaction > wallet);
  assert.ok(link > transaction);
  assert.match(route, /ON CONFLICT\(order_id\) DO NOTHING/);
  assert.match(route, /if\(!refundClaim\.rowCount\)/);
});
"));
  assert.match(server, /ON CONFLICT\(order_id\) DO NOTHING/);
});

test("admin rejection claims a unique refund before crediting wallet", () => {
  const routeStart = server.indexOf('app.patch("/api/admin/orders/:id"');
  assert.notEqual(routeStart, -1);
  const routeEnd = server.indexOf("// Admin reconciliation for unknown supplier attempts.", routeStart);
  const route = server.slice(routeStart, routeEnd === -1 ? undefined : routeEnd);
  const claim = route.indexOf("INSERT INTO order_refund_ledger");
  const wallet = route.indexOf("UPDATE wallets SET balance=balance+$1");
  const transaction = route.indexOf("INSERT INTO wallet_transactions");
  const link = route.indexOf("UPDATE order_refund_ledger SET wallet_transaction_id");
  assert.ok(claim >= 0);
  assert.ok(wallet > claim);
  assert.ok(transaction > wallet);
  assert.ok(link > transaction);
  assert.match(route, /ON CONFLICT\(order_id\) DO NOTHING/);
  assert.match(route, /if\(!refundClaim\.rowCount\)/);
});
