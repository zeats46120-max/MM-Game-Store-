"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {Client,Pool}=require("pg");
const { assertDisposableTestDatabase } = require("./test-database-safety");
if (process.env.DATABASE_URL) assertDisposableTestDatabase(process.env.DATABASE_URL, "customer_order_privacy_test");
const {hashWalletOrderRequest,ensureWalletOrderIdempotencySchema}=require("../wallet-order-idempotency");
test("wallet order request fingerprints are deterministic and payload-specific",()=>{
 const p={gameId:1,packageId:2,playerId:"player",serverId:null};
 assert.equal(hashWalletOrderRequest(p),hashWalletOrderRequest({...p}));
 assert.notEqual(hashWalletOrderRequest(p),hashWalletOrderRequest({...p,playerId:"other"}));
});
test("wallet order idempotency schema serializes concurrent retries per customer",{
 skip:!process.env.DATABASE_URL&&"DATABASE_URL is required for PostgreSQL migration coverage",timeout:30000
},async()=>{
 const schema="wallet_order_idem_"+crypto.randomBytes(8).toString("hex"),admin=new Client({connectionString:process.env.DATABASE_URL});
 let pool,connected=false;
 try{
  await admin.connect();connected=true;await admin.query('CREATE SCHEMA "'+schema+'"');
  pool=new Pool({connectionString:process.env.DATABASE_URL,max:3,connectionTimeoutMillis:5000,query_timeout:10000,options:"-c search_path="+schema});
  await pool.query("CREATE TABLE customers(id BIGINT PRIMARY KEY); CREATE TABLE orders(id BIGINT PRIMARY KEY); INSERT INTO customers VALUES(701),(702); INSERT INTO orders VALUES(901)");
  await ensureWalletOrderIdempotencySchema(pool);
  const key="c1f1e8e2-9b1d-4d90-8d6c-4f57f2a1c701",payload={gameId:4,packageId:9,playerId:"synthetic-player",serverId:null},hash=hashWalletOrderRequest(payload);
  const first=await pool.connect(),second=await pool.connect();
  try{
   await first.query("BEGIN");
   const inserted=await first.query("INSERT INTO wallet_order_idempotency(customer_id,request_key,request_hash) VALUES(701,$1,$2) ON CONFLICT(customer_id,request_key) DO NOTHING RETURNING request_key",[key,hash]);
   assert.equal(inserted.rowCount,1);
   await second.query("BEGIN");
   const retryPromise=second.query("INSERT INTO wallet_order_idempotency(customer_id,request_key,request_hash) VALUES(701,$1,$2) ON CONFLICT(customer_id,request_key) DO NOTHING RETURNING request_key",[key,hash]);
   await new Promise(resolve=>setTimeout(resolve,40));
   await first.query("UPDATE wallet_order_idempotency SET order_id=901,balance_after=12000 WHERE customer_id=701 AND request_key=$1",[key]);
   await first.query("COMMIT");
   const retry=await retryPromise;assert.equal(retry.rowCount,0);
   const prior=await second.query("SELECT request_hash,order_id,balance_after FROM wallet_order_idempotency WHERE customer_id=701 AND request_key=$1 FOR UPDATE",[key]);
   assert.equal(prior.rows[0].request_hash.trim(),hash);assert.equal(String(prior.rows[0].order_id),"901");assert.equal(String(prior.rows[0].balance_after),"12000");
   await second.query("COMMIT");
   const changedHash=hashWalletOrderRequest({...payload,playerId:"different-player"});
   const changed=await pool.query("INSERT INTO wallet_order_idempotency(customer_id,request_key,request_hash) VALUES(701,$1,$2) ON CONFLICT(customer_id,request_key) DO NOTHING RETURNING request_key",[key,changedHash]);
   assert.equal(changed.rowCount,0);
   const mismatch=await pool.query("SELECT request_hash FROM wallet_order_idempotency WHERE customer_id=701 AND request_key=$1",[key]);
   assert.notEqual(mismatch.rows[0].request_hash.trim(),changedHash);
   const other=await pool.query("INSERT INTO wallet_order_idempotency(customer_id,request_key,request_hash) VALUES(702,$1,$2) RETURNING customer_id",[key,hash]);
   assert.equal(other.rowCount,1);
  }finally{
   await first.query("ROLLBACK").catch(()=>{});await second.query("ROLLBACK").catch(()=>{});first.release();second.release();
  }
 }finally{
  await pool?.end().catch(()=>{});
  if(connected){await admin.query('DROP SCHEMA IF EXISTS "'+schema+'" CASCADE').catch(()=>{});await admin.end();}
 }
});
test("wallet order route and customer UI require and reuse idempotency keys",()=>{
 const fs=require("node:fs"),path=require("node:path");
 const server=fs.readFileSync(path.join(__dirname,"..","server.pg.js"),"utf8"),ui=fs.readFileSync(path.join(__dirname,"..","public","js","customer-page.js"),"utf8");
 assert.match(server,/app\.post\("\/api\/orders",customer,async\(q,s\)=>\{[\s\S]*?Idempotency-Key/);
 assert.match(server,/INSERT INTO wallet_order_idempotency[\s\S]*?ON CONFLICT\(customer_id,request_key\) DO NOTHING/);
 assert.match(server,/SET order_id=\$3,balance_after=\$4::bigint/);
 assert.match(ui,/getOrderRequestKey\(data\)/);assert.match(ui,/'Idempotency-Key':requestKey/);assert.match(ui,/sessionStorage\.setItem\(orderKeyStorage/);
});
