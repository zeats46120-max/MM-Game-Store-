"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createWebhookSignature } = require("../suppliers/packetup-webhook");
const {
  runPacketUpWebhookInboxMigration,
  acceptPacketUpWebhookEvent
} = require("../suppliers/packetup-webhook-inbox");

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL webhook inbox persists one row for duplicate event deliveries", {
  skip: !databaseUrl
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const secret = "whsec_postgres_test";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const event = {
    id: "evt_pg_dedupe_1",
    type: "order.failed",
    created_at: new Date().toISOString(),
    data: {
      order_id: "supplier-order-pg-1",
      reference: "mmgs-order-101",
      status: "failed"
    }
  };
  const rawBody = Buffer.from(JSON.stringify(event));
  const signature = createWebhookSignature({ secret, timestamp, rawBody });
  const options = {
    secret,
    eventId: event.id,
    eventType: event.type,
    timestamp,
    signature,
    rawBody
  };

  try {
    await pool.query("DROP TABLE IF EXISTS supplier_webhook_events CASCADE");
    await runPacketUpWebhookInboxMigration(pool);
    const first = await acceptPacketUpWebhookEvent(pool, options);
    const second = await acceptPacketUpWebhookEvent(pool, options);
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    const stored = await pool.query(
      "SELECT COUNT(*)::int AS count, MIN(status) AS status FROM supplier_webhook_events WHERE event_id=$1",
      [event.id]
    );
    assert.equal(stored.rows[0].count, 1);
    assert.equal(stored.rows[0].status, "Pending");
  } finally {
    await pool.query("DROP TABLE IF EXISTS supplier_webhook_events CASCADE").catch(() => {});
    await pool.end();
  }
});
