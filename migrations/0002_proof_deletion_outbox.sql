CREATE TABLE IF NOT EXISTS proof_deletion_outbox (
  id BIGSERIAL PRIMARY KEY,
  source_table TEXT NOT NULL CHECK (source_table IN ('wallet_deposits','orders')),
  source_record_id BIGINT NOT NULL,
  storage_ref TEXT NOT NULL CHECK (length(storage_ref) BETWEEN 1 AND 512),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','completed','cancelled','dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  lease_token TEXT,
  last_error_code VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  legacy_schedule_migrated BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (source_table,source_record_id,storage_ref),
  CHECK (status='processing' OR locked_until IS NULL)
);

-- Upgrade the earlier staging outbox shape in place. Older rows used
-- next_attempt_at and did not yet have worker state/lease columns.
ALTER TABLE proof_deletion_outbox
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lease_token TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS legacy_schedule_migrated BOOLEAN NOT NULL DEFAULT FALSE;

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema=current_schema()
      AND table_name='proof_deletion_outbox'
      AND column_name='next_attempt_at'
  ) THEN
    EXECUTE 'UPDATE proof_deletion_outbox SET available_at = COALESCE(next_attempt_at, available_at), legacy_schedule_migrated = TRUE WHERE legacy_schedule_migrated = FALSE';
  END IF;

  -- Normalize both fresh and legacy schemas, but do not take an ALTER TABLE
  -- lock on every application restart once the required state machine exists.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='proof_deletion_outbox'::regclass
      AND conname='proof_deletion_outbox_status_check'
      AND position('cancelled' in pg_get_constraintdef(oid)) > 0
  ) THEN
    ALTER TABLE proof_deletion_outbox
      DROP CONSTRAINT IF EXISTS proof_deletion_outbox_status_check;
    ALTER TABLE proof_deletion_outbox
      ADD CONSTRAINT proof_deletion_outbox_status_check
      CHECK (status IN ('pending','processing','completed','cancelled','dead'));
  END IF;
END
$migration$;

-- Existing schemas get one migration pass; future rows default to already migrated.
-- This prevents a restart from copying the obsolete next_attempt_at over a newer retry schedule.
ALTER TABLE proof_deletion_outbox
  ALTER COLUMN legacy_schedule_migrated SET DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS proof_deletion_outbox_pending_idx
ON proof_deletion_outbox(available_at,id)
WHERE status IN ('pending','processing');
