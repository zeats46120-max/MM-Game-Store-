"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const crypto = require("node:crypto");
const url = process.env.TEST_DATABASE_URL;

if (!url) {
  test("PostgreSQL tests need TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_it_" + crypto.randomBytes(6).toString("hex");
  const pool = new Pool({ connectionString: url, max: 8 });
  const q = sql => pool.query(sql.replaceAll("@SCHEMA@", schema));

  test("PostgreSQL wallet transaction invariants", async t => {
    await pool.query("CREATE SCHEMA " + schema);
    await pool.query("CREATE TABLE " + schema + ".wallets(customer_id INTEGER PRIMARY KEY,balance BIGINT NOT NULL CHECK(balance>=0))");
    await pool.query("CREATE TABLE " + schema + ".withdrawals(id BIGSERIAL PRIMARY KEY,customer_id INTEGER NOT NULL,request_key UUID NOT NULL,payout BIGINT NOT NULL CHECK(payout>0),fee BIGINT NOT NULL CHECK(fee>=0),total BIGINT NOT NULL CHECK(total=payout+fee),status TEXT NOT NULL CHECK(status IN ('Pending','Completed','Rejected')),UNIQUE(customer_id,request_key))");
    await pool.query("CREATE TABLE " + schema + ".ledger(id BIGSERIAL PRIMARY KEY,customer_id INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND')),amount BIGINT NOT NULL CHECK(amount>0),reference_id TEXT NOT NULL)");
    await pool.query("INSERT INTO " + schema + ".wallets VALUES(1,20000),(2,10000)");

    await t.test("atomic debit and unique request key prevent duplicate withdrawal", async () => {
      const c = await pool.connect(); const key = crypto.randomUUID();
      try {
        await c.query("BEGIN");
        await c.query("SELECT balance FROM " + schema + ".wallets WHERE customer_id=1 FOR UPDATE");
        await c.query("UPDATE " + schema + ".wallets SET balance=balance-10500 WHERE customer_id=1");
        await c.query("INSERT INTO " + schema + ".withdrawals(customer_id,request_key,payout,fee,total,status) VALUES(1,$1,10000,500,10500,'Pending')", [key]);
        await c.query("INSERT INTO " + schema + ".ledger(customer_id,kind,amount,reference_id) VALUES(1,'WITHDRAWAL_DEBIT',10500,$1)", [key]);
        await c.query("COMMIT");
        await assert.rejects(pool.query("INSERT INTO " + schema + ".withdrawals(customer_id,request_key,payout,fee,total,status) VALUES(1,$1,10000,500,10500,'Pending')", [key]), e => e.code === "23505");
        const r = await q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=1");
        assert.equal(r.rows[0].balance, "9500");
      } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
      finally { c.release(); }
    });

    await t.test("row locks serialize concurrent wallet debits", async () => {
      const debit = async () => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const r = await c.query("SELECT balance FROM " + schema + ".wallets WHERE customer_id=2 FOR UPDATE");
          if (BigInt(r.rows[0].balance) < 7000n) { await c.query("ROLLBACK"); return false; }
          await c.query("UPDATE " + schema + ".wallets SET balance=balance-7000 WHERE customer_id=2");
          await c.query("COMMIT"); return true;
        } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
        finally { c.release(); }
      };
      const results = await Promise.all([debit(), debit()]);
      assert.equal(results.filter(Boolean).length, 1);
      const r = await q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=2");
      assert.equal(r.rows[0].balance, "3000");
    });

    await t.test("reject refund restores the full debit", async () => {
      await q("UPDATE @SCHEMA@.wallets SET balance=balance+10500 WHERE customer_id=1");
      await q("INSERT INTO @SCHEMA@.ledger(customer_id,kind,amount,reference_id) VALUES(1,'WITHDRAWAL_REFUND',10500,'reject-1')");
      const [w,l] = await Promise.all([
        q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=1"),
        q("SELECT amount FROM @SCHEMA@.ledger WHERE reference_id='reject-1'")
      ]);
      assert.equal(w.rows[0].balance, "20000");
      assert.equal(l.rows[0].amount, "10500");
    });

    await t.test("rollback cancels both balance and ledger writes", async () => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("UPDATE " + schema + ".wallets SET balance=balance-1000 WHERE customer_id=1");
        await c.query("INSERT INTO " + schema + ".ledger(customer_id,kind,amount,reference_id) VALUES(1,'WITHDRAWAL_DEBIT',1000,'rollback-case')");
        await c.query("ROLLBACK");
        const [w,l] = await Promise.all([
          q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=1"),
          q("SELECT COUNT(*)::int AS count FROM @SCHEMA@.ledger WHERE reference_id='rollback-case'")
        ]);
        assert.equal(w.rows[0].balance, "20000");
        assert.equal(l.rows[0].count, 0);
      } finally { c.release(); }
    });
  });

  test("pricing settings preserve unpriced drafts on both rate and margin changes", async () => {
    const vm=require("node:vm"), fs=require("node:fs"), path=require("node:path");
    const source=fs.readFileSync(path.join(__dirname,"../server.pg.js"),"utf8");
    const route=source.slice(source.indexOf('app.patch("/api/admin/pricing-settings"'),source.indexOf("// Admin catalog"));
    assert.ok(route.includes("UPDATE packages SET price="));
    const c=await pool.connect();
    try{
      await c.query("CREATE TEMP TABLE packages(id int PRIMARY KEY,price int NOT NULL,price_usd numeric(18,6),active int NOT NULL)");
      await c.query("CREATE TEMP TABLE store_settings(key text PRIMARY KEY,value numeric(18,4) NOT NULL)");
      await c.query("CREATE TEMP TABLE pricing_settings_history(old_usd_mmk_rate numeric,new_usd_mmk_rate numeric,old_profit_margin_percent numeric,new_profit_margin_percent numeric)");
      await c.query("INSERT INTO store_settings VALUES('usd_mmk_rate',5330),('profit_margin_percent',3.5)");
      await c.query("INSERT INTO packages VALUES(1,5520,1,1),(2,11030,2,0),(3,0,NULL,0),(4,0,0,0),(5,6000,NULL,0)");
      const backfill=source.match(/UPDATE packages\s+SET price_usd=ROUND\(price::numeric\/6000,4\)\s+WHERE price_usd IS NULL[^\n`]+/);
      assert.ok(backfill);
      await c.query(backfill[0]);
      const amounts=async()=> (await c.query("SELECT id,price,price_usd::text,active FROM packages ORDER BY id")).rows;
      let values=await amounts();
      assert.equal(values[2].price_usd,null);assert.equal(values[3].price_usd,"0.000000");assert.equal(values[4].price_usd,"1.000000");
      let handler;
      const client={query:c.query.bind(c),release(){}};
      vm.runInNewContext(route,{app:{patch(_p,_a,h){handler=h}},admin(){},pool:{async connect(){return client}},lockSupplierPricePackages:async()=>{},console});
      const invoke=async body=>{let status=200,payload;const res={status(v){status=v;return this},json(v){payload=v;return this}};await handler({body},res);assert.equal(status,200,JSON.stringify(payload));assert.equal(payload.ok,true);return payload};
      const r=await invoke({rate:6500});assert.equal(r.rate,6500);assert.equal(r.marginPercent,3.5);
      values=await amounts();
      assert.deepEqual(values.map(x=>x.price),[6730,13460,0,0,6730]);
      assert.equal(values[2].price_usd,null);
      const m=await invoke({marginPercent:5});assert.equal(m.rate,6500);assert.equal(m.marginPercent,5);
      values=await amounts();
      assert.deepEqual(values.map(x=>x.price),[6830,13650,0,0,6830]);
      assert.deepEqual(values.map(x=>x.active),[1,0,0,0,0]);
      assert.equal(values[2].price_usd,null);assert.equal(values[3].price_usd,"0.000000");
      const decimal=await invoke({marginPercent:0.29});assert.equal(decimal.marginPercent,0.29);
      values=await amounts();assert.deepEqual(values.map(x=>x.price),[6520,13040,0,0,6520]);
      assert.equal(values[2].price_usd,null);
      assert.equal((await c.query("SELECT count(*)::int AS count FROM pricing_settings_history")).rows[0].count,3);
    }finally{
      await c.query("ROLLBACK").catch(()=>{});
      await c.query("DROP TABLE IF EXISTS pg_temp.packages,pg_temp.store_settings,pg_temp.pricing_settings_history");
      c.release();
    }
  });

  test("supplier prices initialize exactly, follow changes and adjust manual promotions by supplier deltas", async () => {
    const vm=require("node:vm"),fs=require("node:fs"),path=require("node:path");
    const source=fs.readFileSync(path.join(__dirname,"../server.pg.js"),"utf8");
    const helper=source.slice(source.indexOf("function nextManualSupplierPrice"),source.indexOf("// Customer catalog"));
    const manualRoute=source.slice(source.indexOf('app.patch("/api/admin/packages/:id/details"'),source.indexOf("// Admin: end a manual promotion"));
    const resetRoute=source.slice(source.indexOf('app.patch("/api/admin/packages/:id/supplier-price"'),source.indexOf('app.patch("/api/admin/games/:id"'));
    const c=await pool.connect();
    try{
      await c.query("CREATE TEMP TABLE games(id int PRIMARY KEY,name text)");
      await c.query("CREATE TEMP TABLE packages(id int PRIMARY KEY,game_id int,title text,price int NOT NULL,price_usd numeric(18,6),active int NOT NULL,price_source text NOT NULL DEFAULT 'supplier_auto')");
      await c.query("CREATE TEMP TABLE store_settings(key text PRIMARY KEY,value numeric(18,4) NOT NULL)");
      await c.query("CREATE TEMP TABLE store_package_price_history(package_id int,package_title text,old_package_title text,game_name text,old_price_usd numeric,new_price_usd numeric,old_price_mmk numeric,new_price_mmk numeric,old_supplier_cost_usd numeric,new_supplier_cost_usd numeric,change_source text DEFAULT 'supplier_auto')");
      await c.query("INSERT INTO games VALUES(1,'Example')");
      await c.query("INSERT INTO packages VALUES(1,1,'Draft A',0,NULL,0,'supplier_auto'),(2,1,'Manual B',5500,1,1,'manual_admin'),(3,1,'Auto C',5500,1,1,'supplier_auto'),(4,1,'Draft D',0,NULL,0,'supplier_auto')");
      await c.query("INSERT INTO store_settings VALUES('usd_mmk_rate',5330),('profit_margin_percent',3.5)");
      const costs=new Map([[1,"1.200000"],[2,"2.000000"],[3,"1.500000"]]);
      const clients={query:c.query.bind(c),release(){}};
      const handlers={};
      const context=vm.createContext({
        app:{patch(route,_admin,handler){handlers[route]=handler;}},admin(){},
        pool:{async connect(){return clients;}},
        lockSupplierPricePackages:async()=>{},
        getCheapestEligibleSupplierCost:async(_client,id)=>costs.get(id)??null,
        console,Buffer,Map
      });
      vm.runInContext(helper+manualRoute+resetRoute+"\nthis.apply=applySupplierPriceTransitions;",context);
      const read=async id=>(await c.query("SELECT price_usd::text AS usd,price,active,price_source FROM packages WHERE id=$1",[id])).rows[0];
      await c.query("BEGIN");await context.apply(clients,[1,2,3],new Map());await c.query("COMMIT");
      assert.deepEqual(await read(1),{usd:"1.200000",price:6620,active:0,price_source:"supplier_auto"});
      assert.deepEqual(await read(2),{usd:"1.000000",price:5500,active:1,price_source:"manual_admin"});
      assert.equal((await read(3)).usd,"1.500000");
      costs.set(1,"1.100000");await c.query("BEGIN");await context.apply(clients,[1],new Map([[1,"1.200000"]]));await c.query("COMMIT");
      assert.equal((await read(1)).usd,"1.100000");
      const invoke=async(route,id,body={})=>{
        let status=200,result;
        const res={status(n){status=n;return this;},json(d){result=d;return this;}};
        await handlers[route]({params:{id:String(id)},body},res);
        return {status,result};
      };
      assert.equal((await invoke("/api/admin/packages/:id/details",1,{title:"Draft A",priceUsd:0.85})).status,200);
      assert.equal((await read(1)).price_source,"manual_admin");
      costs.set(1,"1.400000");await c.query("BEGIN");await context.apply(clients,[1],new Map([[1,"1.100000"]]));await c.query("COMMIT");
      assert.equal((await read(1)).usd,"1.150000");
      assert.equal((await invoke("/api/admin/packages/:id/supplier-price",1)).status,200);
      assert.deepEqual(await read(1),{usd:"1.400000",price:7720,active:0,price_source:"supplier_auto"});

      // Owner's amounts: a $0.88 promotion against a $0.90 supplier cost.
      const transition=async(id,previous,next)=>{
        if(next==null)costs.delete(id);else costs.set(id,next);
        await c.query("BEGIN");
        await context.apply(clients,[id],new Map([[id,previous]]));
        await c.query("COMMIT");
      };
      const manualStart=async()=>{
        costs.set(2,"0.900000");
        assert.equal((await invoke("/api/admin/packages/:id/details",2,{title:"Manual B",priceUsd:0.88})).status,200);
      };
      await manualStart();
      await transition(2,"0.900000","0.920000");
      assert.deepEqual(await read(2),{usd:"0.900000",price:4960,active:1,price_source:"manual_admin"});
      await transition(2,"0.920000","0.920000");
      assert.equal((await read(2)).usd,"0.900000");
      await manualStart();
      await transition(2,"0.900000","0.890000");
      assert.equal((await read(2)).usd,"0.880000");
      await transition(2,"0.890000","0.880000");
      assert.equal((await read(2)).usd,"0.880000");
      await transition(2,"0.880000","0.870000");
      assert.equal((await read(2)).usd,"0.870000");
      await transition(2,"0.870000","0.880000");
      assert.equal((await read(2)).usd,"0.880000");
      await transition(2,"0.880000",null);
      assert.equal((await read(2)).usd,"0.880000");
      assert.equal((await invoke("/api/admin/packages/:id/supplier-price",2)).status,409);
      assert.equal((await read(2)).price_source,"manual_admin");
      assert.equal((await invoke("/api/admin/packages/:id/details",4,{title:"Draft D",priceUsd:0.5})).status,200);
      assert.equal((await read(4)).price_source,"manual_admin");
      assert.equal((await read(4)).active,0);
      const hist=(await c.query("SELECT change_source,old_price_usd FROM store_package_price_history WHERE package_id=4")).rows;
      assert.equal(hist.length,1);assert.equal(hist[0].change_source,"manual_admin");assert.equal(hist[0].old_price_usd,null);
      const first=(await c.query("SELECT old_price_usd,old_supplier_cost_usd FROM store_package_price_history WHERE package_id=1 ORDER BY new_price_usd DESC")).rows;
      assert.ok(first.some(x=>x.old_price_usd===null&&x.old_supplier_cost_usd===null));
    }finally{
      await c.query("ROLLBACK").catch(()=>{});
      await c.query("DROP TABLE IF EXISTS pg_temp.packages,pg_temp.games,pg_temp.store_settings,pg_temp.store_package_price_history");
      c.release();
    }
  });


  test("Google customer identity is stable, never merges a legacy wallet by email", async () => {
    const {ensureGoogleCustomerSchema,googleCustomer}=require("../google-auth");
    const c=await pool.connect();
    try{
      await c.query("CREATE TEMP TABLE customers(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,username text NOT NULL,email text NOT NULL UNIQUE,password_hash text NOT NULL,created_at timestamptz,referral_code text NOT NULL UNIQUE,referred_by_customer_id int)");
      await ensureGoogleCustomerSchema(c);
      await c.query("INSERT INTO customers(username,email,password_hash,referral_code) VALUES('legacy','legacy@example.com','legacy-hash','LEGACY')");
      const p={connect:async()=>({query:c.query.bind(c),release(){}})};
      const id=await googleCustomer(p,{sub:"google-1",email:"new@example.com",name:"Player"},"LEGACY");
      assert.equal(await googleCustomer(p,{sub:"google-1",email:"changed@example.com",name:"Changed"}),id);
      const row=(await c.query("SELECT email,google_sub,referred_by_customer_id FROM customers WHERE id=$1",[id])).rows[0];
      assert.deepEqual(row,{email:"new@example.com",google_sub:"google-1",referred_by_customer_id:1});
      await assert.rejects(googleCustomer(p,{sub:"google-2",email:"legacy@example.com",name:"Legacy"}),e=>e.code==="existing_email");
      const badRef=await googleCustomer(p,{sub:"google-3",email:"another@example.com",name:"Another"},"legacy");
      const nope=await googleCustomer(p,{sub:"google-4",email:"fourth@example.com",name:"Another"},"MISSING");
      assert.equal((await c.query("SELECT referred_by_customer_id FROM customers WHERE id=$1",[badRef])).rows[0].referred_by_customer_id,null);
      assert.equal((await c.query("SELECT referred_by_customer_id FROM customers WHERE id=$1",[nope])).rows[0].referred_by_customer_id,null);
      assert.equal((await c.query("SELECT count(*)::int n FROM customers")).rows[0].n,4);
      assert.equal((await c.query("SELECT google_sub FROM customers WHERE id=1")).rows[0].google_sub,null);
      await assert.rejects(googleCustomer(p,{sub:"google-2",email:"wrong@example.com",name:"Legacy"},"",1),e=>e.code==="link_conflict");
      assert.equal(await googleCustomer(p,{sub:"google-2",email:"legacy@example.com",name:"Legacy"},"",1),1);
      assert.equal(await googleCustomer(p,{sub:"google-2",email:"legacy@example.com",name:"Legacy"}),1);
      assert.equal((await c.query("SELECT password_hash FROM customers WHERE id=1")).rows[0].password_hash,"legacy-hash");
      await assert.rejects(googleCustomer(p,{sub:"google-1",email:"legacy@example.com",name:"Legacy"},"",1),e=>e.code==="link_conflict");
      // Exercise the actual email registration handler against PostgreSQL, with
      // a correct code, a wrong-case code and a skipped code.
      const {reserveReferralCode,normalizeDisplayName}=require("../referral-code");
      const server=require("node:fs").readFileSync(require("node:path").join(__dirname,"../server.pg.js"),"utf8");
      const routeStart=server.indexOf('app.post("/api/customer/register"');
      const route=server.slice(routeStart,server.indexOf("// Customer login",routeStart));
      const vm=require("node:vm");let handler;
      const ctx=vm.createContext({app:{post(path,lim,h){handler=h;}},customerLimiter:()=>{},pool:p,
        reserveReferralCode,normalizeDisplayName,normalizeEmail:require("../public/js/customer-email").normalizeEmail,bcrypt:require("bcryptjs"),crypto,Buffer,console,
        startCustomerSession(q,res,id){res.json({ok:true,id});}});
      vm.runInContext(route,ctx);
      const call=async(email,referralCode)=>{
        let status=200,data;
        await handler({body:{email,username:"အောင် မင်း",password:"test-pass",confirmPassword:"test-pass",referralCode}},
          {status(n){status=n;return this;},json(d){data=d;return this;}});
        assert.equal(status,200);assert.equal(data.ok,true);
        return (await c.query("SELECT username,referral_code,referred_by_customer_id FROM customers WHERE id=$1",[data.id])).rows[0];
      };
      const correct=await call("email1@example.com","LEGACY");
      assert.equal(correct.referred_by_customer_id,1);assert.equal(correct.username,"အောင် မင်း");
      assert.match(correct.referral_code,/^[A-NP-Z1-9]{6}$/);
      assert.equal((await call("email2@example.com","legacy")).referred_by_customer_id,null);
      assert.equal((await call("email3@example.com","")).referred_by_customer_id,null);

    }finally{
      await c.query("ROLLBACK").catch(()=>{});
      await c.query("DROP TABLE IF EXISTS pg_temp.customers");
      c.release();
    }
  });

  test.after(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await pool.end(); }
  });
}
