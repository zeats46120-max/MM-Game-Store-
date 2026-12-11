"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const PAYLOADS = require("../src/db/migrations/legacy-sql-payloads");
const { applySessionStoreSchema } = require("../src/db/migrations/session-store-callback");
const { CATALOG_QUERIES, verifySchemaCatalog } = require("../src/db/migrations/catalog-probes");
const { createReadOnlyClient } = require("../src/db/migrations/readiness");
const { verifyStartupDataInvariants } = require("../src/db/migrations/data-invariants");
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
  { after: "WEB-020", tables: ["store_package_price_history"], indexes: ["store_package_price_history_changed_idx"], columns: [["store_package_price_history", "change_source"], ["store_package_price_history", "old_package_title"], ["store_package_price_history", "old_supplier_cost_usd"], ["store_package_price_history", "new_supplier_cost_usd"]], nullable: [["store_package_price_history", "old_supplier_cost_usd"], ["store_package_price_history", "new_supplier_cost_usd"]], data: "history-preservation" },
  { after: "WEB-022", tables: ["pricing_settings_history"], indexes: ["pricing_settings_history_changed_idx"] },
  { after: "WEB-025", indexes: ["supplier_game_mappings_catalog_idx"], columns: [["supplier_game_mappings", "supplier_catalog_game_id"]], data: "game-mapping-preservation" },
  { after: "WEB-028", indexes: ["supplier_package_mappings_catalog_idx"], columns: [["supplier_package_mappings", "supplier_catalog_package_id"]], data: "package-mapping-preservation" },
  { after: "WEB-034", tables: ["supplier_orders"], indexes: ["supplier_orders_provider_status_idx", "supplier_orders_order_attempt_unique", "supplier_orders_order_history_idx"], columns: [["supplier_orders", "attempt_number"]] },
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
        blockDepth -= 1;
        index += 1;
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
      state = "block-comment";
      blockDepth = 1;
      index += 1;
      continue;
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

function expectedCatalogAtBoundary(unitIndex) {
  const relationNames = CANDIDATE_UNIT_BOUNDARIES
    .slice(0, unitIndex + 1)
    .flatMap(item => item.tables || []);
  const relations = replayedCatalog.relations
    .filter(relation => relationNames.includes(relation.name))
    .map(relation => {
      const projected = JSON.parse(JSON.stringify(relation));

      // These two base mapping tables are extended by later candidate units.
      // Project the terminal replay catalog back to the exact fixture boundary.
      if (projected.name === "supplier_game_mappings") {
        if (unitIndex < 9) {
          projected.columns = projected.columns.filter(column => column.name !== "supplier_catalog_game_id");
          projected.constraints = projected.constraints.filter(item =>
            item.name !== "supplier_game_mappings_supplier_catalog_game_id_fkey");
          projected.indexes = projected.indexes.filter(item =>
            item.name !== "supplier_game_mappings_catalog_idx");
          const code = projected.columns.find(column => column.name === "supplier_game_code");
          if (code) code.notNull = true;
        }
      }

      if (projected.name === "supplier_package_mappings") {
        if (unitIndex < 10) {
          projected.columns = projected.columns.filter(column => column.name !== "supplier_catalog_package_id");
          projected.constraints = projected.constraints.filter(item =>
            item.name !== "supplier_package_mappings_supplier_catalog_package_id_fkey");
          projected.indexes = projected.indexes.filter(item =>
            item.name !== "supplier_package_mappings_catalog_idx");
          const code = projected.columns.find(column => column.name === "supplier_package_code");
          if (code) code.notNull = true;
        }
        if (unitIndex < 15) {
          projected.indexes = projected.indexes.filter(item =>
            item.name !== "supplier_package_mappings_package_idx");
        }
      }
      return projected;
    });

  assert.deepEqual(relations.map(item => item.name).sort(), [...relationNames].sort(),
    "terminal catalog must contain every relation introduced through the selected boundary");
  return deepFreeze({ relations });
}

// price_usd is intentionally excluded because WEB-005..WEB-007 add it as
// migration output; all pre-existing package fields (including MMK price)
// remain part of the immutable baseline snapshot.
const BASELINE_DATA_TABLES = Object.freeze(["customers", "orders", "games", "packages"]);

async function captureBaselineData(client) {
  const snapshot = {};
  for (const table of BASELINE_DATA_TABLES) {
    const result = await client.query(
      "SELECT COALESCE(jsonb_agg((to_jsonb(snapshot_row) - 'price_usd') ORDER BY snapshot_row.id), '[]'::jsonb) AS rows " +
      "FROM " + table + " AS snapshot_row"
    );
    snapshot[table] = result.rows[0].rows;
  }
  return snapshot;
}

async function assertBaselineDataUnchanged(client, snapshot, label) {
  for (const table of BASELINE_DATA_TABLES) {
    const result = await client.query(
      "SELECT COALESCE(jsonb_agg((to_jsonb(snapshot_row) - 'price_usd') ORDER BY snapshot_row.id), '[]'::jsonb) AS rows " +
      "FROM " + table + " AS snapshot_row"
    );
    assert.deepEqual(result.rows[0].rows, snapshot[table],
      label + " must preserve every original column and row in baseline " + table);
  }
}

async function readCatalogSnapshot(client, schema, relationNames) {
  const params = [schema, relationNames];
  const relationRows = await client.query(CATALOG_QUERIES.relations, params);
  const columnRows = await client.query(CATALOG_QUERIES.columns, params);
  const sequenceRows = await client.query(CATALOG_QUERIES.sequences, params);
  const constraintRows = await client.query(CATALOG_QUERIES.constraints, params);
  const indexRows = await client.query(CATALOG_QUERIES.indexes, params);
  return {
    relations: relationRows.rows.map(relation => ({
      name: relation.name,
      kind: relation.kind,
      persistence: relation.persistence,
      sequences: sequenceRows.rows.filter(row => row.relation === relation.name).map(row => ({
        name: row.name,
        column: row.column_name,
        dataType: row.data_type,
        startValue: row.start_value,
        incrementBy: row.increment_by,
        minValue: row.min_value,
        maxValue: row.max_value,
        cacheSize: row.cache_size,
        cycle: row.cycle,
        ownershipKind: row.ownership_kind
      })),
      columns: columnRows.rows.filter(row => row.relation === relation.name).map(row => ({
        name: row.name,
        dataType: row.data_type,
        notNull: row.not_null,
        identityKind: row.identity_kind,
        generatedKind: row.generated_kind,
        defaultExpression: row.default_expression,
        collation: row.collation_name === null ? null : {
          name: row.collation_name,
          schema: row.collation_schema,
          provider: row.collation_provider,
          deterministic: row.collation_deterministic
        }
      })),
      constraints: constraintRows.rows.filter(row => row.relation === relation.name).map(row => ({
        name: row.name,
        type: row.type,
        definition: row.definition,
        validated: row.validated,
        deferrable: row.deferrable,
        initiallyDeferred: row.initially_deferred,
        noInherit: row.no_inherit
      })),
      indexes: indexRows.rows.filter(row => row.relation === relation.name).map(row => ({
        name: row.name,
        definition: row.definition,
        valid: row.valid,
        ready: row.ready,
        live: row.live,
        uniqueIndex: row.unique_index,
        primaryIndex: row.primary_index,
        exclusionIndex: row.exclusion_index,
        nullsNotDistinct: row.nulls_not_distinct
      }))
    }))
  };
}

test("projected intermediate catalog snapshots preserve later fixture boundaries", () => {
  const unit4 = expectedCatalogAtBoundary(3);
  const gameAt4 = unit4.relations.find(item => item.name === "supplier_game_mappings");
  const packageAt4 = unit4.relations.find(item => item.name === "supplier_package_mappings");
  for (const mapping of [gameAt4, packageAt4]) {
    assert.equal(mapping.columns.find(item => item.name.endsWith("_code")).notNull, true);
    assert.ok(!mapping.columns.some(item => item.name.startsWith("supplier_catalog_")));
    assert.ok(!mapping.constraints.some(item => item.name.includes("supplier_catalog_")));
    assert.ok(!mapping.indexes.some(item => item.name.endsWith("_catalog_idx")));
  }

  const unit10 = expectedCatalogAtBoundary(9);
  const gameMappings = unit10.relations.find(item => item.name === "supplier_game_mappings");
  const packageMappings = unit10.relations.find(item => item.name === "supplier_package_mappings");
  assert.ok(gameMappings.columns.some(item => item.name === "supplier_catalog_game_id"));
  assert.equal(gameMappings.columns.find(item => item.name === "supplier_game_code").notNull, false);
  assert.ok(!packageMappings.columns.some(item => item.name === "supplier_catalog_package_id"));
  assert.equal(packageMappings.columns.find(item => item.name === "supplier_package_code").notNull, true);

  const unit11 = expectedCatalogAtBoundary(10);
  const packageAt11 = unit11.relations.find(item => item.name === "supplier_package_mappings");
  assert.ok(packageAt11.columns.some(item => item.name === "supplier_catalog_package_id"));
  assert.equal(packageAt11.columns.find(item => item.name === "supplier_package_code").notNull, false);
  assert.ok(!packageAt11.indexes.some(item => item.name === "supplier_package_mappings_package_idx"));

  const unit16 = expectedCatalogAtBoundary(15);
  assert.ok(unit16.relations.find(item => item.name === "supplier_package_mappings")
    .indexes.some(item => item.name === "supplier_package_mappings_package_idx"));
});

