"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const PAYLOADS = require("../src/db/migrations/legacy-sql-payloads");
const { applySessionStoreSchema } = require("../src/db/migrations/session-store-callback");
const { CATALOG_QUERIES, verifySchemaCatalog } = require("../src/db/migrations/catalog-probes");
const { createReadOnlyClient } = require("../src/db/migrations/readiness");
const {
  EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE,
  verifyStartupSchemaCatalogCandidate
} = require("../src/db/migrations/startup-schema-catalog-candidate");
const candidate = require("./fixtures/readiness-schema-catalog-candidate.json");
const replayedCatalog = require("./fixtures/readiness-schema-catalog-replayed.json");

const connectionString = process.env.TEST_DATABASE_URL;

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function sortCatalogRelations(catalog) {
  return {
    ...catalog,
    relations: [...catalog.relations].sort((left, right) =>
      left.name.localeCompare(right.name)
    )
  };
}

const CANDIDATE_UNIT_BOUNDARIES = Object.freeze([
  { after: "WEB-002", tables: ["customer_daily_visits"], indexes: ["customer_daily_visits_date_idx"] },
  { after: "WEB-004", tables: ["store_settings"], data: "pricing" },
  { after: "WEB-007", columns: [["packages", "price_usd", "numeric", "YES", 18, 6]], data: "package-price" },
  { after: "WEB-010", tables: ["supplier_providers", "supplier_game_mappings", "supplier_package_mappings"] },
  { after: "WEB-012", tables: ["supplier_catalog_games"], indexes: ["supplier_catalog_games_code_unique"] },
  { after: "WEB-014", tables: ["supplier_catalog_packages"], indexes: ["supplier_catalog_packages_code_unique"] },
  { after: "WEB-016", tables: ["supplier_price_history"], indexes: ["supplier_price_history_package_idx"] },
  { after: "WEB-020", tables: ["store_package_price_history"], indexes: ["store_package_price_history_changed_idx"], columns: [["store_package_price_history", "change_source"], ["store_package_price_history", "old_package_title"], ["store_package_price_history", "old_supplier_cost_usd"], ["store_package_price_history", "new_supplier_cost_usd"]], nullable: [["store_package_price_history", "old_supplier_cost_usd"], ["store_package_price_history", "new_supplier_cost_usd"]] },
  { after: "WEB-022", tables: ["pricing_settings_history"], indexes: ["pricing_settings_history_changed_idx"] },
  { after: "WEB-025", indexes: ["supplier_game_mappings_catalog_idx"], columns: [["supplier_game_mappings", "supplier_catalog_game_id"]] },
  { after: "WEB-028", indexes: ["supplier_package_mappings_catalog_idx"], columns: [["supplier_package_mappings", "supplier_catalog_package_id"]] },
  { after: "WEB-034", indexes: ["supplier_orders_provider_status_idx", "supplier_orders_order_attempt_unique", "supplier_orders_order_history_idx"], columns: [["supplier_orders", "attempt_number"]] },
  { after: "OUT-003", tables: ["supplier_order_outbox"], indexes: ["supplier_order_outbox_pending_idx", "supplier_order_outbox_order_idx"] },
  { after: "WEB-037", tables: ["customer_order_idempotency", "supplier_attempt_reconciliations"], indexes: ["supplier_attempt_reconciliations_order_idx"] },
  { after: "PWI-002", tables: ["supplier_webhook_events"], indexes: ["supplier_webhook_events_pending_idx"] },
  { after: "WEB-038", indexes: ["supplier_package_mappings_package_idx"] },
  { after: "WEB-039", data: "providers" },
  { after: "WAL-016", tables: ["wallet_payment_settings", "wallets", "wallet_deposits", "wallet_transactions", "wallet_withdrawals"], indexes: ["wallet_withdrawals_customer_request_key_uidx", "wallet_withdrawals_customer_idx", "wallet_withdrawals_status_idx", "wallet_deposits_customer_idx", "wallet_transactions_customer_idx"], data: "wallet-methods" },
  { after: "PRT-005", tables: ["proof_deletion_outbox", "proof_storage_orphan_outbox"], indexes: ["proof_deletion_outbox_created_idx", "proof_storage_orphan_outbox_created_idx"], columns: [["proof_deletion_outbox", "next_attempt_at"]] },
  { after: "ORF-002", tables: ["order_refund_ledger"], data: "refund-ledger" },
  { after: "WEB-042", tables: ["game_topup_settings"], columns: [["game_topup_settings", "server_input_type"], ["game_topup_settings", "server_options"], ["game_topup_settings", "server_label"]], data: "topup" }
]);

