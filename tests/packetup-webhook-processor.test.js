"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { processNextPacketUpWebhookEvent } = require("../suppliers/packetup-webhook-processor");

function makePool(responses) {
  const calls = [];
  const client = {
    async query(sql, params) {
      const query = String(sql).trim();
      calls.push({ query, params });
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rowCount: 0, rows: [] };
      const next = responses.shift();
      if (!next) throw new Error("Unexpected query: " + query);
      return next;
    },
    release() {}
  };
  return { calls, pool: { async connect() { return client; } } };
}

function matchRow(overrides = {}) {
  return {
    attempt_id: 9, order_id: 42, attempt_status: "Submitted",
    supplier_order_id: "pkt-42", order_status: "Processing",
    outbox_id: 7, outbox_status: "Completed", ...overrides
  };
}

test("completed PacketUP webhook completes supplier attempt and customer order atomically", async () => {
  const { calls, pool } = makePool([
    { rowCount: 1, rows: [{ event_id: "evt-1", event_type: "order.completed", payload: {
      id: "evt-1", type: "order.completed", data: { order_id: "pkt-42", reference: "mmgs-42-2" }
    } }] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [matchRow()] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [{ completed_count: 1, unresolved_count: 0 }] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] }
  ]);
  const result = await processNextPacketUpWebhookEvent(pool);
  assert.deepEqual(result, { status: "completed", orderId: 42 });
  assert.ok(calls.some(x => x.query.includes("SET status='Completed',completed_at=NOW()")));
  assert.ok(calls.some(x => x.query.includes("UPDATE orders SET status='Completed'")));
  assert.ok(calls.some(x => x.query.includes("FOR UPDATE OF o,outbox,so")));
});

test("definitive failed webhook marks attempt failed and requeues next supplier", async () => {
  const { calls, pool } = makePool([
    { rowCount: 1, rows: [{ event_id: "evt-2", event_type: "order.failed", payload: {
      id: "evt-2", type: "order.failed", data: { order_id: "pkt-42", reference: "mmgs-42-2" }
    } }] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [matchRow()] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] }
  ]);
  const result = await processNextPacketUpWebhookEvent(pool);
  assert.deepEqual(result, { status: "failed", orderId: 42, retryQueued: true });
  assert.ok(calls.some(x => x.query.includes("SET status='Failed'")));
  assert.ok(calls.some(x => x.query.includes("SET status='Pending',available_at=NOW()")));
});

test("partial completion is quarantined for manual reconciliation", async () => {
  const { calls, pool } = makePool([
    { rowCount: 1, rows: [{ event_id: "evt-3", event_type: "order.partially_completed", payload: {
      id: "evt-3", type: "order.partially_completed", data: { order_id: "pkt-42", reference: "mmgs-42-2" }
    } }] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [matchRow()] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] }
  ]);
  const result = await processNextPacketUpWebhookEvent(pool);
  assert.equal(result.status, "unknown");
  assert.ok(calls.some(x => x.query.includes("SET status='Unknown'")));
  assert.ok(calls.some(x => x.params?.includes("MANUAL_RECONCILIATION_REQUIRED")));
});

test("unmatched supplier webhook is failed without changing customer wallet", async () => {
  const { calls, pool } = makePool([
    { rowCount: 1, rows: [{ event_id: "evt-4", event_type: "order.completed", payload: {
      id: "evt-4", type: "order.completed", data: { order_id: "pkt-missing", reference: "missing-key" }
    } }] },
    { rowCount: 1, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [] }
  ]);
  const result = await processNextPacketUpWebhookEvent(pool);
  assert.deepEqual(result, { status: "failed", reason: "supplier_attempt_not_found" });
  assert.equal(calls.some(x => x.query.includes("UPDATE wallets")), false);
});

test("empty webhook inbox returns idle", async () => {
  const { pool } = makePool([{ rowCount: 0, rows: [] }]);
  assert.deepEqual(await processNextPacketUpWebhookEvent(pool), { status: "idle" });
});

test("transient processor errors persist retry attempts and eventually quarantine", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      const query = String(sql).trim();
      calls.push({ query, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query)) return { rowCount: 0, rows: [] };
      if (query.includes("FROM supplier_webhook_events")) {
        return { rowCount: 1, rows: [{ event_id: "evt-retry", event_type: "order.completed", payload: {
          id: "evt-retry", type: "order.completed", data: { order_id: "pkt-42", reference: "mmgs-42-2" }
        } }] };
      }
      if (query.includes("SET status='Processing'")) return { rowCount: 1, rows: [] };
      if (query.includes("FROM supplier_orders so")) {
        throw Object.assign(new Error("simulated database failure"), { code: "XX000" });
      }
      if (query.includes("SET attempts=attempts+1")) return { rowCount: 1, rows: [] };
      throw new Error("Unexpected query: " + query);
    },
    release() {}
  };
  const pool = { async connect() { return client; } };

  await assert.rejects(processNextPacketUpWebhookEvent(pool), /simulated database failure/);
  const claim = calls.find(item => item.query.includes("FROM supplier_webhook_events"));
  assert.match(claim.query, /available_at <= NOW\(\)/);
  assert.match(claim.query, /ORDER BY available_at,received_at,event_id/);
  const retry = calls.find(item => item.query.includes("SET attempts=attempts+1"));
  assert.ok(retry);
  assert.equal(retry.params[0], "evt-retry");
  assert.equal(retry.params[1], 5);
  assert.match(retry.query, /attempts\+1 >= \$2/);
  assert.match(retry.query, /POWER\(2, attempts\)/);
});
