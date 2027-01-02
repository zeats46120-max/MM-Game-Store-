ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS proof_retention_at TIMESTAMPTZ;
ALTER TABLE wallet_deposits
  ADD COLUMN IF NOT EXISTS proof_retention_at TIMESTAMPTZ;

-- Existing completed orders have no reliable completion timestamp, so start
-- their retention window at migration time. Deposits use reviewed_at when
-- available; otherwise they also receive a fresh 15-day window.
UPDATE orders
SET proof_retention_at = COALESCE(proof_retention_at, NOW())
WHERE status IN ('Completed','Rejected')
  AND proof_file IS NOT NULL
  AND proof_retention_at IS NULL;

UPDATE wallet_deposits
SET proof_retention_at = COALESCE(proof_retention_at, reviewed_at, NOW())
WHERE status IN ('Completed','Rejected')
  AND proof_file IS NOT NULL
  AND proof_retention_at IS NULL;

UPDATE orders
SET proof_retention_at = NULL
WHERE status NOT IN ('Completed','Rejected')
  AND proof_retention_at IS NOT NULL;

UPDATE wallet_deposits
SET proof_retention_at = NULL
WHERE status NOT IN ('Completed','Rejected')
  AND proof_retention_at IS NOT NULL;

CREATE OR REPLACE FUNCTION maintain_proof_retention_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IN ('Completed','Rejected') THEN
      NEW.proof_retention_at := COALESCE(NEW.proof_retention_at, NOW());
    ELSE
      NEW.proof_retention_at := NULL;
    END IF;
  ELSE
    IF NEW.status IN ('Completed','Rejected') THEN
      IF OLD.status IS DISTINCT FROM NEW.status
         OR OLD.proof_file IS DISTINCT FROM NEW.proof_file THEN
        NEW.proof_retention_at := NOW();
      ELSIF NEW.proof_retention_at IS NULL THEN
        NEW.proof_retention_at := NOW();
      END IF;
    ELSE
      NEW.proof_retention_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS orders_proof_retention_timestamp ON orders;
CREATE TRIGGER orders_proof_retention_timestamp
BEFORE INSERT OR UPDATE OF status,proof_file ON orders
FOR EACH ROW EXECUTE FUNCTION maintain_proof_retention_timestamp();

DROP TRIGGER IF EXISTS wallet_deposits_proof_retention_timestamp ON wallet_deposits;
CREATE TRIGGER wallet_deposits_proof_retention_timestamp
BEFORE INSERT OR UPDATE OF status,proof_file ON wallet_deposits
FOR EACH ROW EXECUTE FUNCTION maintain_proof_retention_timestamp();

CREATE INDEX IF NOT EXISTS orders_expired_proof_retention_idx
ON orders(proof_retention_at,id)
WHERE status IN ('Completed','Rejected') AND proof_file IS NOT NULL;

CREATE INDEX IF NOT EXISTS wallet_deposits_expired_proof_retention_idx
ON wallet_deposits(proof_retention_at,id)
WHERE status IN ('Completed','Rejected') AND proof_file IS NOT NULL;

DO $migration$
BEGIN
  -- The outbox migration normally installs this constraint already. Keep the
  -- retention migration safe for older deployments without rewriting it on
  -- every restart.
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