async function captureExistingRows(client, table, excludedColumns = []) {
  const allowedTables = new Set([
    "store_package_price_history", "supplier_game_mappings", "supplier_package_mappings",
    "wallet_deposits", "wallet_transactions", "wallet_withdrawals", "game_topup_settings"
  ]);
  if (!allowedTables.has(table)) throw new Error("Unreviewed row snapshot table: " + table);
  const orderColumn = table === "game_topup_settings" ? "game_id" : "id";
  const result = await client.query(
    "SELECT COALESCE(jsonb_agg(to_jsonb(row_data) - $1::text[] ORDER BY row_data." + orderColumn + "), '[]'::jsonb) AS rows " +
    "FROM " + table + " AS row_data",
    [excludedColumns]
  );
  return result.rows[0].rows;
}

async function assertExistingRowsUnchanged(client, snapshots, context) {
  for (const [table, snapshot] of Object.entries(snapshots || {})) {
    const excludedColumns = table === "store_package_price_history"
      ? ["change_source", "old_package_title"]
      : table === "supplier_game_mappings"
        ? ["supplier_catalog_game_id"]
        : table === "supplier_package_mappings"
          ? ["supplier_catalog_package_id"]
          : table === "wallet_withdrawals" ? ["request_key"]
            : table === "game_topup_settings" ? ["server_input_type", "server_options", "server_label"] : [];
    const actual = await captureExistingRows(client, table, excludedColumns);
    assert.deepEqual(actual, snapshot, context + " must preserve every original column and row in " + table);
  }
}

async function assertCandidateUnitBoundary(client, schema, boundary, unitIndex, baselineSnapshot, preservationSnapshots) {
  const projectedCatalog = expectedCatalogAtBoundary(unitIndex);
  const projectedRelationNames = projectedCatalog.relations.map(relation => relation.name);
  const actualBoundaryCatalog = await readCatalogSnapshot(client, schema, projectedRelationNames);
  assert.deepEqual(
    sortCatalogRelations(actualBoundaryCatalog),
    sortCatalogRelations(projectedCatalog),
    "candidate boundary " + boundary.after +
      " must match the complete projected PostgreSQL catalog (relations, columns, sequences, constraints, indexes, collations)"
  );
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
    const result = await client.query(
      "SELECT is_nullable FROM information_schema.columns " +
      "WHERE table_schema=$1 AND table_name=$2 AND column_name=$3",
      [schema, table, column]
    );
    assert.equal(result.rows[0]?.is_nullable, "YES",
      "candidate boundary " + boundary.after + " must relax nullability for " + table + "." + column);
  }
  if (boundary.data === "pricing") {
    const result = await client.query(
      "SELECT key,value::text AS value FROM store_settings " +
      "WHERE key IN ('usd_mmk_rate','profit_margin_percent') ORDER BY key"
    );
    assert.deepEqual(result.rows, [
      { key: "profit_margin_percent", value: "3.5000" },
      { key: "usd_mmk_rate", value: "6000.0000" }
    ], "pricing seed must preserve the exact captured defaults on a clean replay");
  } else if (boundary.data === "package-price") {
    const result = await client.query(
      "SELECT id,price::text AS price,price_usd::numeric(18,6)::text AS price_usd " +
      "FROM packages ORDER BY id"
    );
    assert.deepEqual(result.rows, [
      { id: 1, price: "6000.00", price_usd: "1.000000" },
      { id: 2, price: "12345.67", price_usd: "2.057600" }
    ], "each baseline package must retain its MMK price and receive the exact four-decimal USD backfill");
  } else if (boundary.data === "game-mapping-preservation") {
    const result = await client.query(
      "SELECT provider_id,game_id,supplier_game_code,active,supplier_catalog_game_id " +
      "FROM supplier_game_mappings ORDER BY id"
    );
    assert.deepEqual(result.rows, [{
      provider_id: 1,
      game_id: 1,
      supplier_game_code: "LEGACY-GAME-CODE",
      active: false,
      supplier_catalog_game_id: null
    }], "nullable code and new catalog reference must preserve the legacy supplier game mapping");
  } else if (boundary.data === "package-mapping-preservation") {
    const result = await client.query(
      "SELECT provider_id,package_id,supplier_package_code,active,supplier_catalog_package_id " +
      "FROM supplier_package_mappings ORDER BY id"
    );
    assert.deepEqual(result.rows, [{
      provider_id: 1,
      package_id: 1,
      supplier_package_code: "LEGACY-PACKAGE-CODE",
      active: false,
      supplier_catalog_package_id: null
    }], "nullable code and new catalog reference must preserve the legacy supplier package mapping");
  } else if (boundary.data === "history-preservation") {
    const result = await client.query(
      "SELECT package_id,package_title,game_name,old_price_usd::numeric(18,6)::text AS old_price_usd," +
      "new_price_usd::numeric(18,6)::text AS new_price_usd,old_price_mmk::numeric(18,2)::text AS old_price_mmk," +
      "new_price_mmk::numeric(18,2)::text AS new_price_mmk,old_supplier_cost_usd::numeric(18,6)::text AS old_supplier_cost_usd," +
      "new_supplier_cost_usd::numeric(18,6)::text AS new_supplier_cost_usd,change_source,old_package_title " +
      "FROM store_package_price_history ORDER BY id"
    );
    assert.deepEqual(result.rows, [{
      package_id: 1,
      package_title: "Legacy package title",
      game_name: "Legacy game",
      old_price_usd: "1.250000",
      new_price_usd: "1.500000",
      old_price_mmk: "7500.00",
      new_price_mmk: "9000.00",
      old_supplier_cost_usd: "1.100000",
      new_supplier_cost_usd: "1.200000",
      change_source: "supplier_auto",
      old_package_title: null
    }], "later history-column additions and nullability relaxation must preserve the existing history row");
  } else if (boundary.data === "providers") {
    const result = await client.query(
      "SELECT code,name,base_url,enabled FROM supplier_providers ORDER BY code"
    );
    assert.deepEqual(result.rows, [
      { code: "HEXZ", name: "Hexz Distribution", base_url: null, enabled: false },
      { code: "IMOTOP", name: "iMo Top", base_url: null, enabled: false },
      { code: "PACKETUP", name: "Legacy PacketUP", base_url: "https://legacy.example.invalid", enabled: false }
    ]);
  } else if (boundary.data === "wallet-methods") {
    const result = await client.query(
      "SELECT payment_method FROM wallet_payment_settings ORDER BY payment_method"
    );
    assert.deepEqual(result.rows.map(row => row.payment_method), ["KBZPay", "WavePay"]);
    const deposits = await client.query(
      "SELECT customer_id,amount,payment_method,proof_file,status,reviewed_at,rejection_reason " +
      "FROM wallet_deposits ORDER BY id"
    );
    assert.deepEqual(deposits.rows, [{
      customer_id: 1,
      amount: "25000",
      payment_method: "KBZPay",
      proof_file: "legacy-proof/ref-1",
      status: "Approved",
      reviewed_at: null,
      rejection_reason: null
    }], "wallet deposit row and review state must survive the status-check replacement");
    const transactions = await client.query(
      "SELECT customer_id,transaction_type,amount::text AS amount,reference_id,description " +
      "FROM wallet_transactions ORDER BY id"
    );
    assert.deepEqual(transactions.rows, [{
      customer_id: 1,
      transaction_type: "REFUND",
      amount: "12345",
      reference_id: "ORDER_REFUND:1",
      description: "fixture backfill proof"
    }], "existing wallet transaction values must survive the transaction-type check replacement");
    const withdrawals = await client.query(
      "SELECT customer_id,payout_amount::text AS payout_amount,fee_amount::text AS fee_amount," +
      "total_debit::text AS total_debit,payment_method,account_name,account_number,request_key,status " +
      "FROM wallet_withdrawals ORDER BY id"
    );
    assert.deepEqual(withdrawals.rows, [
      {
        customer_id: 1,
        payout_amount: "10000",
        fee_amount: "500",
        total_debit: "10500",
        payment_method: "KBZPay",
        account_name: "Legacy payout one",
        account_number: "09-111111111",
        request_key: null,
        status: "Pending"
      },
      {
        customer_id: 1,
        payout_amount: "20000",
        fee_amount: "750",
        total_debit: "20750",
        payment_method: "WavePay",
        account_name: "Legacy payout two",
        account_number: "09-222222222",
        request_key: null,
        status: "Completed"
      }
    ], "legacy withdrawal rows and their null request keys must survive request-key/index creation");
  } else if (boundary.data === "refund-ledger") {
    const result = await client.query(
      "SELECT order_id,customer_id,amount,wallet_transaction_id FROM order_refund_ledger"
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].order_id, 1);
    assert.equal(result.rows[0].customer_id, 1);
    assert.equal(result.rows[0].amount, "12345");
    assert.equal(result.rows[0].wallet_transaction_id, 1);
    const wallet = await client.query("SELECT balance::text AS balance FROM wallets WHERE customer_id=1");
    assert.equal(wallet.rows[0].balance, "777777", "refund backfill must not credit the wallet");
  } else if (boundary.data === "topup") {
    const result = await client.query(
      "SELECT game_id,player_id_required,server_id_required,account_verification_enabled," +
      "server_input_type,server_options,server_label FROM game_topup_settings ORDER BY game_id"
    );
    assert.deepEqual(result.rows, [
      {
        game_id: 1, player_id_required: false, server_id_required: true,
        account_verification_enabled: true, server_input_type: "text",
        server_options: [], server_label: "Server ID"
      },
      {
        game_id: 2, player_id_required: true, server_id_required: false,
        account_verification_enabled: false, server_input_type: "text",
        server_options: [], server_label: "Server ID"
      }
    ], "WEB-041 must preserve every legacy setting and apply defaults only to the new columns");
  }
  const expectedRelations = CANDIDATE_UNIT_BOUNDARIES
    .slice(0, unitIndex + 1)
    .flatMap(item => item.tables || [])
    .sort();
  const actualRelations = await client.query(
    "SELECT tablename FROM pg_catalog.pg_tables " +
    "WHERE schemaname=$1 AND tablename NOT IN ('customers','orders','games','packages') " +
    "ORDER BY tablename",
    [schema]
  );
  assert.deepEqual(actualRelations.rows.map(row => row.tablename), expectedRelations,
    "candidate boundary " + boundary.after + " must have exactly the cumulative migration-owned relation inventory");

  // Compare complete JSONB rows, not only primary keys, at every candidate boundary.
  assert.ok(baselineSnapshot, "candidate boundary checks require a pre-migration baseline snapshot");
  await assertBaselineDataUnchanged(
    client,
    baselineSnapshot,
    "candidate boundary " + boundary.after
  );
  await assertExistingRowsUnchanged(client, preservationSnapshots, "candidate boundary " + boundary.after);
  if (unitIndex < 2) {
    const priceColumn = await client.query(
      "SELECT COUNT(*)::int AS count FROM information_schema.columns " +
      "WHERE table_schema=$1 AND table_name='packages' AND column_name='price_usd'",
      [schema]
    );
    assert.equal(priceColumn.rows[0].count, 0,
      "package USD normalization must not appear before candidate unit 3");
    const packageRows = await client.query("SELECT id,price::text AS price FROM packages ORDER BY id");
    assert.deepEqual(packageRows.rows, [
      { id: 1, price: "6000.00" },
      { id: 2, price: "12345.67" }
    ]);
  } else {
    const packageRows = await client.query(
      "SELECT id,price::text AS price,price_usd::numeric(18,6)::text AS price_usd FROM packages ORDER BY id"
    );
    assert.deepEqual(packageRows.rows, [
      { id: 1, price: "6000.00", price_usd: "1.000000" },
      { id: 2, price: "12345.67", price_usd: "2.057600" }
    ], "package price conversion must preserve every original MMK amount and backfill each USD value");
  }

  const expectedCatalog = expectedCatalogAtBoundary(unitIndex);
  assert.equal(await verifySchemaCatalog({ client, schema, expected: expectedCatalog }), true,
    "candidate boundary " + boundary.after +
    " must match the complete cumulative columns, collations, sequences, constraints and indexes catalog snapshot");

}


