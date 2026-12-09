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

if (!databaseUrl) {
  test("supplier outbox PostgreSQL integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_supplier_outbox_" + crypto.randomBytes(6).toString("hex");
  let adminPool;
  let pool;

  test.before(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 5
    });
    await pool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY)");
    await runSupplierOutboxMigration(pool);
  });

  test("PostgreSQL outbox migration, idempotent enqueue and concurrent claim are safe", async () => {
    const inserted = await pool.query("INSERT INTO orders DEFAULT VALUES RETURNING id");
    const orderId = inserted.rows[0].id;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const job = await enqueueSupplierOrder(client, {
        orderId,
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
      assert.equal(job.order_id, orderId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const duplicateClient = await pool.connect();
    try {
      await duplicateClient.query("BEGIN");
      const duplicate = await enqueueSupplierOrder(duplicateClient, {
        orderId,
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
      assert.equal(duplicate.idempotency_key, "mmgs-order-" + orderId);
      await duplicateClient.query("COMMIT");
    } catch (error) {
      await duplicateClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      duplicateClient.release();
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
      "SELECT status, attempts FROM supplier_order_outbox WHERE order_id=$1",
      [orderId]
    );
    assert.equal(persisted.rows[0].status, "Unknown");
    assert.equal(Number(persisted.rows[0].attempts), 1);
  });

  test.after(async () => {
    if (pool) await pool.end();
    if (adminPool) {
      try {
        await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      } finally {
        await adminPool.end();
      }
    }
  });
}
