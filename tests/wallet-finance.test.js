"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {REFERRAL_RATES_BPS,calculateWithdrawal}=require("../wallet-finance");

test("referral commission rates are exactly four levels totaling 1.5%",()=>{
  assert.deepEqual(REFERRAL_RATES_BPS,[100,30,15,5]);
  assert.equal(REFERRAL_RATES_BPS.reduce((a,b)=>a+b,0),150);
});

test("withdrawal fee is 5% and held total includes requested amount plus fee",()=>{
  assert.deepEqual(calculateWithdrawal("10000"),{amount:"10000",feeAmount:"500",heldAmount:"10500"});
});

test("withdrawal fee rounds up to a whole MMK without undercharging",()=>{
  assert.deepEqual(calculateWithdrawal("10001"),{amount:"10001",feeAmount:"501",heldAmount:"10502"});
});

test("withdrawal accepts the inclusive 5,000 to 1,000,000 MMK limits",()=>{
  assert.equal(calculateWithdrawal("5000").amount,"5000");
  assert.equal(calculateWithdrawal("1000000").amount,"1000000");
});

test("withdrawal rejects amounts below 5,000 or above 1,000,000 MMK",()=>{
  for(const value of ["4999","1000001"]) {
    assert.throws(()=>calculateWithdrawal(value),e=>e.code==="WITHDRAWAL_AMOUNT_OUT_OF_RANGE");
  }
});

test("withdrawal rejects zero, negative, fractional, unsafe and malformed amounts",()=>{
  for(const value of ["0","-1","1.5","abc","01","1000000000000",""]) {
    assert.throws(()=>calculateWithdrawal(value),e=>e.code==="INVALID_WITHDRAWAL_AMOUNT");
  }
});

function mockPool({balance="20000",withdrawal={id:"7",customer_id:4,payout_amount:"10000",fee_amount:"500",total_debit:"10500",payment_method:"KBZPay",status:"Pending"}}={}){
 const calls=[];
 const client={
  async query(sql,values=[]){
   const q=String(sql).replace(/\\s+/g," ").trim();calls.push({q,values});
   if(q==="BEGIN"||q==="COMMIT"||q==="ROLLBACK")return {rowCount:0,rows:[]};
   if(q.startsWith("INSERT INTO wallets"))return {rowCount:1,rows:[]};
   if(q.startsWith("SELECT balance FROM wallets"))return {rowCount:1,rows:[{balance}]};
   if(q.startsWith("UPDATE wallets SET balance=balance-"))return BigInt(balance)>=BigInt(values[0])?{rowCount:1,rows:[{balance:String(BigInt(balance)-BigInt(values[0]))}]}:{rowCount:0,rows:[]};
   if(q.startsWith("INSERT INTO wallet_withdrawals"))return {rowCount:1,rows:[{id:7,amount:values[1],fee_amount:values[2],held_amount:values[3],status:"Pending"}]};
   if(q.startsWith("INSERT INTO wallet_transactions"))return {rowCount:1,rows:[]};
   if(q.startsWith("SELECT * FROM wallet_withdrawals"))return withdrawal?{rowCount:1,rows:[withdrawal]}:{rowCount:0,rows:[]};
   if(q.startsWith("UPDATE wallets SET balance=balance+"))return {rowCount:1,rows:[]};
   if(q.startsWith("UPDATE wallet_withdrawals SET status=")){withdrawal.status=values[0];return {rowCount:1,rows:[{id:7,status:values[0],amount:"10000",fee_amount:"500",held_amount:"10500"}]};}
   throw new Error("Unexpected SQL: "+q);
  },
  release(){calls.push({q:"RELEASE",values:[]});}
 };
 return {calls,connect:async()=>client};
}

