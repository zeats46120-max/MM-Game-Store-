"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const {
  applySupplierOutboxMigration,
  applyPacketUpWebhookInboxMigration,
  applyWalletMigration,
  applyProofRetentionMigration,
  applyOrderRefundLedgerMigration
} = require("../src/db/migrations/legacy-helper-callbacks");

const connectionString = process.env.TEST_DATABASE_URL;

test("caller-owned helper migrations preserve fixture behavior, retry safely, and roll back atomically", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  let client;
  let transactionOpen = false;
  const schema = "helper_migration_test_" + crypto.randomBytes(6).toString("hex");
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    await client.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE orders (id INTEGER PRIMARY KEY)");

    await client.query("SAVEPOINT supplier_outbox");
    await applySupplierOutboxMigration(client);
    await applySupplierOutboxMigration(client);
    await client.query("RELEASE SAVEPOINT supplier_outbox");

    await client.query("SAVEPOINT webhook_inbox");
    await applyPacketUpWebhookInboxMigration(client);
    await applyPacketUpWebhookInboxMigration(client);
    await client.query("RELEASE SAVEPOINT webhook_inbox");

    await client.query("SAVEPOINT wallet_schema");
    await applyWalletMigration(client);
    await applyWalletMigration(client);
    await client.query("RELEASE SAVEPOINT wallet_schema");

    const seededMethods = await client.query(
      "SELECT payment_method FROM wallet_payment_settings ORDER BY payment_method"
    );
    assert.deepEqual(seededMethods.rows.map(row => row.payment_method), ["KBZPay", "WavePay"]);

    await client.query(
      "INSERT INTO customers(id) VALUES(1)"
    );
    await client.query("INSERT INTO orders(id) VALUES(1)");
    await client.query(
      "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id) " +
      "VALUES(1,'REFUND',1000,'ORDER_REFUND:1')"
    );

    await client.query("SAVEPOINT proof_retention_failure");
    let proofCalls = 0;
    const failingProofClient = {
      release() {},
      async query(sql, params) {
        const result = await client.query(sql, params);
        proofCalls += 1;
        if (proofCalls === 2) throw new Error("injected proof schema failure");
        return result;
      }
    };
    await assert.rejects(applyProofRetentionMigration(failingProofClient), /injected proof schema failure/);
    await client.query("ROLLBACK TO SAVEPOINT proof_retention_failure");
    const proofTableAfterRollback = await client.query(
      "SELECT to_regclass($1) AS relation",
      [schema + ".proof_deletion_outbox"]
    );
    assert.equal(proofTableAfterRollback.rows[0].relation, null);

    await client.query("SAVEPOINT proof_retention");
    await applyProofRetentionMigration(client);
    await applyProofRetentionMigration(client);
    await client.query("RELEASE SAVEPOINT proof_retention");

    await client.query("SAVEPOINT refund_ledger_failure");
    let refundCalls = 0;
    const failingRefundClient = {
      release() {},
      async query(sql, params) {
        const result = await client.query(sql, params);
        refundCalls += 1;
        if (refundCalls === 2) throw new Error("injected refund backfill failure");
        return result;
      }
    };
    await assert.rejects(applyOrderRefundLedgerMigration(failingRefundClient), /injected refund backfill failure/);
    await client.query("ROLLBACK TO SAVEPOINT refund_ledger_failure");
    const refundTableAfterRollback = await client.query(
      "SELECT to_regclass($1) AS relation",
      [schema + ".order_refund_ledger"]
    );
    assert.equal(refundTableAfterRollback.rows[0].relation, null);

    await client.query("SAVEPOINT refund_ledger");
    await applyOrderRefundLedgerMigration(client);
    await applyOrderRefundLedgerMigration(client);
    await client.query("RELEASE SAVEPOINT refund_ledger");

    const ledger = await client.query(
      "SELECT order_id,customer_id,amount FROM order_refund_ledger ORDER BY order_id"
    );
    assert.deepEqual(ledger.rows, [{ order_id: 1, customer_id: 1, amount: "1000" }]);

    const walletRows = await client.query("SELECT COUNT(*)::int AS count FROM wallets");
    const transactionRows = await client.query("SELECT COUNT(*)::int AS count FROM wallet_transactions");
    assert.equal(walletRows.rows[0].count, 0, "ledger backfill must not credit a wallet");
    assert.equal(transactionRows.rows[0].count, 1, "ledger backfill must not create wallet transactions");
  } finally {
    if (transactionOpen && client) await client.query("ROLLBACK").catch(() => {});
    client?.release();
    await pool.end();
  }
});
