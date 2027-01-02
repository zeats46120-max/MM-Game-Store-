"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const {
  runOrderRefundLedgerMigration,
  finalizeFailedSupplierOrder
} = require("../order-refunds");

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  test("supplier failure refund PostgreSQL integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_supplier_refund_" + crypto.randomBytes(6).toString("hex");
  let adminPool;
  let pool;

  test.before(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 12
    });
    assert.equal((await pool.query("SELECT current_schema() AS name")).rows[0].name,schema);
    await pool.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await pool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY,customer_id INTEGER,price BIGINT NOT NULL,status TEXT NOT NULL)");
    await pool.query("CREATE TABLE wallets (customer_id INTEGER PRIMARY KEY,balance BIGINT NOT NULL DEFAULT 0,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query(`
      CREATE TABLE wallet_transactions (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        transaction_type TEXT NOT NULL,
        amount BIGINT NOT NULL,
        reference_id TEXT,
        description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE supplier_orders (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE supplier_order_outbox (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL UNIQUE,
        status TEXT NOT NULL,
        lease_owner TEXT,
        lease_expires_at TIMESTAMPTZ,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query("INSERT INTO customers(id) VALUES(1),(2),(3)");
    await runOrderRefundLedgerMigration(pool);
  });

  async function createOrder(customerId, status, attempts) {
    const order = await pool.query(
      "INSERT INTO orders(customer_id,price,status) VALUES($1,12000,$2) RETURNING id",
      [customerId,status]
    );
    const id = order.rows[0].id;
    await pool.query("INSERT INTO wallets(customer_id,balance) VALUES($1,5000)",[customerId]);
    await pool.query(
      "INSERT INTO supplier_order_outbox(order_id,status,lease_owner,lease_expires_at) VALUES($1,'Failed','worker-1',NOW())",
      [id]
    );
    for (const attempt of attempts) {
      await pool.query(
        "INSERT INTO supplier_orders(order_id,status,last_error) VALUES($1,$2,$3)",
        [id,attempt.status,attempt.lastError || null]
      );
    }
    return id;
  }

  async function finalize(orderId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await finalizeFailedSupplierOrder(client,orderId);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  test("definitive exhaustion rejects and refunds once, including concurrent finalizers", async () => {
    const orderId = await createOrder(1,"Processing",[
      {status:"Failed"},{status:"Failed"}
    ]);
    const results = await Promise.all([
      finalize(orderId),
      finalize(orderId)
    ]);
    assert.ok(results.some(result => result.status === "refunded"));
    const wallet = await pool.query("SELECT balance FROM wallets WHERE customer_id=1");
    const order = await pool.query("SELECT status FROM orders WHERE id=$1",[orderId]);
    const ledger = await pool.query("SELECT amount,wallet_transaction_id FROM order_refund_ledger WHERE order_id=$1",[orderId]);
    const transactions = await pool.query(
      "SELECT COUNT(*)::int AS count FROM wallet_transactions WHERE reference_id=$1",
      ["ORDER_REFUND:" + orderId]
    );
    assert.equal(Number(wallet.rows[0].balance),17000);
    assert.equal(order.rows[0].status,"Rejected");
    assert.equal(Number(ledger.rows[0].amount),12000);
    assert.ok(ledger.rows[0].wallet_transaction_id);
    assert.equal(transactions.rows[0].count,1);

    await pool.query("UPDATE orders SET status='Processing' WHERE id=$1",[orderId]);
    const replay = await finalize(orderId);
    assert.equal(replay.status,"already_refunded");
    const after = await pool.query("SELECT balance FROM wallets WHERE customer_id=1");
    assert.equal(Number(after.rows[0].balance),17000);
  });

  test("unknown supplier outcome is quarantined and never auto-refunded", async () => {
    const orderId = await createOrder(2,"Processing",[
      {status:"Failed"},{status:"Unknown",lastError:"PACKETUP_NETWORK_TIMEOUT"}
    ]);
    const result = await finalize(orderId);
    assert.equal(result.status,"manual_review");
    const [wallet,order,outbox,ledger] = await Promise.all([
      pool.query("SELECT balance FROM wallets WHERE customer_id=2"),
      pool.query("SELECT status FROM orders WHERE id=$1",[orderId]),
      pool.query("SELECT status FROM supplier_order_outbox WHERE order_id=$1",[orderId]),
      pool.query("SELECT COUNT(*)::int AS count FROM order_refund_ledger WHERE order_id=$1",[orderId])
    ]);
    assert.equal(Number(wallet.rows[0].balance),5000);
    assert.equal(order.rows[0].status,"Processing");
    assert.equal(outbox.rows[0].status,"Unknown");
    assert.equal(ledger.rows[0].count,0);
  });

  test("definitive HTTP 429 exhaustion is safe to refund after the retry budget ends", async () => {
    const orderId = await createOrder(3,"Pending",[
      {status:"Pending",lastError:"PACKETUP_RATE_LIMITED (HTTP 429)"}
    ]);
    const result = await finalize(orderId);
    assert.equal(result.status,"refunded");
    const attempt = await pool.query("SELECT status FROM supplier_orders WHERE order_id=$1",[orderId]);
    const order = await pool.query("SELECT status FROM orders WHERE id=$1",[orderId]);
    assert.equal(attempt.rows[0].status,"Failed");
    assert.equal(order.rows[0].status,"Rejected");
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
