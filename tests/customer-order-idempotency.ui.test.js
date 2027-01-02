"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "js", "customer-page.js"), "utf8");

test("customer order retry key survives a page reload in tab-scoped session storage", () => {
  assert.match(html, /sessionStorage\.getItem\('mmgs_pending_order_retry'\)/);
  assert.match(html, /sessionStorage\.setItem\('mmgs_pending_order_retry'/);
  assert.match(html, /sessionStorage\.removeItem\('mmgs_pending_order_retry'\)/);
  assert.match(html, /'Idempotency-Key':pendingOrderKey/);
});

test("customer order retry key is retained on failed submission and cleared only after success", () => {
  const clearKey = html.indexOf("sessionStorage.removeItem('mmgs_pending_order_retry')");
  const handlerStart = html.indexOf("$('orderForm').onsubmit=async e=>{");
  const refreshOrders = html.indexOf("await loadMyOrders();", handlerStart);
  const failureHandler = html.indexOf("catch(err){", refreshOrders);
  assert.ok(handlerStart >= 0, "customer order submit handler must exist");
  assert.ok(clearKey > refreshOrders, "retry key must clear after wallet and order refresh");
  assert.ok(failureHandler > clearKey, "failure handler must follow the success-only key clear");
});

test("customer order request fingerprint changes when submitted order data changes", () => {
  assert.match(html, /const serializedOrder=JSON\.stringify\(data\)/);
  assert.match(html, /pendingOrderPayload!==serializedOrder/);
});
