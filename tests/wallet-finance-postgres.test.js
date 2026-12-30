"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool, Client } = require("pg");
const { assertDisposableTestDatabase } = require("./test-database-safety");
if (process.env.DATABASE_URL) assertDisposableTestDatabase(process.env.DATABASE_URL, "customer_order_privacy_test");
const crypto = require("node:crypto");
const {
  creditReferralRewards,
  ensureWalletTransactionReferenceSchema,
  ensureWalletTransactionTypeSchema,
  ensureWalletDepositStatusSchema,
  createWithdrawalRequest,
  reviewWithdrawal
} = require("../wallet-finance");


test("wallet reference migration replaces broad uniqueness with referral-only idempotency", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL migration coverage"
}, async () => {
  const schema = "wallet_reference_" + crypto.randomBytes(8).toString("hex");
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  let pool;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 2,
      options: "-c search_path=" + schema
    });
    await pool.query(`
      CREATE TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        transaction_type TEXT NOT NULL,
        reference_id TEXT
      );
      CREATE UNIQUE INDEX wallet_transactions_type_ref_unique
        ON wallet_transactions(transaction_type, reference_id);
    `);

    await ensureWalletTransactionReferenceSchema(pool);
    const indexes = await pool.query(
      "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename='wallet_transactions'",
      [schema]
    );
    assert.equal(indexes.rows.some(row => row.indexname === "wallet_transactions_type_ref_unique"), false);
    const referralIndex = indexes.rows.find(row => row.indexname === "wallet_referral_reference_unique");
    assert.ok(referralIndex, "referral-only unique index must be created");
    assert.ok(referralIndex.indexdef.includes("(reference_id)"));
    assert.ok(referralIndex.indexdef.includes("transaction_type = 'REFERRAL_BONUS'"));

    await pool.query(
      "INSERT INTO wallet_transactions(transaction_type,reference_id) VALUES ('DEPOSIT','shared-ref'),('DEPOSIT','shared-ref')"
    );
    await pool.query(
      "INSERT INTO wallet_transactions(transaction_type,reference_id) VALUES ('REFERRAL_BONUS','referral-ref')"
    );
    await assert.rejects(
      pool.query(
        "INSERT INTO wallet_transactions(transaction_type,reference_id) VALUES ('REFERRAL_BONUS','referral-ref')"
      ),
      error => error.code === "23505"
    );
  } finally {
    await pool?.end().catch(() => {});
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    await admin.end().catch(() => {});
  }
});


test("wallet transaction type schema is idempotent across repeated startup checks", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL migration coverage",
  timeout: 30000
}, async () => {
  const schema = "wallet_type_" + crypto.randomBytes(8).toString("hex");
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  let pool;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 2,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      options: "-c search_path=" + schema
    });
    await pool.query(`
      CREATE TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        transaction_type TEXT NOT NULL,
        CONSTRAINT wallet_transactions_transaction_type_check
          CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL'))
      )
    `);
    await ensureWalletTransactionTypeSchema(pool);
    const first = await pool.query(
      "SELECT oid::text AS oid,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='wallet_transactions'::regclass AND conname='wallet_transactions_transaction_type_check'"
    );
    assert.ok(first.rows[0].definition.includes("WITHDRAWAL_REFUND"));
    await ensureWalletTransactionTypeSchema(pool);
    const second = await pool.query(
      "SELECT oid::text AS oid,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='wallet_transactions'::regclass AND conname='wallet_transactions_transaction_type_check'"
    );
    assert.equal(second.rows[0].oid, first.rows[0].oid,
      "the second startup check must not drop/recreate the wallet ledger constraint");
    await pool.query(
      "INSERT INTO wallet_transactions(transaction_type) VALUES ('WITHDRAWAL_DEBIT'),('WITHDRAWAL_PAYOUT'),('WITHDRAWAL_FEE'),('WITHDRAWAL_REFUND')"
    );
  } finally {
    await pool?.end().catch(() => {});
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    await admin.end().catch(() => {});
  }
});


