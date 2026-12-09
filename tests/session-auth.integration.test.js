"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const express=require("express");
const {Pool}=require("pg");
const {
  createSessionMiddleware,csrfTokenHandler,csrfProtection,
  customer,admin,startCustomerSession
}=require("../session-security");
const {registerWalletWithdrawalRoutes}=require("../wallet-withdrawals");

const databaseUrl=process.env.TEST_DATABASE_URL;

if(!databaseUrl){
  test("production session integration needs TEST_DATABASE_URL",{skip:true},()=>{});
}else{
  const schema="mmgs_session_auth_"+crypto.randomBytes(6).toString("hex");
  let adminPool;
  let appPool;
  let server;
  let baseUrl;

  test.before(async()=>{
    adminPool=new Pool({connectionString:databaseUrl,max:2});
    await adminPool.query("CREATE SCHEMA "+schema);
    appPool=new Pool({
      connectionString:databaseUrl,
      options:"-c search_path="+schema,
      max:4
    });

    await appPool.query("CREATE TABLE customers(id INTEGER PRIMARY KEY,username TEXT NOT NULL,email TEXT NOT NULL)");
    await appPool.query("INSERT INTO customers(id,username,email) VALUES(77,'session-customer','session@example.test')");
    await appPool.query("CREATE TABLE wallets(customer_id INTEGER PRIMARY KEY REFERENCES customers(id),balance BIGINT NOT NULL DEFAULT 0 CHECK(balance>=0),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await appPool.query("INSERT INTO wallets(customer_id,balance) VALUES(77,20000)");
    await appPool.query("CREATE TABLE wallet_withdrawals(id SERIAL PRIMARY KEY,customer_id INTEGER NOT NULL REFERENCES customers(id),payout_amount BIGINT NOT NULL CHECK(payout_amount>0),fee_amount BIGINT NOT NULL CHECK(fee_amount>=0),total_debit BIGINT NOT NULL CHECK(total_debit=payout_amount+fee_amount),payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),account_name TEXT NOT NULL,account_number TEXT NOT NULL,request_key TEXT,status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),reviewed_at TIMESTAMPTZ)");
    await appPool.query("CREATE UNIQUE INDEX wallet_withdrawals_customer_request_key_uidx ON wallet_withdrawals(customer_id,request_key) WHERE request_key IS NOT NULL");
    await appPool.query("CREATE TABLE wallet_transactions(id SERIAL PRIMARY KEY,customer_id INTEGER NOT NULL REFERENCES customers(id),transaction_type TEXT NOT NULL CHECK(transaction_type IN ('WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND')),amount BIGINT NOT NULL CHECK(amount>0),reference_id TEXT,description TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");

    const app=express();
    app.use(express.json());
    app.use(createSessionMiddleware({
      pool:appPool,
      secret:"integration-test-session-secret-not-for-production",
      isProduction:false
    }));
    app.get("/api/csrf-token",csrfTokenHandler);
    app.use("/api",csrfProtection);

    registerWalletWithdrawalRoutes(app,{
      pool:appPool,customer,admin,customerLimiter:(_req,_res,next)=>next()
    });
    app.post("/api/test-customer-login",(req,res)=>startCustomerSession(req,res,77));
    app.get("/api/customer/private",customer,(req,res)=>res.json({customerId:req.session.customerId}));
    app.get("/api/admin/private",admin,(req,res)=>res.json({admin:true}));

    server=app.listen(0);
    await new Promise((resolve,reject)=>{
      server.once("listening",resolve);
      server.once("error",reject);
    });
    baseUrl="http://127.0.0.1:"+server.address().port;
  });

  test.after(async()=>{
    if(server)await new Promise(resolve=>server.close(resolve));
    if(appPool)await appPool.end();
    if(adminPool){
      try{await adminPool.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");}
      finally{await adminPool.end();}
    }
  });

  function cookieFrom(response){
    const all=typeof response.headers.getSetCookie==="function"
      ?response.headers.getSetCookie()
      :[response.headers.get("set-cookie")||""];
    const value=all.find(item=>item&&item.startsWith("connect.sid="));
    assert.ok(value,"expected connect.sid cookie");
    return value.split(";")[0];
  }

  test("PostgreSQL session login, customer auth, admin denial and CSRF use real middleware",async()=>{
    const csrfResponse=await fetch(baseUrl+"/api/csrf-token");
    assert.equal(csrfResponse.status,200);
    const initialCookie=cookieFrom(csrfResponse);
    const csrfData=await csrfResponse.json();
    assert.match(csrfData.csrfToken,/^[0-9a-f]{64}$/);

    const login=await fetch(baseUrl+"/api/test-customer-login",{
      method:"POST",
      headers:{
        "Content-Type":"application/json",
        Cookie:initialCookie,
        "x-csrf-token":csrfData.csrfToken
      },
      body:"{}"
    });
    assert.equal(login.status,200);
    const loginCookie=cookieFrom(login);
    const loginData=await login.json();
    assert.equal(loginData.ok,true);
    assert.notEqual(loginCookie,initialCookie,"login must regenerate the session ID");
    assert.match(loginData.csrfToken,/^[0-9a-f]{64}$/);
    assert.notEqual(loginData.csrfToken,csrfData.csrfToken,"login must rotate the CSRF token");

    const customerResponse=await fetch(baseUrl+"/api/customer/private",{
      headers:{Cookie:loginCookie}
    });
    assert.equal(customerResponse.status,200);
    assert.deepEqual(await customerResponse.json(),{customerId:77});

    const adminResponse=await fetch(baseUrl+"/api/admin/private",{
      headers:{Cookie:loginCookie}
    });
    assert.equal(adminResponse.status,401);

    const requestKey=crypto.randomUUID();
    const withdrawalBody={
      amount:10000,request_key:requestKey,payment_method:"KBZPay",
      account_name:"Session Customer",account_number:"09123456789"
    };
    const noCsrf=await fetch(baseUrl+"/api/customer/wallet/withdrawals",{
      method:"POST",
      headers:{Cookie:loginCookie,"Content-Type":"application/json"},
      body:JSON.stringify(withdrawalBody)
    });
    assert.equal(noCsrf.status,403);

    const validCsrf=await fetch(baseUrl+"/api/customer/wallet/withdrawals",{
      method:"POST",
      headers:{
        Cookie:loginCookie,
        "Content-Type":"application/json",
        "x-csrf-token":loginData.csrfToken
      },
      body:JSON.stringify(withdrawalBody)
    });
    assert.equal(validCsrf.status,200);
    const firstWithdrawal=await validCsrf.json();
    assert.equal(firstWithdrawal.ok,true);
    assert.equal(firstWithdrawal.payoutAmount,10000);
    assert.equal(firstWithdrawal.feeAmount,500);

    const duplicate=await fetch(baseUrl+"/api/customer/wallet/withdrawals",{
      method:"POST",
      headers:{
        Cookie:loginCookie,
        "Content-Type":"application/json",
        "x-csrf-token":loginData.csrfToken
      },
      body:JSON.stringify(withdrawalBody)
    });
    assert.equal(duplicate.status,200);
    const duplicateData=await duplicate.json();
    assert.equal(duplicateData.duplicate,true);
    assert.equal(duplicateData.withdrawalId,firstWithdrawal.withdrawalId);

    const history=await fetch(baseUrl+"/api/customer/wallet/withdrawals",{
      headers:{Cookie:loginCookie}
    });
    assert.equal(history.status,200);
    assert.equal((await history.json()).length,1);

    const adminRoute=await fetch(baseUrl+"/api/admin/wallet/withdrawals",{
      headers:{Cookie:loginCookie}
    });
    assert.equal(adminRoute.status,401);

    const balance=await appPool.query("SELECT balance FROM wallets WHERE customer_id=77");
    assert.equal(balance.rows[0].balance,"9500");

    const persisted=await appPool.query("SELECT COUNT(*)::int AS count FROM session");
    assert.ok(persisted.rows[0].count>=1);
  });
}
