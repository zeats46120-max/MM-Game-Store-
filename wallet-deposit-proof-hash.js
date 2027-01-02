"use strict";
const crypto=require("node:crypto");
const fs=require("node:fs/promises");
const path=require("node:path");
function hashProofBuffer(buffer){
 if(!Buffer.isBuffer(buffer))throw new TypeError("Proof content must be a Buffer");
 return crypto.createHash("sha256").update(buffer).digest("hex");
}
async function ensureWalletDepositProofHashSchema(pool){
 if(!pool||typeof pool.connect!=="function")throw new TypeError("A PostgreSQL pool is required");
 const sql=await fs.readFile(path.join(__dirname,"migrations","0007_wallet_deposit_proof_sha256.sql"),"utf8");
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  await client.query("SET LOCAL lock_timeout='5s'");
  await client.query("SET LOCAL statement_timeout='30s'");
  await client.query("SELECT pg_advisory_xact_lock(74125,8)");
  await client.query(sql);
  await client.query("COMMIT");
 }catch(error){await client.query("ROLLBACK").catch(()=>{});throw error;}
 finally{client.release();}
}
module.exports={hashProofBuffer,ensureWalletDepositProofHashSchema};