const CANDIDATE_UNIT_FIXTURE_GROUPS = Object.freeze([
  ["WEB-001", "WEB-002"],
  ["WEB-003", "WEB-004"],
  ["WEB-005", "WEB-006", "WEB-007"],
  ["WEB-008", "WEB-009", "WEB-010"],
  ["WEB-011", "WEB-012"],
  ["WEB-013", "WEB-014"],
  ["WEB-015", "WEB-016"],
  ["WEB-017", "WEB-018", "WEB-019", "WEB-020"],
  ["WEB-021", "WEB-022"],
  ["WEB-023", "WEB-024", "WEB-025"],
  ["WEB-026", "WEB-027", "WEB-028"],
  ["WEB-029", "WEB-030", "WEB-031", "WEB-032", "WEB-033", "WEB-034"],
  ["OUT-001", "OUT-002", "OUT-003"],
  ["WEB-035", "WEB-036", "WEB-037"],
  ["PWI-001", "PWI-002"],
  ["WEB-038"],
  ["WEB-039"],
  Array.from({ length: 16 }, (_, index) => "WAL-" + String(index + 1).padStart(3, "0")),
  ["PRT-001", "PRT-002", "PRT-003", "PRT-004", "PRT-005"],
  ["ORF-001", "ORF-002"],
  ["WEB-040", "WEB-041", "WEB-042"]
].map(ids => Object.freeze(ids)));

const CANDIDATE_UNIT_ROLLBACK_COLUMNS = Object.freeze({
  "WEB-007": Object.freeze([["packages", "price_usd"]]),
  "WEB-025": Object.freeze([["supplier_game_mappings", "supplier_catalog_game_id"]]),
  "WEB-028": Object.freeze([["supplier_package_mappings", "supplier_catalog_package_id"]]),
  "WEB-034": Object.freeze([["supplier_orders", "attempt_number"]])
});

function buildCandidateUnitRollbackProbe(boundary) {
  const checks = [];
  const quote = value => {
    assert.match(value, /^[a-z_][a-z0-9_]*$/,
      "rollback probe identifiers must be fixed lowercase SQL identifiers");
    return "'" + value + "'";
  };

  for (const table of boundary.tables || []) {
    checks.push("to_regclass(" + quote(table) + ") IS NULL");
  }
  for (const index of boundary.indexes || []) {
    checks.push("to_regclass(" + quote(index) + ") IS NULL");
  }
  for (const [table, column] of CANDIDATE_UNIT_ROLLBACK_COLUMNS[boundary.after] || []) {
    checks.push(
      "NOT EXISTS (SELECT 1 FROM information_schema.columns " +
      "WHERE table_schema=current_schema() AND table_name=" + quote(table) +
      " AND column_name=" + quote(column) + ")"
    );
  }

  if (boundary.data === "providers") {
    // Preserve an existing PACKETUP row while ensuring this unit's two new
    // placeholder rows are rolled back when the candidate unit fails.
    checks.push(
      "NOT EXISTS (SELECT 1 FROM supplier_providers WHERE code IN ('HEXZ','IMOTOP'))"
    );
  }

  assert.ok(checks.length > 0, "every candidate boundary needs rollback absence checks");
  return "SELECT " + checks.join(" AND ") + " AS absent";
}

const CANDIDATE_UNIT_ROLLBACK_PROBES = Object.freeze(
  CANDIDATE_UNIT_BOUNDARIES.map(boundary => buildCandidateUnitRollbackProbe(boundary))
);


test("all 21 generated candidate rollback probes are unique single-statement read-only checks", () => {
  assert.equal(CANDIDATE_UNIT_ROLLBACK_PROBES.length, 21);
  assert.equal(new Set(CANDIDATE_UNIT_ROLLBACK_PROBES).size, 21);
  for (const probe of CANDIDATE_UNIT_ROLLBACK_PROBES) {
    assert.match(probe, /^SELECT\b/i);
    assert.match(probe, /\sAS absent$/i);
    assert.doesNotMatch(probe,
      /;|--|\/\*|\*\/|\b(?:INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|COPY|LOCK|SET)\b/i);
  }
});

test("every candidate rollback probe covers all newly introduced tables, indexes and columns", () => {
  assert.equal(CANDIDATE_UNIT_ROLLBACK_PROBES.length, CANDIDATE_UNIT_BOUNDARIES.length);
  for (let index = 0; index < CANDIDATE_UNIT_BOUNDARIES.length; index += 1) {
    const boundary = CANDIDATE_UNIT_BOUNDARIES[index];
    const probe = CANDIDATE_UNIT_ROLLBACK_PROBES[index];
    for (const table of boundary.tables || []) {
      assert.ok(probe.includes("to_regclass('" + table + "') IS NULL"),
        boundary.after + " rollback probe must cover table " + table);
    }
    for (const name of boundary.indexes || []) {
      assert.ok(probe.includes("to_regclass('" + name + "') IS NULL"),
        boundary.after + " rollback probe must cover index " + name);
    }
    for (const [table, column] of CANDIDATE_UNIT_ROLLBACK_COLUMNS[boundary.after] || []) {
      assert.ok(probe.includes("table_name='" + table + "' AND column_name='" + column + "'"),
        boundary.after + " rollback probe must cover column " + table + "." + column);
    }
  }
});

