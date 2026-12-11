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

    await client.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE orders (id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE games (id INTEGER PRIMARY KEY)");
    await client.query("CREATE TABLE packages (id INTEGER PRIMARY KEY, price NUMERIC(18,2) NOT NULL)");
    await client.query("INSERT INTO customers(id) VALUES (1)");
    await client.query("INSERT INTO orders(id) VALUES (1)");
    await client.query("INSERT INTO games(id) VALUES (1)");
    await client.query("INSERT INTO packages(id,price) VALUES (1,6000)");

    assert.equal(candidate.executionOrder.length, 70);
    assert.equal(new Set(candidate.executionOrder).size, 70);
    let applied = 0;
    for (const fixtureId of candidate.executionOrder) {
      const sql = PAYLOADS[fixtureId];
      assert.equal(typeof sql, "string", "missing immutable payload " + fixtureId);
      await client.query(sql);
      applied += 1;

      if (fixtureId === "WAL-003") {
        await client.query("INSERT INTO wallets(customer_id,balance) VALUES (1,777777)");
      }
      if (fixtureId === "WAL-007") {
        await client.query(
          "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) " +
          "VALUES (1,'REFUND',12345,'ORDER_REFUND:1','fixture backfill proof')"
        );
      }
    }
    assert.equal(applied, 70);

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

    const topup = await client.query(
      "SELECT game_id,player_id_required,server_id_required,account_verification_enabled,server_input_type,server_options,server_label " +
      "FROM game_topup_settings WHERE game_id=1"
    );
    assert.equal(topup.rows.length, 1);
    assert.equal(topup.rows[0].player_id_required, true);
    assert.equal(topup.rows[0].server_input_type, "text");
    assert.deepEqual(topup.rows[0].server_options, []);
    assert.equal(topup.rows[0].server_label, "Server ID");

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
    assert.equal(await verifyStartupSchemaCatalogCandidate(readonlyCatalogClient, schema), false,
      "missing per-game top-up settings must fail data readiness");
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
