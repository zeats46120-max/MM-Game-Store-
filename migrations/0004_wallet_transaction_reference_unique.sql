-- Enforce database-level ledger idempotency for wallet transactions with explicit reference IDs.
-- Before applying to an existing production database, verify zero duplicate pairs exist:
--   SELECT transaction_type, reference_id, COUNT(*)
--   FROM wallet_transactions
--   WHERE reference_id IS NOT NULL
--   GROUP BY transaction_type, reference_id
--   HAVING COUNT(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_transactions_type_ref_unique
  ON wallet_transactions (transaction_type, reference_id)
  WHERE reference_id IS NOT NULL;