test("each of the 21 provisional candidate units rolls back atomically and retries on disposable PostgreSQL", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  assert.equal(CANDIDATE_UNIT_FIXTURE_GROUPS.length, 21);
  assert.equal(CANDIDATE_UNIT_ROLLBACK_PROBES.length, 21);
  const flattened = CANDIDATE_UNIT_FIXTURE_GROUPS.flat();
  assert.equal(flattened.length, 70);
  assert.equal(new Set(flattened).size, 70);
  assert.deepEqual(flattened, candidate.executionOrder,
    "21 rollback/retry groups must preserve the exact 70-fixture startup interleaving");

  const pool = new Pool({ connectionString, max: 1 });
  const schema = "candidate_unit_retry_" + crypto.randomBytes(6).toString("hex");
  const client = await pool.connect();
  try {
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET search_path TO "' + schema + '"');
    await client.query(
      "CREATE TABLE customers (" +
      "id INTEGER PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL UNIQUE, " +
      "created_at TIMESTAMPTZ NOT NULL)"
    );
    await client.query(
      "CREATE TABLE orders (" +
      "id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, status TEXT NOT NULL, " +
      "total_amount NUMERIC(18,2) NOT NULL, created_at TIMESTAMPTZ NOT NULL)"
    );
    await client.query(
      "CREATE TABLE games (" +
      "id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, is_active BOOLEAN NOT NULL)"
    );
    await client.query(
      "CREATE TABLE packages (" +
      "id INTEGER PRIMARY KEY, title TEXT NOT NULL, game_id INTEGER NOT NULL, " +
      "price NUMERIC(18,2) NOT NULL, is_active BOOLEAN NOT NULL)"
    );
    await client.query(
      "INSERT INTO customers(id,username,email,created_at) VALUES " +
      "(1,'legacy-customer-one','one@example.invalid','2024-01-01T00:00:00Z')," +
      "(2,'legacy-customer-two','two@example.invalid','2024-02-01T00:00:00Z')"
    );
    await client.query(
      "INSERT INTO orders(id,customer_id,status,total_amount,created_at) VALUES " +
      "(1,1,'Completed',12500,'2024-03-01T00:00:00Z')," +
      "(2,2,'Pending',25000,'2024-04-01T00:00:00Z')"
    );
    await client.query(
      "INSERT INTO games(id,name,slug,is_active) VALUES " +
      "(1,'Legacy Game One','legacy-game-one',true)," +
      "(2,'Legacy Game Two','legacy-game-two',false)"
    );
    await client.query(
      "INSERT INTO packages(id,title,game_id,price,is_active) VALUES " +
      "(1,'Legacy Package One',1,6000,true)," +
      "(2,'Legacy Package Two',2,12345.67,false)"
    );

    const baselineSnapshot = await captureBaselineData(client);
    const preservationSnapshots = Object.create(null);

    let injectedStatementFailures = 0;
    for (let index = 0; index < CANDIDATE_UNIT_FIXTURE_GROUPS.length; index += 1) {
      const ids = CANDIDATE_UNIT_FIXTURE_GROUPS[index];
      const boundary = CANDIDATE_UNIT_BOUNDARIES[index];
      const probe = CANDIDATE_UNIT_ROLLBACK_PROBES[index];
      assert.equal(typeof probe, "string", "candidate rollback probe must be a complete SQL statement");
      assert.equal(ids[ids.length - 1], boundary.after,
        "candidate unit fixture group must end at its declared boundary");

      const applyGroup = async (throughFixture = ids.length - 1, throughStatement = Infinity) => {
        if (ids[0] === "WAL-001") {
          await client.query("SELECT pg_advisory_xact_lock(74125,1)");
        }
        for (let fixtureIndex = 0; fixtureIndex <= throughFixture; fixtureIndex += 1) {
          const fixtureId = ids[fixtureIndex];
          const sql = PAYLOADS[fixtureId];
          assert.equal(typeof sql, "string", "missing candidate payload " + fixtureId);
          const statements = splitSqlStatements(sql);
          const lastStatement = fixtureIndex === throughFixture
            ? Math.min(throughStatement, statements.length - 1)
            : statements.length - 1;
          for (let statementIndex = 0; statementIndex <= lastStatement; statementIndex += 1) {
            await client.query(statements[statementIndex]);
          }
          if (fixtureIndex === throughFixture && lastStatement < statements.length - 1) break;
          if (fixtureId === "WEB-010") {
            await client.query(
              "INSERT INTO supplier_providers(code,name,base_url,enabled) " +
              "VALUES ('PACKETUP','Legacy PacketUP','https://legacy.example.invalid',false)"
            );
            await client.query(
              "INSERT INTO supplier_game_mappings(provider_id,game_id,supplier_game_code,active) " +
              "VALUES (1,1,'LEGACY-GAME-CODE',false)"
            );
            await client.query(
              "INSERT INTO supplier_package_mappings(provider_id,package_id,supplier_package_code,active) " +
              "VALUES (1,1,'LEGACY-PACKAGE-CODE',false)"
            );
            preservationSnapshots.supplier_game_mappings = await captureExistingRows(client, "supplier_game_mappings", ["supplier_catalog_game_id"]);
            preservationSnapshots.supplier_package_mappings = await captureExistingRows(client, "supplier_package_mappings", ["supplier_catalog_package_id"]);
          }
          if (fixtureId === "WEB-017") {
            await client.query(
              "INSERT INTO store_package_price_history(" +
              "package_id,package_title,game_name,old_price_usd,new_price_usd,old_price_mmk,new_price_mmk," +
              "old_supplier_cost_usd,new_supplier_cost_usd) " +
              "VALUES (1,'Legacy package title','Legacy game',1.25,1.50,7500,9000,1.10,1.20)"
            );
            preservationSnapshots.store_package_price_history = await captureExistingRows(client, "store_package_price_history", ["change_source", "old_package_title"]);
          }
          if (fixtureId === "WEB-040") {
            await client.query(
              "INSERT INTO game_topup_settings(game_id,player_id_required,server_id_required,account_verification_enabled) " +
              "VALUES (1,FALSE,TRUE,TRUE),(2,TRUE,FALSE,FALSE)"
            );
            preservationSnapshots.game_topup_settings =
              await captureExistingRows(client, "game_topup_settings", ["server_input_type", "server_options", "server_label"]);
          }
          if (fixtureId === "WAL-003") {
            await client.query("INSERT INTO wallets(customer_id,balance) VALUES (1,777777)");
          }
          if (fixtureId === "WAL-004") {
            await client.query(
              "INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status) " +
              "VALUES (1,25000,'KBZPay','legacy-proof/ref-1','Approved')"
            );
            preservationSnapshots.wallet_deposits = await captureExistingRows(client, "wallet_deposits");
          }
          if (fixtureId === "WAL-007") {
            await client.query(
              "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) " +
              "VALUES (1,'REFUND',12345,'ORDER_REFUND:1','fixture backfill proof')"
            );
            preservationSnapshots.wallet_transactions = await captureExistingRows(client, "wallet_transactions");
          }
          if (fixtureId === "WAL-008") {
            await client.query(
              "INSERT INTO wallet_withdrawals(" +
              "customer_id,payout_amount,fee_amount,total_debit,payment_method,account_name,account_number,status" +
              ") VALUES " +
              "(1,10000,500,10500,'KBZPay','Legacy payout one','09-111111111','Pending')," +
              "(1,20000,750,20750,'WavePay','Legacy payout two','09-222222222','Completed')"
            );
            preservationSnapshots.wallet_withdrawals = await captureExistingRows(client, "wallet_withdrawals", ["request_key"]);
          }
        }
      };

      // Inject a failure after every individual SQL statement in every fixture
      // payload. The lexer respects quoted strings, comments and dollar-quoted
      // procedural bodies, so embedded semicolons are not split.
      for (let fixtureIndex = 0; fixtureIndex < ids.length; fixtureIndex += 1) {
        const statements = splitSqlStatements(PAYLOADS[ids[fixtureIndex]]);
        assert.ok(statements.length > 0, "fixture must contain executable SQL: " + ids[fixtureIndex]);
        for (let statementIndex = 0; statementIndex < statements.length; statementIndex += 1) {
          await client.query("BEGIN");
          await client.query('SET LOCAL search_path TO "' + schema + '"');
          await applyGroup(fixtureIndex, statementIndex);
          await assert.rejects(client.query("SELECT 1 / 0"), /division by zero/i);
          await client.query("ROLLBACK");

          const afterRollback = await client.query(probe);
          assert.equal(afterRollback.rows[0].absent, true,
            "candidate unit ending " + boundary.after + " must leave no partial effects " +
            "when failure is injected after " + ids[fixtureIndex] + " SQL statement " + (statementIndex + 1));
          injectedStatementFailures += 1;
        }
      }

      // Retry the exact complete candidate unit after every statement-level
      // failure point has rolled back, then verify the candidate boundary.
      await client.query("BEGIN");
      await client.query('SET LOCAL search_path TO "' + schema + '"');
      await applyGroup();
      await client.query("COMMIT");

      await assertCandidateUnitBoundary(client, schema, boundary, index, baselineSnapshot, preservationSnapshots);
    }
    const expectedStatementFailures = CANDIDATE_UNIT_FIXTURE_GROUPS.flat()
      .reduce((count, fixtureId) => count + splitSqlStatements(PAYLOADS[fixtureId]).length, 0);
    assert.ok(expectedStatementFailures >= 70);
    assert.equal(injectedStatementFailures, expectedStatementFailures,
      "every individual SQL statement in all 70 captured fixture payloads must receive an injected failure");
  } finally {
    await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    client.release();
    await pool.end();
  }
});


