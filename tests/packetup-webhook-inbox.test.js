"use strict";

const test = require("node:test");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  createWebhookSignature
} = require("../suppliers/packetup-webhook");
const {
  acceptPacketUpWebhookEvent,
  validatePacketUpEvent
} = require("../suppliers/packetup-webhook-inbox");

const secret = "whsec_test_secret";
const timestamp = "1793088042";
const now = () => 1793088042000;

function makeEvent(overrides = {}) {
  return {
    id: "evt_019a2b3c",
    type: "order.completed",
    created_at: "2026-10-28T12:00:42Z",
    data: {
      order_id: "0f8a5c2e-9b1d-4e7a-a3f6-5d2c8e1b7a40",
      number: 10482,
      reference: "mmgs-order-42",
      status: "completed"
    },
    ...overrides
  };
}

function signedOptions(event = makeEvent(), signingSecret = secret) {
  const rawBody = Buffer.from(JSON.stringify(event));
  return {
    secret: signingSecret,
    eventId: event.id,
    eventType: event.type,
    timestamp,
    signature: createWebhookSignature({ secret: signingSecret, timestamp, rawBody }),
    rawBody,
    now
  };
}

test("valid PacketUP webhook is durably accepted with a stable provider event ID", async () => {
  let captured;
  const result = await acceptPacketUpWebhookEvent({
    query: async (sql, params) => {
      captured = { sql, params };
      return { rowCount: 1, rows: [{ event_id: params[0] }] };
    }
  }, signedOptions());

  assert.deepEqual(result, {
    accepted: true,
    duplicate: false,
    eventId: "evt_019a2b3c",
    eventType: "order.completed"
  });
  assert.match(captured.sql, /ON CONFLICT \(event_id\) DO NOTHING/);
  assert.equal(captured.params[0], "evt_019a2b3c");
  assert.equal(captured.params[1], "order.completed");
  assert.equal(JSON.parse(captured.params[2]).data.reference, "mmgs-order-42");
  assert.equal(captured.params[3], crypto.createHash("sha256").update(signedOptions().rawBody).digest("hex"));
});

test("repeated webhook delivery is acknowledged as a duplicate without reprocessing", async () => {
  const options = signedOptions();
  const hash = crypto.createHash("sha256").update(options.rawBody).digest("hex");
  let writes = 0;
  const pool = { query: async (sql) => {
    writes += 1;
    if (String(sql).includes("INSERT INTO supplier_webhook_events")) return { rowCount: 0, rows: [] };
    return { rowCount: 1, rows: [{ event_type: options.eventType, payload_sha256: hash }] };
  } };
  const result = await acceptPacketUpWebhookEvent(pool, options);
  assert.equal(result.accepted, true);
  assert.equal(result.duplicate, true);
  assert.equal(writes, 2);
});

test("same webhook event ID with different signed content is rejected", async () => {
  const first = signedOptions();
  const changed = makeEvent({
    data: { ...makeEvent().data, status: "failed" }
  });
  const second = signedOptions(changed);
  const firstHash = crypto.createHash("sha256").update(first.rawBody).digest("hex");
  const pool = { query: async (sql) => {
    if (String(sql).includes("INSERT INTO supplier_webhook_events")) return { rowCount: 0, rows: [] };
    return { rowCount: 1, rows: [{ event_type: first.eventType, payload_sha256: firstHash }] };
  } };
  await assert.rejects(
    acceptPacketUpWebhookEvent(pool, second),
    error => error.code === "PACKETUP_WEBHOOK_EVENT_CONFLICT"
  );
});

test("rotated webhook secrets accept either valid signature", async () => {
  const oldSecret = "whsec_old_secret";
  const options = signedOptions(makeEvent(), oldSecret);
  options.secret = [secret, oldSecret];
  const result = await acceptPacketUpWebhookEvent(
    { query: async () => ({ rowCount: 1, rows: [] }) },
    options
  );
  assert.equal(result.accepted, true);
});

test("invalid signatures and missing secrets are rejected before persistence", async () => {
  let writes = 0;
  const pool = { query: async () => {
    writes += 1;
    return { rowCount: 1, rows: [] };
  } };
  const invalid = signedOptions();
  invalid.signature = "0".repeat(64);
  await assert.rejects(
    acceptPacketUpWebhookEvent(pool, invalid),
    error => error.code === "PACKETUP_WEBHOOK_SIGNATURE_INVALID"
  );
  await assert.rejects(
    acceptPacketUpWebhookEvent(pool, { ...signedOptions(), secret: undefined }),
    error => error.code === "PACKETUP_WEBHOOK_NOT_CONFIGURED"
  );
  assert.equal(writes, 0);
});

test("header IDs and event types must match the signed body", async () => {
  const options = signedOptions();
  options.eventId = "different-event-id";
  await assert.rejects(
    acceptPacketUpWebhookEvent({ query: async () => ({ rowCount: 1, rows: [] }) }, options),
    error => error.code === "PACKETUP_WEBHOOK_INVALID_EVENT"
  );
});

test("unsupported event types and malformed order events are rejected", () => {
  const rawBody = Buffer.from(JSON.stringify(makeEvent({ type: "order.cancelled" })));
  assert.throws(() => validatePacketUpEvent({
    eventId: "evt_019a2b3c",
    eventType: "order.cancelled",
    rawBody
  }), error => error.code === "PACKETUP_WEBHOOK_INVALID_EVENT");

  const malformed = makeEvent({ data: { status: "completed" } });
  assert.throws(() => validatePacketUpEvent({
    eventId: malformed.id,
    eventType: malformed.type,
    rawBody: Buffer.from(JSON.stringify(malformed))
  }), error => error.code === "PACKETUP_WEBHOOK_INVALID_EVENT");
});

test("ping and balance events are accepted only with their required fields", () => {
  const ping = { id: "evt_ping", type: "ping", created_at: "2026-10-28T12:00:42Z", data: {} };
  assert.equal(validatePacketUpEvent({
    eventId: ping.id,
    eventType: ping.type,
    rawBody: Buffer.from(JSON.stringify(ping))
  }).type, "ping");

  const balance = {
    id: "evt_balance",
    type: "balance.credited",
    created_at: "2026-10-28T12:00:42Z",
    data: { amount: "500.00", reference: "bank-ref-123" }
  };
  assert.equal(validatePacketUpEvent({
    eventId: balance.id,
    eventType: balance.type,
    rawBody: Buffer.from(JSON.stringify(balance))
  }).type, "balance.credited");
});

test("webhook raw-body route is registered before JSON, session and CSRF middleware", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");
  const route = server.indexOf('app.post("/webhooks/packetup"');
  const jsonParser = server.indexOf("app.use(express.json())");
  const session = server.indexOf("app.use(createSessionMiddleware");
  const csrf = server.indexOf('app.use("/api",csrfProtection)');
  assert.ok(route >= 0 && route < jsonParser && route < session && route < csrf);
  assert.match(server.slice(route, jsonParser), /express\.raw\(\{type:"application\/json",limit:"1mb"\}\)/);
});
