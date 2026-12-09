"use strict";

const crypto = require("node:crypto");
const { verifyWebhookSignature } = require("./packetup-webhook");

const MAX_WEBHOOK_BYTES = 1024 * 1024;

const ALLOWED_EVENTS = new Set([
  "order.completed",
  "order.partially_completed",
  "order.failed",
  "order.review",
  "balance.credited",
  "ping"
]);

function eventError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validatePacketUpEvent({ eventId, eventType, rawBody }) {
  if (typeof eventId !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(eventId)) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Invalid webhook event ID");
  }
  if (typeof eventType !== "string" || !ALLOWED_EVENTS.has(eventType)) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Unsupported webhook event type");
  }
  if (!Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Webhook body must be raw request bytes");
  }
  if (rawBody.byteLength < 1 || rawBody.byteLength > MAX_WEBHOOK_BYTES) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Webhook body size is invalid");
  }

  let event;
  try {
    event = JSON.parse(Buffer.from(rawBody).toString("utf8"));
  } catch (_) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Webhook body is not valid JSON");
  }

  if (!event || typeof event !== "object" || Array.isArray(event) ||
      event.id !== eventId || event.type !== eventType ||
      typeof event.created_at !== "string" || !Number.isFinite(Date.parse(event.created_at)) ||
      !event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Webhook headers and event body do not match");
  }

  if (eventType.startsWith("order.") &&
      (typeof event.data.order_id !== "string" || !event.data.order_id.trim() ||
       event.data.order_id.length > 200)) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Order webhook is missing its supplier order ID");
  }
  if (event.data.reference !== undefined &&
      (typeof event.data.reference !== "string" || event.data.reference.length > 100)) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Webhook reference is invalid");
  }
  if (eventType === "balance.credited" &&
      (typeof event.data.reference !== "string" || !event.data.reference.trim())) {
    throw eventError("PACKETUP_WEBHOOK_INVALID_EVENT", "Balance event is missing its reference");
  }

  return event;
}

