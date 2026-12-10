"use strict";

// Immutable caller-owned transaction callbacks derived from the frozen helper SQL fixtures.
// These functions issue statements only. The migration runner owns BEGIN/COMMIT/ROLLBACK,
// connection acquisition/release, ledger writes, and the session-level migration lock.
const SQL_DATA = {
  supplierOutbox: [
    "\n      CREATE TABLE IF NOT EXISTS supplier_order_outbox (\n        id BIGSERIAL PRIMARY KEY,\n        order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,\n        event_type TEXT NOT NULL DEFAULT 'supplier.order.submit'\n          CHECK(event_type = 'supplier.order.submit'),\n        payload JSONB NOT NULL,\n        idempotency_key TEXT NOT NULL UNIQUE,\n        supplier_order_id TEXT,\n        status TEXT NOT NULL DEFAULT 'Pending'\n          CHECK(status IN ('Pending','Processing','Completed','Failed','Unknown')),\n        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),\n        max_attempts INTEGER NOT NULL DEFAULT 5\n          CHECK(max_attempts BETWEEN 1 AND 20),\n        available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        lease_owner TEXT,\n        lease_expires_at TIMESTAMPTZ,\n        last_error TEXT,\n        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        completed_at TIMESTAMPTZ,\n        CHECK (\n          (status = 'Processing' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)\n          OR\n          (status <> 'Processing' AND lease_owner IS NULL AND lease_expires_at IS NULL)\n        )\n      )\n    ",
    "\n      CREATE INDEX IF NOT EXISTS supplier_order_outbox_pending_idx\n      ON supplier_order_outbox(available_at, id)\n      WHERE status = 'Pending'\n    ",
    "\n      CREATE INDEX IF NOT EXISTS supplier_order_outbox_order_idx\n      ON supplier_order_outbox(order_id, id DESC)\n    "
  ],
  packetUpWebhookInbox: [
    "\n      CREATE TABLE IF NOT EXISTS supplier_webhook_events (\n        event_id TEXT PRIMARY KEY,\n        provider_code TEXT NOT NULL DEFAULT 'PACKETUP'\n          CHECK(provider_code = 'PACKETUP'),\n        event_type TEXT NOT NULL\n          CHECK(event_type IN (\n            'order.completed','order.partially_completed','order.failed',\n            'order.review','balance.credited','ping'\n          )),\n        payload JSONB NOT NULL,\n        payload_sha256 TEXT NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}$'),\n        status TEXT NOT NULL DEFAULT 'Pending'\n          CHECK(status IN ('Pending','Processing','Processed','Failed')),\n        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),\n        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        processed_at TIMESTAMPTZ,\n        last_error TEXT\n      )\n    ",
    "\n      CREATE INDEX IF NOT EXISTS supplier_webhook_events_pending_idx\n      ON supplier_webhook_events(received_at, event_id)\n      WHERE status = 'Pending'\n    "
  ],
  wallet: [
    "\n      CREATE TABLE IF NOT EXISTS wallet_payment_settings (\n        payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay')),\n        account_name TEXT NOT NULL DEFAULT '',\n        phone_number TEXT NOT NULL DEFAULT '',\n        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n      )\n    ",
    "\n      INSERT INTO wallet_payment_settings(payment_method)\n      VALUES ('KBZPay'),('WavePay')\n      ON CONFLICT(payment_method) DO NOTHING\n    ",
    "\n      CREATE TABLE IF NOT EXISTS wallets (\n        id SERIAL PRIMARY KEY,\n        customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,\n        balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0),\n        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n      )\n    ",
    "\n      CREATE TABLE IF NOT EXISTS wallet_deposits (\n        id SERIAL PRIMARY KEY,\n        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,\n        amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000),\n        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),\n        proof_file TEXT NOT NULL,\n        status TEXT NOT NULL DEFAULT 'Pending'\n          CHECK(status IN ('Pending','Approved','Rejected')),\n        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        reviewed_at TIMESTAMPTZ,\n        rejection_reason TEXT\n      )\n    ",
    "\n      ALTER TABLE wallet_deposits\n      DROP CONSTRAINT IF EXISTS wallet_deposits_status_check\n    ",
    "\n      ALTER TABLE wallet_deposits\n      ADD CONSTRAINT wallet_deposits_status_check\n      CHECK(status IN ('Pending','Approved','Completed','Rejected'))\n    ",
    "\n      CREATE TABLE IF NOT EXISTS wallet_transactions (\n        id SERIAL PRIMARY KEY,\n        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,\n        deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id),\n        transaction_type TEXT NOT NULL\n          CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT')),\n        amount BIGINT NOT NULL CHECK(amount > 0),\n        reference_id TEXT,\n        description TEXT,\n        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n      )\n    ",
    "\n      CREATE TABLE IF NOT EXISTS wallet_withdrawals (\n        id SERIAL PRIMARY KEY,\n        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,\n        payout_amount BIGINT NOT NULL CHECK(payout_amount > 0),\n        fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0),\n        total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount),\n        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),\n        account_name TEXT NOT NULL,\n        account_number TEXT NOT NULL,\n        request_key TEXT,\n        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),\n        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        reviewed_at TIMESTAMPTZ\n      )\n    ",
    "\n      ALTER TABLE wallet_withdrawals\n      ADD COLUMN IF NOT EXISTS request_key TEXT\n    ",
    "\n      CREATE UNIQUE INDEX IF NOT EXISTS wallet_withdrawals_customer_request_key_uidx\n      ON wallet_withdrawals(customer_id,request_key)\n      WHERE request_key IS NOT NULL\n    ",
    "\n      CREATE INDEX IF NOT EXISTS wallet_withdrawals_customer_idx\n      ON wallet_withdrawals(customer_id,id DESC)\n    ",
    "\n      CREATE INDEX IF NOT EXISTS wallet_withdrawals_status_idx\n      ON wallet_withdrawals(status,id DESC)\n    ",
    "\n      ALTER TABLE wallet_transactions\n      DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check\n    ",
    "\n      ALTER TABLE wallet_transactions\n      ADD CONSTRAINT wallet_transactions_transaction_type_check\n      CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))\n    ",
    "\n      CREATE INDEX IF NOT EXISTS wallet_deposits_customer_idx\n      ON wallet_deposits(customer_id,id DESC)\n    ",
    "\n      CREATE INDEX IF NOT EXISTS wallet_transactions_customer_idx\n      ON wallet_transactions(customer_id,id DESC)\n    "
  ],
  proofRetention: [
    "\n    CREATE TABLE IF NOT EXISTS proof_deletion_outbox (\n      id BIGSERIAL PRIMARY KEY,\n      source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits')),\n      source_record_id BIGINT NOT NULL,\n      storage_ref TEXT NOT NULL,\n      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),\n      last_error_code TEXT,\n      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n      UNIQUE(source_table,source_record_id,storage_ref)\n    )\n  ",
    "\n    ALTER TABLE proof_deletion_outbox\n    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n  ",
    "\n    CREATE INDEX IF NOT EXISTS proof_deletion_outbox_created_idx\n    ON proof_deletion_outbox(created_at,id)\n  ",
    "\n    CREATE TABLE IF NOT EXISTS proof_storage_orphan_outbox (\n      id BIGSERIAL PRIMARY KEY,\n      storage_ref TEXT NOT NULL UNIQUE,\n      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),\n      last_error_code TEXT,\n      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n    )\n  ",
    "\n    CREATE INDEX IF NOT EXISTS proof_storage_orphan_outbox_created_idx\n    ON proof_storage_orphan_outbox(created_at,id)\n  "
  ],
  orderRefundLedger: [
    "\n    CREATE TABLE IF NOT EXISTS order_refund_ledger (\n      order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,\n      customer_id INTEGER NOT NULL REFERENCES customers(id),\n      amount BIGINT NOT NULL CHECK(amount > 0),\n      wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id),\n      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n    )\n  ",
    "\n    WITH legacy_refunds AS (\n      SELECT\n        id,\n        customer_id,\n        amount,\n        CASE\n          WHEN reference_id LIKE 'ORDER_REFUND:%'\n            AND split_part(reference_id,':',1)='ORDER_REFUND'\n            AND char_length(split_part(reference_id,':',2)) BETWEEN 1 AND 10\n            AND translate(split_part(reference_id,':',2),'0123456789','')=''\n          THEN\n            CASE\n              WHEN split_part(reference_id,':',2)::NUMERIC BETWEEN 1 AND 2147483647\n              THEN split_part(reference_id,':',2)::INTEGER\n            END\n        END AS order_id\n      FROM wallet_transactions\n      WHERE transaction_type='REFUND'\n    )\n    INSERT INTO order_refund_ledger(order_id,customer_id,amount,wallet_transaction_id)\n    SELECT DISTINCT ON (legacy_refunds.order_id)\n      legacy_refunds.order_id,\n      legacy_refunds.customer_id,\n      legacy_refunds.amount,\n      legacy_refunds.id\n    FROM legacy_refunds\n    JOIN orders ON orders.id=legacy_refunds.order_id\n    WHERE legacy_refunds.order_id IS NOT NULL\n    ORDER BY legacy_refunds.order_id,legacy_refunds.id ASC\n    ON CONFLICT(order_id) DO NOTHING\n  "
  ]
};
for (const statements of Object.values(SQL_DATA)) Object.freeze(statements);
const SQL = Object.freeze(SQL_DATA);

function assertTransactionClient(client) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("A caller-owned PostgreSQL transaction client is required");
  }
}

async function runStatements(client, statements) {
  assertTransactionClient(client);
  for (const statement of statements) {
    await client.query(statement);
  }
}

async function applySupplierOutboxSchema(client) {
  return runStatements(client, SQL.supplierOutbox);
}

async function applyPacketUpWebhookInboxSchema(client) {
  return runStatements(client, SQL.packetUpWebhookInbox);
}

async function applyWalletSchema(client) {
  assertTransactionClient(client);
  // Preserve the existing transaction-scoped wallet migration lock on this same client.
  await client.query("SELECT pg_advisory_xact_lock(74125,1)");
  return runStatements(client, SQL.wallet);
}

async function applyProofRetentionSchema(client) {
  return runStatements(client, SQL.proofRetention);
}

async function applyOrderRefundLedgerSchema(client) {
  return runStatements(client, SQL.orderRefundLedger);
}

module.exports = Object.freeze({
  applySupplierOutboxSchema,
  applyPacketUpWebhookInboxSchema,
  applyWalletSchema,
  applyProofRetentionSchema,
  applyOrderRefundLedgerSchema
});
