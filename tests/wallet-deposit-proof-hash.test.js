"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {Client,Pool}=require("pg");
const { assertDisposableTestDatabase } = require("./test-database-safety");
if (process.env.DATABASE_URL) assertDisposableTestDatabase(process.env.DATABASE_URL, "customer_order_privacy_test");
const {hashProofBuffer,ensureWalletDepositProofHashSchema}=require("../wallet-deposit-proof-hash");

test("proof SHA-256 helper is deterministic and content-sensitive",()=>{
 const a=Buffer.from("synthetic-proof-a"),b=Buffer.from("synthetic-proof-b");
 assert.equal(hashProofBuffer(a),hashProofBuffer(Buffer.from("synthetic-proof-a")));
 assert.notEqual(hashProofBuffer(a),hashProofBuffer(b));
});

test("proof digest migration preserves legacy nulls and rejects duplicate hashes globally",{
 skip:!process.env.DATABASE_URL&&"DATABASE_URL is required for PostgreSQL migration coverage",timeout:30000
},async()=>{
 const schema="deposit_proof_hash_"+crypto.randomBytes(8).toString("hex"),admin=new Client({connectionString:process.env.DATABASE_URL});
 let pool,connected=false;
 try{
  await admin.connect();connected=true;await admin.query('CREATE SCHEMA "'+schema+'"');
  pool=new Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:5000,query_timeout:10000,options:"-c search_path="+schema});
  await pool.query("CREATE TABLE wallet_deposits(id BIGSERIAL PRIMARY KEY,proof_file TEXT)");
  await pool.query("INSERT INTO wallet_deposits(proof_file) VALUES('legacy-a'),('legacy-b')");
  await ensureWalletDepositProofHashSchema(pool);
  await ensureWalletDepositProofHashSchema(pool);
  const legacy=await pool.query("SELECT COUNT(*)::int AS count FROM wallet_deposits WHERE proof_sha256 IS NULL");
  assert.equal(legacy.rows[0].count,2,"existing proof rows remain untouched and nullable");
  const hash=hashProofBuffer(Buffer.from("synthetic-same-proof"));
  await pool.query("INSERT INTO wallet_deposits(proof_file,proof_sha256) VALUES('new-proof-a',$1)",[hash]);
  await assert.rejects(
   pool.query("INSERT INTO wallet_deposits(proof_file,proof_sha256) VALUES('new-proof-b',$1)",[hash]),
   error=>error.code==="23505"&&error.constraint==="wallet_deposits_proof_sha256_uidx"
  );
  const indexes=await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='wallet_deposits'",[schema]);
  assert.ok(indexes.rows.some(row=>row.indexname==="wallet_deposits_proof_sha256_uidx"));
 }finally{
  await pool?.end().catch(()=>{});
  if(connected){await admin.query('DROP SCHEMA IF EXISTS "'+schema+'" CASCADE').catch(()=>{});await admin.end();}
 }
});