async function runPacketUpWebhookInboxMigration(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_webhook_events (
        event_id TEXT PRIMARY KEY,
        provider_code TEXT NOT NULL DEFAULT 'PACKETUP'
          CHECK(provider_code = 'PACKETUP'),
        event_type TEXT NOT NULL
          CHECK(event_type IN (
            'order.completed','order.partially_completed','order.failed',
            'order.review','balance.credited','ping'
          )),
        payload JSONB NOT NULL,
        payload_sha256 TEXT NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        last_error TEXT
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_events_pending_idx
      ON supplier_webhook_events(received_at, event_id)
      WHERE status = 'Pending'
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function acceptPacketUpWebhookEvent(pool, {
  secret,
  eventId,
  eventType,
  timestamp,
  signature,
  rawBody,
  now = () => Date.now()
} = {}) {
  if (!secret || (Array.isArray(secret) && !secret.length)) {
    throw eventError("PACKETUP_WEBHOOK_NOT_CONFIGURED", "PacketUP webhook secret is not configured");
  }
  if (!verifyWebhookSignature({
    secret,
    timestamp,
    rawBody,
    signature,
    now
  })) {
    throw eventError("PACKETUP_WEBHOOK_SIGNATURE_INVALID", "PacketUP webhook signature is invalid");
  }

  const event = validatePacketUpEvent({ eventId, eventType, rawBody });
  const payloadHash = crypto.createHash("sha256").update(rawBody).digest("hex");
  const inserted = await pool.query(`
    INSERT INTO supplier_webhook_events
      (event_id, provider_code, event_type, payload, payload_sha256, status)
    VALUES ($1, 'PACKETUP', $2, $3::jsonb, $4, 'Pending')
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `, [eventId, eventType, JSON.stringify(event), payloadHash]);

  if (!inserted.rowCount) {
    const existing = await pool.query(
      "SELECT event_type,payload_sha256 FROM supplier_webhook_events WHERE event_id=$1",
      [eventId]
    );
    if (!existing.rowCount ||
        existing.rows[0].event_type !== eventType ||
        existing.rows[0].payload_sha256 !== payloadHash) {
      throw eventError("PACKETUP_WEBHOOK_EVENT_CONFLICT", "Webhook event ID was reused with different content");
    }
  }

  return {
    accepted: true,
    duplicate: inserted.rowCount === 0,
    eventId,
    eventType
  };
}

module.exports = {
  ALLOWED_EVENTS,
  validatePacketUpEvent,
  runPacketUpWebhookInboxMigration,
  acceptPacketUpWebhookEvent
};
),
        status TEXT NOT NULL DEFAULT 'Pending'
          CHECK(status IN ('Pending','Processing','Processed','Failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        last_error TEXT
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_events_pending_idx
      ON supplier_webhook_events(received_at, event_id)
      WHERE status = 'Pending'
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function acceptPacketUpWebhookEvent(pool, {
  secret,
  eventId,
  eventType,
  timestamp,
  signature,
  rawBody,
  now = () => Date.now()
} = {}) {
  if (!secret || (Array.isArray(secret) && !secret.length)) {
    throw eventError("PACKETUP_WEBHOOK_NOT_CONFIGURED", "PacketUP webhook secret is not configured");
  }
  if (!verifyWebhookSignature({
    secret,
    timestamp,
    rawBody,
    signature,
    now
  })) {
    throw eventError("PACKETUP_WEBHOOK_SIGNATURE_INVALID", "PacketUP webhook signature is invalid");
  }

  const event = validatePacketUpEvent({ eventId, eventType, rawBody });
  const payloadHash = crypto.createHash("sha256").update(rawBody).digest("hex");
  const inserted = await pool.query(`
    INSERT INTO supplier_webhook_events
      (event_id, provider_code, event_type, payload, payload_sha256, status)
    VALUES ($1, 'PACKETUP', $2, $3::jsonb, $4, 'Pending')
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `, [eventId, eventType, JSON.stringify(event), payloadHash]);

  if (!inserted.rowCount) {
    const existing = await pool.query(
      "SELECT event_type,payload_sha256 FROM supplier_webhook_events WHERE event_id=$1",
      [eventId]
    );
    if (!existing.rowCount ||
        existing.rows[0].event_type !== eventType ||
        existing.rows[0].payload_sha256 !== payloadHash) {
      throw eventError("PACKETUP_WEBHOOK_EVENT_CONFLICT", "Webhook event ID was reused with different content");
    }
  }

  return {
    accepted: true,
    duplicate: inserted.rowCount === 0,
    eventId,
    eventType
  };
}

module.exports = {
  ALLOWED_EVENTS,
  validatePacketUpEvent,
  runPacketUpWebhookInboxMigration,
  acceptPacketUpWebhookEvent
};
),
        status TEXT NOT NULL DEFAULT 'Pending'
          CHECK(status IN ('Pending','Processing','Processed','Failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        last_error TEXT
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_events_pending_idx
      ON supplier_webhook_events(received_at, event_id)
      WHERE status = 'Pending'
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function acceptPacketUpWebhookEvent(pool, {
  secret,
  eventId,
  eventType,
  timestamp,
  signature,
  rawBody,
  now = () => Date.now()
} = {}) {
  if (!secret || (Array.isArray(secret) && !secret.length)) {
    throw eventError("PACKETUP_WEBHOOK_NOT_CONFIGURED", "PacketUP webhook secret is not configured");
  }
  if (!verifyWebhookSignature({
    secret,
    timestamp,
    rawBody,
    signature,
    now
  })) {
    throw eventError("PACKETUP_WEBHOOK_SIGNATURE_INVALID", "PacketUP webhook signature is invalid");
  }

  const event = validatePacketUpEvent({ eventId, eventType, rawBody });
  const payloadHash = crypto.createHash("sha256").update(rawBody).digest("hex");
  const inserted = await pool.query(`
    INSERT INTO supplier_webhook_events
      (event_id, provider_code, event_type, payload, payload_sha256, status)
    VALUES ($1, 'PACKETUP', $2, $3::jsonb, $4, 'Pending')
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `, [eventId, eventType, JSON.stringify(event), payloadHash]);

  if (!inserted.rowCount) {
    const existing = await pool.query(
      "SELECT event_type,payload_sha256 FROM supplier_webhook_events WHERE event_id=$1",
      [eventId]
    );
    if (!existing.rowCount ||
        existing.rows[0].event_type !== eventType ||
        existing.rows[0].payload_sha256 !== payloadHash) {
      throw eventError("PACKETUP_WEBHOOK_EVENT_CONFLICT", "Webhook event ID was reused with different content");
    }
  }

  return {
    accepted: true,
    duplicate: inserted.rowCount === 0,
    eventId,
    eventType
  };
}

module.exports = {
  ALLOWED_EVENTS,
  validatePacketUpEvent,
  runPacketUpWebhookInboxMigration,
  acceptPacketUpWebhookEvent
};
),
        status TEXT NOT NULL DEFAULT 'Pending'
          CHECK(status IN ('Pending','Processing','Processed','Failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        last_error TEXT
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_events_pending_idx
      ON supplier_webhook_events(received_at, event_id)
      WHERE status = 'Pending'
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function acceptPacketUpWebhookEvent(pool, {
  secret,
  eventId,
  eventType,
  timestamp,
  signature,
  rawBody,
  now = () => Date.now()
} = {}) {
  if (!secret || (Array.isArray(secret) && !secret.length)) {
    throw eventError("PACKETUP_WEBHOOK_NOT_CONFIGURED", "PacketUP webhook secret is not configured");
  }
  if (!verifyWebhookSignature({
    secret,
    timestamp,
    rawBody,
    signature,
    now
  })) {
    throw eventError("PACKETUP_WEBHOOK_SIGNATURE_INVALID", "PacketUP webhook signature is invalid");
  }

  const event = validatePacketUpEvent({ eventId, eventType, rawBody });
  const payloadHash = crypto.createHash("sha256").update(rawBody).digest("hex");
  const inserted = await pool.query(`
    INSERT INTO supplier_webhook_events
      (event_id, provider_code, event_type, payload, payload_sha256, status)
    VALUES ($1, 'PACKETUP', $2, $3::jsonb, $4, 'Pending')
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `, [eventId, eventType, JSON.stringify(event), payloadHash]);

  if (!inserted.rowCount) {
    const existing = await pool.query(
      "SELECT event_type,payload_sha256 FROM supplier_webhook_events WHERE event_id=$1",
      [eventId]
    );
    if (!existing.rowCount ||
        existing.rows[0].event_type !== eventType ||
        existing.rows[0].payload_sha256 !== payloadHash) {
      throw eventError("PACKETUP_WEBHOOK_EVENT_CONFLICT", "Webhook event ID was reused with different content");
    }
  }

  return {
    accepted: true,
    duplicate: inserted.rowCount === 0,
    eventId,
    eventType
  };
}

module.exports = {
  ALLOWED_EVENTS,
  validatePacketUpEvent,
  runPacketUpWebhookInboxMigration,
  acceptPacketUpWebhookEvent
};