function splitSqlStatements(sql) {
  assert.equal(typeof sql, "string");
  const statements = [];
  let start = 0;
  let state = "normal";
  let dollarTag = null;
  let blockDepth = 0;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (state === "single") {
      if (char === "'" && next === "'") { index += 1; continue; }
      if (char === "\\") { index += 1; continue; }
      if (char === "'") state = "normal";
      continue;
    }
    if (state === "double") {
      if (char === '"' && next === '"') { index += 1; continue; }
      if (char === '"') state = "normal";
      continue;
    }
    if (state === "line-comment") {
      if (char === "\n") state = "normal";
      continue;
    }
    if (state === "block-comment") {
      if (char === "/" && next === "*") { blockDepth += 1; index += 1; continue; }
      if (char === "*" && next === "/") {
        blockDepth -= 1; index += 1;
        if (blockDepth === 0) state = "normal";
      }
      continue;
    }
    if (state === "dollar") {
      if (sql.startsWith(dollarTag, index)) {
        index += dollarTag.length - 1;
        state = "normal";
        dollarTag = null;
      }
      continue;
    }

    if (char === "'") { state = "single"; continue; }
    if (char === '"') { state = "double"; continue; }
    if (char === "-" && next === "-") { state = "line-comment"; index += 1; continue; }
    if (char === "/" && next === "*") {
      state = "block-comment"; blockDepth = 1; index += 1; continue;
    }
    if (char === "$") {
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(index));
      if (match) {
        dollarTag = match[0];
        state = "dollar";
        index += dollarTag.length - 1;
        continue;
      }
    }
    if (char === ";") {
      const statement = sql.slice(start, index).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
  }

  assert.ok(state === "normal" || state === "line-comment",
    "fixture SQL must not contain an unterminated quoted/comment region");
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

test("SQL fixture splitter preserves semicolons inside strings, comments and dollar bodies", () => {
  const sql = [
    "SELECT ';' AS quoted;",
    'SELECT "a;b" AS identifier;',
    "/* outer ; /* nested ; */ still comment ; */ SELECT 2;",
    "DO $body$ BEGIN PERFORM 1; PERFORM 2; END $body$;",
    "DO $tag$ BEGIN PERFORM ';'; END $tag$;"
  ].join("\n");
  assert.deepEqual(splitSqlStatements(sql), [
    "SELECT ';' AS quoted",
    'SELECT "a;b" AS identifier',
    "/* outer ; /* nested ; */ still comment ; */ SELECT 2",
    "DO $body$ BEGIN PERFORM 1; PERFORM 2; END $body$",
    "DO $tag$ BEGIN PERFORM ';'; END $tag$"
  ]);
});

async function assertCandidateUnitBoundary(client, schema, boundary) {
  if (boundary.tables?.length) {
    const result = await client.query(
      "SELECT c.relname FROM pg_catalog.pg_class AS c " +
      "JOIN pg_catalog.pg_namespace AS n ON n.oid=c.relnamespace " +
      "WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND c.relname=ANY($2::text[]) " +
      "ORDER BY c.relname",
      [schema, boundary.tables]
    );
    assert.deepEqual(result.rows.map(row => row.relname), [...boundary.tables].sort(),
      "candidate boundary " + boundary.after + " must have its tables");
  }
  if (boundary.indexes?.length) {
    const result = await client.query(
      "SELECT c.relname FROM pg_catalog.pg_class AS c " +
      "JOIN pg_catalog.pg_namespace AS n ON n.oid=c.relnamespace " +
      "WHERE n.nspname=$1 AND c.relkind='i' AND c.relname=ANY($2::text[]) " +
      "ORDER BY c.relname",
      [schema, boundary.indexes]
    );
    assert.deepEqual(result.rows.map(row => row.relname), [...boundary.indexes].sort(),
      "candidate boundary " + boundary.after + " must have its indexes");
  }
  for (const [table, column, type, nullable, precision, scale] of boundary.columns || []) {
    const result = await client.query(
      "SELECT data_type,is_nullable,numeric_precision,numeric_scale " +
      "FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name=$3",
      [schema, table, column]
    );
    assert.equal(result.rows.length, 1,
      "candidate boundary " + boundary.after + " must have column " + table + "." + column);
    if (type) assert.equal(result.rows[0].data_type, type);
    if (nullable) assert.equal(result.rows[0].is_nullable, nullable);
    if (precision !== undefined) assert.equal(Number(result.rows[0].numeric_precision), precision);
    if (scale !== undefined) assert.equal(Number(result.rows[0].numeric_scale), scale);
  }
  for (const [table, column] of boundary.nullable || []) {