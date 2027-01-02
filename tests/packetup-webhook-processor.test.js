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
    attempt_id: 9, provider_id: 2, order_id: 42, attempt_status: "Submitted",
    supplier_order_id: "pkt-42", order_status: "Processing",
    outbox_id: 7, outbox_status: "Completed", outbox_payload: {orderId:42,suppliers:[{providerId:2,providerCode:"PACKETUP",supplierPackageCode:"p-12"}]}, ...overrides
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

test("definitive failed webhook refunds in the same transaction without retrying", async () => {
  const { calls, pool } = makePool([
    { rowCount: 1, rows: [{ event_id: "evt-2", event_type: "order.failed", payload: {
      id: "evt-2", type: "order.failed", data: { order_id: "pkt-42", reference: "mmgs-42-2" }
    } }] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [matchRow()] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [] }, // mark failed attempt
    { rowCount: 1, rows: [{ id:42,customer_id:5,price:"12000",status:"Processing" }] },
    { rowCount: 1, rows: [{ id:9,status:"Failed",last_error:"PACKETUP_ORDER_FAILED_WEBHOOK" }] },
    { rowCount: 1, rows: [{ order_id:42 }] }, // unique claim
    { rowCount: 0, rows: [] }, // existing wallet
    { rowCount: 1, rows: [{ balance:"17000" }] },
    { rowCount: 1, rows: [{ id:123 }] }, // refund transaction
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [] }
  ]);
  const result = await processNextPacketUpWebhookEvent(pool);
  assert.deepEqual(result, { status: "failed", orderId:42, retryQueued:false, refundStatus:"refunded" });
  assert.ok(calls.some(x=>x.query.includes("INSERT INTO order_refund_ledger")));
  assert.equal(calls.filter(x=>x.query.includes("UPDATE wallets SET balance")).length,1);
  assert.equal(calls.some(x=>x.query.includes("SET status='Pending',available_at=NOW()")),false);
  assert.equal(calls.at(-1).query,"COMMIT");
});

test("distinct failed webhook replay after rejection never credits the wallet twice", async () => {
  const { calls, pool } = makePool([
    { rowCount:1,rows:[{event_id:"evt-replay",event_type:"order.failed",payload:{data:{order_id:"pkt-42",reference:"mmgs-42-2"}}}] },
    { rowCount:1,rows:[] },
    { rowCount:1,rows:[matchRow({order_status:"Rejected",attempt_status:"Failed",outbox_status:"Failed"})] },
    { rowCount:1,rows:[] }
  ]);
  const result=await processNextPacketUpWebhookEvent(pool);
  assert.equal(result.reason,"order_already_terminal");
  assert.equal(calls.some(x=>x.query.includes("UPDATE wallets")||x.query.includes("INSERT INTO order_refund_ledger")),false);
});

test("failed webhook with another unresolved supplier attempt is quarantined without refund or retry", async () => {
  const {calls,pool}=makePool([
    {rowCount:1,rows:[{event_id:"evt-conflict",event_type:"order.failed",payload:{data:{order_id:"pkt-42",reference:"mmgs-42-2"}}}]},
    {rowCount:1,rows:[]},{rowCount:1,rows:[matchRow()]},
    {rowCount:1,rows:[{id:10,status:"Unknown"}]},
    {rowCount:1,rows:[]},{rowCount:1,rows:[]},{rowCount:1,rows:[]}
  ]);
  assert.equal((await processNextPacketUpWebhookEvent(pool)).status,"unknown");
  assert.equal(calls.some(x=>x.query.includes("UPDATE wallets")||x.query.includes("SET status='Pending',available_at=NOW()")),false);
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

test("confirmed supplier failure queues untouched backup in the original snapshot without refund",async()=>{
 const snapshot={orderId:42,suppliers:[{providerId:2,providerCode:"PACKETUP",supplierPackageCode:"p-12"},{providerId:3,providerCode:"HEXZ",supplierPackageCode:"h-12"}]};
 const {pool,calls}=makePool([
  {rowCount:1,rows:[{event_id:"evt-backup",event_type:"order.failed",payload:{data:{order_id:"pkt-42",reference:"mmgs-42-2"}}}]},
  {rowCount:1,rows:[]},{rowCount:1,rows:[matchRow({outbox_payload:snapshot})]},
  {rowCount:0,rows:[]},{rowCount:1,rows:[]},{rowCount:1,rows:[]},{rowCount:1,rows:[]}
 ]);
 assert.deepEqual(await processNextPacketUpWebhookEvent(pool),{status:"failed",orderId:42,retryQueued:true});
 assert.ok(calls.some(x=>x.query.includes("SET status='Pending',available_at=NOW()")));
 assert.equal(calls.some(x=>x.query.includes("UPDATE wallets")),false);
});
test("failed primary replay does not disturb pending or submitted backup",async()=>{
 for(const outbox_status of ["Pending","Completed","Processing"]){
  const {pool,calls}=makePool([
   {rowCount:1,rows:[{event_id:"evt-replayed-old",event_type:"order.failed",payload:{data:{order_id:"pkt-42",reference:"mmgs-42-2"}}}]},
   {rowCount:1,rows:[]},{rowCount:1,rows:[matchRow({attempt_status:"Failed",outbox_status})]},
   {rowCount:1,rows:[{id:10,provider_id:3,status:"Submitted"}]},
   {rowCount:1,rows:[]}
  ]);
  assert.equal((await processNextPacketUpWebhookEvent(pool)).reason,"failure_already_recorded");
  assert.equal(calls.some(x=>x.query.includes("UPDATE supplier_order_outbox")||x.query.includes("UPDATE wallets")),false);
 }
});
test("all previously failed backup providers are excluded before refund",async()=>{
 const snapshot={orderId:42,suppliers:[{providerId:1,providerCode:"HEXZ",supplierPackageCode:"h-12"},{providerId:2,providerCode:"PACKETUP",supplierPackageCode:"p-12"}]};
 const {pool,calls}=makePool([
  {rowCount:1,rows:[{event_id:"evt-last",event_type:"order.failed",payload:{data:{order_id:"pkt-42",reference:"mmgs-42-2"}}}]},
  {rowCount:1,rows:[]},{rowCount:1,rows:[matchRow({outbox_payload:snapshot})]},
  {rowCount:1,rows:[{id:8,provider_id:1,status:"Failed"}]},{rowCount:1,rows:[]},
  {rowCount:1,rows:[{id:42,customer_id:5,price:"12000",status:"Processing"}]},
  {rowCount:2,rows:[{id:8,status:"Failed"},{id:9,status:"Failed"}]},
  {rowCount:1,rows:[{order_id:42}]},{rowCount:0,rows:[]},{rowCount:1,rows:[{balance:"17000"}]},
  {rowCount:1,rows:[{id:123}]},{rowCount:1,rows:[]},{rowCount:1,rows:[]},{rowCount:1,rows:[]},{rowCount:1,rows:[]}
 ]);
 const result=await processNextPacketUpWebhookEvent(pool);
 assert.equal(result.refundStatus,"refunded");
 assert.equal(result.retryQueued,false);
 assert.equal(calls.filter(x=>x.query.includes("UPDATE wallets SET balance")).length,1);
});
