"use strict";
const crypto=require("node:crypto"),fs=require("node:fs"),path=require("node:path");
function hashWalletOrderRequest(payload){
 if(!payload||typeof payload!=="object"||Array.isArray(payload))throw new TypeError("A normalized wallet order payload is required");
 return crypto.createHash("sha256").update(JSON.stringify({gameId:Number(payload.gameId),packageId:Number(payload.packageId),playerId:String(payload.playerId||""),serverId:payload.serverId==null?null:String(payload.serverId)}),"utf8").digest("hex");
}
async function ensureWalletOrderIdempotencySchema(pool){
 if(!pool||typeof pool.connect!=="function")throw new TypeError("A PostgreSQL pool is required");
 const sql=fs.readFileSync(path.join(__dirname,"migrations","0006_wallet_order_idempotency.sql"),"utf8");
 const client=await pool.connect();
 try{await client.query("BEGIN");await client.query("SET LOCAL lock_timeout='5s'");await client.query("SET LOCAL statement_timeout='30s'");await client.query("SELECT pg_advisory_xact_lock(74125,7)");await client.query(sql);await client.query("COMMIT");}
 catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;}
 finally{client.release();}
}
module.exports={hashWalletOrderRequest,ensureWalletOrderIdempotencySchema};