test("all 70 captured startup SQL payloads replay in the audited interleaving on disposable PostgreSQL", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  let client;
  let transactionOpen = false;
  const schema = "startup_replay_" + crypto.randomBytes(6).toString("hex");

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');

    await client.query(
      "CREATE TABLE customers (" +
      "id INTEGER PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL UNIQUE, " +
      "created_at TIMESTAMPTZ NOT NULL)"
    );
    await client.query(
      "CREATE TABLE orders (" +
      "id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, status TEXT NOT NULL, " +
      "total_amount NUMERIC(18,2) NOT NULL, created_at TIMESTAMPTZ NOT NULL)"
    );
    await client.query(
      "CREATE TABLE games (" +
      "id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, is_active BOOLEAN NOT NULL)"
    );
    await client.query(
      "CREATE TABLE packages (" +
      "id INTEGER PRIMARY KEY, title TEXT NOT NULL, game_id INTEGER NOT NULL, " +
      "price NUMERIC(18,2) NOT NULL, is_active BOOLEAN NOT NULL)"
    );
    await client.query(
      "INSERT INTO customers(id,username,email,created_at) VALUES " +
      "(1,'legacy-customer-one','one@example.invalid','2024-01-01T00:00:00Z')," +
      "(2,'legacy-customer-two','two@example.invalid','2024-02-01T00:00:00Z')"
    );
    await client.query(
      "INSERT INTO orders(id,customer_id,status,total_amount,created_at) VALUES " +
      "(1,1,'Completed',12500,'2024-03-01T00:00:00Z')," +
      "(2,2,'Pending',25000,'2024-04-01T00:00:00Z')"
    );
    await client.query(
      "INSERT INTO games(id,name,slug,is_active) VALUES " +
      "(1,'Legacy Game One','legacy-game-one',true)," +
      "(2,'Legacy Game Two','legacy-game-two',false)"
    );
    await client.query(
      "INSERT INTO packages(id,title,game_id,price,is_active) VALUES " +
      "(1,'Legacy Package One',1,6000,true)," +
      "(2,'Legacy Package Two',2,12345.67,false)"
    );

    const baselineSnapshot = await captureBaselineData(client);
    const preservationSnapshots = Object.create(null);

    assert.equal(candidate.executionOrder.length, 70);
    assert.equal(new Set(candidate.executionOrder).size, 70);
    let applied = 0;
    for (const fixtureId of candidate.executionOrder) {
      const sql = PAYLOADS[fixtureId];
      assert.equal(typeof sql, "string", "missing immutable payload " + fixtureId);
      await client.query(sql);
      applied += 1;

      if (fixtureId === "WEB-010") {
        await client.query(
          "INSERT INTO supplier_providers(code,name,base_url,enabled) " +
          "VALUES ('PACKETUP','Legacy PacketUP','https://legacy.example.invalid',false)"
        );
        await client.query(
          "INSERT INTO supplier_game_mappings(provider_id,game_id,supplier_game_code,active) " +
          "VALUES (1,1,'LEGACY-GAME-CODE',false)"
        );
        await client.query(
          "INSERT INTO supplier_package_mappings(provider_id,package_id,supplier_package_code,active) " +
          "VALUES (1,1,'LEGACY-PACKAGE-CODE',false)"
        );
        preservationSnapshots.supplier_game_mappings = await captureExistingRows(client, "supplier_game_mappings", ["supplier_catalog_game_id"]);
        preservationSnapshots.supplier_package_mappings = await captureExistingRows(client, "supplier_package_mappings", ["supplier_catalog_package_id"]);
      }
      if (fixtureId === "WEB-017") {
        await client.query(
          "INSERT INTO store_package_price_history(" +
          "package_id,package_title,game_name,old_price_usd,new_price_usd,old_price_mmk,new_price_mmk," +
          "old_supplier_cost_usd,new_supplier_cost_usd) " +
          "VALUES (1,'Legacy package title','Legacy game',1.25,1.50,7500,9000,1.10,1.20)"
        );
        preservationSnapshots.store_package_price_history = await captureExistingRows(client, "store_package_price_history", ["change_source", "old_package_title"]);
      }
      if (fixtureId === "WEB-040") {
        await client.query(
          "INSERT INTO game_topup_settings(game_id,player_id_required,server_id_required,account_verification_enabled) " +
          "VALUES (1,FALSE,TRUE,TRUE),(2,TRUE,FALSE,FALSE)"
        );
        preservationSnapshots.game_topup_settings =
          await captureExistingRows(client, "game_topup_settings", ["server_input_type", "server_options", "server_label"]);
      }
      if (fixtureId === "WAL-003") {
        await client.query("INSERT INTO wallets(customer_id,balance) VALUES (1,777777)");
      }
      if (fixtureId === "WAL-004") {
        await client.query(
          "INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status) " +
          "VALUES (1,25000,'KBZPay','legacy-proof/ref-1','Approved')"
        );
        preservationSnapshots.wallet_deposits = await captureExistingRows(client, "wallet_deposits");
      }
      if (fixtureId === "WAL-007") {
        await client.query(
          "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) " +
          "VALUES (1,'REFUND',12345,'ORDER_REFUND:1','fixture backfill proof')"
        );
        preservationSnapshots.wallet_transactions = await captureExistingRows(client, "wallet_transactions");
      }
      if (fixtureId === "WAL-008") {
        await client.query(
          "INSERT INTO wallet_withdrawals(" +
          "customer_id,payout_amount,fee_amount,total_debit,payment_method,account_name,account_number,status" +
          ") VALUES " +
          "(1,10000,500,10500,'KBZPay','Legacy payout one','09-111111111','Pending')," +
          "(1,20000,750,20750,'WavePay','Legacy payout two','09-222222222','Completed')"
        );
        preservationSnapshots.wallet_withdrawals = await captureExistingRows(client, "wallet_withdrawals", ["request_key"]);
      }
      const boundaryIndex = CANDIDATE_UNIT_BOUNDARIES.findIndex(item => item.after === fixtureId);
      if (boundaryIndex >= 0) {
        await assertCandidateUnitBoundary(client, schema, CANDIDATE_UNIT_BOUNDARIES[boundaryIndex], boundaryIndex, baselineSnapshot, preservationSnapshots);
      }
    }
    assert.equal(applied, 70);
    assert.equal(CANDIDATE_UNIT_BOUNDARIES.length, 21,
      "every provisional candidate unit must have a disposable-PostgreSQL boundary assertion");

    const packageResult = await client.query(
      "SELECT price_usd::numeric(18,6)::text AS price_usd FROM packages WHERE id=1"
    );
    assert.equal(packageResult.rows[0].price_usd, "1.000000");

    const providers = await client.query(
      "SELECT code,enabled FROM supplier_providers ORDER BY code"
    );
    assert.deepEqual(providers.rows, [
      { code: "HEXZ", enabled: false },
      { code: "IMOTOP", enabled: false },
      { code: "PACKETUP", enabled: false }
    ]);

    const walletSettings = await client.query(
      "SELECT payment_method FROM wallet_payment_settings ORDER BY payment_method"
    );
    assert.deepEqual(walletSettings.rows.map(row => row.payment_method), ["KBZPay", "WavePay"]);
    const preservedTransactions = await client.query(
      "SELECT customer_id,transaction_type,amount::text AS amount,reference_id,description " +
      "FROM wallet_transactions ORDER BY id"
    );
    assert.deepEqual(preservedTransactions.rows, [{
      customer_id: 1,
      transaction_type: "REFUND",
      amount: "12345",
      reference_id: "ORDER_REFUND:1",
      description: "fixture backfill proof"
    }], "the original wallet transaction must remain unchanged through all 70 startup fixtures");

    const topup = await client.query(
      "SELECT game_id,player_id_required,server_id_required,account_verification_enabled,server_input_type,server_options,server_label " +
      "FROM game_topup_settings ORDER BY game_id"
    );
    assert.deepEqual(topup.rows, [
      {
        game_id: 1, player_id_required: false, server_id_required: true,
        account_verification_enabled: true, server_input_type: "text",
        server_options: [], server_label: "Server ID"
      },
      {
        game_id: 2, player_id_required: true, server_id_required: false,
        account_verification_enabled: false, server_input_type: "text",
        server_options: [], server_label: "Server ID"
      }
    ], "legacy per-game requirements must survive WEB-041 and WEB-042 for every existing game");

    const refundLedger = await client.query(
      "SELECT order_id,customer_id,amount,wallet_transaction_id FROM order_refund_ledger"
    );
    assert.equal(refundLedger.rows.length, 1);
    assert.equal(refundLedger.rows[0].order_id, 1);
    assert.equal(refundLedger.rows[0].customer_id, 1);
    assert.equal(refundLedger.rows[0].amount, "12345");
    assert.equal(refundLedger.rows[0].wallet_transaction_id, 1);
    await client.query(PAYLOADS["ORF-002"]);
    assert.equal(
      await client.query("SELECT COUNT(*)::int AS count FROM order_refund_ledger")
        .then(result => result.rows[0].count),
      1,
      "refund-ledger backfill must remain idempotent"
    );

    const wallet = await client.query("SELECT balance::text AS balance FROM wallets WHERE customer_id=1");
    assert.equal(wallet.rows[0].balance, "777777", "refund-ledger backfill must not credit wallets");

    const tableNames = await client.query(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=$1 ORDER BY tablename",
      [schema]
    );
    const expectedRelations = [
      "customer_daily_visits", "store_settings", "supplier_providers",
      "supplier_game_mappings", "supplier_package_mappings", "supplier_catalog_games",
      "supplier_catalog_packages", "supplier_price_history", "store_package_price_history",
      "pricing_settings_history", "supplier_orders", "customer_order_idempotency",
      "supplier_attempt_reconciliations", "game_topup_settings", "supplier_order_outbox",
      "supplier_webhook_events", "wallet_payment_settings", "wallets", "wallet_deposits",
      "wallet_transactions", "wallet_withdrawals", "proof_deletion_outbox",
      "proof_storage_orphan_outbox", "order_refund_ledger"
    ].sort();
    const actualRelations = tableNames.rows.map(row => row.tablename)
      .filter(name => name !== "customers" && name !== "orders" && name !== "games" && name !== "packages")
      .sort();
    assert.deepEqual(actualRelations, expectedRelations);

    assert.equal(
      await verifyStartupDataInvariants(client, schema),
      true,
      "data invariants must pass when the explicit schema is the active search_path schema"
    );
    await client.query("SET LOCAL search_path TO public");
    assert.equal(
      await verifyStartupDataInvariants(client, schema),
      false,
      "data invariants must fail when the requested schema exists but is not active"
    );
    await client.query('SET LOCAL search_path TO "' + schema + '"');

    await applySessionStoreSchema(client);

    // Materialize the exact post-replay catalog from disposable PostgreSQL.
    // This snapshot is a review artifact, not an automatically trusted runtime manifest.
    const relationNames = candidate.relations.map(relation => relation.name);
    const params = [schema, relationNames];
    const relationRows = await client.query(CATALOG_QUERIES.relations, params);
    const columnRows = await client.query(CATALOG_QUERIES.columns, params);
    const sequenceRows = await client.query(CATALOG_QUERIES.sequences, params);
    const constraintRows = await client.query(CATALOG_QUERIES.constraints, params);
    const indexRows = await client.query(CATALOG_QUERIES.indexes, params);
    const snapshot = {
      relations: relationRows.rows.map(relation => ({
        name: relation.name,
        kind: relation.kind,
        persistence: relation.persistence,
        sequences: sequenceRows.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          column: row.column_name,
          dataType: row.data_type,
          startValue: row.start_value,
          incrementBy: row.increment_by,
          minValue: row.min_value,
          maxValue: row.max_value,
          cacheSize: row.cache_size,
          cycle: row.cycle,
          ownershipKind: row.ownership_kind
        })),
        columns: columnRows.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          dataType: row.data_type,
          notNull: row.not_null,
          identityKind: row.identity_kind,
          generatedKind: row.generated_kind,
          defaultExpression: row.default_expression,
          collation: row.collation_name === null ? null : {
            name: row.collation_name,
            schema: row.collation_schema,
            provider: row.collation_provider,
            deterministic: row.collation_deterministic
          }
        })),
        constraints: constraintRows.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          type: row.type,
          definition: row.definition,
          validated: row.validated,
          deferrable: row.deferrable,
          initiallyDeferred: row.initially_deferred,
          noInherit: row.no_inherit
        })),
        indexes: indexRows.rows.filter(row => row.relation === relation.name).map(row => ({
          name: row.name,
          definition: row.definition,
          valid: row.valid,
          ready: row.ready,
          live: row.live,
          uniqueIndex: row.unique_index,
          primaryIndex: row.primary_index,
          exclusionIndex: row.exclusion_index,
          nullsNotDistinct: row.nulls_not_distinct
        }))
      }))
    };
    assert.equal(snapshot.relations.length, candidate.finalReplayCatalog.postReplayRelations);
    assert.equal(snapshot.relations.reduce((count, relation) => count + relation.columns.length, 0),
      candidate.finalReplayCatalog.postReplayColumns);
    assert.equal(snapshot.relations.reduce((count, relation) => count + relation.sequences.length, 0),
      candidate.finalReplayCatalog.postReplayOwnedSequences);
    assert.equal(snapshot.relations.reduce((count, relation) => count + relation.constraints.length, 0),
      candidate.finalReplayCatalog.postReplayConstraints);
    assert.equal(snapshot.relations.reduce((count, relation) => count + relation.indexes.length, 0),
      candidate.finalReplayCatalog.postReplayIndexes);
    assert.deepEqual(sortCatalogRelations(snapshot), sortCatalogRelations(replayedCatalog),
      "PostgreSQL 16 replayed schema must match the reviewed static catalog snapshot independent of catalog row order");
    assert.deepEqual(sortCatalogRelations(snapshot), sortCatalogRelations(EXPECTED_STARTUP_SCHEMA_CATALOG_CANDIDATE),
      "Runtime catalog candidate must match the PostgreSQL replay fixture independent of catalog row order");
    assert.equal(await verifySchemaCatalog({
      client: createReadOnlyClient(client),
      schema,
      expected: deepFreeze(replayedCatalog)
    }), true);
    const readonlyCatalogClient = createReadOnlyClient(client);
    assert.equal(await verifyStartupSchemaCatalogCandidate(
      readonlyCatalogClient,
      schema
    ), true);

    await client.query("UPDATE packages SET price_usd = NULL WHERE id = 1");
    assert.equal(await verifyStartupSchemaCatalogCandidate(readonlyCatalogClient, schema), false,
      "missing package USD price must fail data readiness");
    await client.query("UPDATE packages SET price_usd = 1.000000 WHERE id = 1");
    await client.query("DELETE FROM wallet_payment_settings WHERE payment_method = 'KBZPay'");
    assert.equal(await verifyStartupSchemaCatalogCandidate(readonlyCatalogClient, schema), false,
      "missing payment method seed must fail data readiness");
    await client.query(
      "INSERT INTO wallet_payment_settings(payment_method) VALUES ('KBZPay')"
    );

    await client.query("DELETE FROM game_topup_settings WHERE game_id = 1");
    assert.equal(await verifyStartupSchemaCatalogCandidate(readonlyCatalogClient, schema), false,      "missing per-game top-up settings must fail data readiness");
    await client.query("INSERT INTO game_topup_settings(game_id) VALUES (1)");

    console.log("STARTUP_SCHEMA_CATALOG_SNAPSHOT_BEGIN");
    console.log(JSON.stringify(snapshot));
    console.log("STARTUP_SCHEMA_CATALOG_SNAPSHOT_END");

    const session = await client.query(
      "SELECT COUNT(*)::int AS count FROM pg_catalog.pg_tables WHERE schemaname=$1 AND tablename='session'",
      [schema]
    );
    assert.equal(session.rows[0].count, 1);
  } finally {
    if (transactionOpen && client) await client.query("ROLLBACK").catch(() => {});
    client?.release();
    await pool.end();
  }
});


