"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHexzAdapter, signHexzRequest } = require("../suppliers/hexz-adapter");
const { submitOrderToSupplier, assertSupplierOrderSubmissionAllowed } = require("../suppliers/service");

test("Hexz live key configured as Sandbox fails closed to Mock", () => {
  const adapter = createHexzAdapter({
    env: {
      HEXZ_API_KEY: "hxd_live_synthetic",
      HEXZ_API_SECRET: "synthetic-secret",
      HEXZ_MODE: "sandbox"
    },
    fetchImpl: async () => {
      throw new Error("Network must not be called");
    }
  });
  assert.equal(adapter.getMode(), "mock");
});

test("Hexz signing refuses to send an unsigned request without API secret", () => {
  assert.throws(
    () => signHexzRequest({
      apiKey: "hxd_test_synthetic",
      apiSecret: "",
      timestamp: 1730000000,
      nonce: "fixednonce1234",
      method: "GET",
      pathWithQuery: "/balance",
      rawBody: ""
    }),
    err => err.code === "HEXZ_API_SECRET_REQUIRED" && err.status === 503
  );
});

test("Live supplier order is rejected before attempt insert and adapter submission", async () => {
  const statements = [];
  let submitted = 0;
  const client = {
    async query(sql) {
      statements.push(String(sql));
      if (String(sql).includes("SELECT id, game_name")) {
        return {
          rowCount: 1,
          rows: [{
            id: 42,
            game_name: "Test Game",
            package_name: "Test Package",
            player_id: "player-1",
            server_id: null,
            status: "Pending"
          }]
        };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const adapter = {
    getMode: () => "live",
    getRuntimeInfo: () => ({ mode: "live", liveOrdersEnabled: false }),
    async submitOrder() {
      submitted += 1;
      throw new Error("Must not submit");
    }
  };
  const registry = { getAdapter: () => adapter };

  await assert.rejects(
    submitOrderToSupplier({
      pool,
      registry,
      orderId: 42,
      getNextSupplierForOrder: async () => ({
        supplier: {
          provider_code: "HEXZ",
          provider_id: 7,
          supplier_package_code: "sku-1",
          cost: 1
        },
        attempt_number: 1
      }),
      transitionSupplierAttempt: async () => {
        throw new Error("Must not transition");
      }
    }),
    err => err.code === "LIVE_ORDERS_DISABLED" && err.statusCode === 409
  );

  assert.equal(statements.some(sql => /INSERT\\s+INTO\\s+supplier_orders/i.test(sql)), false);
  assert.equal(submitted, 0);
  assert.ok(statements.some(sql => sql === "ROLLBACK"));
});

test("Live order gate allows Mock/Sandbox and explicit Live opt-in only", () => {
  assert.equal(assertSupplierOrderSubmissionAllowed({ getMode: () => "mock" }), "mock");
  assert.equal(assertSupplierOrderSubmissionAllowed({ getMode: () => "sandbox" }), "sandbox");
  assert.equal(assertSupplierOrderSubmissionAllowed({
    getMode: () => "live",
    getRuntimeInfo: () => ({ mode: "live", liveOrdersEnabled: true })
  }), "live");
  assert.throws(
    () => assertSupplierOrderSubmissionAllowed({
      getMode: () => "live",
      getRuntimeInfo: () => ({ mode: "live", liveOrdersEnabled: false })
    }),
    err => err.code === "LIVE_ORDERS_DISABLED" && err.statusCode === 409
  );
});
