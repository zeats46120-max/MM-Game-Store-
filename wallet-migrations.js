"use strict";

/**
 * Idempotent, transactional wallet schema migration.
 * Existing Approved deposits and legacy wallet ledger rows are preserved.
 */
async function runWalletMigrations(pool){
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(74125,1)");

    await client.query(`
      CREATE TABLE IF NOT EXISTS wallet_payment_settings (
        payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay')),
        account_name TEXT NOT NULL DEFAULT '',
        phone_number TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      INSERT INTO wallet_payment_settings(payment_method)
      VALUES ('KBZPay'),('WavePay')
      ON CONFLICT(payment_method) DO NOTHING
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS wallets (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
        balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS wallet_deposits (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),
        proof_file TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending'
          CHECK(status IN ('Pending','Approved','Rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ,
        rejection_reason TEXT
      )
    `);

    // Preserve legacy Approved rows while allowing the newer Completed state.
    await client.query(`
      ALTER TABLE wallet_deposits
      DROP CONSTRAINT IF EXISTS wallet_deposits_status_check
    `);
    await client.query(`
      ALTER TABLE wallet_deposits
      ADD CONSTRAINT wallet_deposits_status_check
      CHECK(status IN ('Pending','Approved','Completed','Rejected'))
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS wallet_transactions (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id),
        transaction_type TEXT NOT NULL
          CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT')),
        amount BIGINT NOT NULL CHECK(amount > 0),
        reference_id TEXT,
        description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS wallet_withdrawals (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        payout_amount BIGINT NOT NULL CHECK(payout_amount > 0),
        fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0),
        total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),
        account_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        request_key TEXT,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      )
    `);
    await client.query(`
      ALTER TABLE wallet_withdrawals
      ADD COLUMN IF NOT EXISTS request_key TEXT
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS wallet_withdrawals_customer_request_key_uidx
      ON wallet_withdrawals(customer_id,request_key)
      WHERE request_key IS NOT NULL
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS wallet_withdrawals_customer_idx
      ON wallet_withdrawals(customer_id,id DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS wallet_withdrawals_status_idx
      ON wallet_withdrawals(status,id DESC)
    `);

    // Retain all legacy transaction types and allow referral/withdrawal entries.
    await client.query(`
      ALTER TABLE wallet_transactions
      DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check
    `);
    await client.query(`
      ALTER TABLE wallet_transactions
      ADD CONSTRAINT wallet_transactions_transaction_type_check
      CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS wallet_deposits_customer_idx
      ON wallet_deposits(customer_id,id DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS wallet_transactions_customer_idx
      ON wallet_transactions(customer_id,id DESC)
    `);

    await client.query("COMMIT");
  }catch(error){
    try{await client.query("ROLLBACK");}catch(_){}
    throw error;
  }finally{
    client.release();
  }
}

module.exports={runWalletMigrations};