test("seed fixtures preserve existing pricing, payment, supplier provider and top-up configuration", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const schema = "startup_seed_preserve_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query("BEGIN");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    await client.query("CREATE TABLE games (id INTEGER PRIMARY KEY)");
    await client.query("INSERT INTO games(id) VALUES (1)");

    // WEB-004 must not overwrite operator-controlled pricing settings.
    await client.query(PAYLOADS["WEB-003"]);
    await client.query(
      "INSERT INTO store_settings(key,value) VALUES " +
      "('usd_mmk_rate',6500),('profit_margin_percent',7.5)"
    );
    const pricingBefore = await client.query(
      "SELECT jsonb_agg(to_jsonb(row_data) ORDER BY key) AS rows FROM store_settings AS row_data"
    );
    await client.query(PAYLOADS["WEB-004"]);
    let pricing = await client.query(
      "SELECT key,value::text AS value FROM store_settings ORDER BY key"
    );
    assert.deepEqual(pricing.rows, [
      { key: "profit_margin_percent", value: "7.5000" },
      { key: "usd_mmk_rate", value: "6500.0000" }
    ], "WEB-004 must preserve existing operator pricing values");
    const pricingAfter = await client.query(
      "SELECT jsonb_agg(to_jsonb(row_data) ORDER BY key) AS rows FROM store_settings AS row_data"
    );
    assert.deepEqual(pricingAfter.rows[0].rows,
      pricingBefore.rows[0].rows,
      "WEB-004 must preserve every original column of each pre-existing pricing setting");

    // WAL-002 must preserve existing payment account details.
    await client.query(PAYLOADS["WAL-001"]);
    await client.query(
      "INSERT INTO wallet_payment_settings(payment_method,account_name,phone_number) " +
      "VALUES ('KBZPay','Operator Account','09-123456789')"
    );
    const paymentBefore = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM wallet_payment_settings AS row_data WHERE payment_method='KBZPay'"
    );
    await client.query(PAYLOADS["WAL-002"]);
    let paymentSettings = await client.query(
      "SELECT payment_method,account_name,phone_number " +
      "FROM wallet_payment_settings ORDER BY payment_method"
    );
    assert.deepEqual(paymentSettings.rows, [
      { payment_method: "KBZPay", account_name: "Operator Account", phone_number: "09-123456789" },
      { payment_method: "WavePay", account_name: "", phone_number: "" }
    ], "WAL-002 must preserve existing payment account configuration");
    const paymentAfter = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM wallet_payment_settings AS row_data WHERE payment_method='KBZPay'"
    );
    assert.deepEqual(paymentAfter.rows[0].row, paymentBefore.rows[0].row,
      "WAL-002 must preserve every original column of the existing KBZPay account row");

    // Create the exact supplier table from the captured historical fixture.
    await client.query(PAYLOADS["WEB-008"]);
    await client.query(
      "INSERT INTO supplier_providers(code,name,base_url,enabled) " +
      "VALUES ('PACKETUP','Operator PacketUP','https://operator.example',TRUE)"
    );
    const providerBefore = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM supplier_providers AS row_data WHERE code='PACKETUP'"
    );
    await client.query(PAYLOADS["WEB-039"]);
    let providers = await client.query(
      "SELECT code,name,base_url,enabled FROM supplier_providers ORDER BY code"
    );
    assert.deepEqual(providers.rows, [
      { code: "HEXZ", name: "Hexz Distribution", base_url: null, enabled: false },
      { code: "IMOTOP", name: "iMo Top", base_url: null, enabled: false },
      { code: "PACKETUP", name: "Operator PacketUP", base_url: "https://operator.example", enabled: true }
    ], "WEB-039 must not overwrite existing supplier credentials or enabled state");
    const providerAfter = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM supplier_providers AS row_data WHERE code='PACKETUP'"
    );
    assert.deepEqual(providerAfter.rows[0].row, providerBefore.rows[0].row,
      "WEB-039 must preserve every original column of the operator's provider row");

    // Build the exact top-up table and additive columns before preserving a
    // pre-existing operator configuration across the seed fixture.
    await client.query(PAYLOADS["WEB-040"]);
    await client.query(
      "INSERT INTO game_topup_settings(" +
      "game_id,player_id_required,server_id_required,account_verification_enabled" +
      ") VALUES (1,FALSE,TRUE,TRUE)"
    );
    const topupOriginal = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM game_topup_settings AS row_data WHERE game_id=1"
    );
    await client.query(PAYLOADS["WEB-041"]);
    const topupAfterAlter = await client.query(
      "SELECT to_jsonb(row_data) - ARRAY['server_input_type','server_options','server_label']::text[] AS row " +
      "FROM game_topup_settings AS row_data WHERE game_id=1"
    );
    assert.deepEqual(topupAfterAlter.rows[0].row, topupOriginal.rows[0].row,
      "WEB-041 must preserve every original column on a pre-existing top-up row");
    const topupDefaults = await client.query(
      "SELECT server_input_type,server_options,server_label FROM game_topup_settings WHERE game_id=1"
    );
    assert.deepEqual(topupDefaults.rows[0], {
      server_input_type: "text",
      server_options: [],
      server_label: "Server ID"
    }, "WEB-041 must populate the documented defaults on legacy rows");
    await client.query(
      "UPDATE game_topup_settings SET server_input_type='select'," +
      "server_options='[\"Asia\",\"EU\"]'::jsonb,server_label='Region' WHERE game_id=1"
    );
    const topupBefore = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM game_topup_settings AS row_data WHERE game_id=1"
    );
    await client.query(PAYLOADS["WEB-042"]);
    let settings = await client.query(
      "SELECT game_id,player_id_required,server_id_required,account_verification_enabled," +
      "server_input_type,server_options,server_label " +
      "FROM game_topup_settings ORDER BY game_id"
    );
    assert.deepEqual(settings.rows, [{
      game_id: 1,
      player_id_required: false,
      server_id_required: true,
      account_verification_enabled: true,
      server_input_type: "select",
      server_options: ["Asia", "EU"],
      server_label: "Region"
    }], "WEB-042 must preserve existing per-game top-up configuration");
    const topupAfter = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM game_topup_settings AS row_data WHERE game_id=1"
    );
    assert.deepEqual(topupAfter.rows[0].row, topupBefore.rows[0].row,
      "WEB-042 must preserve every original column of the operator's top-up row");

    // Replaying both seed fixtures must remain idempotent and non-destructive.
    await client.query(PAYLOADS["WEB-004"]);
    await client.query(PAYLOADS["WAL-002"]);
    await client.query(PAYLOADS["WEB-039"]);
    await client.query(PAYLOADS["WEB-042"]);
    pricing = await client.query(
      "SELECT key,value::text AS value FROM store_settings ORDER BY key"
    );
    assert.deepEqual(pricing.rows, [
      { key: "profit_margin_percent", value: "7.5000" },
      { key: "usd_mmk_rate", value: "6500.0000" }
    ]);
    paymentSettings = await client.query(
      "SELECT payment_method,account_name,phone_number " +
      "FROM wallet_payment_settings ORDER BY payment_method"
    );
    assert.deepEqual(paymentSettings.rows, [
      { payment_method: "KBZPay", account_name: "Operator Account", phone_number: "09-123456789" },
      { payment_method: "WavePay", account_name: "", phone_number: "" }
    ]);
    providers = await client.query(
      "SELECT code,name,base_url,enabled FROM supplier_providers ORDER BY code"
    );
    assert.equal(providers.rows.find(row => row.code === "PACKETUP").base_url,
      "https://operator.example");
    assert.equal(providers.rows.find(row => row.code === "PACKETUP").enabled, true);
    settings = await client.query(
      "SELECT player_id_required,server_id_required,account_verification_enabled," +
      "server_input_type,server_options,server_label FROM game_topup_settings WHERE game_id=1"
    );
    assert.deepEqual(settings.rows[0], {
      player_id_required: false,
      server_id_required: true,
      account_verification_enabled: true,
      server_input_type: "select",
      server_options: ["Asia", "EU"],
      server_label: "Region"
    });

    const pricingReplay = await client.query(
      "SELECT jsonb_agg(to_jsonb(row_data) ORDER BY key) AS rows FROM store_settings AS row_data"
    );
    assert.deepEqual(pricingReplay.rows[0].rows, pricingBefore.rows[0].rows,
      "replaying seed fixtures must preserve all original pricing-setting columns");
    const paymentReplay = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM wallet_payment_settings AS row_data WHERE payment_method='KBZPay'"
    );
    assert.deepEqual(paymentReplay.rows[0].row, paymentBefore.rows[0].row,
      "replaying WAL-002 must preserve all original payment-account columns");
    const providerReplay = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM supplier_providers AS row_data WHERE code='PACKETUP'"
    );
    assert.deepEqual(providerReplay.rows[0].row, providerBefore.rows[0].row,
      "replaying WEB-039 must preserve all original provider columns");
    const topupReplay = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM game_topup_settings AS row_data WHERE game_id=1"
    );
    assert.deepEqual(topupReplay.rows[0].row, topupBefore.rows[0].row,
      "replaying WEB-042 must preserve all original top-up configuration columns");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
  }
});


