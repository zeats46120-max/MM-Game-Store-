-- Enforce idempotency only for referral rewards, whose reference format is
-- REFERRAL:<deposit-id>:L<level>:<referrer-id>. Legitimate levels therefore
-- have distinct references even though they share REFERRAL_BONUS type.
-- Safe to retry: runs a duplicate preflight check before modifying indexes,
-- creates the partial unique index first, and then drops the legacy broad index.
-- This file is plain UTF-8 SQL source; do not Base64-encode repository content.
DO $$
DECLARE
  duplicate_sample TEXT;
BEGIN
  SELECT string_agg(format('%s (%sx)', reference_id, cnt), ', ')
  INTO duplicate_sample
  FROM (
    SELECT reference_id, COUNT(*) AS cnt
    FROM wallet_transactions
    WHERE transaction_type = 'REFERRAL_BONUS' AND reference_id IS NOT NULL
    GROUP BY reference_id
    HAVING COUNT(*) > 1
    ORDER BY cnt DESC, reference_id ASC
    LIMIT 5
  ) dup;

  IF duplicate_sample IS NOT NULL THEN
    RAISE EXCEPTION
      'Cannot create wallet_referral_reference_unique: pre-existing duplicate REFERRAL_BONUS reference_id values found (%). Reconcile duplicates before retrying.',
      duplicate_sample;
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS wallet_referral_reference_unique
  ON wallet_transactions (reference_id)
  WHERE transaction_type = 'REFERRAL_BONUS' AND reference_id IS NOT NULL;
DROP INDEX IF EXISTS wallet_transactions_type_ref_unique;
