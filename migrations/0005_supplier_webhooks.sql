-- Additive, idempotent migration for supplier webhook event deduplication.
-- Preserves all existing supplier, order, and wallet tables unchanged.

CREATE TABLE IF NOT EXISTS supplier_webhook_events (
  id BIGSERIAL PRIMARY KEY,
  provider_code TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  supplier_order_id TEXT,
  idempotency_key TEXT,
  status TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(provider_code, event_id)
);

CREATE INDEX IF NOT EXISTS supplier_webhook_events_lookup_idx
ON supplier_webhook_events(provider_code, supplier_order_id, received_at DESC);