test("package USD price migration preserves operator values and only backfills NULL rows", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const schema = "startup_package_price_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query("BEGIN");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    await client.query(
      "CREATE TABLE packages (" +
      "id INTEGER PRIMARY KEY, price NUMERIC(18,2) NOT NULL, price_usd NUMERIC(10,2))"
    );
    await client.query(
      "INSERT INTO packages(id,price,price_usd) VALUES " +
      "(1,12000,9.99),(2,18000,NULL),(3,0,NULL)"
    );

    await client.query(PAYLOADS["WEB-005"]);
    await client.query(PAYLOADS["WEB-006"]);
    await client.query(PAYLOADS["WEB-007"]);

    const columns = await client.query(
      "SELECT data_type,is_nullable,numeric_precision,numeric_scale " +
      "FROM information_schema.columns " +
      "WHERE table_schema=$1 AND table_name='packages' AND column_name='price_usd'",
      [schema]
    );
    assert.deepEqual(columns.rows, [{
      data_type: "numeric",
      is_nullable: "YES",
      numeric_precision: 18,
      numeric_scale: 6
    }], "legacy price_usd remains nullable and converts to NUMERIC(18,6)");

    const prices = await client.query(
      "SELECT id,price_usd::text AS price_usd FROM packages ORDER BY id"
    );
    assert.deepEqual(prices.rows, [
      { id: 1, price_usd: "9.990000" },
      { id: 2, price_usd: "3.000000" },
      { id: 3, price_usd: "0.000000" }
    ], "only NULL USD prices are backfilled; existing operator values remain unchanged");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
  }
});

test("package USD price type-conversion failure rolls back and can be retried safely", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const schema = "startup_package_rollback_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query("CREATE SCHEMA \"" + schema + "\"");
    await client.query('SET search_path TO "' + schema + '"');
    await client.query(
      "CREATE TABLE packages (" +
      "id INTEGER PRIMARY KEY, price NUMERIC(18,2) NOT NULL, price_usd NUMERIC(30,8))"
    );
    await client.query(
      "INSERT INTO packages(id,price,price_usd) VALUES (1,12000,123.45678901)," +
      "(2,18000,99999999999999999999)"
    );

    await client.query("BEGIN");
    await client.query(PAYLOADS["WEB-005"]);
    await assert.rejects(
      client.query(PAYLOADS["WEB-006"]),
      /numeric field overflow|value overflows numeric format/i
    );
    await client.query("ROLLBACK");

    let state = await client.query(
      "SELECT data_type,numeric_precision,numeric_scale " +
      "FROM information_schema.columns " +
      "WHERE table_schema=$1 AND table_name='packages' AND column_name='price_usd'",
      [schema]
    );
    assert.deepEqual(state.rows, [{
      data_type: "numeric",
      numeric_precision: 30,
      numeric_scale: 8
    }], "failed conversion must roll back the column type change");
    let rows = await client.query(
      "SELECT id,price_usd::text AS price_usd FROM packages ORDER BY id"    );
    assert.deepEqual(rows.rows, [
      { id: 1, price_usd: "123.45678901" },
      { id: 2, price_usd: "99999999999999999999.00000000" }
    ], "failed conversion must preserve all original values");

    await client.query(
      "UPDATE packages SET price_usd=12.5 WHERE id=2"    );
    await client.query("BEGIN");
    await client.query(PAYLOADS["WEB-005"]);
    await client.query(PAYLOADS["WEB-006"]);
    await client.query(PAYLOADS["WEB-007"]);
    await client.query("COMMIT");

    rows = await client.query(
      "SELECT id,price_usd::text AS price_usd FROM packages ORDER BY id"
    );
    assert.deepEqual(rows.rows, [
      { id: 1, price_usd: "123.456789" },
      { id: 2, price_usd: "12.500000" }
    ], "corrected data permits a clean retry with existing values preserved");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    client.release();
    await pool.end();
  }
});


test("legacy refund-ledger backfill is idempotent and never credits or rewrites wallet transactions", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const schema = "startup_refund_backfill_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query("BEGIN");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    await client.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE orders (id INTEGER PRIMARY KEY)");
    await client.query(
      "CREATE TABLE wallet_transactions (" +
      "id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, " +
      "transaction_type TEXT NOT NULL, amount BIGINT NOT NULL, reference_id TEXT)"
    );
    await client.query("CREATE TABLE wallets (customer_id INTEGER PRIMARY KEY, balance BIGINT NOT NULL)");
    await client.query("INSERT INTO customers(id) VALUES (1),(2)");
    await client.query("INSERT INTO orders(id) VALUES (100),(200)");
    await client.query("INSERT INTO wallets(customer_id,balance) VALUES (1,5000),(2,7000)");
    await client.query(
      "INSERT INTO wallet_transactions(id,customer_id,transaction_type,amount,reference_id) VALUES " +
      "(10,1,'REFUND',300,'ORDER_REFUND:100')," +
      "(11,1,'REFUND',300,'ORDER_REFUND:100')," +
      "(12,2,'REFUND',450,'ORDER_REFUND:200')," +
      "(13,2,'REFUND',600,'ORDER_REFUND:200')," +
      "(14,2,'REFUND',999,'ORDER_REFUND:999')," +
      "(15,2,'PURCHASE',200,'ORDER_REFUND:200')," +
      "(16,2,'REFUND',100,'ORDER_REFUND:not-a-number')"
    );

    await client.query(PAYLOADS["ORF-001"]);
    await client.query(
      "INSERT INTO order_refund_ledger(order_id,customer_id,amount,wallet_transaction_id) " +
      "VALUES (100,1,250,10)"
    );
    const walletBefore = await client.query(
      "SELECT customer_id,balance FROM wallets ORDER BY customer_id"
    );
    const transactionsBefore = await client.query(
      "SELECT id,customer_id,transaction_type,amount,reference_id " +
      "FROM wallet_transactions ORDER BY id"
    );

    await client.query(PAYLOADS["ORF-002"]);
    await client.query(PAYLOADS["ORF-002"]);

    const ledger = await client.query(
      "SELECT order_id,customer_id,amount,wallet_transaction_id " +
      "FROM order_refund_ledger ORDER BY order_id"
    );
    assert.deepEqual(ledger.rows, [
      { order_id: 100, customer_id: 1, amount: "250", wallet_transaction_id: 10 },
      { order_id: 200, customer_id: 2, amount: "450", wallet_transaction_id: 12 }
    ], "pre-existing ledger rows remain untouched and only earliest valid refund is imported");

    const walletAfter = await client.query(
      "SELECT customer_id,balance FROM wallets ORDER BY customer_id"
    );
    const transactionsAfter = await client.query(
      "SELECT id,customer_id,transaction_type,amount,reference_id " +
      "FROM wallet_transactions ORDER BY id"
    );
    assert.deepEqual(walletAfter.rows, walletBefore.rows,
      "backfill must not credit or otherwise change wallet balances");
    assert.deepEqual(transactionsAfter.rows, transactionsBefore.rows,
      "backfill must not insert, update or delete wallet transactions");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
  }
});


