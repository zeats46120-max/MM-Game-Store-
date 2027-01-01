"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { runOrderRefundLedgerMigration } = require("../order-refunds");

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  test("order refund ledger PostgreSQL integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_refund_ledger_" + crypto.randomBytes(6).toString("hex");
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
    await pool.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await pool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), price BIGINT NOT NULL, status TEXT NOT NULL)");
    await pool.query("CREATE TABLE wallets (customer_id INTEGER PRIMARY KEY REFERENCES customers(id), balance BIGINT NOT NULL)");
    await pool.query(`
      CREATE TABLE wallet_transactions (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        transaction_type TEXT NOT NULL,
        amount BIGINT NOT NULL,
        reference_id TEXT,
        description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE order_refund_ledger (
        order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        amount BIGINT NOT NULL CHECK(amount > 0),
        wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query("INSERT INTO customers VALUES(1)");
    await pool.query("INSERT INTO wallets VALUES(1,5000)");
    await pool.query("INSERT INTO orders(customer_id,price,status) VALUES(1,12000,'Pending')");

    // Keep the historical refund fixture isolated from the concurrent-refund case.
    await pool.query("INSERT INTO customers VALUES(2)");
    await pool.query("INSERT INTO wallets VALUES(2,13000)");
    const legacyOrder = await pool.query(
      "INSERT INTO orders(customer_id,price,status) VALUES(2,8000,'Rejected') RETURNING id"
    );
    await pool.query(
      "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) VALUES(2,'REFUND',8000,$1,'legacy order refund')",
      ["ORDER_REFUND:" + legacyOrder.rows[0].id]
    );
  });

  async function refundOnce(orderId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        "SELECT id,customer_id,price,status FROM orders WHERE id=$1 FOR UPDATE",
        [orderId]
      );
      if (!found.rowCount || found.rows[0].status !== "Pending") {
        await client.query("ROLLBACK");
        return false;
      }
      const order = found.rows[0];
      const claim = await client.query(`
        INSERT INTO order_refund_ledger(order_id,customer_id,amount)
        VALUES($1,$2,$3)
        ON CONFLICT(order_id) DO NOTHING
        RETURNING order_id
      `, [order.id, order.customer_id, order.price]);
      if (!claim.rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query(
        "UPDATE wallets SET balance=balance+$1 WHERE customer_id=$2",
        [order.price, order.customer_id]
      );
      const ledger = await client.query(`
        INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
        VALUES($1,'REFUND',$2,$3,$4)
        RETURNING id
      `, [order.customer_id, order.price, "ORDER_REFUND:" + order.id, "Refund integration test"]);
      await client.query(
        "UPDATE order_refund_ledger SET wallet_transaction_id=$1 WHERE order_id=$2",
        [ledger.rows[0].id, order.id]
      );
      await client.query("UPDATE orders SET status='Rejected' WHERE id=$1", [order.id]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  test("refund ledger migration imports legacy refunds without crediting the wallet again", async () => {
    const before = await pool.query("SELECT balance FROM wallets WHERE customer_id=2");
    const legacyTransaction = await pool.query(
      "SELECT id FROM wallet_transactions WHERE customer_id=2 AND reference_id LIKE 'ORDER_REFUND:%'"
    );
    await runOrderRefundLedgerMigration(pool);
    await runOrderRefundLedgerMigration(pool);

    const legacy = await pool.query(
      "SELECT order_id,customer_id,amount,wallet_transaction_id FROM order_refund_ledger WHERE customer_id=2 AND amount=8000"
    );
    assert.equal(legacy.rowCount, 1);
    assert.equal(legacy.rows[0].customer_id, 2);
    assert.equal(legacy.rows[0].wallet_transaction_id, legacyTransaction.rows[0].id);

    const after = await pool.query("SELECT balance FROM wallets WHERE customer_id=2");
    assert.equal(after.rows[0].balance, before.rows[0].balance);
  });

  test("concurrent and repeated refund attempts credit the wallet exactly once", async () => {
    const order = await pool.query("SELECT id FROM orders LIMIT 1");
    const orderId = order.rows[0].id;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => refundOnce(orderId))
    );
    assert.equal(results.filter(Boolean).length, 1);

    const [wallet, transactions, claims] = await Promise.all([
      pool.query("SELECT balance FROM wallets WHERE customer_id=1"),
      pool.query("SELECT COUNT(*)::int AS count FROM wallet_transactions WHERE reference_id=$1", ["ORDER_REFUND:" + orderId]),
      pool.query("SELECT COUNT(*)::int AS count FROM order_refund_ledger WHERE order_id=$1", [orderId])
    ]);
    assert.equal(Number(wallet.rows[0].balance), 17000);
    assert.equal(transactions.rows[0].count, 1);
    assert.equal(claims.rows[0].count, 1);

    // Even if a later admin mistake resets the order status, the unique refund claim still protects the balance.
    await pool.query("UPDATE orders SET status='Pending' WHERE id=$1", [orderId]);
    assert.equal(await refundOnce(orderId), false);
    const finalWallet = await pool.query("SELECT balance FROM wallets WHERE customer_id=1");
    assert.equal(Number(finalWallet.rows[0].balance), 17000);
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
