"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const inbox = require("../supplier-webhook-inbox");

function fakeClient(responses) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      const result = responses.shift();
      if (result instanceof Error) throw result;
      return result || { rowCount: 0, rows: [] };
    }
  };
}

const rawBody = Buffer.from(JSON.stringify({
  id: "evt-123",
  type: "order.completed",
  data: { order_id: "supplier-order-1", status: "completed" }
}));
const payload = JSON.parse(rawBody.toString("utf8"));

test("webhook inbox accepts only documented event types and original body bytes", () => {
  assert.equal(inbox.MAX_EVENT_BYTES, 1024 * 1024);
  assert.equal(inbox.ALLOWED_EVENTS.has("order.completed"), true);
  assert.throws(() => inbox.parseAndValidateEvent, undefined);
});

test("webhook inbox stores a verified event with a raw-body digest", async () => {
  const client = fakeClient([{
    rowCount: 1,
    rows: [{
      id: "4", provider_id: 2, event_id: "evt-123",
      event_type: "order.completed", status: "Received",
      payload_sha256: require("node:crypto").createHash("sha256").update(rawBody).digest("hex")
    }]
  }]);
  const result = await inbox.enqueueSupplierWebhookEvent(client, {
    providerId: 2,
    eventId: "evt-123",
    eventType: "order.completed",
    payload,
    rawBody
  });
  assert.equal(result.duplicate, false);
  assert.equal(client.calls[0].params[0], 2);
  assert.equal(client.calls[0].params[1], "evt-123");
  assert.equal(client.calls[0].params[2], "order.completed");
  assert.equal(client.calls[0].params[4], result.payload_sha256);
});

test("replayed webhook event with identical bytes is safely deduplicated", async () => {
  const hash = require("node:crypto").createHash("sha256").update(rawBody).digest("hex");
  const client = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{
      id: "4", provider_id: 2, event_id: "evt-123",
      event_type: "order.completed", status: "Processed", payload_sha256: hash
    }] }
  ]);
  const result = await inbox.enqueueSupplierWebhookEvent(client, {
    providerId: 2, eventId: "evt-123", eventType: "order.completed", payload, rawBody
  });
  assert.equal(result.duplicate, true);
  assert.equal(result.status, "Processed");
});

test("same event ID with different content is rejected as a security conflict", async () => {
  const hash = "a".repeat(64);
  const client = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{
      id: "4", provider_id: 2, event_id: "evt-123",
      event_type: "order.completed", status: "Received", payload_sha256: hash
    }] }
  ]);
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(client, {
      providerId: 2, eventId: "evt-123", eventType: "order.completed", payload, rawBody
    }),
    /SUPPLIER_WEBHOOK_EVENT_ID_CONFLICT/
  );
});

test("webhook identity, event type, body size and payload shape are validated", async () => {
  const base = {
    providerId: 2, eventId: "evt-123", eventType: "order.completed", payload, rawBody
  };
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(fakeClient([]), { ...base, providerId: 0 }),
    /providerId/
  );
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(fakeClient([]), { ...base, eventId: "evt-other" }),
    /identifiers do not match/
  );
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(fakeClient([]), { ...base, eventType: "unknown.event" }),
    /Unsupported/
  );
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(fakeClient([]), { ...base, rawBody: Buffer.alloc(0) }),
    /body size/
  );
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(fakeClient([]), { ...base, rawBody: "not bytes" }),
    /original webhook bytes/
  );
  await assert.rejects(
    inbox.enqueueSupplierWebhookEvent(fakeClient([]), { ...base, payload: [] }),
    /must be an object/
  );
});
