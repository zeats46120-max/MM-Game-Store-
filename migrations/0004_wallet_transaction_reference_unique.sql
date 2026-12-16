-- Enforce idempotency only for referral rewards, whose reference format is
-- REFERRAL:<deposit-id>:L<level>:<referrer-id>. Legitimate levels therefore
-- have distinct references even though they share REFERRAL_BONUS type.
-- Before applying on an existing database, check for duplicate referral refs:
--   SELECT reference_id, COUNT(*)
--   FROM wallet_transactions
--   WHERE transaction_type='REFERRAL_BONUS' AND reference_id IS NOT NULL
--   GROUP BY reference_id HAVING COUNT(*) > 1;
-- Drop the earlier broad index if this migration is applied over that version.
-- This file is plain UTF-8 SQL source; do not Base64-encode repository content.
DROP INDEX IF EXISTS wallet_transactions_type_ref_unique;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_referral_reference_unique
  ON wallet_transactions (reference_id)
  WHERE transaction_type = 'REFERRAL_BONUS' AND reference_id IS NOT NULL;
