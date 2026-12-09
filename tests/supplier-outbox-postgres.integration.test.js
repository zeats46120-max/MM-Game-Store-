"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const {
  runSupplierOutboxMigration,
  enqueueSupplierOrder,
  claimNextSupplierJob,
  markSupplierJobUnknown
} = require("../supplier-outbox");

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL outbox migration, atomic enqueue and concurrent claim are safe", {
  skip: !databaseUrl
}, async () => {
  const schema = "mmgs_outbox_" + crypto.randomBytes(6).toString("hex");
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  let pool;
  try {
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 5
    });
    await pool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY)");
    await pool.query(`
      CREATE TABLE supplier_orders (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL,
        provider_id INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        supplier_order_id TEXT,
        status TEXT NOT NULL DEFAULT 'Pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        attempt_number INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      )
    `);
    await runSupplierOutboxMigration(pool);

    // The order and outbox row must roll back together.
    const rollbackClient = await pool.connect();
    try {
      await rollbackClient.query("BEGIN");
      const rolledBackOrder = await rollbackClient.query("INSERT INTO orders DEFAULT VALUES RETURNING id");
      await enqueueSupplierOrder(rollbackClient, {
        orderId: rolledBackOrder.rows[0].id,
        suppliers: [{
          provider_id: 1,
          provider_code: "PACKETUP",
          supplier_game_code: "pubg",
          supplier_package_code: "pubg-660",
          supplier_catalog_game_id: 1,
          supplier_catalog_package_id: 1,
          cost: "8.90",
          currency: "USD"
        }]
      });
      await rollbackClient.query("ROLLBACK");
    } finally {
      rollbackClient.release();
    }
    const rolledBackCount = await pool.query("SELECT COUNT(*)::int AS count FROM supplier_order_outbox");
    assert.equal(rolledBackCount.rows[0].count, 0);

    const inserted = await pool.query("INSERT INTO orders DEFAULT VALUES RETURNING id");
    const orderId = inserted.rows[0].id;
    const client = await pool.connect();
    let job;
    try {
      await client.query("BEGIN");
      const candidates = [{
        provider_id: 1,
        provider_code: "PACKETUP",
        supplier_game_code: "pubg",
        supplier_package_code: "pubg-660",
        supplier_catalog_game_id: 1,
        supplier_catalog_package_id: 1,
        cost: "8.90",
        currency: "USD"
      }];
      job = await enqueueSupplierOrder(client, { orderId, suppliers: candidates });
      const duplicate = await enqueueSupplierOrder(client, { orderId, suppliers: candidates });
      assert.equal(duplicate.id, job.id, "same order must reuse the original outbox row");
      assert.deepEqual(job.payload.suppliers[0], {
        providerId: 1,
        providerCode: "PACKETUP",
        supplierGameCode: "pubg",
        supplierPackageCode: "pubg-660",
        catalogGameId: 1,
        catalogPackageId: 1,
        cost: "8.90",
        currency: "USD"
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const claims = await Promise.all([
      claimNextSupplierJob(pool, { workerId: "integration-worker-a", leaseSeconds: 30 }),
      claimNextSupplierJob(pool, { workerId: "integration-worker-b", leaseSeconds: 30 })
    ]);
    const claimed = claims.filter(Boolean);
    assert.equal(claimed.length, 1, "exactly one concurrent worker may claim a pending row");
    assert.equal(claimed[0].order_id, orderId);
    assert.equal(claimed[0].status, "Processing");

    const unknown = await markSupplierJobUnknown(pool, {
      jobId: Number(claimed[0].id),
      workerId: claimed[0].lease_owner,
      error: "Integration test: ambiguous remote outcome"
    });
    assert.equal(unknown.status, "Unknown");

    const persisted = await pool.query(
      "SELECT status, attempts, payload FROM supplier_order_outbox WHERE order_id=$1",
      [orderId]
    );
    assert.equal(persisted.rows[0].status, "Unknown");
    assert.equal(Number(persisted.rows[0].attempts), 1);
    assert.equal(persisted.rows[0].payload.suppliers[0].providerCode, "PACKETUP");

    const expiredOrder = await pool.query("INSERT INTO orders DEFAULT VALUES RETURNING id");
    const expiredOrderId = expiredOrder.rows[0].id;
    await pool.query(
      "INSERT INTO supplier_order_outbox(order_id,payload,idempotency_key,status,lease_owner,lease_expires_at) VALUES($1,$2::jsonb,$3,'Processing','crashed-worker',NOW()-INTERVAL '1 minute')",
      [expiredOrderId, JSON.stringify({ orderId: expiredOrderId, suppliers: [] }), "mmgs-order-" + expiredOrderId]
    );
    await pool.query(
      "INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,status) VALUES($1,1,$2,'Pending')",
      [expiredOrderId, "mmgs-" + expiredOrderId + "-1"]
    );

    const noNewJob = await claimNextSupplierJob(pool, {
      workerId: "integration-worker-c",
      leaseSeconds: 30
    });
    assert.equal(noNewJob, null);
    const quarantined = await pool.query(`
      SELECT ob.status AS outbox_status, so.status AS attempt_status
      FROM supplier_order_outbox ob
      JOIN supplier_orders so ON so.order_id=ob.order_id
      WHERE ob.order_id=$1
    `, [expiredOrderId]);
    assert.equal(quarantined.rows[0].outbox_status, "Unknown");
    assert.equal(quarantined.rows[0].attempt_status, "Unknown");
  } finally {
    if (pool) await pool.end();
    try { await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await adminPool.end(); }
  }
});
