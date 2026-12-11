"use strict";

const { validateSchema } = require("./runner");

const DATA_INVARIANT_QUERY_TEMPLATE = [
  "SELECT pg_catalog.to_regnamespace($1) IS NOT NULL AND pg_catalog.current_schema()::text = $1 AS expected_schema,",
  "  (SELECT COUNT(*) = 2 FROM __TARGET_SCHEMA__.store_settings",
  "   WHERE key IN ('usd_mmk_rate', 'profit_margin_percent')) AS pricing_settings_present,",
  "  (SELECT COUNT(*) = 3 FROM __TARGET_SCHEMA__.supplier_providers",
  "   WHERE code IN ('HEXZ', 'PACKETUP', 'IMOTOP')) AS supplier_slots_present,",
  "  (SELECT COUNT(*) = 2 FROM __TARGET_SCHEMA__.wallet_payment_settings",
  "   WHERE payment_method IN ('KBZPay', 'WavePay')) AS payment_methods_present,",
  "  NOT EXISTS (SELECT 1 FROM __TARGET_SCHEMA__.packages WHERE price_usd IS NULL) AS package_usd_prices_complete,",
  "  NOT EXISTS (",
  "    SELECT 1 FROM __TARGET_SCHEMA__.games AS g",
  "    LEFT JOIN __TARGET_SCHEMA__.game_topup_settings AS s ON s.game_id = g.id",
  "    WHERE s.game_id IS NULL",
  "  ) AS game_topup_settings_complete"
].join(" ");

function buildDataInvariantQuery(schema) {
  return DATA_INVARIANT_QUERY_TEMPLATE.replaceAll("__TARGET_SCHEMA__", validateSchema(schema));
}

const DATA_INVARIANT_QUERY = buildDataInvariantQuery("public");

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
      typeof schema !== "string") {
    throw new TypeError("A query client and explicit schema name are required");
  }
  const query = buildDataInvariantQuery(schema);
  const result = await client.query(query, [schema]);
  if (!Array.isArray(result?.rows) || result.rows.length !== 1) return false;
  return REQUIRED_INVARIANTS.every(key => result.rows[0][key] === true);
}

module.exports = Object.freeze({
  DATA_INVARIANT_QUERY,
  DATA_INVARIANT_QUERY_TEMPLATE,
  buildDataInvariantQuery,
  REQUIRED_INVARIANTS,
  verifyStartupDataInvariants
});