test("concurrent withdrawal retries with one idempotency key debit Wallet exactly once", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL migration coverage",
  timeout: 30000
}, async () => {
  const schema = "withdrawal_idem_" + crypto.randomBytes(8).toString("hex");
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  let pool;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 4,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      options: "-c search_path=" + schema
    });
    await pool.query(`
      CREATE TABLE wallets (
        customer_id INTEGER PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE wallet_withdrawals (
        id BIGSERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        payout_amount BIGINT NOT NULL,
        fee_amount BIGINT NOT NULL,
        total_debit BIGINT NOT NULL,
        payment_method TEXT NOT NULL,
        account_number TEXT NOT NULL,
        account_name TEXT NOT NULL,
        request_key TEXT,
        status TEXT NOT NULL DEFAULT 'Pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX wallet_withdrawals_customer_request_key_uidx
        ON wallet_withdrawals(customer_id,request_key) WHERE request_key IS NOT NULL;
      CREATE TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        transaction_type TEXT NOT NULL,
        amount BIGINT NOT NULL,
        reference_id TEXT,
        description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO wallets(customer_id,balance) VALUES (77,20000);
    `);
    const request = {
      customerId: 77,
      amount: "10000",
      paymentMethod: "KBZPay",
      phoneNumber: "0912345678",
      accountName: "Idempotency Test",
      requestKey: "7a2f3b1c-2d4e-4a5b-8c6d-7e8f90123456"
    };
    const results = await Promise.all([
      createWithdrawalRequest(pool, request),
      createWithdrawalRequest(pool, request)
    ]);
    assert.equal(results[0].withdrawalId, results[1].withdrawalId);
    assert.equal(results.filter(x => x.replayed).length, 1);
    const wallet = await pool.query("SELECT balance FROM wallets WHERE customer_id=77");
    assert.equal(String(wallet.rows[0].balance), "9500");
    const withdrawals = await pool.query(
      "SELECT COUNT(*)::int AS count,MIN(request_key) AS request_key FROM wallet_withdrawals WHERE customer_id=77"
    );
    assert.equal(withdrawals.rows[0].count, 1);
    assert.equal(withdrawals.rows[0].request_key, request.requestKey);
    const transactions = await pool.query(
      "SELECT COUNT(*)::int AS count FROM wallet_transactions WHERE customer_id=77 AND transaction_type='WITHDRAWAL_DEBIT'"
    );
    assert.equal(transactions.rows[0].count, 1);
  } finally {
    await pool?.end().catch(() => {});
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    await admin.end().catch(() => {});
  }
});

test("wallet deposit status schema preserves legacy Approved and is idempotent", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL migration coverage",
  timeout: 30000
}, async () => {
  const schema = "wallet_deposit_status_" + crypto.randomBytes(8).toString("hex");
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  let pool;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 2,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      options: "-c search_path=" + schema
    });
    await pool.query(`
      CREATE TABLE wallet_deposits (
        id BIGSERIAL PRIMARY KEY,
        status TEXT NOT NULL CONSTRAINT wallet_deposits_status_check
          CHECK(status IN ('Pending','Completed','Rejected'))
      )
    `);
    await ensureWalletDepositStatusSchema(pool);
    const first = await pool.query(
      "SELECT oid::text AS oid,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='wallet_deposits'::regclass AND conname='wallet_deposits_status_check'"
    );
    assert.ok(first.rows[0].definition.includes("Approved"));
    await ensureWalletDepositStatusSchema(pool);
    const second = await pool.query(
      "SELECT oid::text AS oid,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='wallet_deposits'::regclass AND conname='wallet_deposits_status_check'"
    );
    assert.equal(second.rows[0].oid, first.rows[0].oid,
      "the second startup check must not rebuild the deposit status constraint");
    await pool.query("INSERT INTO wallet_deposits(status) VALUES ('Approved')");
  } finally {
    await pool?.end().catch(() => {});
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    await admin.end().catch(() => {});
  }
});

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