test("withdrawal request atomically holds requested amount plus fee",async()=>{
 const {createWithdrawalRequest}=require("../wallet-finance");
 const pool=mockPool({balance:"20000"});
 const result=await createWithdrawalRequest(pool,{customerId:4,amount:"10000",paymentMethod:"KBZPay",phoneNumber:"0912345678",accountName:"Test Account"});
 assert.deepEqual(result,{withdrawalId:7,amount:"10000",feeAmount:"500",heldAmount:"10500",balance:"9500"});
 assert.ok(pool.calls.some(x=>x.q.startsWith("UPDATE wallets SET balance=balance-")&&x.values[0]==="10500"));
 assert.ok(pool.calls.some(x=>x.q.startsWith("INSERT INTO wallet_transactions")&&x.q.includes("WITHDRAWAL_DEBIT")&&x.values[1]==="10500"));
 assert.equal(pool.calls.at(-2).q,"COMMIT");
});

test("invalid withdrawal payout method is rejected before opening a DB connection",async()=>{
 const {createWithdrawalRequest}=require("../wallet-finance");let connected=false;
 const pool={connect:async()=>{connected=true;throw new Error("should not connect");}};
 await assert.rejects(createWithdrawalRequest(pool,{customerId:4,amount:"5000",paymentMethod:"Other",phoneNumber:"0912345678",accountName:"Test"}),e=>e.code==="INVALID_WITHDRAWAL_METHOD");
 assert.equal(connected,false);
});

test("withdrawal idempotency keys must be UUID v4 before opening a DB connection",async()=>{
 const {createWithdrawalRequest}=require("../wallet-finance");
 let connected=false;
 const pool={connect:async()=>{connected=true;throw new Error("should not connect");}};
 await assert.rejects(
  createWithdrawalRequest(pool,{customerId:4,amount:"5000",paymentMethod:"KBZPay",phoneNumber:"0912345678",accountName:"Test",requestKey:"not-a-uuid"}),
  error=>error.code==="INVALID_IDEMPOTENCY_KEY"
 );
 assert.equal(connected,false);
});

test("insufficient withdrawal balance rolls back before creating a request",async()=>{
 const {createWithdrawalRequest}=require("../wallet-finance");
 const pool=mockPool({balance:"10499"});
 await assert.rejects(createWithdrawalRequest(pool,{customerId:4,amount:"10000",paymentMethod:"WavePay",phoneNumber:"0912345678",accountName:"Test"}),e=>e.code==="INSUFFICIENT_BALANCE");
 assert.ok(pool.calls.some(x=>x.q==="ROLLBACK"));
 assert.equal(pool.calls.some(x=>x.q.startsWith("INSERT INTO wallet_withdrawals")),false);
});

test("withdrawal review rejects any status other than Completed or Rejected before opening a DB connection",async()=>{
 const {reviewWithdrawal}=require("../wallet-finance");
 let connected=false;
 const pool={connect:async()=>{connected=true;throw new Error("should not connect");}};
 await assert.rejects(reviewWithdrawal(pool,{withdrawalId:7,status:"Pending"}),e=>e.code==="INVALID_WITHDRAWAL_STATUS");
 await assert.rejects(reviewWithdrawal(pool,{withdrawalId:7,status:"Approved"}),e=>e.code==="INVALID_WITHDRAWAL_STATUS");
 assert.equal(connected,false);
});

test("rejected withdrawal refunds the entire held amount including fee",async()=>{
 const {reviewWithdrawal}=require("../wallet-finance");
 const pool=mockPool();
 const result=await reviewWithdrawal(pool,{withdrawalId:7,status:"Rejected",rejectionReason:"Account mismatch"});
 assert.equal(result.status,"Rejected");
 assert.ok(pool.calls.some(x=>x.q.startsWith("UPDATE wallets SET balance=balance+")&&x.values[0]==="10500"));
 assert.ok(pool.calls.some(x=>x.q.startsWith("INSERT INTO wallet_transactions")&&x.values[1]==="10500"&&x.values[2]==="WITHDRAWAL_REFUND:7"));
});

