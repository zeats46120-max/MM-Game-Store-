"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const outbox = require("../supplier-outbox");

function fakeClient(responses = []) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next || { rowCount: 0, rows: [] };
    },
    release() { calls.push({ release: true }); }
  };
}

test("outbox exports a bounded retry policy", async () => {
  assert.equal(outbox.DEFAULT_MAX_ATTEMPTS, 5);
  await assert.rejects(outbox.enqueueSupplierOrder({ query() {} }, { orderId: 0, suppliers: [] }), /orderId/);
  await assert.rejects(outbox.enqueueSupplierOrder({ query() {} }, { orderId: 1, suppliers: [] }), /suppliers/);
});

test("enqueue stores stable order idempotency key and minimal payload", async () => {
  const client = fakeClient([{ rowCount: 1, rows: [{ id: "9", order_id: 42 }] }]);
  const row = await outbox.enqueueSupplierOrder(client, {
    orderId: 42,
    suppliers: [{
      provider_id: 3,
      provider_code: "PACKETUP",
      supplier_game_code: "pubg",
      supplier_package_code: "pubg-660",
      supplier_catalog_game_id: 11,
      supplier_catalog_package_id: 22,
      cost: "8.90",
      currency: "USD"
    }]
  });
  assert.equal(row.order_id, 42);
  assert.match(client.calls[0].sql, /ON CONFLICT \(order_id\) DO NOTHING/);
  assert.equal(client.calls[0].params[0], 42);
  assert.deepEqual(JSON.parse(client.calls[0].params[1]), {
    orderId: 42,
    suppliers: [{
      providerId: 3,
      providerCode: "PACKETUP",
      supplierGameCode: "pubg",
      supplierPackageCode: "pubg-660",
      catalogGameId: 11,
      catalogPackageId: 22,
      cost: "8.90",
      currency: "USD"
    }]
  });
  assert.equal(client.calls[0].params[2], "mmgs-order-42");
  assert.equal(client.calls[0].params[3], 5);
});

test("enqueue accepts an identical existing row but rejects key mismatch", async () => {
  const client = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{
      order_id: 42,
      idempotency_key: "mmgs-order-42",
      payload: {
        orderId: 42,
        suppliers: [{
          providerId: 3,
          providerCode: "PACKETUP",
          supplierGameCode: "pubg",
          supplierPackageCode: "pubg-660",
          catalogGameId: 11,
          catalogPackageId: 22,
          cost: "8.90",
          currency: "USD"
        }]
      }
    }] }
  ]);
  const row = await outbox.enqueueSupplierOrder(client, {
    orderId: 42,
    suppliers: [{
      provider_id: 3,
      provider_code: "PACKETUP",
      supplier_game_code: "pubg",
      supplier_package_code: "pubg-660",
      supplier_catalog_game_id: 11,
      supplier_catalog_package_id: 22,
      cost: "8.90",
      currency: "USD"
    }]
  });
  assert.equal(row.idempotency_key, "mmgs-order-42");

  const conflict = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{ order_id: 42, idempotency_key: "unexpected" }] }
  ]);
  await assert.rejects(
    outbox.enqueueSupplierOrder(conflict, {
    orderId: 42,
    suppliers: [{
      provider_id: 3,
      provider_code: "PACKETUP",
      supplier_game_code: "pubg",
      supplier_package_code: "pubg-660",
      supplier_catalog_game_id: 11,
      supplier_catalog_package_id: 22,
      cost: "8.90",
      currency: "USD"
    }]
  }),
    /SUPPLIER_OUTBOX_IDEMPOTENCY_CONFLICT/
  );
});

test("duplicate order with changed supplier snapshot is rejected", async () => {
  const existingPayload = {
    orderId: 42,
    suppliers: [{
      providerId: 3,
      providerCode: "PACKETUP",
      supplierGameCode: "pubg",
      supplierPackageCode: "pubg-660",
      catalogGameId: 11,
      catalogPackageId: 22,
      cost: "8.90",
      currency: "USD"
    }]
  };
  const client = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{
      order_id: 42,
      idempotency_key: "mmgs-order-42",
      payload: existingPayload
    }] }
  ]);
  await assert.rejects(
    outbox.enqueueSupplierOrder(client, {
      orderId: 42,
      suppliers: [{
        provider_id: 3,
        provider_code: "PACKETUP",
        supplier_game_code: "pubg",
        supplier_package_code: "pubg-660",
        supplier_catalog_game_id: 11,
        supplier_catalog_package_id: 22,
        cost: "9.10",
        currency: "USD"
      }]
    }),
    /SUPPLIER_OUTBOX_PAYLOAD_CONFLICT/
  );
});

