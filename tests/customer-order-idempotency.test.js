"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  validateOrderIdempotencyKey,
  createOrderRequestHash
} = require("../customer-order-idempotency");

test("order idempotency keys require a bounded safe character set", () => {
  assert.equal(validateOrderIdempotencyKey("550e8400-e29b-41d4-a716-446655440000"), true);
  assert.equal(validateOrderIdempotencyKey("short"), false);
  assert.equal(validateOrderIdempotencyKey("x".repeat(101)), false);
  assert.equal(validateOrderIdempotencyKey("bad key with spaces"), false);
  assert.equal(validateOrderIdempotencyKey(null), false);
});

test("order request hashes are stable for normalized equivalent input", () => {
  const first = createOrderRequestHash({
    gameId: "2",
    packageId: "7",
    playerId: "  123456  ",
    serverId: "  1001  "
  });
  const second = createOrderRequestHash({
    gameId: 2,
    packageId: 7,
    playerId: "123456",
    serverId: "1001"
  });
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
});

test("order request hashes differ when the selected package or player changes", () => {
  const base = {
    gameId: 2,
    packageId: 7,
    playerId: "123456",
    serverId: "1001"
  };
  assert.notEqual(
    createOrderRequestHash(base),
    createOrderRequestHash({ ...base, packageId: 8 })
  );
  assert.notEqual(
    createOrderRequestHash(base),
    createOrderRequestHash({ ...base, playerId: "654321" })
  );
});