test("rejected withdrawal can refund the held amount only once",async()=>{
 const {reviewWithdrawal}=require("../wallet-finance");
 const pool=mockPool();
 await reviewWithdrawal(pool,{withdrawalId:7,status:"Rejected",rejectionReason:"First review"});
 await assert.rejects(
  reviewWithdrawal(pool,{withdrawalId:7,status:"Rejected",rejectionReason:"Duplicate review"}),
  error=>error.code==="WITHDRAWAL_ALREADY_REVIEWED"
 );
 assert.equal(pool.calls.filter(x=>x.q.startsWith("UPDATE wallets SET balance=balance+")).length,1);
 assert.equal(pool.calls.filter(x=>x.q.startsWith("INSERT INTO wallet_transactions")&&x.values[2]==="WITHDRAWAL_REFUND:7").length,1);
});

test("legacy withdrawal with unknown payout method cannot be marked Completed",async()=>{
 const {reviewWithdrawal}=require("../wallet-finance");
 const pool=mockPool({withdrawal:{
  id:"7",customer_id:4,payout_amount:"5000",fee_amount:"250",total_debit:"5250",
  payment_method:null,status:"Pending"
 }});
 await assert.rejects(
  reviewWithdrawal(pool,{withdrawalId:7,status:"Completed"}),
  error=>error.code==="WITHDRAWAL_PAYMENT_METHOD_UNKNOWN"
 );
 assert.equal(pool.calls.some(x=>x.q.startsWith("UPDATE wallet_withdrawals SET status=")),false);
 assert.equal(pool.calls.some(x=>x.q.startsWith("UPDATE wallets SET balance=balance+")),false);
 assert.ok(pool.calls.some(x=>x.q==="ROLLBACK"));
});

test("completed withdrawal is final and does not refund held balance",async()=>{
 const {reviewWithdrawal}=require("../wallet-finance");
 const pool=mockPool();
 const result=await reviewWithdrawal(pool,{withdrawalId:7,status:"Completed"});
 assert.equal(result.status,"Completed");
 assert.equal(pool.calls.some(x=>x.q.startsWith("UPDATE wallets SET balance=balance+")),false);
 assert.equal(pool.calls.some(x=>x.q.includes("WITHDRAWAL_REFUND")),false);
});

test("four-level referral rewards credit exact amounts for each ancestor",async()=>{
 const {creditReferralRewards}=require("../wallet-finance");
 const calls=[];
 const client={async query(sql,values=[]){
  const q=String(sql).replace(/\s+/g," ").trim();calls.push({q,values});
  if(q.startsWith("WITH RECURSIVE referral_chain"))return {rowCount:4,rows:[
   {customer_id:11,level:1},{customer_id:12,level:2},{customer_id:13,level:3},{customer_id:14,level:4}
  ]};
  if(q.startsWith("SELECT 1 FROM wallet_transactions"))return {rowCount:0,rows:[]};
  if(q.startsWith("INSERT INTO wallets"))return {rowCount:1,rows:[]};
  if(q.startsWith("UPDATE wallets SET balance=balance+"))return {rowCount:1,rows:[]};
  if(q.startsWith("INSERT INTO wallet_transactions"))return {rowCount:1,rows:[]};
  throw new Error("Unexpected SQL: "+q);
 }};
 await creditReferralRewards(client,{depositId:88,customerId:20,depositAmount:"100000"});
 const rewards=calls.filter(c=>c.q.startsWith("INSERT INTO wallet_transactions")).map(c=>({customerId:c.values[0],amount:c.values[1],reference:c.values[2]}));
 assert.deepEqual(rewards,[
  {customerId:11,amount:"1000",reference:"REFERRAL:88:L1:11"},
  {customerId:12,amount:"300",reference:"REFERRAL:88:L2:12"},
  {customerId:13,amount:"150",reference:"REFERRAL:88:L3:13"},
  {customerId:14,amount:"50",reference:"REFERRAL:88:L4:14"}
 ]);
});

