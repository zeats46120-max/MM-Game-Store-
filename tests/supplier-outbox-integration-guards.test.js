"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");

test("outbox eligibility resolves supplier codes from linked catalog records", () => {
  assert.match(server, /COALESCE\(NULLIF\(BTRIM\(gm\.supplier_game_code\),\x27\x27\),scg\.supplier_game_code\) AS supplier_game_code/);
  assert.match(server, /COALESCE\(NULLIF\(BTRIM\(pm\.supplier_package_code\),\x27\x27\),scp\.supplier_package_code\) AS supplier_package_code/);
  assert.match(server, /const dispatchableSuppliers=await getEligibleSuppliers\(client,pid\)/);
});

test("outbox supplier mapping remains constrained to the same provider", () => {
  assert.match(server, /scp\.provider_id=pm\.provider_id/);
  assert.match(server, /scg\.provider_id=pm\.provider_id/);
});

test("wallet order, purchase ledger, idempotency record and outbox share one transaction", () => {
  const routeStart = server.indexOf('app.post("/api/orders"');
  assert.notEqual(routeStart, -1);
  const routeEnd = server.indexOf('// Admin payment account settings', routeStart);
  const route = server.slice(routeStart, routeEnd === -1 ? undefined : routeEnd);
  const debit = route.indexOf("UPDATE wallets");
  const order = route.indexOf("INSERT INTO orders");
  const purchase = route.indexOf("INSERT INTO wallet_transactions");
  const idempotency = route.indexOf("INSERT INTO customer_order_idempotency");
  const outbox = route.indexOf("await enqueueSupplierOrder(client");
  const commit = route.indexOf('client.query("COMMIT")', outbox);
  assert.ok(debit >= 0, 'wallet debit must be present');
  assert.ok(order > debit, 'order insert must follow wallet debit');
  assert.ok(purchase > order, 'purchase ledger must follow order insert');
  assert.ok(idempotency > purchase, 'idempotency record must follow purchase ledger');
  assert.ok(outbox > idempotency, 'outbox enqueue must follow idempotency record');
  assert.ok(commit > outbox, 'commit must follow outbox enqueue');
  assert.match(route, /const mappedSuppliers=dispatchableSuppliers\.filter/);\n  assert.match(route, /if\(mappedSuppliers\.length\)/);
});

test("outbox migration runs after supplier order schema is established", () => {
  const migration = server.indexOf("await runSupplierOutboxMigration(pool)");
  const supplierOrders = server.indexOf("CREATE TABLE IF NOT EXISTS supplier_orders");
  assert.ok(supplierOrders >= 0 && migration > supplierOrders);
  const outboxModule = fs.readFileSync(path.join(__dirname, "..", "supplier-outbox.js"), "utf8");
  assert.match(outboxModule, /REFERENCES orders\(id\) ON DELETE CASCADE/);
});

test("admin completion is blocked until supplier outbox and attempt state are safe", () => {
  const routeStart = server.indexOf('app.patch("/api/admin/orders/:id"');
  assert.notEqual(routeStart, -1);
  const routeEnd = server.indexOf('app.', routeStart + 10);
  const route = server.slice(routeStart, routeEnd === -1 ? undefined : routeEnd);
  assert.ok(route.includes("FROM supplier_order_outbox"));
  assert.ok(route.includes("WHERE order_id=$1"));
  assert.ok(route.includes("FOR UPDATE"));
  assert.ok(route.includes('outboxState.rows[0].status!=="Completed"'));
  assert.ok(route.includes("outboxState.rowCount && attemptCount===0"));
  assert.ok(route.includes("completed_count"));
});

test("admin rejection cancels pending jobs but blocks in-flight or ambiguous supplier jobs", () => {
  const routeStart = server.indexOf('app.patch("/api/admin/orders/:id"');
  const routeEnd = server.indexOf('app.', routeStart + 10);
  const route = server.slice(routeStart, routeEnd === -1 ? undefined : routeEnd);
  assert.ok(route.includes('outboxState.rows[0].status==="Pending"'));
  assert.ok(route.includes("Cancelled before supplier submission by admin rejection"));
  assert.ok(route.includes('!["Failed","Completed"].includes'));
  assert.ok(route.includes("Supplier submission လက်ခံထားကြောင်းရှိသော်လည်း Supplier Attempt မှတ်တမ်းမရှိသေးပါ"));
  assert.ok(route.includes("status <> 'Failed'"));
});

test("admin reconciliation synchronizes Unknown outbox state with verified supplier outcome", () => {
  const routeStart = server.indexOf('app.post("/api/admin/orders/:orderId/supplier-attempts/:attemptId/reconcile"');
  const routeEnd = server.indexOf("// Admin customer management", routeStart);
  const route = server.slice(routeStart, routeEnd);
  assert.ok(route.includes("SELECT id,status FROM supplier_order_outbox WHERE order_id=$1 FOR UPDATE"));
  assert.ok(route.includes('outboxState.rows[0].status==="Unknown"'));
  assert.ok(route.includes('nextStatus==="Completed"?"Completed":"Failed"'));
  assert.ok(route.includes("supplier_order_id=COALESCE"));
  assert.ok(route.includes("WHERE id=$1 AND status='Unknown'"));
});
