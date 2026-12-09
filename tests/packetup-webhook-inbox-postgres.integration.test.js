"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { createWebhookSignature } = require("../suppliers/packetup-webhook");
const {
  runPacketUpWebhookInboxMigration,
  acceptPacketUpWebhookEvent
} = require("../suppliers/packetup-webhook-inbox");

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL webhook inbox deduplicates identical events and rejects changed payloads", {
  skip: !databaseUrl
}, async () => {
  const schema = "mmgs_packetup_webhooks_" + crypto.randomBytes(6).toString("hex");
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  let pool;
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
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 3
    });
    await runPacketUpWebhookInboxMigration(pool);
    const first = await acceptPacketUpWebhookEvent(pool, options);
    const second = await acceptPacketUpWebhookEvent(pool, options);
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);

    const changedEvent = {
      ...event,
      data: { ...event.data, status: "completed" }
    };
    const changedBody = Buffer.from(JSON.stringify(changedEvent));
    const changedOptions = {
      ...options,
      rawBody: changedBody,
      signature: createWebhookSignature({ secret, timestamp, rawBody: changedBody })
    };
    await assert.rejects(
      acceptPacketUpWebhookEvent(pool, changedOptions),
      error => error.code === "PACKETUP_WEBHOOK_EVENT_CONFLICT"
    );

    const stored = await pool.query(
      "SELECT COUNT(*)::int AS count, MIN(status) AS status FROM supplier_webhook_events WHERE event_id=$1",
      [event.id]
    );
    assert.equal(stored.rows[0].count, 1);
    assert.equal(stored.rows[0].status, "Pending");
  } finally {
    if (pool) await pool.end();
    try { await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await adminPool.end(); }
  }
});
