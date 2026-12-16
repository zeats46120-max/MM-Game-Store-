"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const {
  creditReferralRewards,
  createWithdrawalRequest,
  reviewWithdrawal,
  ensureReferralReferenceUniqueIndex
} = require("../wallet-finance");

test("referral rewards execute against PostgreSQL, pay four levels once, and stop cycles", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL integration coverage"
}, async () => {
  const client = new (require("pg").Client)({ connectionString: process.env.DATABASE_URL });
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
        amount BIGINT NOT NULL CHECK(amount > 0),
        reference_id TEXT,
        description TEXT
      );
      CREATE UNIQUE INDEX wallet_referral_reference_unique
        ON wallet_transactions(reference_id)
        WHERE transaction_type='REFERRAL_BONUS' AND reference_id IS NOT NULL;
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
    const firstReferences = await client.query(
      "SELECT transaction_type,reference_id,amount FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:9001:%' ORDER BY reference_id"
    );
    assert.deepEqual(firstReferences.rows.map(row => [row.transaction_type,row.reference_id,String(row.amount)]), [
      ["REFERRAL_BONUS","REFERRAL:9001:L1:2","1000"],
      ["REFERRAL_BONUS","REFERRAL:9001:L2:3","300"],
      ["REFERRAL_BONUS","REFERRAL:9001:L3:4","150"],
      ["REFERRAL_BONUS","REFERRAL:9001:L4:5","50"]
    ]);
    await assert.rejects(
      client.query("INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id) VALUES(2,'REFERRAL_BONUS',1000,'REFERRAL:9001:L1:2')"),
      error => error.code === "23505"
    );
    // Several legitimate level rewards share the REFERRAL_BONUS type; the unique references differ by level and recipient.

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

test("withdrawal request and review transactions hold, refund, and finalize balances in PostgreSQL", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL integration coverage"
}, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const setup = await pool.connect();
  try {
    await setup.query(`
      CREATE TEMP TABLE wallets (
        customer_id BIGINT PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TEMP TABLE wallet_withdrawals (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        amount BIGINT NOT NULL CHECK(amount > 0),
        fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0),
        held_amount BIGINT NOT NULL CHECK(held_amount = amount + fee_amount),
        phone_number TEXT NOT NULL,
        account_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),
        rejection_reason TEXT,
        reviewed_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      );
      CREATE TEMP TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        transaction_type TEXT NOT NULL CHECK(transaction_type IN ('WITHDRAWAL','WITHDRAWAL_REFUND')),
        amount BIGINT NOT NULL CHECK(amount > 0),
        reference_id TEXT,
        description TEXT
      );
      INSERT INTO wallets(customer_id,balance) VALUES (101,20000),(102,20000);
    `);
  } finally {
    setup.release();
  }

  try {
    const rejectedRequest = await createWithdrawalRequest(pool, {
      customerId: 101,
      amount: "5000",
      phoneNumber: "09-test",
      accountName: "Synthetic Reject"
    });
    assert.equal(rejectedRequest.feeAmount, "250");
    assert.equal(rejectedRequest.heldAmount, "5250");
    assert.equal(rejectedRequest.balance, "14750");

    await reviewWithdrawal(pool, {
      withdrawalId: rejectedRequest.withdrawalId,
      status: "Rejected",
      rejectionReason: "Synthetic test rejection",
      reviewedBy: "ci-test"
    });
    const refunded = await pool.query("SELECT balance FROM wallets WHERE customer_id=101");
    assert.equal(String(refunded.rows[0].balance), "20000");

    const completedRequest = await createWithdrawalRequest(pool, {
      customerId: 102,
      amount: "10000",
      phoneNumber: "09-test",
      accountName: "Synthetic Complete"
    });
    assert.equal(completedRequest.feeAmount, "500");
    assert.equal(completedRequest.heldAmount, "10500");
    assert.equal(completedRequest.balance, "9500");

    await reviewWithdrawal(pool, {
      withdrawalId: completedRequest.withdrawalId,
      status: "Completed",
      reviewedBy: "ci-test"
    });
    const finalized = await pool.query("SELECT balance FROM wallets WHERE customer_id=102");
    assert.equal(String(finalized.rows[0].balance), "9500");

    await assert.rejects(
      reviewWithdrawal(pool, {
        withdrawalId: completedRequest.withdrawalId,
        status: "Rejected",
        reviewedBy: "ci-test"
      }),
      error => error.code === "WITHDRAWAL_ALREADY_REVIEWED"
    );
    const tx = await pool.query(
      "SELECT transaction_type,amount FROM wallet_transactions ORDER BY id"
    );
    assert.deepEqual(tx.rows.map(row => [row.transaction_type,String(row.amount)]), [
      ["WITHDRAWAL","5250"],
      ["WITHDRAWAL_REFUND","5250"],
      ["WITHDRAWAL","10500"]
    ]);
  } finally {
    await pool.end();
  }
});