test("supplier order attempt migration preserves legacy rows and permits ordered retries", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const schema = "startup_supplier_attempts_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query("BEGIN");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    await client.query("CREATE TABLE orders (id INTEGER PRIMARY KEY)");
    await client.query(
      "CREATE TABLE supplier_providers (id INTEGER PRIMARY KEY)"
    );
    await client.query("INSERT INTO orders(id) VALUES (50)");
    await client.query("INSERT INTO supplier_providers(id) VALUES (7)");
    await client.query(PAYLOADS["WEB-029"]);
    await client.query(
      "INSERT INTO supplier_orders(" +
      "id,order_id,provider_id,idempotency_key,supplier_order_id,status,attempts,last_error" +
      ") VALUES (90,50,7,'legacy-key-90','remote-90','Failed',2,'timeout')"
    );
    const originalLegacyRows = await client.query(
      "SELECT to_jsonb(row_data) AS row FROM supplier_orders AS row_data ORDER BY id"
    );

    await client.query(PAYLOADS["WEB-030"]);
    await client.query(PAYLOADS["WEB-031"]);
    await client.query(PAYLOADS["WEB-032"]);
    await client.query(PAYLOADS["WEB-033"]);
    await client.query(PAYLOADS["WEB-034"]);

    let legacy = await client.query(
      "SELECT id,order_id,provider_id,idempotency_key,supplier_order_id,status," +
      "attempts,last_error,attempt_number FROM supplier_orders ORDER BY id"
    );
    assert.deepEqual(legacy.rows, [{
      id: 90,
      order_id: 50,
      provider_id: 7,
      idempotency_key: "legacy-key-90",
      supplier_order_id: "remote-90",
      status: "Failed",
      attempts: 2,
      last_error: "timeout",
      attempt_number: 1
    }], "legacy supplier order must be retained as attempt one without rewriting state");
    const preservedLegacyRows = await client.query(
      "SELECT to_jsonb(row_data) - 'attempt_number' AS row " +
      "FROM supplier_orders AS row_data ORDER BY id"
    );
    assert.deepEqual(
      preservedLegacyRows.rows.map(item => item.row),
      originalLegacyRows.rows.map(item => item.row),
      "all original supplier-order columns and rows must remain byte-for-byte equivalent as JSON values"
    );

    await client.query(
      "INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,status,attempt_number) " +
      "VALUES (50,7,'retry-key-91','Pending',2)"
    );
    await assert.rejects(
      client.query(
        "INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,status,attempt_number) " +
        "VALUES (50,7,'duplicate-attempt-two','Pending',2)"
      ),
      /duplicate key value violates unique constraint/
    );
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
  }
});

test("proof deletion outbox column migration preserves all pre-existing legacy rows", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  const schema = "startup_proof_outbox_legacy_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query("BEGIN");
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    // Model a pre-existing version of the table without next_attempt_at.
    // PRT-001's CREATE TABLE IF NOT EXISTS must leave this relation intact.
    await client.query(
      "CREATE TABLE proof_deletion_outbox (" +
      "id BIGSERIAL PRIMARY KEY, " +
      "source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits')), " +
      "source_record_id BIGINT NOT NULL, storage_ref TEXT NOT NULL, " +
      "attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0), " +
      "last_error_code TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), " +
      "UNIQUE(source_table,source_record_id,storage_ref))"
    );
    await client.query(
      "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref,attempts,last_error_code) " +
      "VALUES ('orders',101,'legacy/order/101',2,'temporary-error')," +
      "('wallet_deposits',202,'legacy/deposit/202',0,NULL)"
    );
    const before = await client.query(
      "SELECT jsonb_agg(to_jsonb(row_data) ORDER BY id) AS rows FROM proof_deletion_outbox AS row_data"
    );

    await client.query(PAYLOADS["PRT-001"]);
    await client.query(PAYLOADS["PRT-002"]);
    await client.query(PAYLOADS["PRT-002"]);

    const after = await client.query(
      "SELECT jsonb_agg(to_jsonb(row_data) - 'next_attempt_at' ORDER BY id) AS rows " +
      "FROM proof_deletion_outbox AS row_data"
    );
    assert.deepEqual(after.rows[0].rows, before.rows[0].rows,
      "PRT-001/PRT-002 must preserve every original row and column in the legacy outbox");
    const due = await client.query(
      "SELECT COUNT(*)::int AS total, COUNT(next_attempt_at)::int AS scheduled " +
      "FROM proof_deletion_outbox"
    );
    assert.deepEqual(due.rows[0], { total: 2, scheduled: 2 },
      "the newly added retry timestamp must be populated for every preserved row");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
  }
});

test("all 21 candidate boundaries have complete frozen projected catalog snapshots", () => {
  assert.equal(CANDIDATE_UNIT_BOUNDARIES.length, 21);
  let previousRelations = new Set();

  for (let unitIndex = 0; unitIndex < CANDIDATE_UNIT_BOUNDARIES.length; unitIndex += 1) {
    const boundary = CANDIDATE_UNIT_BOUNDARIES[unitIndex];
    const snapshot = expectedCatalogAtBoundary(unitIndex);
    const expectedNames = CANDIDATE_UNIT_BOUNDARIES
      .slice(0, unitIndex + 1)
      .flatMap(item => item.tables || [])
      .sort();
    const actualNames = snapshot.relations.map(relation => relation.name).sort();

    assert.ok(Object.isFrozen(snapshot), boundary.after + " snapshot must be frozen");
    assert.ok(Object.isFrozen(snapshot.relations), boundary.after + " relation list must be frozen");
    assert.deepEqual(actualNames, expectedNames,
      boundary.after + " snapshot must contain exactly the cumulative migration-owned relations");
    assert.equal(new Set(actualNames).size, actualNames.length,
      boundary.after + " snapshot must not duplicate relations");
    for (const previousName of previousRelations) {
      assert.ok(actualNames.includes(previousName),
        boundary.after + " snapshot must retain previously introduced relation " + previousName);
    }

    for (const relation of snapshot.relations) {
      for (const field of ["columns", "sequences", "constraints", "indexes"]) {
        assert.ok(Array.isArray(relation[field]), relation.name + "." + field + " must be represented");
        assert.ok(Object.isFrozen(relation[field]), relation.name + "." + field + " must be frozen");
      }
      for (const [field, rows] of [
        ["columns", relation.columns],
        ["sequences", relation.sequences],
        ["constraints", relation.constraints],
        ["indexes", relation.indexes]
      ]) {
        const names = rows.map(row => row.name);
        assert.equal(new Set(names).size, names.length,
          boundary.after + " " + relation.name + " " + field + " names must be unique");
        for (const row of rows) assert.ok(Object.isFrozen(row),
          boundary.after + " " + relation.name + " " + field + " descriptors must be frozen");
      }
    }
    previousRelations = new Set(actualNames);
  }

  const terminal = expectedCatalogAtBoundary(CANDIDATE_UNIT_BOUNDARIES.length - 1);
  assert.deepEqual(terminal, replayedCatalog,
    "the final projected boundary must equal the checked-in PostgreSQL 16 replay catalog exactly");
});




test("captured startup payload DML inventory remains explicit and bounded", () => {
  const dmlPayloads = [];
  const forbiddenMutationPayloads = [];

  for (const [fixtureId, payload] of Object.entries(PAYLOADS)) {
    assert.equal(typeof payload, "string", fixtureId + " payload must remain a string");
    const statements = splitSqlStatements(payload);
    const sqlCode = statements.join("\n")
      .replace(/--[^\n]*/g, " ")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/'(?:''|\\.|[^'])*'/g, "''")
      .replace(/"(?:\"\"|[^"])*"/g, '""');
    const verbs = [...sqlCode.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE)\b/gi)]
      .map(match => match[1].toUpperCase().replace(/\s+/g, " "));

    if (verbs.some(verb => verb === "INSERT INTO" || verb === "UPDATE")) {
      dmlPayloads.push(fixtureId);
    }
    if (verbs.some(verb => verb === "DELETE FROM" || verb === "MERGE INTO" || verb === "TRUNCATE")) {
      forbiddenMutationPayloads.push({ fixtureId, verbs });
    }
  }

  assert.deepEqual(dmlPayloads.sort(), [
    "ORF-002",
    "WAL-002",
    "WEB-004",
    "WEB-007",
    "WEB-039",
    "WEB-042"
  ], "every row-changing startup payload must remain explicitly reviewed");
  assert.deepEqual(forbiddenMutationPayloads, [],
    "captured startup payloads must not introduce DELETE, MERGE, or TRUNCATE unnoticed");
  assert.equal(Object.keys(PAYLOADS).length, 70,
    "the audited startup payload inventory must remain exactly 70 fixtures");
});