test("claim uses SKIP LOCKED and turns expired in-flight work Unknown", async () => {
  const client = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{ id: "7" }] },
    { rowCount: 1, rows: [{ id: "7", status: "Processing", attempts: 1 }] },
    { rowCount: 0, rows: [] }
  ]);
  const pool = { async connect() { return client; } };
  const job = await outbox.claimNextSupplierJob(pool, { workerId: "worker-a", leaseSeconds: 45 });
  assert.equal(job.status, "Processing");
  assert.match(client.calls[1].sql, /UPDATE supplier_orders so/);
  assert.match(client.calls[1].sql, /status='Unknown'/);
  assert.match(client.calls[2].sql, /UPDATE supplier_order_outbox/);
  assert.match(client.calls[2].sql, /status='Unknown'/);
  assert.match(client.calls[3].sql, /FOR UPDATE SKIP LOCKED/);
  assert.deepEqual(client.calls[4].params, ["7", "worker-a", 45]);
  assert.equal(client.calls.at(-1).release, true);
});

test("claim with no ready jobs commits and returns null", async () => {
  const client = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] }
  ]);
  const job = await outbox.claimNextSupplierJob({ connect: async () => client }, { workerId: "worker-b" });
  assert.equal(job, null);
  assert.equal(client.calls.some(x => x.sql === "COMMIT"), true);
});

test("completion persists supplier reference and enforces lease owner", async () => {
  const pool = { query: async (sql, params) => {
    assert.match(sql, /supplier_order_id=\$3/);
    assert.deepEqual(params, [7, "worker-a", "PKT-123"]);
    return { rowCount: 1, rows: [{ id: 7, status: "Completed", supplier_order_id: "PKT-123" }] };
  } };
  const result = await outbox.markSupplierJobCompleted(pool, {
    jobId: 7, workerId: "worker-a", supplierOrderId: "PKT-123"
  });
  assert.equal(result.supplier_order_id, "PKT-123");

  await assert.rejects(
    outbox.markSupplierJobCompleted({ query: async () => ({ rowCount: 0, rows: [] }) }, {
      jobId: 7, workerId: "wrong", supplierOrderId: "PKT-123"
    }),
    /SUPPLIER_OUTBOX_LEASE_LOST/
  );
});

test("retry only releases a known-safe failed submission and caps error text", async () => {
  let seen;
  const pool = { query: async (sql, params) => {
    seen = { sql, params };
    return { rowCount: 1, rows: [{ status: "Pending", attempts: 2, max_attempts: 5 }] };
  } };
  const result = await outbox.retrySupplierJob(pool, {
    jobId: 7, workerId: "worker-a", error: "x".repeat(1200), delaySeconds: 20
  });
  assert.equal(result.status, "Pending");
  assert.equal(seen.params[3].length, 1000);
  assert.match(seen.sql, /attempts >= max_attempts/);
});

test("ambiguous supplier outcomes become Unknown and are not retried", async () => {
  let seen;
  const pool = { query: async (sql, params) => {
    seen = { sql, params };
    return { rowCount: 1, rows: [{ id: 7, status: "Unknown" }] };
  } };
  const result = await outbox.markSupplierJobUnknown(pool, {
    jobId: 7, workerId: "worker-a", error: "network timeout after request"
  });
  assert.equal(result.status, "Unknown");
  assert.match(seen.sql, /status='Unknown'/);
  assert.equal(seen.params[1], "worker-a");
});

test("invalid worker leases and retry delays are rejected", async () => {
  const pool = { connect: async () => fakeClient() };
  await assert.rejects(outbox.claimNextSupplierJob(pool, { workerId: "w", leaseSeconds: 1 }), /leaseSeconds/);
  await assert.rejects(outbox.retrySupplierJob({}, {
    jobId: 1, workerId: "w", delaySeconds: 0
  }), /delaySeconds/);
});
