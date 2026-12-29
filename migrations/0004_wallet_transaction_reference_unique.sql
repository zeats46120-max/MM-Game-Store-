-- Enforce idempotency for referral reward ledger entries.
-- The former broad type/reference index prevented legitimate repeated
-- references for other transaction types. Referral references are unique
-- independently, including concurrent reward-credit attempts.
DROP INDEX IF EXISTS wallet_transactions_type_ref_unique;

CREATE UNIQUE INDEX IF NOT EXISTS wallet_referral_reference_unique
  ON wallet_transactions (reference_id)
  WHERE transaction_type = 'REFERRAL_BONUS'
    AND reference_id IS NOT NULL;