test("concurrent referral reward transactions atomically credit each ancestor once with one ledger row", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL integration coverage"
}, async () => {
  const schema = `mmgs_ref_race_${process.pid}_${Date.now()}`;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  const setup = await pool.connect();
  try {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await setup.query(`SET search_path TO ${schema}`);
    await setup.query(`
      CREATE TABLE customers (
        id BIGINT PRIMARY KEY,
        referred_by_customer_id BIGINT
      );
      CREATE TABLE wallets (
        customer_id BIGINT PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        transaction_type TEXT NOT NULL,
        amount BIGINT NOT NULL CHECK(amount > 0),
        reference_id TEXT,
        description TEXT
      );
      CREATE UNIQUE INDEX wallet_referral_reference_unique
        ON wallet_transactions (reference_id)
        WHERE transaction_type = 'REFERRAL_BONUS' AND reference_id IS NOT NULL;
      INSERT INTO customers(id,referred_by_customer_id) VALUES
        (1,2),(2,3),(3,4),(4,5),(5,NULL);
    `);
  } finally {
    setup.release();
  }

  async function runConcurrentCredit(barrier) {
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO ${schema}`);
      await client.query("BEGIN");
      await barrier();
      await creditReferralRewards(client, {
        depositId: 7777,
        customerId: 1,
        depositAmount: "100000"
      });
      await client.query("COMMIT");
      return "committed";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  let arrived = 0;
  let releaseBarrier;
  const gate = new Promise(resolve => { releaseBarrier = resolve; });
  const barrier = async () => {
    arrived += 1;
    if (arrived === 2) releaseBarrier();
    await gate;
  };

  try {
    const outcomes = await Promise.all([
      runConcurrentCredit(barrier),
      runConcurrentCredit(barrier)
    ]);
    assert.deepEqual(outcomes, ["committed", "committed"]);

    const check = await pool.connect();
    try {
      await check.query(`SET search_path TO ${schema}`);
      const balances = await check.query("SELECT customer_id,balance FROM wallets ORDER BY customer_id");
      assert.deepEqual(balances.rows.map(r => [String(r.customer_id), String(r.balance)]), [
        ["2", "1000"], ["3", "300"], ["4", "150"], ["5", "50"]
      ]);
      const ledger = await check.query(
        "SELECT customer_id,transaction_type,amount,reference_id FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:7777:%' ORDER BY reference_id"
      );
      assert.deepEqual(ledger.rows.map(r => [String(r.customer_id), r.transaction_type, String(r.amount), r.reference_id]), [
        ["2", "REFERRAL_BONUS", "1000", "REFERRAL:7777:L1:2"],
        ["3", "REFERRAL_BONUS", "300", "REFERRAL:7777:L2:3"],
        ["4", "REFERRAL_BONUS", "150", "REFERRAL:7777:L3:4"],
        ["5", "REFERRAL_BONUS", "50", "REFERRAL:7777:L4:5"]
      ]);
    } finally {
      check.release();
    }
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await pool.end();
  }
});

test("referral unique index preflight aborts cleanly on duplicates and is idempotent when clean", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL integration coverage"
}, async () => {
  const schema = `mmgs_ref_preflight_${process.pid}_${Date.now()}`;
  const migrationSql = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "0004_wallet_transaction_reference_unique.sql"),
    "utf8"
  );
  const client = new (require("pg").Client)({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`
      CREATE TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        transaction_type TEXT NOT NULL,
        amount BIGINT NOT NULL CHECK(amount > 0),
        reference_id TEXT,
        description TEXT
      );
      CREATE INDEX wallet_transactions_type_ref_unique
        ON wallet_transactions (transaction_type, reference_id);
      INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) VALUES
        (2,'REFERRAL_BONUS',1000,'REFERRAL:55:L1:2','dup 1'),
        (2,'REFERRAL_BONUS',1000,'REFERRAL:55:L1:2','dup 2');
    `);

    // Startup helper fails with clear actionable error and does NOT drop the legacy index.
    await assert.rejects(
      ensureReferralReferenceUniqueIndex(client),
      err => err.code === "DUPLICATE_REFERRAL_REFERENCES" && err.message.includes("REFERRAL:55:L1:2 (2x)")
    );
    // SQL migration also fails cleanly on duplicates without dropping the legacy index.
    await assert.rejects(
      client.query(migrationSql),
      err => /REFERRAL:55:L1:2 \(2x\)/.test(err.message)
    );
    const legacyStillExists = await client.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = 'wallet_transactions_type_ref_unique'",
      [schema]
    );
    assert.equal(legacyStillExists.rowCount, 1, "legacy index must not be dropped when preflight fails");

    // Reconcile duplicate row, then verify both startup helper and SQL migration succeed and retry safely.
    await client.query("DELETE FROM wallet_transactions WHERE description = 'dup 2'");
    await ensureReferralReferenceUniqueIndex(client);
    await ensureReferralReferenceUniqueIndex(client);
    await client.query(migrationSql);
    await client.query(migrationSql);

    const indexes = await client.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'wallet_transactions' ORDER BY indexname",
      [schema]
    );
    const names = indexes.rows.map(r => r.indexname);
    assert.ok(names.includes("wallet_referral_reference_unique"));
    assert.ok(!names.includes("wallet_transactions_type_ref_unique"));
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await client.end();
  }
});
