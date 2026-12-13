"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { creditReferralRewards } = require("../wallet-finance");

test("referral rewards execute against PostgreSQL, pay four levels once, and stop cycles", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL integration coverage"
}, async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(`
      CREATE TEMP TABLE customers (
        id BIGINT PRIMARY KEY,
        referred_by_customer_id BIGINT
      );
      CREATE TEMP TABLE wallets (
        customer_id BIGINT PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TEMP TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        transaction_type TEXT NOT NULL,
        amount BIGINT NOT NULL,
        reference_id TEXT,
        description TEXT
      );
      INSERT INTO customers(id,referred_by_customer_id) VALUES
        (1,2),(2,3),(3,4),(4,5),(5,NULL),
        (10,11),(11,12),(12,10);
    `);

    await creditReferralRewards(client, {
      depositId: 9001,
      customerId: 1,
      depositAmount: "100000"
    });
    const first = await client.query(
      "SELECT customer_id,balance FROM wallets ORDER BY customer_id"
    );
    assert.deepEqual(first.rows.map(row => [String(row.customer_id),String(row.balance)]), [
      ["2","1000"],["3","300"],["4","150"],["5","50"]
    ]);

    await creditReferralRewards(client, {
      depositId: 9001,
      customerId: 1,
      depositAmount: "100000"
    });
    const repeated = await client.query(
      "SELECT customer_id,balance FROM wallets ORDER BY customer_id"
    );
    assert.deepEqual(repeated.rows, first.rows);

    await creditReferralRewards(client, {
      depositId: 9002,
      customerId: 10,
      depositAmount: "100000"
    });
    const cycleRows = await client.query(
      "SELECT customer_id,balance FROM wallets WHERE customer_id IN (11,12) ORDER BY customer_id"
    );
    assert.deepEqual(cycleRows.rows.map(row => [String(row.customer_id),String(row.balance)]), [
      ["11","1000"],["12","300"]
    ]);
    const cycleRefs = await client.query(
      "SELECT reference_id FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:9002:%' ORDER BY reference_id"
    );
    assert.equal(cycleRefs.rowCount, 2);
  } finally {
    await client.end();
  }
});