test("concurrent withdrawal rejection refunds the held amount exactly once under PostgreSQL row locking", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for PostgreSQL integration coverage"
}, async () => {
  const schema = "wallet_race_" + crypto.randomBytes(8).toString("hex");
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  let pool;
  let adminConnected = false;
  try {
    await admin.connect();
    adminConnected = true;
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 4,
      options: "-c search_path=" + schema,
    });
    await pool.query(`
      CREATE TABLE wallets (
        customer_id BIGINT PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE wallet_withdrawals (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        payout_amount BIGINT NOT NULL CHECK(payout_amount > 0),
        fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0),
        total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),
        account_number TEXT NOT NULL,
        account_name TEXT NOT NULL,
        request_key TEXT,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),
        rejection_reason TEXT,
        reviewed_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      );
      CREATE UNIQUE INDEX wallet_withdrawals_customer_request_key_uidx
        ON wallet_withdrawals(customer_id,request_key) WHERE request_key IS NOT NULL;
      CREATE TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        transaction_type TEXT NOT NULL CHECK(transaction_type IN ('WITHDRAWAL_DEBIT','WITHDRAWAL_REFUND')),
        amount BIGINT NOT NULL CHECK(amount > 0),
        reference_id TEXT,
        description TEXT
      );
      INSERT INTO wallets(customer_id,balance) VALUES (103,20000);
    `);

    const request = await createWithdrawalRequest(pool, {
      customerId: 103,
      amount: "5000",
      paymentMethod: "KBZPay",
      phoneNumber: "09-concurrent-test",
      accountName: "Synthetic Concurrent Reject"
    });
    assert.equal(request.heldAmount, "5250");
    assert.equal(request.balance, "14750");

    const reviews = await Promise.allSettled([
      reviewWithdrawal(pool, {
        withdrawalId: request.withdrawalId,
        status: "Rejected",
        rejectionReason: "Concurrent synthetic review A",
        reviewedBy: "ci-test-A"
      }),
      reviewWithdrawal(pool, {
        withdrawalId: request.withdrawalId,
        status: "Rejected",
        rejectionReason: "Concurrent synthetic review B",
        reviewedBy: "ci-test-B"
      })
    ]);
    assert.equal(reviews.filter(result => result.status === "fulfilled").length, 1);
    const rejected = reviews.find(result => result.status === "rejected");
    assert.equal(rejected.reason.code, "WITHDRAWAL_ALREADY_REVIEWED");

    const wallet = await pool.query("SELECT balance FROM wallets WHERE customer_id=103");
    assert.equal(String(wallet.rows[0].balance), "20000");
    const transactions = await pool.query(
      "SELECT transaction_type,amount FROM wallet_transactions ORDER BY id"
    );
    assert.deepEqual(transactions.rows.map(row => [row.transaction_type,String(row.amount)]), [
      ["WITHDRAWAL_DEBIT","5250"],
      ["WITHDRAWAL_REFUND","5250"]
    ]);
    const status = await pool.query(
      "SELECT status FROM wallet_withdrawals WHERE id=$1",
      [request.withdrawalId]
    );
    assert.equal(status.rows[0].status, "Rejected");
  } finally {
    if (pool) await pool.end();
    if (adminConnected) {
      await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      await admin.end();
    }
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
        payout_amount BIGINT NOT NULL CHECK(payout_amount > 0),
        fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0),
        total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),
        account_number TEXT NOT NULL,
        account_name TEXT NOT NULL,
        request_key TEXT,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),
        rejection_reason TEXT,
        reviewed_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      );
      CREATE UNIQUE INDEX wallet_withdrawals_customer_request_key_uidx
        ON wallet_withdrawals(customer_id,request_key) WHERE request_key IS NOT NULL;
      CREATE TEMP TABLE wallet_transactions (
        id BIGSERIAL PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        transaction_type TEXT NOT NULL CHECK(transaction_type IN ('WITHDRAWAL_DEBIT','WITHDRAWAL_REFUND')),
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
      paymentMethod: "WavePay",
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

    await assert.rejects(
      reviewWithdrawal(pool, {
        withdrawalId: rejectedRequest.withdrawalId,
        status: "Rejected",
        rejectionReason: "Duplicate synthetic review",
        reviewedBy: "ci-test"
      }),
      error => error.code === "WITHDRAWAL_ALREADY_REVIEWED"
    );
    const stillRefunded = await pool.query("SELECT balance FROM wallets WHERE customer_id=101");
    assert.equal(String(stillRefunded.rows[0].balance), "20000");

    const completedRequest = await createWithdrawalRequest(pool, {
      customerId: 102,
      amount: "10000",
      paymentMethod: "KBZPay",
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
      ["WITHDRAWAL_DEBIT","5250"],
      ["WITHDRAWAL_REFUND","5250"],
      ["WITHDRAWAL_DEBIT","10500"]
    ]);
  } finally {
    await pool.end();
  }
});
