"use strict";

const crypto = require("node:crypto");

const MAX_EVENT_BYTES = 1024 * 1024;
const ALLOWED_EVENTS = Object.freeze([
  "order.completed",
  "order.partially_completed",
  "order.failed",
  "order.review",
  "balance.credited",
  "ping"
]);

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(name + " must be a positive safe integer");
  }
  return value;
}

function requiredText(value, name, maxLength = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new TypeError(name + " is invalid");
  }
  return value.trim();
}

function parseAndValidateEvent({ eventId, eventType, payload, rawBody }) {
  const id = requiredText(eventId, "eventId", 200);
  const type = requiredText(eventType, "eventType", 64);
  if (!ALLOWED_EVENTS.includes(type)) throw new TypeError("Unsupported supplier webhook event type");
  if (!Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) {
    throw new TypeError("rawBody must contain the original webhook bytes");
  }
  if (rawBody.byteLength < 1 || rawBody.byteLength > MAX_EVENT_BYTES) {
    throw new RangeError("Webhook body size is invalid");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Webhook payload must be an object");
  }
  if (payload.id !== id || payload.type !== type) {
    throw new TypeError("Webhook headers and payload identifiers do not match");
  }
  if (!payload.data || typeof payload.data !== "object" || Array.isArray(payload.data)) {
    throw new TypeError("Webhook event data must be an object");
  }
  return {
    eventId: id,
    eventType: type,
    payload,
    payloadHash: crypto.createHash("sha256").update(rawBody).digest("hex")
  };
}

async function runSupplierWebhookInboxMigration(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_webhook_inbox (
        id BIGSERIAL PRIMARY KEY,
        provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL CHECK(char_length(event_id) BETWEEN 1 AND 200),
        event_type TEXT NOT NULL CHECK(event_type IN (
          'order.completed','order.partially_completed','order.failed',
          'order.review','balance.credited','ping'
        )),
        payload JSONB NOT NULL,
        payload_sha256 TEXT NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}$'),
        status TEXT NOT NULL DEFAULT 'Received'
          CHECK(status IN ('Received','Processing','Processed','Failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        last_error TEXT,
        UNIQUE(provider_id,event_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_inbox_pending_idx
      ON supplier_webhook_inbox(received_at,id)
      WHERE status='Received'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_inbox_provider_idx
      ON supplier_webhook_inbox(provider_id,received_at DESC,id DESC)
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Call only after the raw-body signature and timestamp have been verified.
 * This function persists the event but never performs fulfillment/refunds.
 */
async function enqueueSupplierWebhookEvent(client, {
  providerId,
  eventId,
  eventType,
  payload,
  rawBody
}) {
  positiveInteger(providerId, "providerId");
  const event = parseAndValidateEvent({ eventId, eventType, payload, rawBody });
  const inserted = await client.query(`
    INSERT INTO supplier_webhook_inbox
      (provider_id,event_id,event_type,payload,payload_sha256)
    VALUES($1,$2,$3,$4::jsonb,$5)
    ON CONFLICT(provider_id,event_id) DO NOTHING
    RETURNING id,provider_id,event_id,event_type,status,payload_sha256
  `, [
    providerId,
    event.eventId,
    event.eventType,
    JSON.stringify(event.payload),
    event.payloadHash
  ]);
  if (inserted.rowCount) {
    return { ...inserted.rows[0], duplicate: false };
  }

  const existing = await client.query(`
    SELECT id,provider_id,event_id,event_type,status,payload_sha256
    FROM supplier_webhook_inbox
    WHERE provider_id=$1 AND event_id=$2
  `, [providerId, event.eventId]);
  if (!existing.rowCount) throw new Error("SUPPLIER_WEBHOOK_INBOX_CONFLICT");
  if (existing.rows[0].payload_sha256 !== event.payloadHash ||
      existing.rows[0].event_type !== event.eventType) {
    throw new Error("SUPPLIER_WEBHOOK_EVENT_ID_CONFLICT");
  }
  return { ...existing.rows[0], duplicate: true };
}

module.exports = {
  MAX_EVENT_BYTES,
  ALLOWED_EVENTS,
  runSupplierWebhookInboxMigration,
  enqueueSupplierWebhookEvent
};
