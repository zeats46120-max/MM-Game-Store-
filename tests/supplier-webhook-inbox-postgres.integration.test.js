"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const {
  runSupplierWebhookInboxMigration,
  enqueueSupplierWebhookEvent
} = require("../supplier-webhook-inbox");

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL webhook inbox durably deduplicates signed supplier event identities", {
  skip: !databaseUrl
}, async () => {
  const schema = "mmgs_webhook_" + crypto.randomBytes(6).toString("hex");
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  let pool;
  try {
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 4
    });
    await pool.query("CREATE TABLE supplier_providers (id SERIAL PRIMARY KEY)");
    await pool.query("INSERT INTO supplier_providers DEFAULT VALUES");
    await runSupplierWebhookInboxMigration(pool);

    const rawBody = Buffer.from(JSON.stringify({
      id: "evt-integration-1",
      type: "order.completed",
      data: { order_id: "supplier-order-1", status: "completed" }
    }));
    const payload = JSON.parse(rawBody.toString("utf8"));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const first = await enqueueSupplierWebhookEvent(client, {
        providerId: 1,
        eventId: payload.id,
        eventType: payload.type,
        payload,
        rawBody
      });
      assert.equal(first.duplicate, false);

      const duplicate = await enqueueSupplierWebhookEvent(client, {
        providerId: 1,
        eventId: payload.id,
        eventType: payload.type,
        payload,
        rawBody
      });
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.id, first.id);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const changedBody = Buffer.from(JSON.stringify({
      id: "evt-integration-1",
      type: "order.completed",
      data: { order_id: "different-order", status: "completed" }
    }));
    await assert.rejects(
      enqueueSupplierWebhookEvent(pool, {
        providerId: 1,
        eventId: "evt-integration-1",
        eventType: "order.completed",
        payload: JSON.parse(changedBody.toString("utf8")),
        rawBody: changedBody
      }),
      /SUPPLIER_WEBHOOK_EVENT_ID_CONFLICT/
    );

    const count = await pool.query("SELECT COUNT(*)::int AS count FROM supplier_webhook_inbox");
    assert.equal(count.rows[0].count, 1);
  } finally {
    if (pool) await pool.end();
    try { await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await adminPool.end(); }
  }
});
