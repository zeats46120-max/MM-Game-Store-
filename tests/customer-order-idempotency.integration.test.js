"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  test("customer order idempotency PostgreSQL integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_order_idempotency_" + crypto.randomBytes(6).toString("hex");
  let adminPool;
  let appPool;

  test.before(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
    await adminPool.query("CREATE SCHEMA " + schema);
    appPool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 12
    });
    await appPool.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await appPool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY)");
    await appPool.query("INSERT INTO customers(id) VALUES (1),(2)");
    await appPool.query(`
      CREATE TABLE customer_order_idempotency (
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL CHECK(char_length(idempotency_key) BETWEEN 16 AND 100),
        request_hash TEXT NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
        order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY(customer_id,idempotency_key)
      )
    `);
  });

  test.after(async () => {
    if (appPool) await appPool.end();
    if (adminPool) {
      try {
        await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      } finally {
        await adminPool.end();
      }
    }
  });

  async function createOrReplay(customerId, key, requestHash) {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(74125,hashtext($1))",
        [String(customerId) + ":" + key]
      );
      const existing = await client.query(
        "SELECT request_hash,order_id FROM customer_order_idempotency WHERE customer_id=$1 AND idempotency_key=$2",
        [customerId,key]
      );
      if (existing.rowCount) {
        await client.query("COMMIT");
        if (existing.rows[0].request_hash !== requestHash) {
          return { conflict: true, orderId: existing.rows[0].order_id };
        }
        return { replayed: true, orderId: existing.rows[0].order_id };
      }

      const order = await client.query("INSERT INTO orders DEFAULT VALUES RETURNING id");
      await client.query(
        "INSERT INTO customer_order_idempotency(customer_id,idempotency_key,request_hash,order_id) VALUES($1,$2,$3,$4)",
        [customerId,key,requestHash,order.rows[0].id]
      );
      await client.query("COMMIT");
      return { replayed: false, orderId: order.rows[0].id };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  test("concurrent retries with the same customer/key create only one order", async () => {
    const key = crypto.randomUUID();
    const hash = crypto.createHash("sha256").update("same order payload").digest("hex");
    const results = await Promise.all(
      Array.from({ length: 10 }, () => createOrReplay(1,key,hash))
    );
    assert.equal(new Set(results.map(result => result.orderId)).size, 1);
    assert.equal(results.filter(result => result.replayed).length, 9);
    const count = await appPool.query("SELECT COUNT(*)::int AS count FROM orders");
    assert.equal(count.rows[0].count, 1);
  });

  test("reusing a customer's key with a different payload is detected", async () => {
    const key = crypto.randomUUID();
    const firstHash = crypto.createHash("sha256").update("payload A").digest("hex");
    const secondHash = crypto.createHash("sha256").update("payload B").digest("hex");
    const first = await createOrReplay(1,key,firstHash);
    const replay = await createOrReplay(1,key,firstHash);
    const conflict = await createOrReplay(1,key,secondHash);
    assert.equal(replay.orderId, first.orderId);
    assert.equal(replay.replayed, true);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.orderId, first.orderId);
  });

  test("idempotency keys are scoped to each customer", async () => {
    const key = crypto.randomUUID();
    const hash = crypto.createHash("sha256").update("same payload").digest("hex");
    const one = await createOrReplay(1,key,hash);
    const two = await createOrReplay(2,key,hash);
    assert.notEqual(one.orderId, two.orderId);
  });
}
