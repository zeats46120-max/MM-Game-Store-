"use strict";

async function assertSupplierAttemptHistorySafe(client) {
  const columns = await client.query(
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='supplier_orders' AND column_name='attempt_number') AS has_attempt_number"
  );
  const hasAttemptNumber = columns.rows?.[0]?.has_attempt_number === true;

  if (hasAttemptNumber) {
    const invalid = await client.query(
      "SELECT COUNT(*)::int AS invalid_rows FROM public.supplier_orders WHERE attempt_number IS NULL OR attempt_number < 1"
    );
    const invalidRows = Number(invalid.rows?.[0]?.invalid_rows || 0);
    if (invalidRows > 0) {
      throw new Error(
        `Unsafe legacy supplier_orders history: ${invalidRows} rows have NULL or non-positive attempt_number; refusing startup DDL until historical attempt values are reconciled`
      );
    }
  }

  const duplicateQuery = hasAttemptNumber
    ? `SELECT COUNT(*)::int AS conflict_groups FROM (
         SELECT order_id, attempt_number
         FROM public.supplier_orders
         GROUP BY order_id, attempt_number
         HAVING COUNT(*) > 1
       ) conflicts`
    : `SELECT COUNT(*)::int AS conflict_groups FROM (
         SELECT order_id
         FROM public.supplier_orders
         GROUP BY order_id
         HAVING COUNT(*) > 1
       ) conflicts`;
  const result = await client.query(duplicateQuery);
  const conflictGroups = Number(result.rows?.[0]?.conflict_groups || 0);
  if (conflictGroups > 0) {
    const shape = hasAttemptNumber ? "(order_id, attempt_number)" : "(order_id)";
    throw new Error(
      `Unsafe legacy supplier_orders history: ${conflictGroups} duplicate ${shape} groups; refusing to drop constraints or add attempt_number until historical attempt ordering is owner-approved and reconciled`
    );
  }
}

async function assertWalletWithdrawalColumnsSafe(client) {
  const legacyColumns = [
    "amount", "payout_amount",
    "held_amount", "total_debit",
    "phone_number", "account_number"
  ];
  const result = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_withdrawals' AND column_name = ANY($1::text[])",
    [legacyColumns]
  );
  const present = new Set((result.rows || []).map(row => row.column_name));
  const pairs = [
    ["amount", "payout_amount"],
    ["held_amount", "total_debit"],
    ["phone_number", "account_number"]
  ];
  const ambiguous = pairs.filter(([oldName, newName]) => present.has(oldName) && present.has(newName));
  if (ambiguous.length > 0) {
    throw new Error(
      "Unsafe legacy wallet_withdrawals schema: both legacy and destination columns exist for " +
      ambiguous.map(([oldName, newName]) => oldName + "/" + newName).join(", ") +
      "; refusing startup DDL until values are reconciled under an owner-approved policy"
    );
  }
}

module.exports = { assertSupplierAttemptHistorySafe, assertWalletWithdrawalColumnsSafe };
