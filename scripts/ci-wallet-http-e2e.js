"use strict";
const assert=require("node:assert/strict");
const {spawn}=require("node:child_process");
const bcrypt=require("bcryptjs");
const {Pool}=require("pg");
const crypto=require("node:crypto");
const fs=require("node:fs/promises");
const path=require("node:path");
const port=3120,base=`http://127.0.0.1:${port}`;
const adminPassword="ci-only-admin-password-123";
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:5000,query_timeout:10000,statement_timeout:10000});
async function dbQuery(sql,params){const label=String(sql).replace(/\s+/g," ").slice(0,100);process.stdout.write("DB START "+label+"\n");const result=await pool.query(sql,params);process.stdout.write("DB DONE "+label+" rows="+result.rowCount+"\n");return result;}
let child,output="",customerId=null,orderGameId=null,orderPackageId=null;
const testRunId=crypto.randomBytes(6).toString("hex");
const testEmail="ci-wallet-"+testRunId+"@example.invalid";
const testUsername="ci_wallet_"+testRunId;
function cookieFrom(response){
 const all=typeof response.headers.getSetCookie==="function"?response.headers.getSetCookie():[response.headers.get("set-cookie")||""];
 const item=all.find(v=>v.startsWith("connect.sid="));
 assert.ok(item,"Expected connect.sid cookie");
 return item.split(";")[0];
}
async function request(path,{method="GET",cookie,csrf,body,idempotencyKey}={}){
 process.stdout.write("HTTP START "+method+" "+path+"\n");
 const headers={};if(cookie)headers.cookie=cookie;if(csrf)headers["x-csrf-token"]=csrf;if(idempotencyKey)headers["Idempotency-Key"]=idempotencyKey;if(body!==undefined)headers["content-type"]="application/json";
 const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
 const raw=await response.text();let data;try{data=raw?JSON.parse(raw):null;}catch{data=raw;}
 process.stdout.write("HTTP DONE "+method+" "+path+" status="+response.status+"\n");
 return {response,data};
}

async function uploadRequest(path,{cookie,csrf,amount,payment,bytes}={}){
 process.stdout.write("HTTP START POST "+path+" (multipart)\n");
 const form=new FormData();
 form.append("amount",String(amount));
 form.append("payment",payment);
 form.append("proof",new Blob([bytes],{type:"image/png"}),"ci-deposit-proof.png");
 const response=await fetch(base+path,{method:"POST",headers:{cookie,"x-csrf-token":csrf},body:form,signal:AbortSignal.timeout(10000)});
 const raw=await response.text();let data;try{data=raw?JSON.parse(raw):null;}catch{data=raw;}
 process.stdout.write("HTTP DONE POST "+path+" status="+response.status+"\n");
 return {response,data};
}

