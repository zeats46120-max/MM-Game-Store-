"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { processNextPacketUpWebhookEvent } = require("../suppliers/packetup-webhook-processor");

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PacketUP completed and failed webhooks update attempts and queue safely", {
  skip: !databaseUrl
}, async () => {
  const schema = "mmgs_packetup_processor_" + crypto.randomBytes(6).toString("hex");
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  let pool;
  try {
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema, max: 3 });
    await pool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY,status TEXT NOT NULL)");
    await pool.query("CREATE TABLE supplier_providers (id SERIAL PRIMARY KEY,code TEXT NOT NULL UNIQUE)");
    await pool.query("CREATE TABLE supplier_orders (id SERIAL PRIMARY KEY,order_id INTEGER NOT NULL,provider_id INTEGER NOT NULL,idempotency_key TEXT NOT NULL UNIQUE,supplier_order_id TEXT,status TEXT NOT NULL,completed_at TIMESTAMPTZ,last_error TEXT,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("CREATE TABLE supplier_order_outbox (id SERIAL PRIMARY KEY,order_id INTEGER NOT NULL UNIQUE,status TEXT NOT NULL,available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),lease_owner TEXT,lease_expires_at TIMESTAMPTZ,supplier_order_id TEXT,last_error TEXT,completed_at TIMESTAMPTZ,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("CREATE TABLE supplier_webhook_events (event_id TEXT PRIMARY KEY,event_type TEXT NOT NULL,payload JSONB NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),processed_at TIMESTAMPTZ,last_error TEXT)");
    const provider = await pool.query("INSERT INTO supplier_providers(code) VALUES('PACKETUP') RETURNING id");
    const providerId = provider.rows[0].id;

    const completedOrder = await pool.query("INSERT INTO orders(status) VALUES('Processing') RETURNING id");
    const completedId = completedOrder.rows[0].id;
    await pool.query("INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,supplier_order_id,status) VALUES($1,$2,$3,$4,'Submitted')",
      [completedId,providerId,"mmgs-"+completedId+"-"+providerId,"pkt-completed"]);
    await pool.query("INSERT INTO supplier_order_outbox(order_id,status,supplier_order_id) VALUES($1,'Completed','pkt-completed')",[completedId]);
    await pool.query("INSERT INTO supplier_webhook_events(event_id,event_type,payload,status) VALUES($1,'order.completed',$2::jsonb,'Pending')",
      ["evt-completed",JSON.stringify({id:"evt-completed",type:"order.completed",data:{order_id:"pkt-completed",reference:"mmgs-"+completedId+"-"+providerId}})]);
    assert.deepEqual(await processNextPacketUpWebhookEvent(pool),{status:"completed",orderId:completedId});
    const completed = await pool.query("SELECT o.status,so.status AS attempt_status,e.status AS event_status FROM orders o JOIN supplier_orders so ON so.order_id=o.id JOIN supplier_webhook_events e ON e.event_id='evt-completed' WHERE o.id=$1",[completedId]);
    assert.equal(completed.rows[0].status,"Completed");
    assert.equal(completed.rows[0].attempt_status,"Completed");
    assert.equal(completed.rows[0].event_status,"Processed");

    const failedOrder = await pool.query("INSERT INTO orders(status) VALUES('Processing') RETURNING id");
    const failedId = failedOrder.rows[0].id;
    await pool.query("INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,supplier_order_id,status) VALUES($1,$2,$3,$4,'Submitted')",
      [failedId,providerId,"mmgs-"+failedId+"-"+providerId,"pkt-failed"]);
    await pool.query("INSERT INTO supplier_order_outbox(order_id,status,supplier_order_id) VALUES($1,'Completed','pkt-failed')",[failedId]);
    await pool.query("INSERT INTO supplier_webhook_events(event_id,event_type,payload,status) VALUES($1,'order.failed',$2::jsonb,'Pending')",
      ["evt-failed",JSON.stringify({id:"evt-failed",type:"order.failed",data:{order_id:"pkt-failed",reference:"mmgs-"+failedId+"-"+providerId}})]);
    assert.deepEqual(await processNextPacketUpWebhookEvent(pool),{status:"failed",orderId:failedId,retryQueued:true});
    const failed = await pool.query("SELECT so.status AS attempt_status,ob.status AS outbox_status,e.status AS event_status FROM supplier_orders so JOIN supplier_order_outbox ob ON ob.order_id=so.order_id JOIN supplier_webhook_events e ON e.event_id='evt-failed' WHERE so.order_id=$1",[failedId]);
    assert.equal(failed.rows[0].attempt_status,"Failed");
    assert.equal(failed.rows[0].outbox_status,"Pending");
    assert.equal(failed.rows[0].event_status,"Processed");

    await pool.query("INSERT INTO supplier_webhook_events(event_id,event_type,payload,status) VALUES($1,'order.completed',$2::jsonb,'Pending')",
      ["evt-retry",JSON.stringify({id:"evt-retry",type:"order.completed",data:{order_id:"pkt-missing",reference:"missing-key"}})]);
    await pool.query("ALTER TABLE supplier_order_outbox RENAME TO supplier_order_outbox_unavailable");
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      if (attempt > 1) {
        await pool.query("UPDATE supplier_webhook_events SET available_at=NOW() WHERE event_id='evt-retry'");
      }
      await assert.rejects(processNextPacketUpWebhookEvent(pool));
    }
    const quarantined = await pool.query(
      "SELECT status,attempts,processed_at FROM supplier_webhook_events WHERE event_id='evt-retry'"
    );
    assert.equal(quarantined.rows[0].status,"Failed");
    assert.equal(quarantined.rows[0].attempts,5);
    assert.ok(quarantined.rows[0].processed_at);
  } finally {
    if (pool) await pool.end();
    try { await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await adminPool.end(); }
  }
});
