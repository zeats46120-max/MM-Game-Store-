-- Legacy Approved deposits are already-credited terminal records. Preserve
-- their original reviewed_at window and include them in proof cleanup without
-- treating Approved as terminal for game orders.
UPDATE wallet_deposits
SET proof_retention_at = COALESCE(proof_retention_at, reviewed_at, NOW())
WHERE status = 'Approved'
  AND proof_file IS NOT NULL
  AND proof_retention_at IS NULL;

UPDATE wallet_deposits
SET proof_retention_at = NULL
WHERE status NOT IN ('Approved','Completed','Rejected')
  AND proof_retention_at IS NOT NULL;

CREATE OR REPLACE FUNCTION maintain_proof_retention_timestamp()
RETURNS TRIGGER AS $$
DECLARE
  new_terminal BOOLEAN;
BEGIN
  new_terminal := CASE
    WHEN TG_TABLE_NAME = 'wallet_deposits'
      THEN NEW.status IN ('Approved','Completed','Rejected')
    ELSE NEW.status IN ('Completed','Rejected')
  END;

  IF TG_OP = 'INSERT' THEN
    IF new_terminal THEN
      NEW.proof_retention_at := COALESCE(NEW.proof_retention_at, NOW());
    ELSE
      NEW.proof_retention_at := NULL;
    END IF;
  ELSE
    IF new_terminal THEN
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

DROP INDEX IF EXISTS wallet_deposits_expired_proof_retention_idx;
CREATE INDEX wallet_deposits_expired_proof_retention_idx
ON wallet_deposits(proof_retention_at,id)
WHERE status IN ('Approved','Completed','Rejected') AND proof_file IS NOT NULL;