async function newSession(){
 const r=await request("/api/csrf-token");assert.equal(r.response.status,200);
 return {cookie:cookieFrom(r.response),csrf:r.data.csrfToken};
}
(async()=>{
 try{
  assert.ok(process.env.DATABASE_URL,"DATABASE_URL is required");
  const hash=await bcrypt.hash(adminPassword,4);
  child=spawn(process.execPath,["server.pg.js"],{env:{...process.env,PORT:String(port),NODE_ENV:"test",SESSION_SECRET:"ci-only-session-secret-not-for-production",ADMIN_USERNAME:"Amiga",ADMIN_PASSWORD_HASH:hash,PROOF_STORAGE_DRIVER:"local"},stdio:["ignore","pipe","pipe"]});
  child.stdout.on("data",b=>output=(output+b.toString()).slice(-16000));
  child.stderr.on("data",b=>output=(output+b.toString()).slice(-16000));
  const deadline=Date.now()+60000;
  while(Date.now()<deadline&&!output.includes("MM GAME STORE PostgreSQL server ready")){
   if(child.exitCode!==null)throw new Error("Application exited early: "+child.exitCode);
   await new Promise(r=>setTimeout(r,250));
  }
  assert.ok(output.includes("MM GAME STORE PostgreSQL server ready"),"Application should finish startup");
  const unauth=await request("/api/customer/wallet/withdrawals");assert.equal(unauth.response.status,401);
  const noCsrf=await request("/api/customer/register",{method:"POST",body:{username:"bad_csrf",email:"bad-csrf@example.invalid",password:"ci-only-password"}});assert.equal(noCsrf.response.status,403);
  const registrationSession=await newSession();
  const registered=await request("/api/customer/register",{method:"POST",cookie:registrationSession.cookie,csrf:registrationSession.csrf,body:{username:testUsername,email:testEmail,password:"ci-only-customer-password"}});
  assert.equal(registered.response.status,200,"Synthetic customer registration should succeed");
  assert.equal(registered.data.ok,true);
  const customer={cookie:cookieFrom(registered.response),csrf:registered.data.csrfToken};
  const customerRow=await dbQuery("SELECT id FROM customers WHERE email=$1",[testEmail]);
  assert.equal(customerRow.rowCount,1);
  customerId=customerRow.rows[0].id;
  await dbQuery("INSERT INTO wallets(customer_id,balance) VALUES($1,20000) ON CONFLICT(customer_id) DO UPDATE SET balance=EXCLUDED.balance",[customerId]);
  const adminSession=await newSession();
  const adminLogin=await request("/api/admin/login",{method:"POST",cookie:adminSession.cookie,csrf:adminSession.csrf,body:{username:"Amiga",password:adminPassword}});
  assert.equal(adminLogin.response.status,200,"CI admin login should succeed");
  const admin={cookie:cookieFrom(adminLogin.response),csrf:adminLogin.data.csrfToken};

  // Negative authorization matrix: protected Admin reads reject anonymous and customer sessions.
  const anonymousSession=await newSession();
  const protectedReads=[
   "/api/admin/wallet/payment-settings",
   "/api/admin/wallet/withdrawals",
   "/api/admin/orders",
   "/api/admin/suppliers"
  ];
  for(const endpoint of protectedReads){
   const anonymousRead=await request(endpoint);
   assert.equal(anonymousRead.response.status,401,"Anonymous access must be denied: "+endpoint);
   const customerRead=await request(endpoint,{cookie:customer.cookie});
   assert.equal(customerRead.response.status,401,"Customer session must not access Admin data: "+endpoint);
  }
  // Valid CSRF for a non-admin session reaches the Admin authorization guard.
  const customerMutation=await request("/api/admin/wallet/withdrawals/2147483647",{
   method:"PATCH",cookie:customer.cookie,csrf:customer.csrf,body:{status:"Rejected",rejection_reason:"authorization-negative-test"}
  });
  assert.equal(customerMutation.response.status,401,"Customer session must not mutate Admin resources");
  const anonymousMutation=await request("/api/admin/wallet/withdrawals/2147483647",{
   method:"PATCH",cookie:anonymousSession.cookie,csrf:anonymousSession.csrf,body:{status:"Rejected",rejection_reason:"authorization-negative-test"}
  });
  assert.equal(anonymousMutation.response.status,401,"Anonymous session must not mutate Admin resources");
  const missingAdminCsrf=await request("/api/admin/wallet/withdrawals/2147483647",{
   method:"PATCH",cookie:admin.cookie,body:{status:"Rejected",rejection_reason:"authorization-negative-test"}
  });
  assert.equal(missingAdminCsrf.response.status,403,"Admin mutation without CSRF must be rejected");
  const invalidAdminCsrf=await request("/api/admin/wallet/withdrawals/2147483647",{
   method:"PATCH",cookie:admin.cookie,csrf:"invalid-csrf-token",body:{status:"Rejected",rejection_reason:"authorization-negative-test"}
  });
  assert.equal(invalidAdminCsrf.response.status,403,"Admin mutation with invalid CSRF must be rejected");
  process.stdout.write("Admin authorization matrix + missing/invalid CSRF negative tests: PASS\\n");
  const rejectedKey=crypto.randomUUID();
  const rejectedBody={amount:"5000",payment_method:"WavePay",phone_number:"09123456789",account_name:"CI Synthetic Reject"};
  const rejectedRequest=await request("/api/customer/wallet/withdrawals",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:rejectedKey,body:rejectedBody});
  assert.equal(rejectedRequest.response.status,201,"Authenticated withdrawal request should succeed");
  assert.equal(rejectedRequest.data.feeAmount,"250");assert.equal(rejectedRequest.data.heldAmount,"5250");assert.equal(rejectedRequest.data.balance,"14750");
  const replayedRequest=await request("/api/customer/wallet/withdrawals",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:rejectedKey,body:rejectedBody});
  assert.equal(replayedRequest.response.status,200,"Retry with the same key must replay the original withdrawal");
  assert.equal(replayedRequest.data.withdrawalId,rejectedRequest.data.withdrawalId);
  assert.equal(replayedRequest.data.balance,"14750");
  const keyMismatch=await request("/api/customer/wallet/withdrawals",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:rejectedKey,body:{...rejectedBody,amount:"6000"}});
  assert.equal(keyMismatch.response.status,409,"Reusing a key with a different payout must be rejected");
  const phoneMismatch=await request("/api/customer/wallet/withdrawals",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:rejectedKey,body:{...rejectedBody,phone_number:"09999999999"}});
  assert.equal(phoneMismatch.response.status,409,"Reusing a key with a different payout phone must be rejected");
  const accountMismatch=await request("/api/customer/wallet/withdrawals",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:rejectedKey,body:{...rejectedBody,account_name:"Different CI Account"}});
  assert.equal(accountMismatch.response.status,409,"Reusing a key with a different account name must be rejected");
  const afterMismatches=await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  assert.equal(String(afterMismatches.rows[0].balance),"14750","Mismatched retries must not debit Wallet again");
  const rejected=await request("/api/admin/wallet/withdrawals/"+rejectedRequest.data.withdrawalId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected",rejection_reason:"CI synthetic rejection"}});
  assert.equal(rejected.response.status,200,"Admin should reject pending withdrawal");assert.equal(rejected.data.status,"Rejected");
  const refunded=await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);assert.equal(String(refunded.rows[0].balance),"20000");
  const completedRequest=await request("/api/customer/wallet/withdrawals",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:crypto.randomUUID(),body:{amount:"10000",payment_method:"KBZPay",phone_number:"09123456789",account_name:"CI Synthetic Complete"}});
  assert.equal(completedRequest.response.status,201);assert.equal(completedRequest.data.feeAmount,"500");assert.equal(completedRequest.data.heldAmount,"10500");assert.equal(completedRequest.data.balance,"9500");
  const completed=await request("/api/admin/wallet/withdrawals/"+completedRequest.data.withdrawalId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Completed"}});
  assert.equal(completed.response.status,200);assert.equal(completed.data.status,"Completed");
  const duplicate=await request("/api/admin/wallet/withdrawals/"+completedRequest.data.withdrawalId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected",rejection_reason:"Must not be accepted twice"}});
  assert.equal(duplicate.response.status,409,"Reviewed withdrawal must be immutable");
  const state=await dbQuery("SELECT w.balance,x.status,x.total_debit AS held_amount FROM wallets w JOIN wallet_withdrawals x ON x.customer_id=w.customer_id WHERE w.customer_id=$1 AND x.id=$2",[customerId,completedRequest.data.withdrawalId]);
  assert.equal(state.rowCount,1);assert.equal(String(state.rows[0].balance),"9500");assert.equal(state.rows[0].status,"Completed");assert.equal(String(state.rows[0].held_amount),"10500");

  // Synthetic Deposit upload + customer/admin review E2E. Uses a tiny PNG-signature fixture only.
  const pngFixture=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
  const rejectedPngFixture=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,1]);
  const depositUpload=await uploadRequest("/api/customer/wallet/deposits",{
   cookie:customer.cookie,csrf:customer.csrf,amount:5000,payment:"KBZPay",bytes:pngFixture
  });
  assert.equal(depositUpload.response.status,200,"Customer should submit a valid synthetic deposit proof");
  assert.equal(depositUpload.data.ok,true);
  const reusedProof=await uploadRequest("/api/customer/wallet/deposits",{
   cookie:customer.cookie,csrf:customer.csrf,amount:5000,payment:"WavePay",bytes:pngFixture
  });
  assert.equal(reusedProof.response.status,409,"byte-identical proof reuse must be rejected over the authenticated HTTP route");
  const uploadedProofHash=crypto.createHash("sha256").update(pngFixture).digest("hex");
  const proofReuseCount=await dbQuery(
   "SELECT COUNT(*)::int AS count FROM wallet_deposits WHERE customer_id=$1 AND proof_sha256=$2",
   [customerId,uploadedProofHash]
  );
  assert.equal(proofReuseCount.rows[0].count,1,"a duplicate proof must not create another deposit row");
  process.stdout.write("WALLET DEPOSIT PROOF REUSE HTTP E2E: PASS\\n");
  const depositId=depositUpload.data.depositId;
  const customerDeposits=await request("/api/customer/wallet/deposits",{cookie:customer.cookie});
  assert.equal(customerDeposits.response.status,200);
  assert.ok(customerDeposits.data.some(d=>Number(d.id)===Number(depositId)&&d.status==="Pending"&&Number(d.amount)===5000));
  const adminDeposits=await request("/api/admin/wallet/deposits",{cookie:admin.cookie});
  assert.equal(adminDeposits.response.status,200,"Admin should list pending deposits");
  assert.ok(adminDeposits.data.some(d=>Number(d.id)===Number(depositId)));
  const customerProof=await request("/api/wallet/deposits/"+depositId+"/proof",{cookie:customer.cookie});
  assert.equal(customerProof.response.status,200,"Customer should view own private proof");
  const completedDeposit=await request("/api/admin/wallet/deposits/"+depositId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Completed"}});
  assert.equal(completedDeposit.response.status,200);
  assert.equal(completedDeposit.data.status,"Completed");
  const depositWallet=await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  assert.equal(String(depositWallet.rows[0].balance),"14500","Completed deposit should credit exactly 5000 MMK");
  const depositTx=await dbQuery("SELECT transaction_type,amount FROM wallet_transactions WHERE customer_id=$1 AND deposit_id=$2",[customerId,depositId]);
  assert.deepEqual(depositTx.rows.map(x=>[x.transaction_type,String(x.amount)]),[["DEPOSIT","5000"]]);
  const duplicateDeposit=await request("/api/admin/wallet/deposits/"+depositId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected"}});
  assert.equal(duplicateDeposit.response.status,409,"Reviewed deposit must not be reviewed twice");

  const rejectedUpload=await uploadRequest("/api/customer/wallet/deposits",{
   cookie:customer.cookie,csrf:customer.csrf,amount:5000,payment:"WavePay",bytes:rejectedPngFixture
  });
  assert.equal(rejectedUpload.response.status,200);
  const rejectedDeposit=await request("/api/admin/wallet/deposits/"+rejectedUpload.data.depositId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected"}});
  assert.equal(rejectedDeposit.response.status,200);
  assert.equal(rejectedDeposit.data.status,"Rejected");
  const afterRejected=await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  assert.equal(String(afterRejected.rows[0].balance),"14500","Rejected deposit must not credit wallet");
  const rejectedDepositTx=await dbQuery("SELECT id FROM wallet_transactions WHERE customer_id=$1 AND deposit_id=$2",[customerId,rejectedUpload.data.depositId]);
  assert.equal(rejectedDepositTx.rowCount,0,"Rejected deposit must not create a Wallet credit transaction");
  const duplicateRejectedDeposit=await request("/api/admin/wallet/deposits/"+rejectedUpload.data.depositId,{method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Completed"}});
  assert.equal(duplicateRejectedDeposit.response.status,409,"Rejected deposit must remain terminal and cannot be credited later");
  const rejectedDepositState=await dbQuery("SELECT status FROM wallet_deposits WHERE id=$1",[rejectedUpload.data.depositId]);
  assert.equal(rejectedDepositState.rows[0].status,"Rejected");
  const stillNoRejectedCredit=await dbQuery("SELECT id FROM wallet_transactions WHERE customer_id=$1 AND deposit_id=$2",[customerId,rejectedUpload.data.depositId]);
  assert.equal(stillNoRejectedCredit.rowCount,0,"A later duplicate review must not create a deposit credit");

  // The privacy regression test intentionally leaves a minimal legacy-shaped
  // games/packages schema in this disposable DB. Add only fields needed by the
  // Wallet-order endpoint before inserting synthetic catalog fixtures.
  await dbQuery("ALTER TABLE games ADD COLUMN IF NOT EXISTS name TEXT, ADD COLUMN IF NOT EXISTS active INTEGER NOT NULL DEFAULT 1");
  await dbQuery("ALTER TABLE packages ADD COLUMN IF NOT EXISTS game_id INTEGER, ADD COLUMN IF NOT EXISTS title TEXT, ADD COLUMN IF NOT EXISTS active INTEGER NOT NULL DEFAULT 1");

  // Synthetic Wallet game-order retry E2E. Both HTTP requests share one key,
  // including the concurrent case where the first response may be delayed/lost.
  const gameFixture=await dbQuery(
    "INSERT INTO games(name,active) VALUES($1,1) RETURNING id",
    ["CI Idempotency Game "+testRunId]
  );
  orderGameId=gameFixture.rows[0].id;
  const packageFixture=await dbQuery(
    "INSERT INTO packages(game_id,title,price,active) VALUES($1,$2,1000,1) RETURNING id",
    [orderGameId,"CI Idempotency Package "+testRunId]
  );
  orderPackageId=packageFixture.rows[0].id;
  const walletBeforeIdem=await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  const walletBalanceBeforeIdem=BigInt(String(walletBeforeIdem.rows[0].balance));
  const orderKey=crypto.randomUUID();
  const orderBody={gameId:orderGameId,packageId:orderPackageId,playerId:"ci-idempotency-player",serverId:""};
  const orderRetries=await Promise.all([
    request("/api/orders",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:orderKey,body:orderBody}),
    request("/api/orders",{method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:orderKey,body:orderBody})
  ]);
  assert.deepEqual(orderRetries.map(x=>x.response.status).sort(),[200,201],
    "concurrent retries must produce one new order and one replay response");
  assert.equal(new Set(orderRetries.map(x=>String(x.data.orderId))).size,1,
    "concurrent retries must return the same order ID");
  assert.equal(orderRetries.filter(x=>x.data.replayed===true).length,1);
  assert.equal(orderRetries.filter(x=>x.data.replayed===false).length,1);
  assert.equal(new Set(orderRetries.map(x=>String(x.data.balance))).size,1,
    "replayed response must return the original post-debit balance");
  assert.equal(String(orderRetries[0].data.balance),String(walletBalanceBeforeIdem-1000n));
  const mismatchedOrderRetry=await request("/api/orders",{
    method:"POST",cookie:customer.cookie,csrf:customer.csrf,idempotencyKey:orderKey,
    body:{...orderBody,playerId:"different-ci-player"}
  });
  assert.equal(mismatchedOrderRetry.response.status,409,
    "same key with changed player ID must be rejected");
  const orderCount=await dbQuery("SELECT COUNT(*)::int AS count FROM orders WHERE customer_id=$1 AND id=$2",
    [customerId,orderRetries[0].data.orderId]);
  assert.equal(orderCount.rows[0].count,1,"only one game order may be created");
  const purchaseLedger=await dbQuery(
    "SELECT COUNT(*)::int AS count FROM wallet_transactions WHERE customer_id=$1 AND transaction_type='PURCHASE' AND reference_id=$2",
    [customerId,String(orderRetries[0].data.orderId)]
  );
  assert.equal(purchaseLedger.rows[0].count,1,"only one purchase debit may be recorded");
  const orderWalletAfter=await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  assert.equal(String(orderWalletAfter.rows[0].balance),String(walletBalanceBeforeIdem-1000n),
    "same-key retry must debit Wallet exactly once");
  process.stdout.write("WALLET GAME ORDER IDEMPOTENCY HTTP E2E: PASS\\n");
  process.stdout.write("Concurrent same-key retry = one order/one debit; changed-payload replay = HTTP 409: PASS\\n");

  // Synthetic legacy order rejection E2E: external payments must never credit the in-app wallet.
  const orderWalletBefore = await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  const externalBaseline = String(orderWalletBefore.rows[0].balance);
  for (const payment of ["KBZPay","WavePay"]) {
    const externalOrder = await dbQuery(
      `INSERT INTO orders(customer_id,game_name,package_name,price,player_id,server_id,payment,status)
       VALUES($1,'CI Test Game','CI External Order',7500,'ci-player','ci-server',$2,'Pending')
       RETURNING id`,
      [customerId,payment],
    );
    const rejectedExternal = await request("/api/admin/orders/"+externalOrder.rows[0].id,{
      method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected"}
    });
    assert.equal(rejectedExternal.response.status,200,"Admin should reject pending "+payment+" order");
    assert.equal(rejectedExternal.data.refunded,false,payment+" order must not report wallet refund");
    assert.equal(rejectedExternal.data.refund_mode,"manual_external",payment+" order must require manual external refund");
    const externalAfter = await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
    assert.equal(String(externalAfter.rows[0].balance),externalBaseline,payment+" rejection must not credit wallet");
    const externalRefundTx = await dbQuery(
      "SELECT id FROM wallet_transactions WHERE customer_id=$1 AND reference_id=$2",
      [customerId,"ORDER_REFUND:"+externalOrder.rows[0].id],
    );
    assert.equal(externalRefundTx.rowCount,0,payment+" rejection must not create wallet REFUND transaction");
  }

  // Wallet-paid order rejection must credit exactly once; repeated review is blocked.
  const walletOrderPrice = 6000;
  const walletOrder = await dbQuery(
    `INSERT INTO orders(customer_id,game_name,package_name,price,player_id,server_id,payment,status)
     VALUES($1,'CI Test Game','CI Wallet Order',$2,'ci-player','ci-server','Wallet','Pending')
     RETURNING id`,
    [customerId,walletOrderPrice],
  );
  const rejectedWalletOrder = await request("/api/admin/orders/"+walletOrder.rows[0].id,{
    method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected"}
  });
  assert.equal(rejectedWalletOrder.response.status,200);
  assert.equal(rejectedWalletOrder.data.refunded,true);
  assert.equal(rejectedWalletOrder.data.refund_mode,"wallet");
  const walletAfterReject = await dbQuery("SELECT balance FROM wallets WHERE customer_id=$1",[customerId]);
  assert.equal(String(walletAfterReject.rows[0].balance),String(BigInt(externalBaseline)+BigInt(walletOrderPrice)));
  const walletRefundTx = await dbQuery(
    "SELECT transaction_type,amount FROM wallet_transactions WHERE customer_id=$1 AND reference_id=$2",
    [customerId,"ORDER_REFUND:"+walletOrder.rows[0].id],
  );
  assert.deepEqual(walletRefundTx.rows.map(x=>[x.transaction_type,String(x.amount)]),[["REFUND",String(walletOrderPrice)]]);
  const duplicateWalletReject = await request("/api/admin/orders/"+walletOrder.rows[0].id,{
    method:"PATCH",cookie:admin.cookie,csrf:admin.csrf,body:{status:"Rejected"}
  });
  assert.equal(duplicateWalletReject.response.status,409,"Rejected wallet order must not be refunded twice");
  const walletRefundTxAfterDuplicate = await dbQuery(
    "SELECT id FROM wallet_transactions WHERE customer_id=$1 AND reference_id=$2",
    [customerId,"ORDER_REFUND:"+walletOrder.rows[0].id],
  );
  assert.equal(walletRefundTxAfterDuplicate.rowCount,1,"Wallet order must have exactly one refund transaction");
  process.stdout.write("LEGACY ORDER REJECTION HTTP E2E: PASS\\n");
  process.stdout.write("KBZPay/WavePay reject = no wallet credit; Wallet reject = exact one-time refund; duplicate reject blocked: PASS\\n");

  process.stdout.write("AUTHENTICATED CUSTOMER + ADMIN DEPOSIT HTTP E2E: PASS\n");
  process.stdout.write("Multipart proof upload, customer history, admin queue, private proof, completed credit, rejected no-credit, duplicate-review protection: PASS\n");

  process.stdout.write("AUTHENTICATED CUSTOMER + ADMIN WITHDRAWAL HTTP E2E: PASS\n");
  process.stdout.write("CSRF, session cookies, 5% fee, full rejection refund, completion finality, duplicate-review protection: PASS\n");
 }catch(e){process.stderr.write(output);process.stderr.write((e&&e.stack)||String(e));process.exitCode=1;}
 finally{
  if(child&&child.exitCode===null){child.kill("SIGTERM");await new Promise(resolve=>{const t=setTimeout(resolve,3000);child.once("exit",()=>{clearTimeout(t);resolve();});});if(child.exitCode===null)child.kill("SIGKILL");}
  if(orderPackageId){
   await dbQuery("DELETE FROM packages WHERE id=$1",[orderPackageId]).catch(error=>{process.stderr.write("CI package fixture cleanup warning: "+error.message+"\\n");process.exitCode=1;});
  }
  if(orderGameId){
   await dbQuery("DELETE FROM games WHERE id=$1",[orderGameId]).catch(error=>{process.stderr.write("CI game fixture cleanup warning: "+error.message+"\\n");process.exitCode=1;});
  }
  if(customerId){
   try{
    const proofs=await dbQuery("SELECT proof_file FROM wallet_deposits WHERE customer_id=$1",[customerId]);
    await Promise.all(proofs.rows.map(row=>fs.unlink(path.join(__dirname,"..","uploads",row.proof_file)).catch(()=>{})));
    await dbQuery("DELETE FROM orders WHERE customer_id=$1",[customerId]);
    await dbQuery("DELETE FROM wallet_transactions WHERE customer_id=$1",[customerId]);
    await dbQuery("DELETE FROM wallet_deposits WHERE customer_id=$1",[customerId]);
    await dbQuery("DELETE FROM wallet_withdrawals WHERE customer_id=$1",[customerId]);
    await dbQuery("DELETE FROM wallets WHERE customer_id=$1",[customerId]);
    await dbQuery("DELETE FROM customers WHERE id=$1",[customerId]);
   }catch(cleanupError){process.stderr.write("CI fixture cleanup warning: "+cleanupError.message+"\n");process.exitCode=1;}
  }
  await pool.end().catch(()=>{});
 }
})();
