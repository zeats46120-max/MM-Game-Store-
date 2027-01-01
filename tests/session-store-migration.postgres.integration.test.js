"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { applySessionStoreSchema } = require("../src/db/migrations/session-store-callback");
const { verifySessionStoreCatalog } = require("../src/db/migrations/session-store-catalog");
const { createReadOnlyClient } = require("../src/db/migrations/readiness");

const connectionString = process.env.TEST_DATABASE_URL;

test("session store migration callback creates the exact schema on disposable PostgreSQL", {
  skip: !connectionString && "TEST_DATABASE_URL is required"
}, async () => {
  const pool = new Pool({ connectionString, max: 1 });
  let client;
  const schema = "session_store_test_" + crypto.randomBytes(6).toString("hex");
  let transactionOpen = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET LOCAL search_path TO "' + schema + '"');
    await applySessionStoreSchema(client);
    await applySessionStoreSchema(client); // Repeated apply must remain a no-op.
    const readonlyClient = createReadOnlyClient(client);
    const catalogSnapshots = {};
    const { CATALOG_QUERIES } = require("../src/db/migrations/catalog-probes");
    for (const [name, sql] of Object.entries(CATALOG_QUERIES)) {
      catalogSnapshots[name] = (await readonlyClient.query(sql, [schema, ["session"]])).rows;
    }
    assert.equal(
      await verifySessionStoreCatalog(readonlyClient, schema),
      true,
      "Session catalog mismatch: " + JSON.stringify(catalogSnapshots)
    );

    const columns = await client.query(
      "SELECT column_name,data_type,is_nullable,datetime_precision " +
      "FROM information_schema.columns " +
      "WHERE table_schema=$1 AND table_name='session' ORDER BY ordinal_position",
      [schema]
    );
    assert.deepEqual(columns.rows, [
      { column_name: "sid", data_type: "character varying", is_nullable: "NO", datetime_precision: null },
      { column_name: "sess", data_type: "json", is_nullable: "NO", datetime_precision: null },
      { column_name: "expire", data_type: "timestamp without time zone", is_nullable: "NO", datetime_precision: 6 }
    ]);

    const constraints = await client.query(
      "SELECT conname,contype FROM pg_constraint " +
      "WHERE conrelid=to_regclass($1)",
      [schema + '.session']
    );
    assert.deepEqual(constraints.rows, [{ conname: "session_pkey", contype: "p" }]);

    const indexes = await client.query(
      "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename='session' ORDER BY indexname",
      [schema]
    );
    assert.deepEqual(indexes.rows.map(row => row.indexname).sort(), ["IDX_session_expire", "session_pkey"].sort());
    assert.match(indexes.rows.find(row => row.indexname === "IDX_session_expire").indexdef,
      /USING btree \(expire\)/i);
    assert.equal(await client.query("SELECT COUNT(*)::int AS count FROM session").then(r => r.rows[0].count), 0);
  } finally {
    if (transactionOpen && client) await client.query("ROLLBACK").catch(() => {});
    client?.release();
    await pool.end();
  }
});
