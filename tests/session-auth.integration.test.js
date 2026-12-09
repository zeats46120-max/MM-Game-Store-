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

    const app=express();
    app.use(express.json());
    app.use(createSessionMiddleware({
      pool:appPool,
      secret:"integration-test-session-secret-not-for-production",
      isProduction:false
    }));
    app.get("/api/csrf-token",csrfTokenHandler);
    app.use("/api",csrfProtection);

    app.post("/api/test-customer-login",(req,res)=>startCustomerSession(req,res,77));
    app.get("/api/customer/private",customer,(req,res)=>res.json({customerId:req.session.customerId}));
    app.post("/api/customer/action",customer,(req,res)=>res.json({ok:true}));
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

    const noCsrf=await fetch(baseUrl+"/api/customer/action",{
      method:"POST",
      headers:{Cookie:loginCookie,"Content-Type":"application/json"},
      body:"{}"
    });
    assert.equal(noCsrf.status,403);

    const validCsrf=await fetch(baseUrl+"/api/customer/action",{
      method:"POST",
      headers:{
        Cookie:loginCookie,
        "Content-Type":"application/json",
        "x-csrf-token":loginData.csrfToken
      },
      body:"{}"
    });
    assert.equal(validCsrf.status,200);
    assert.deepEqual(await validCsrf.json(),{ok:true});

    const persisted=await appPool.query("SELECT COUNT(*)::int AS count FROM session");
    assert.ok(persisted.rows[0].count>=1);
  });
}
