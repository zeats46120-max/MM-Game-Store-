-- One durable request key per customer. Reservation and wallet debit commit atomically.
CREATE TABLE IF NOT EXISTS wallet_order_idempotency (
 customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 request_key UUID NOT NULL,
 request_hash CHAR(64) NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
 order_id BIGINT, -- Keep the idempotency receipt even if an order is later archived.
 balance_after BIGINT CHECK(balance_after IS NULL OR balance_after>=0),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(customer_id,request_key),
 CONSTRAINT wallet_order_idempotency_completion_check
  CHECK((order_id IS NULL AND balance_after IS NULL) OR (order_id IS NOT NULL AND balance_after IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS wallet_order_idempotency_order_idx ON wallet_order_idempotency(order_id) WHERE order_id IS NOT NULL;