test("referral rewards skip an ancestor if that deposit reward reference already exists",async()=>{
 const {creditReferralRewards}=require("../wallet-finance");
 const credited=[];
 const client={async query(sql,values=[]){
  const q=String(sql).replace(/\s+/g," ").trim();
  if(q.startsWith("WITH RECURSIVE referral_chain"))return {rowCount:2,rows:[{customer_id:11,level:1},{customer_id:12,level:2}]};
  if(q.startsWith("SELECT 1 FROM wallet_transactions"))return values[0]==="REFERRAL:88:L1:11"?{rowCount:1,rows:[{}]}:{rowCount:0,rows:[]};
  if(q.startsWith("INSERT INTO wallets")||q.startsWith("UPDATE wallets SET balance=balance+"))return {rowCount:1,rows:[]};
  if(q.startsWith("INSERT INTO wallet_transactions")){credited.push(values);return {rowCount:1,rows:[]};}
  throw new Error("Unexpected SQL: "+q);
 }};
 await creditReferralRewards(client,{depositId:88,customerId:20,depositAmount:"100000"});
 assert.equal(credited.length,1);
 assert.equal(credited[0][2],"REFERRAL:88:L2:12");
 assert.equal(credited[0][1],"300");
});


test("referral recursive CTE seeds its cycle path from the customers primary key",async()=>{
  const {creditReferralRewards}=require("../wallet-finance");
  let sql="";
  await creditReferralRewards({query:async statement=>{sql=String(statement);return {rowCount:0,rows:[]};}},{depositId:1,customerId:2,depositAmount:"10000"});
  assert.ok(sql.includes("ARRAY[id,referred_by_customer_id]"));
  assert.ok(!sql.includes("ARRAY[customer_id,referred_by_customer_id]"));
});

test("withdrawal rejection refunds the full held amount to Wallet for both KBZPay and WavePay",async()=>{
 const {createWithdrawalRequest,reviewWithdrawal}=require("../wallet-finance");
 for(const paymentMethod of ["KBZPay","WavePay"]){
  const pool=mockPool({balance:"20000"});
  const request=await createWithdrawalRequest(pool,{
   customerId:4,amount:"10000",paymentMethod,phoneNumber:"0912345678",accountName:"Synthetic "+paymentMethod
  });
  assert.equal(request.feeAmount,"500");
  assert.equal(request.heldAmount,"10500");
  const insert=pool.calls.find(x=>x.q.startsWith("INSERT INTO wallet_withdrawals"));
  assert.equal(insert.values[4],paymentMethod,"Payout channel should be recorded without changing the refund destination");
  await reviewWithdrawal(pool,{withdrawalId:7,status:"Rejected",rejectionReason:"Synthetic rejection"});
  assert.ok(pool.calls.some(x=>x.q.startsWith("UPDATE wallets SET balance=balance+")&&x.values[0]==="10500"),
   paymentMethod+" rejection must return amount plus fee to Wallet Amount");
  assert.ok(pool.calls.some(x=>x.q.startsWith("INSERT INTO wallet_transactions")&&
   x.q.includes("WITHDRAWAL_REFUND")&&x.values[1]==="10500"&&x.values[2]==="WITHDRAWAL_REFUND:7"),
   paymentMethod+" rejection must record the full Wallet refund");
 }
});

test("wallet reference migration bounds startup lock and statement waits before acquiring its advisory lock",async()=>{
 const {ensureWalletTransactionReferenceSchema}=require("../wallet-finance");
 const calls=[];
 const client={
  async query(sql){calls.push(String(sql));return {rows:[],rowCount:0};},
  release(){}
 };
 await ensureWalletTransactionReferenceSchema({connect:async()=>client});
 assert.ok(calls.indexOf("BEGIN")>=0);
 assert.ok(calls.indexOf("SET LOCAL lock_timeout='5s'")<calls.indexOf("SELECT pg_advisory_xact_lock(74125, 4)"));
 assert.ok(calls.indexOf("SET LOCAL statement_timeout='120s'")<calls.indexOf("SELECT pg_advisory_xact_lock(74125, 4)"));
 assert.ok(calls.indexOf("SET LOCAL lock_timeout='5s'")<calls.indexOf((await require("node:fs/promises").readFile(require("node:path").join(__dirname,"..","migrations","0004_wallet_transaction_reference_unique.sql"),"utf8")).trim());
 assert.equal(calls.at(-1),"COMMIT");
});
