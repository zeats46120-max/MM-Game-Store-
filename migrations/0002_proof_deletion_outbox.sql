CREATE TABLE IF NOT EXISTS proof_deletion_outbox (
  id BIGSERIAL PRIMARY KEY,
  source_table TEXT NOT NULL CHECK (source_table IN ('wallet_deposits','orders')),
  source_record_id BIGINT NOT NULL,
  storage_ref TEXT NOT NULL CHECK (length(storage_ref) BETWEEN 1 AND 512),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','completed','dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  last_error_code VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (source_table,source_record_id,storage_ref),
  CHECK (status='processing' OR locked_until IS NULL)
);

CREATE INDEX IF NOT EXISTS proof_deletion_outbox_pending_idx
ON proof_deletion_outbox(available_at,id)
WHERE status IN ('pending','processing');
