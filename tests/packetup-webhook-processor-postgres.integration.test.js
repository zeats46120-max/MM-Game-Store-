"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { processNextPacketUpWebhookEvent } = require("../suppliers/packetup-webhook-processor");

const {runOrderRefundLedgerMigration}=require("../order-refunds");
const {assertDisposableTestDatabase}=require("./test-database-safety");
const databaseUrl = process.env.TEST_DATABASE_URL ? assertDisposableTestDatabase(process.env.TEST_DATABASE_URL,"mmgs_test") : undefined;

test("PacketUP completed and failed webhooks update attempts and queue safely", {
  skip: !databaseUrl
}, async () => {
  const schema = "mmgs_packetup_processor_" + crypto.randomBytes(6).toString("hex");
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  let pool;
  try {
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema, max: 3 });
    await pool.query("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    await pool.query("CREATE TABLE orders (id SERIAL PRIMARY KEY,status TEXT NOT NULL,customer_id INTEGER REFERENCES customers(id),price BIGINT NOT NULL DEFAULT 12000)");
    await pool.query("CREATE TABLE wallets (customer_id INTEGER PRIMARY KEY,balance BIGINT NOT NULL DEFAULT 0,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("CREATE TABLE wallet_transactions (id SERIAL PRIMARY KEY,customer_id INTEGER NOT NULL,transaction_type TEXT NOT NULL,amount BIGINT NOT NULL,reference_id TEXT,description TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("INSERT INTO customers(id) VALUES(1)");
    await pool.query("INSERT INTO wallets(customer_id,balance) VALUES(1,5000)");
    await runOrderRefundLedgerMigration(pool);
    await pool.query("CREATE TABLE supplier_providers (id SERIAL PRIMARY KEY,code TEXT NOT NULL UNIQUE)");
    await pool.query("CREATE TABLE supplier_orders (id SERIAL PRIMARY KEY,order_id INTEGER NOT NULL,provider_id INTEGER NOT NULL,idempotency_key TEXT NOT NULL UNIQUE,supplier_order_id TEXT,status TEXT NOT NULL,completed_at TIMESTAMPTZ,last_error TEXT,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("CREATE TABLE supplier_order_outbox (id SERIAL PRIMARY KEY,order_id INTEGER NOT NULL UNIQUE,status TEXT NOT NULL,payload JSONB NOT NULL DEFAULT '{}'::jsonb,available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),lease_owner TEXT,lease_expires_at TIMESTAMPTZ,supplier_order_id TEXT,last_error TEXT,completed_at TIMESTAMPTZ,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("CREATE TABLE supplier_webhook_events (event_id TEXT PRIMARY KEY,event_type TEXT NOT NULL,payload JSONB NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),processed_at TIMESTAMPTZ,last_error TEXT)");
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

    const failedOrder = await pool.query("INSERT INTO orders(status,customer_id) VALUES('Processing',1) RETURNING id");
    const failedId = failedOrder.rows[0].id;
    await pool.query("INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,supplier_order_id,status) VALUES($1,$2,$3,$4,'Submitted')",
      [failedId,providerId,"mmgs-"+failedId+"-"+providerId,"pkt-failed"]);
    await pool.query("INSERT INTO supplier_order_outbox(order_id,status,supplier_order_id,payload) VALUES($1,'Completed','pkt-failed',$2::jsonb)",[failedId,JSON.stringify({orderId:failedId,suppliers:[{providerId,providerCode:"PACKETUP",supplierPackageCode:"p-12"}]})]);
    await pool.query("INSERT INTO supplier_webhook_events(event_id,event_type,payload,status) VALUES($1,'order.failed',$2::jsonb,'Pending')",
      ["evt-failed",JSON.stringify({id:"evt-failed",type:"order.failed",data:{order_id:"pkt-failed",reference:"mmgs-"+failedId+"-"+providerId}})]);
    assert.deepEqual(await processNextPacketUpWebhookEvent(pool),{status:"failed",orderId:failedId,retryQueued:false,refundStatus:"refunded"});
    const failed = await pool.query("SELECT so.status AS attempt_status,ob.status AS outbox_status,e.status AS event_status FROM supplier_orders so JOIN supplier_order_outbox ob ON ob.order_id=so.order_id JOIN supplier_webhook_events e ON e.event_id='evt-failed' WHERE so.order_id=$1",[failedId]);
    assert.equal(failed.rows[0].attempt_status,"Failed");
    assert.equal(failed.rows[0].outbox_status,"Failed");
    assert.equal(failed.rows[0].event_status,"Processed");
    const after=await pool.query("SELECT o.status,w.balance FROM orders o JOIN wallets w ON w.customer_id=o.customer_id WHERE o.id=$1",[failedId]);
    assert.equal(after.rows[0].status,"Rejected");
    assert.equal(Number(after.rows[0].balance),17000);
    for(const eventId of ["evt-failed-replay-1","evt-failed-replay-2"]){
      await pool.query("INSERT INTO supplier_webhook_events(event_id,event_type,payload,status) VALUES($1,'order.failed',$2::jsonb,'Pending')",[eventId,JSON.stringify({id:eventId,type:"order.failed",data:{order_id:"pkt-failed",reference:"mmgs-"+failedId+"-"+providerId}})]);
    }
    const results=await Promise.all([processNextPacketUpWebhookEvent(pool),processNextPacketUpWebhookEvent(pool)]);
    assert.ok(results.every(x=>x.reason==="order_already_terminal"));
    const replay=await pool.query("SELECT w.balance,(SELECT count(*) FROM order_refund_ledger WHERE order_id=$1)::int ledger_count,(SELECT count(*) FROM wallet_transactions WHERE reference_id=$2 AND transaction_type='REFUND')::int refund_count FROM wallets w WHERE customer_id=1",[failedId,"ORDER_REFUND:"+failedId]);
    assert.equal(Number(replay.rows[0].balance),17000);
    assert.equal(replay.rows[0].ledger_count,1);
    assert.equal(replay.rows[0].refund_count,1);

    const backup=await pool.query("INSERT INTO supplier_providers(code) VALUES('HEXZ') RETURNING id");
    const backupId=backup.rows[0].id;
    const multi=await pool.query("INSERT INTO orders(status,customer_id) VALUES('Processing',1) RETURNING id");
    const multiId=multi.rows[0].id;
    const payload={orderId:multiId,suppliers:[{providerId,providerCode:"PACKETUP",supplierPackageCode:"p-12"},{providerId:backupId,providerCode:"HEXZ",supplierPackageCode:"h-12"}]};
    await pool.query("INSERT INTO supplier_orders(order_id,provider_id,idempotency_key,supplier_order_id,status) VALUES($1,$2,$3,'pkt-multi','Submitted')",[multiId,providerId,"mmgs-"+multiId+"-"+providerId]);
    await pool.query("INSERT INTO supplier_order_outbox(order_id,status,supplier_order_id,payload) VALUES($1,'Completed','pkt-multi',$2::jsonb)",[multiId,JSON.stringify(payload)]);
    for(const eventId of ["evt-primary-failed","evt-primary-replay"]){
      await pool.query("INSERT INTO supplier_webhook_events(event_id,event_type,payload,status) VALUES($1,'order.failed',$2::jsonb,'Pending')",[eventId,JSON.stringify({id:eventId,type:"order.failed",data:{order_id:"pkt-multi",reference:"mmgs-"+multiId+"-"+providerId}})]);
    }
    assert.deepEqual(await processNextPacketUpWebhookEvent(pool),{status:"failed",orderId:multiId,retryQueued:true});
    assert.equal((await processNextPacketUpWebhookEvent(pool)).reason,"failure_already_recorded");
    const pending=await pool.query("SELECT o.status order_status,ob.status outbox_status,ob.supplier_order_id,(SELECT count(*) FROM order_refund_ledger WHERE order_id=$1)::int AS refunds FROM orders o JOIN supplier_order_outbox ob ON ob.order_id=o.id WHERE o.id=$1",[multiId]);
    assert.deepEqual(pending.rows[0],{order_status:"Processing",outbox_status:"Pending",supplier_order_id:null,refunds:0});
  } finally {
    if (pool) await pool.end();
    try { await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await adminPool.end(); }
  }
});
