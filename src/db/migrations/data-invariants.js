"use strict";

const DATA_INVARIANT_QUERY = [
  "SELECT current_schema() = $1 AS expected_schema,",
  "  (SELECT COUNT(*) = 2 FROM store_settings",
  "   WHERE key IN ('usd_mmk_rate', 'profit_margin_percent')) AS pricing_settings_present,",
  "  (SELECT COUNT(*) = 3 FROM supplier_providers",
  "   WHERE code IN ('HEXZ', 'PACKETUP', 'IMOTOP')) AS supplier_slots_present,",
  "  (SELECT COUNT(*) = 2 FROM wallet_payment_settings",
  "   WHERE payment_method IN ('KBZPay', 'WavePay')) AS payment_methods_present,",
  "  NOT EXISTS (SELECT 1 FROM packages WHERE price_usd IS NULL) AS package_usd_prices_complete,",
  "  NOT EXISTS (",
  "    SELECT 1 FROM games AS g",
  "    LEFT JOIN game_topup_settings AS s ON s.game_id = g.id",
  "    WHERE s.game_id IS NULL",
  "  ) AS game_topup_settings_complete"
].join(" ");

const REQUIRED_INVARIANTS = Object.freeze([
  "pricing_settings_present",
  "supplier_slots_present",
  "payment_methods_present",
  "package_usd_prices_complete",
  "game_topup_settings_complete",
  "expected_schema"
]);

async function verifyStartupDataInvariants(client, schema) {
  if (!client || typeof client.query !== "function" ||
      typeof schema !== "string" || !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new TypeError("A query client and explicit schema name are required");
  }
  const result = await client.query(DATA_INVARIANT_QUERY, [schema]);
  if (!Array.isArray(result?.rows) || result.rows.length !== 1) return false;
  return REQUIRED_INVARIANTS.every(key => result.rows[0][key] === true);
}

module.exports = Object.freeze({
  DATA_INVARIANT_QUERY,
  REQUIRED_INVARIANTS,
  verifyStartupDataInvariants
});
