require("dotenv").config();

const express=require("express");
const session=require("express-session");
const PgSession=require("connect-pg-simple")(session);
const bcrypt=require("bcryptjs");
const helmet=require("helmet");
const rateLimit=require("express-rate-limit");
const multer=require("multer");
const path=require("path");
const fs=require("fs");
const crypto=require("crypto");
const {Pool}=require("pg");
const { createProofStorageRuntime }=require("./proof-storage-runtime");
const { ensureProofDeletionOutboxSchema, ensureProofRetentionSchema, enqueueExpiredProofDeletions, processProofDeletionBatch }=require("./proof-deletion-outbox");
const { registerPrivateProofRoutes }=require("./proof-routes");
const { createWalletDepositUploadHandler }=require("./proof-upload-handler");
const { calculateWithdrawal, createWithdrawalRequest, reviewWithdrawal, creditReferralRewards, ensureReferralReferenceUniqueIndex }=require("./wallet-finance");

if(!process.env.DATABASE_URL||!process.env.SESSION_SECRET){
  throw new Error("DATABASE_URL or SESSION_SECRET missing in .env");
}

const app=express();
const { registerHealthRoute }=require("./health-endpoint");
registerHealthRoute(app);
app.set("trust proxy",1);
const pool=new Pool({
  connectionString:process.env.DATABASE_URL,
  max:10,
  connectionTimeoutMillis:10000,
  idleTimeoutMillis:30000
});
const uploadDir=path.join(__dirname,"uploads");
fs.mkdirSync(uploadDir,{recursive:true});
let proofStorage=null;

pool.on("error",e=>console.error("PostgreSQL pool error:",e.message));

const cspReportOnly=process.env.CSP_REPORT_ONLY==="true";
app.use(helmet({
  contentSecurityPolicy:cspReportOnly?{
    reportOnly:true,
    directives:{
      defaultSrc:["'self'"],
      baseUri:["'self'"],
      objectSrc:["'none'"],
      frameAncestors:["'self'"],
      formAction:["'self'"],
      scriptSrc:["'self'"],
      styleSrc:["'self'"],
      styleSrcAttr:["'none'"],
      imgSrc:["'self'","data:","https:"],
      connectSrc:["'self'","http://127.0.0.1:41737"],
      reportUri:["/api/csp-report"]
    }
  }:false
}));
app.use(express.json({type:["application/csp-report","application/reports+json"],limit:"8kb"}));
app.use(express.json());
app.use(express.urlencoded({extended:true}));

// CSP reports are intentionally accepted before the API CSRF guard.
const cspReportLimiter=rateLimit({windowMs:5*60*1000,max:30,standardHeaders:true,legacyHeaders:false});
app.post("/api/csp-report",cspReportLimiter,(q,s)=>{
  const payload=q.body;
  const modern=Array.isArray(payload)?payload.find(item=>item?.type==="csp-violation")?.body:null;
  const report=payload?.["csp-report"]||modern||payload||{};
  const directive=String(report.effectiveDirective||report["effective-directive"]||report.violatedDirective||report["violated-directive"]||"unknown").slice(0,100);
  const blocked=String(report.blockedURL||report["blocked-uri"]||"");
  let blockedOrigin="unknown";
  try{blockedOrigin=new URL(blocked).origin}catch{if(blocked==="'inline'"||blocked==="inline")blockedOrigin="inline"}
  console.warn("[CSP_REPORT]",JSON.stringify({directive,blockedOrigin}));
  s.status(204).end();
});

app.use(session({
  store:new PgSession({pool,createTableIfMissing:true}),
  secret:process.env.SESSION_SECRET,
  resave:false,
  saveUninitialized:false,
  cookie:{
    httpOnly:true,
    sameSite:"lax",
    secure:process.env.NODE_ENV==="production",
    path:"/",
      maxAge:28800000
  }
}));

// Register authenticated proof routes only after express-session populates req.session.
registerPrivateProofRoutes(app,{pool,getStorage:()=>proofStorage,logger:console});

app.get("/api/csrf-token",(q,s)=>{
  if(!q.session.csrfToken){
    q.session.csrfToken=crypto.randomBytes(32).toString("hex");
  }
  q.session.save(err=>{
    if(err)return s.status(500).json({error:"Security token သိမ်းမရပါ။"});
    s.set("Cache-Control","no-store");
    s.json({csrfToken:q.session.csrfToken});
  });
});

app.use("/api",(q,s,n)=>{
  if(["GET","HEAD","OPTIONS"].includes(q.method))return n();

  const expected=String(q.session?.csrfToken||"");
  const supplied=String(q.get("x-csrf-token")||"");

  if(!expected||!supplied||
     expected.length!==supplied.length||
     !crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(supplied))){
    return s.status(403).json({error:"Security token မမှန်ပါ။ Page ကို Refresh လုပ်ပြီး ပြန်ကြိုးစားပါ။"});
  }
  n();
});

// Public uploads access disabled
app.use(express.static(path.join(__dirname,"public")));

const limiter=rateLimit({windowMs:900000,limit:8,standardHeaders:true,legacyHeaders:false,message:{error:"Login ကြိုးစားမှုများလွန်းပါတယ်။ ၁၅ မိနစ်စောင့်ပါ။"}});
const customerLimiter=rateLimit({windowMs:900000,limit:10,standardHeaders:true,legacyHeaders:false,message:{error:"တောင်းဆိုမှုများလွန်းပါတယ်။ ၁၅ မိနစ်စောင့်ပြီး ပြန်ကြိုးစားပါ။"}});

function parseListLimit(raw,fallback=200,max=500){
  const n=Number(raw);
  if(!Number.isSafeInteger(n)||n<1)return fallback;
  return Math.min(n,max);
}

function parseListPage(raw){
  const n=Number(raw);
  if(!Number.isSafeInteger(n)||n<1)return 1;
  return Math.min(n,1000000);
}

const upload=multer({
  storage:multer.diskStorage({
    destination:(q,f,cb)=>cb(null,uploadDir),
    filename:(q,f,cb)=>cb(null,crypto.randomBytes(24).toString("hex"))
  }),
  limits:{fileSize:5242880},
  fileFilter:(q,f,cb)=>cb(
    null,
    ["image/jpeg","image/png","image/webp"].includes(f.mimetype)
  )
});

function admin(q,s,n){
  if(q.session.admin)return n();
  s.status(401).json({error:"Admin login required"});
}

function customer(q,s,n){
  if(q.session.customerId)return n();
  s.status(401).json({error:"Customer login လုပ်ပါ။"});
}

function startCustomerSession(q,s,id){
  q.session.regenerate(err=>{
    if(err)return s.status(500).json({error:"Session error"});
    q.session.customerId=id;
    q.session.csrfToken=crypto.randomBytes(32).toString("hex");
    q.session.save(e=>{
      if(e)return s.status(500).json({error:"Session save error"});
      s.json({ok:true,csrfToken:q.session.csrfToken});
    });
  });
}

function activeValue(v){
  if(v===true||v===1||v==="1")return 1;
  if(v===false||v===0||v==="0")return 0;
  return null;
}


// Supplier auto-pricing helpers. Call only inside an existing DB transaction.
async function lockSupplierPricePackages(client,packageIds){
  await client.query("SELECT pg_advisory_xact_lock(74124,1)");
  const ids=[...new Set(packageIds.map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))].sort((a,b)=>a-b);
  for(const id of ids){
    await client.query("SELECT pg_advisory_xact_lock(74123,$1::int)",[id]);
  }
  return ids;
}

async function getCheapestEligibleSupplierCost(client,packageId){
  const r=await client.query(`
    SELECT MIN(scp.cost)::text AS cost
    FROM packages p
    JOIN supplier_package_mappings pm ON pm.package_id=p.id
    JOIN supplier_providers sp ON sp.id=pm.provider_id AND sp.enabled=TRUE
    JOIN supplier_catalog_packages scp
      ON scp.id=pm.supplier_catalog_package_id AND scp.provider_id=pm.provider_id
    JOIN supplier_catalog_games scg
      ON scg.id=scp.supplier_game_id AND scg.provider_id=pm.provider_id
    JOIN supplier_game_mappings gm
      ON gm.provider_id=pm.provider_id AND gm.game_id=p.game_id
      AND gm.supplier_catalog_game_id=scg.id
    WHERE p.id=$1
      AND pm.active=TRUE AND gm.active=TRUE
      AND scg.active=TRUE AND scp.active=TRUE
      AND scp.cost IS NOT NULL AND UPPER(scp.currency)='USD'
  `,[packageId]);
  return r.rows[0]?.cost==null?null:r.rows[0].cost;
}

async function getEligibleSuppliers(client,packageId){
  const r=await client.query(`
    SELECT
      sp.id AS provider_id,
      sp.code AS provider_code,
      sp.name AS provider_name,
      gm.supplier_game_code,
      pm.supplier_package_code,
      scg.id AS supplier_catalog_game_id,
      scp.id AS supplier_catalog_package_id,
      scp.cost::text AS cost,
      UPPER(scp.currency) AS currency
    FROM packages p
    JOIN supplier_package_mappings pm ON pm.package_id=p.id
    JOIN supplier_providers sp ON sp.id=pm.provider_id AND sp.enabled=TRUE
    JOIN supplier_catalog_packages scp
      ON scp.id=pm.supplier_catalog_package_id AND scp.provider_id=pm.provider_id
    JOIN supplier_catalog_games scg
      ON scg.id=scp.supplier_game_id AND scg.provider_id=pm.provider_id
    JOIN supplier_game_mappings gm
      ON gm.provider_id=pm.provider_id AND gm.game_id=p.game_id
      AND gm.supplier_catalog_game_id=scg.id
    WHERE p.id=$1
      AND pm.active=TRUE AND gm.active=TRUE
      AND scg.active=TRUE AND scp.active=TRUE
      AND scp.cost IS NOT NULL AND UPPER(scp.currency)='USD'
    ORDER BY scp.cost ASC, sp.id ASC, scp.id ASC
  `,[packageId]);
  return r.rows;
}

// Supplier attempt status transitions. Call only inside an existing DB transaction.
async function transitionSupplierAttempt(client,{orderId,attemptId,nextStatus,supplierOrderId=null,lastError=null}){
  const allowedTransitions={
    Pending:new Set(["Submitted","Failed","Unknown"]),
    Submitted:new Set(["Processing","Completed","Failed","Unknown"]),
    Processing:new Set(["Completed","Failed","Unknown"]),
    Unknown:new Set(),
    Completed:new Set(),
    Failed:new Set()
  };

  const orderResult=await client.query(`
    SELECT id,status FROM orders WHERE id=$1 FOR UPDATE
  `,[orderId]);
  if(!orderResult.rowCount)throw new Error("ORDER_NOT_FOUND");
  const order=orderResult.rows[0];
  if(["Completed","Rejected"].includes(order.status))throw new Error("ORDER_TERMINAL");

  const attemptResult=await client.query(`
    SELECT id,order_id,status
    FROM supplier_orders
    WHERE id=$1 AND order_id=$2
    FOR UPDATE
  `,[attemptId,orderId]);
  if(!attemptResult.rowCount)throw new Error("SUPPLIER_ATTEMPT_NOT_FOUND");
  const attempt=attemptResult.rows[0];

  if(!allowedTransitions[attempt.status]?.has(nextStatus)){
    throw new Error("SUPPLIER_STATUS_TRANSITION_NOT_ALLOWED");
  }

  if(nextStatus==="Completed"){
    const other=await client.query(`
      SELECT COUNT(*)::int AS unresolved_count
      FROM supplier_orders
      WHERE order_id=$1 AND id<>$2 AND status<>'Failed'
    `,[orderId,attemptId]);
    if(Number(other.rows[0]?.unresolved_count||0)>0){
      throw new Error("OTHER_SUPPLIER_ATTEMPT_UNRESOLVED");
    }
  }

  const updated=await client.query(`
    UPDATE supplier_orders
    SET status=$3,
        supplier_order_id=COALESCE($4,supplier_order_id),
        last_error=$5,
        completed_at=CASE WHEN $3='Completed' THEN NOW() ELSE NULL END,
        updated_at=NOW()
    WHERE id=$1 AND order_id=$2
    RETURNING *
  `,[attemptId,orderId,nextStatus,supplierOrderId,lastError]);

  if(["Submitted","Processing"].includes(nextStatus)){
    const result=await client.query(`
      UPDATE orders SET status='Processing'
      WHERE id=$1 AND status IN ('Pending','Processing')
    `,[orderId]);
    if(result.rowCount!==1)throw new Error("ORDER_PROCESSING_UPDATE_FAILED");
  }

  if(nextStatus==="Completed"){
    const result=await client.query(`
      UPDATE orders SET status='Completed'
      WHERE id=$1 AND status IN ('Pending','Processing')
    `,[orderId]);
    if(result.rowCount!==1)throw new Error("ORDER_COMPLETION_UPDATE_FAILED");
  }

  return {
    attempt:updated.rows[0],
    order_status:nextStatus==="Completed"?"Completed":order.status
  };
}

async function getNextSupplierForOrder(client,orderId){
  const orderResult=await client.query(`
    SELECT
      o.id,
      o.status,
      COUNT(p.id)::int AS package_match_count,
      MIN(p.id) AS package_id
    FROM orders o
    LEFT JOIN games g ON LOWER(TRIM(g.name))=LOWER(TRIM(o.game_name))
    LEFT JOIN packages p
      ON p.game_id=g.id
      AND LOWER(TRIM(p.title))=LOWER(TRIM(o.package_name))
    WHERE o.id=$1
    GROUP BY o.id,o.status
  `,[orderId]);

  if(!orderResult.rowCount){
    return {supplier:null,reason:"order_not_found"};
  }

  const order=orderResult.rows[0];

  if(Number(order.package_match_count)!==1){
    return {supplier:null,reason:"package_not_found_or_ambiguous"};
  }

  if(["Completed","Rejected"].includes(order.status)){
    return {supplier:null,reason:"order_terminal"};
  }

  const attemptsResult=await client.query(`
    SELECT provider_id,status,attempt_number
    FROM supplier_orders
    WHERE order_id=$1
    ORDER BY attempt_number ASC,id ASC
  `,[orderId]);

  const attempts=attemptsResult.rows;

  if(attempts.some(a=>a.status==="Completed")){
    return {supplier:null,reason:"supplier_already_completed"};
  }

  if(attempts.some(a=>a.status!=="Failed")){
    return {supplier:null,reason:"supplier_attempt_unresolved"};
  }

  const attemptedProviderIds=new Set(
    attempts.map(a=>Number(a.provider_id))
  );

  const eligible=await getEligibleSuppliers(client,order.package_id);
  const nextSupplier=eligible.find(
    supplier=>!attemptedProviderIds.has(Number(supplier.provider_id))
  );

  if(!nextSupplier){
    return {
      supplier:null,
      reason:attempts.length?"all_suppliers_failed_or_exhausted":"no_eligible_supplier"
    };
  }

  return {
    supplier:nextSupplier,
    reason:"ready",
    attempt_number:Math.max(0,...attempts.map(a=>Number(a.attempt_number)||0))+1
  };
}

async function getCheapestEligibleSupplier(client,packageId){
  const r=await client.query(`
    SELECT
      sp.id AS provider_id,
      sp.code AS provider_code,
      sp.name AS provider_name,
      gm.supplier_game_code,
      pm.supplier_package_code,
      scg.id AS supplier_catalog_game_id,
      scp.id AS supplier_catalog_package_id,
      scp.cost::text AS cost,
      UPPER(scp.currency) AS currency
    FROM packages p
    JOIN supplier_package_mappings pm ON pm.package_id=p.id
    JOIN supplier_providers sp ON sp.id=pm.provider_id AND sp.enabled=TRUE
    JOIN supplier_catalog_packages scp
      ON scp.id=pm.supplier_catalog_package_id AND scp.provider_id=pm.provider_id
    JOIN supplier_catalog_games scg
      ON scg.id=scp.supplier_game_id AND scg.provider_id=pm.provider_id
    JOIN supplier_game_mappings gm
      ON gm.provider_id=pm.provider_id AND gm.game_id=p.game_id
      AND gm.supplier_catalog_game_id=scg.id
    WHERE p.id=$1
      AND pm.active=TRUE AND gm.active=TRUE
      AND scg.active=TRUE AND scp.active=TRUE
      AND scp.cost IS NOT NULL AND UPPER(scp.currency)='USD'
    ORDER BY scp.cost ASC, sp.id ASC, scp.id ASC
    LIMIT 1
  `,[packageId]);
  return r.rows[0]||null;
}

async function captureSupplierPriceCosts(client,packageIds){
  const costs=new Map();
  for(const id of packageIds){
    costs.set(id,await getCheapestEligibleSupplierCost(client,id));
  }
  return costs;
}

async function applySupplierPriceTransitions(client,packageIds,oldCosts){
  const settings=await client.query(`
    SELECT
      COALESCE((SELECT value::numeric FROM store_settings WHERE key='usd_mmk_rate'),6000) AS rate,
      COALESCE((SELECT value::numeric FROM store_settings WHERE key='profit_margin_percent'),3.5) AS margin
  `);
  const rate=settings.rows[0].rate,margin=settings.rows[0].margin;

  for(const id of packageIds){
    const oldCost=oldCosts.get(id);
    const newCost=await getCheapestEligibleSupplierCost(client,id);
    if(oldCost==null||newCost==null)continue;

    const oldValue=Number(oldCost),newValue=Number(newCost);
    if(!Number.isFinite(oldValue)||!Number.isFinite(newValue)||oldValue===newValue)continue;

    const current=await client.query(`
      SELECT p.price_usd::text AS price_usd,
             p.price::text AS price_mmk,
             p.title AS package_title,
             g.name AS game_name
      FROM packages p
      JOIN games g ON g.id=p.game_id
      WHERE p.id=$1
      FOR UPDATE OF p
    `,[id]);
    if(!current.rowCount)continue;

    const currentPrice=Number(current.rows[0].price_usd);
    const nextPrice=newValue>oldValue
      ?currentPrice+(newValue-oldValue)
      :Math.min(currentPrice,newValue);

    if(!Number.isFinite(nextPrice)||nextPrice<=0)continue;
    if(nextPrice===currentPrice)continue;

    const roundedUsd=nextPrice.toFixed(6);
    const updated=await client.query(`
      UPDATE packages
      SET price_usd=$1::numeric,
          price=ROUND($1::numeric*$2::numeric*(1+$3::numeric/100)/10)*10
      WHERE id=$4
      RETURNING price::text AS price_mmk
    `,[roundedUsd,rate,margin,id]);

    if(!updated.rowCount)continue;

    await client.query(`
      INSERT INTO store_package_price_history (
        package_id,package_title,game_name,
        old_price_usd,new_price_usd,
        old_price_mmk,new_price_mmk,
        old_supplier_cost_usd,new_supplier_cost_usd
      )
      VALUES ($1,$2,$3,$4::numeric,$5::numeric,$6::numeric,$7::numeric,$8::numeric,$9::numeric)
    `,[
      id,
      current.rows[0].package_title,
      current.rows[0].game_name,
      currentPrice.toFixed(6),
      roundedUsd,
      current.rows[0].price_mmk,
      updated.rows[0].price_mmk,
      oldValue.toFixed(6),
      newValue.toFixed(6)
    ]);
  }
}
// Customer catalog
app.get("/api/catalog",async(q,s)=>{
  try{
    const [g,p]=await Promise.all([
      pool.query(`
        SELECT g.*,
          COALESCE(gs.player_id_required,TRUE) AS player_id_required,
          COALESCE(gs.server_id_required,FALSE) AS server_id_required,
          COALESCE(gs.account_verification_enabled,FALSE) AS account_verification_enabled,
          COALESCE(gs.server_input_type,'text') AS server_input_type,
          COALESCE(gs.server_options,'[]'::jsonb) AS server_options,
          COALESCE(gs.server_label,'Server ID') AS server_label
        FROM games g
        LEFT JOIN game_topup_settings gs ON gs.game_id=g.id
        WHERE g.active=1 ORDER BY g.id
      `),
      pool.query("SELECT id,game_id,title,price,active FROM packages WHERE active=1 ORDER BY id")
    ]);
    s.json({games:g.rows,packages:p.rows});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Catalog load failed"});
  }
});

// Customer registration
app.post("/api/customer/register",customerLimiter,async(q,s)=>{
  try{
    const username=String(q.body.username||"").trim();
    const email=String(q.body.email||"").trim().toLowerCase();
    const password=String(q.body.password||"");

    if(username.length>64||Buffer.byteLength(password,"utf8")>72){
      return s.status(400).json({error:"Login အချက်အလက် မမှန်ကန်ပါ။"});
    }

    if(username.length<3||username.length>30||
       !/^[a-zA-Z0-9_]+$/.test(username)){
      return s.status(400).json({
        error:"Username ကို အင်္ဂလိပ်စာလုံး၊ နံပါတ်၊ _ ဖြင့် အနည်းဆုံး ၃ လုံးထည့်ပါ။"
      });
    }

    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){
      return s.status(400).json({error:"မှန်ကန်သော Email ထည့်ပါ။"});
    }

    if(password.length<8||password.length>72){
      return s.status(400).json({error:"Password ကို ၈ လုံးမှ ၇၂ လုံးအတွင်း ထည့်ပါ။"});
    }

    const exists=await pool.query(
      "SELECT id FROM customers WHERE LOWER(username)=LOWER($1) OR email=$2",
      [username,email]
    );

    if(exists.rowCount){
      return s.status(409).json({
        error:"Username သို့မဟုတ် Email အသုံးပြုပြီးသားပါ။"
      });
    }

    const referralCode=String(q.body.referralCode||"").trim().toUpperCase();
    let referrerId=null;

    if(referralCode){
      if(referralCode.length>32 || !/^[A-Z0-9_-]+$/.test(referralCode)){
        return s.status(400).json({error:"Referral Code ပုံစံ မမှန်ပါ။"});
      }
      const ref=await pool.query(
        "SELECT id FROM customers WHERE UPPER(referral_code)=UPPER($1)",
        [referralCode]
      );
      if(!ref.rowCount){
        return s.status(400).json({error:"Referral Code မတွေ့ပါ။ ပြန်စစ်ပေးပါ။"});
      }
      referrerId=ref.rows[0].id;
    }

    const hash=await bcrypt.hash(password,12);
    const ownReferralCode="MMGS"+crypto.randomBytes(5).toString("hex").toUpperCase();
    const result=await pool.query(
      `INSERT INTO customers(username,email,password_hash,created_at,referral_code,referred_by_customer_id)
       VALUES($1,$2,$3,NOW(),$4,$5) RETURNING id`,
      [username,email,hash,ownReferralCode,referrerId]
    );

    startCustomerSession(q,s,result.rows[0].id);
  }catch(e){
    if(e.code==="23505"){
      return s.status(409).json({error:"Username သို့မဟုတ် Email အသုံးပြုပြီးသားပါ။"});
    }
    console.error(e);
    s.status(500).json({error:"Registration failed"});
  }
});

// Customer login
app.post("/api/customer/login",customerLimiter,async(q,s)=>{
  try{
    const email=String(q.body?.email||"").trim().toLowerCase();
    const password=String(q.body?.password||"");

    if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||
       password.length<8||password.length>72||
       Buffer.byteLength(password,"utf8")>72){
      return s.status(400).json({
        error:"Email သို့မဟုတ် Password အချက်အလက် မမှန်ကန်ပါ။"
      });
    }

    const r=await pool.query(
      "SELECT id,password_hash FROM customers WHERE email=$1",
      [email]
    );

    if(!r.rowCount||!(await bcrypt.compare(password,r.rows[0].password_hash))){
      return s.status(401).json({
        error:"Email သို့မဟုတ် Password မှားနေပါတယ်။"
      });
    }

    startCustomerSession(q,s,r.rows[0].id);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Login failed"});
  }
});

app.post("/api/customer/logout",customer,(q,s)=>{
  q.session.destroy(err=>{
    if(err){
      console.error("Customer logout session error:",err.message);
      return s.status(500).json({error:"Logout မအောင်မြင်ပါ။"});
    }
    s.clearCookie("connect.sid",{
      httpOnly:true,
      sameSite:"lax",
      secure:process.env.NODE_ENV==="production",
      path:"/"
    });
    s.json({ok:true});
  });
});

app.get("/api/customer/me",async(q,s)=>{
  s.set("Cache-Control","no-store");
  try{
    if(!q.session.customerId)return s.json({loggedIn:false});

    const r=await pool.query(_packages_code_unique
    ON supplier_catalog_packages(provider_id, supplier_package_code)
    WHERE supplier_package_code IS NOT NULL AND supplier_package_code <> ''
  `);

  // Supplier package cost change history.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_price_history (
      id BIGSERIAL PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE,
      supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL,
      package_name TEXT NOT NULL,
      old_cost NUMERIC(18,6),
      new_cost NUMERIC(18,6),
      old_currency TEXT NOT NULL,
      new_currency TEXT NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_price_history_package_idx
    ON supplier_price_history(provider_id, supplier_catalog_package_id, changed_at DESC)
  `);

  // Store package price changes caused by supplier auto repricing.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store_package_price_history (
      id BIGSERIAL PRIMARY KEY,
      package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL,
      package_title TEXT NOT NULL,
      game_name TEXT NOT NULL,
      old_price_usd NUMERIC(18,6) NOT NULL,
      new_price_usd NUMERIC(18,6) NOT NULL,
      old_price_mmk NUMERIC(18,2) NOT NULL,
      new_price_mmk NUMERIC(18,2) NOT NULL,
      old_supplier_cost_usd NUMERIC(18,6) NOT NULL,
      new_supplier_cost_usd NUMERIC(18,6) NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS store_package_price_history_changed_idx
    ON store_package_price_history(changed_at DESC, id DESC)
  `);

  // Extend Store Price History for manual admin changes.
  await pool.query(`
    ALTER TABLE store_package_price_history
    ADD COLUMN IF NOT EXISTS change_source TEXT NOT NULL DEFAULT 'supplier_auto',
    ADD COLUMN IF NOT EXISTS old_package_title TEXT
  `);
  await pool.query(`
    ALTER TABLE store_package_price_history
    ALTER COLUMN old_supplier_cost_usd DROP NOT NULL,
    ALTER COLUMN new_supplier_cost_usd DROP NOT NULL
  `);

  // Admin USD/MMK rate and profit margin change history.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pricing_settings_history (
      id BIGSERIAL PRIMARY KEY,
      old_usd_mmk_rate NUMERIC(18,4),
      new_usd_mmk_rate NUMERIC(18,4),
      old_profit_margin_percent NUMERIC(8,2),
      new_profit_margin_percent NUMERIC(8,2),
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS pricing_settings_history_changed_idx
    ON pricing_settings_history(changed_at DESC, id DESC)
  `);

  // Link store mappings to supplier catalog records.
  await pool.query(`
    ALTER TABLE supplier_game_mappings
    ALTER COLUMN supplier_game_code DROP NOT NULL
  `);
  await pool.query(`
    ALTER TABLE supplier_game_mappings
    ADD COLUMN IF NOT EXISTS supplier_catalog_game_id INTEGER
    REFERENCES supplier_catalog_games(id) ON DELETE SET NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_game_mappings_catalog_idx
    ON supplier_game_mappings(provider_id, supplier_catalog_game_id)
  `);

  await pool.query(`
    ALTER TABLE supplier_package_mappings
    ALTER COLUMN supplier_package_code DROP NOT NULL
  `);
  await pool.query(`
    ALTER TABLE supplier_package_mappings
    ADD COLUMN IF NOT EXISTS supplier_catalog_package_id INTEGER
    REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_package_mappings_catalog_idx
    ON supplier_package_mappings(provider_id, supplier_catalog_package_id)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_orders (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      provider_id INTEGER NOT NULL REFERENCES supplier_providers(id),
      idempotency_key TEXT NOT NULL UNIQUE,
      supplier_order_id TEXT,
      status TEXT NOT NULL DEFAULT 'Pending'
        CHECK(status IN ('Pending','Submitted','Processing','Completed','Failed','Unknown')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_orders_provider_status_idx
    ON supplier_orders(provider_id, status, id DESC)
  `);
  // Allow multiple supplier attempts for one customer order.
  await pool.query(`
    ALTER TABLE supplier_orders
    DROP CONSTRAINT IF EXISTS supplier_orders_order_id_key
  `);
  await pool.query(`
    ALTER TABLE supplier_orders
    ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1
    CHECK(attempt_number >= 1)
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS supplier_orders_order_attempt_unique
    ON supplier_orders(order_id, attempt_number)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_orders_order_history_idx
    ON supplier_orders(order_id, id DESC)
  `);

  // Audit trail for admin reconciliation of unknown supplier attempts.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_attempt_reconciliations (
      id BIGSERIAL PRIMARY KEY,
      supplier_order_id INTEGER NOT NULL UNIQUE
        REFERENCES supplier_orders(id) ON DELETE CASCADE,
      order_id INTEGER NOT NULL
        REFERENCES orders(id) ON DELETE CASCADE,
      previous_status TEXT NOT NULL CHECK(previous_status='Unknown'),
      new_status TEXT NOT NULL CHECK(new_status IN ('Completed','Failed')),
      admin_actor TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(char_length(reason) BETWEEN 10 AND 500),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_attempt_reconciliations_order_idx
    ON supplier_attempt_reconciliations(order_id, created_at DESC, id DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS supplier_package_mappings_package_idx

    ON supplier_package_mappings(package_id)
  `);

  // Register supplier slots only. No API connection or credentials yet.
  await pool.query(`
    INSERT INTO supplier_providers (code, name, base_url, enabled)
    VALUES
      ('HEXZ', 'Hexz Distribution', NULL, FALSE),
      ('PACKETUP', 'PacketUP', NULL, FALSE),
      ('IMOTOP', 'iMo Top', NULL, FALSE)
    ON CONFLICT(code) DO NOTHING
  `);



  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_payment_settings (
      payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay')),
      account_name TEXT NOT NULL DEFAULT '',
      phone_number TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    INSERT INTO wallet_payment_settings(payment_method)
    VALUES ('KBZPay'),('WavePay')
    ON CONFLICT(payment_method) DO NOTHING
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallets (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
      balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_deposits (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),
      proof_file TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending'
        CHECK(status IN ('Pending','Approved','Rejected')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_at TIMESTAMPTZ,
      rejection_reason TEXT
    )
  `);

  // Wallet deposit status migration: preserve legacy Approved records.
  await pool.query(`
    ALTER TABLE wallet_deposits
    DROP CONSTRAINT IF EXISTS wallet_deposits_status_check
  `);

  await pool.query(`
    ALTER TABLE wallet_deposits
    ADD CONSTRAINT wallet_deposits_status_check
    CHECK(status IN ('Pending','Approved','Completed','Rejected'))
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id),
      transaction_type TEXT NOT NULL
        CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT')),
      amount BIGINT NOT NULL CHECK(amount > 0),
      reference_id TEXT,
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Allow referral bonus transactions while preserving existing wallet records.
  await pool.query(`
    ALTER TABLE wallet_transactions
    DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check
  `);
  await pool.query(`
    ALTER TABLE wallet_transactions
    ADD CONSTRAINT wallet_transactions_transaction_type_check
    CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS'))
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS wallet_deposits_customer_idx
    ON wallet_deposits(customer_id, id DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS wallet_transactions_customer_idx
    ON wallet_transactions(customer_id, id DESC)
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_withdrawals (
      id BIGSERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      amount BIGINT NOT NULL CHECK(amount > 0),
      fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0),
      held_amount BIGINT NOT NULL CHECK(held_amount = amount + fee_amount),
      phone_number TEXT NOT NULL,
      account_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')),
      rejection_reason TEXT,
      reviewed_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS wallet_withdrawals_customer_idx
    ON wallet_withdrawals(customer_id,id DESC)
  `);
  await pool.query(`
    ALTER TABLE wallet_transactions
    DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check
  `);
  await pool.query(`
    ALTER TABLE wallet_transactions
    ADD CONSTRAINT wallet_transactions_transaction_type_check
    CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL','WITHDRAWAL_REFUND'))
  `);
  await ensureReferralReferenceUniqueIndex(pool);

  // Per-game player/server ID and account verification preferences.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_topup_settings (
      game_id INTEGER PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
      player_id_required BOOLEAN NOT NULL DEFAULT TRUE,
      server_id_required BOOLEAN NOT NULL DEFAULT FALSE,
      account_verification_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    ALTER TABLE game_topup_settings
      ADD COLUMN IF NOT EXISTS server_input_type TEXT NOT NULL DEFAULT 'text',
      ADD COLUMN IF NOT EXISTS server_options JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS server_label TEXT NOT NULL DEFAULT 'Server ID'
  `);
  await pool.query(`
    INSERT INTO game_topup_settings(game_id)
    SELECT id FROM games
    ON CONFLICT(game_id) DO NOTHING
  `);

  await ensureProofRetentionSchema(pool);
  const proofStorageRuntime=createProofStorageRuntime({
    uploadDir
  });
  console.info("[PROOF_STORAGE] selected driver: "+proofStorageRuntime.driver);
  proofStorage=proofStorageRuntime.storage;
  let proofDeletionWorkerRunning=false;
  const runProofDeletionWorker=async()=>{
    if(proofDeletionWorkerRunning)return;
    proofDeletionWorkerRunning=true;
    try{
      await processProofDeletionBatch({
        pool,
        storage:proofStorageRuntime.storage,
        batchSize:10,
        leaseSeconds:600,
        maxAttempts:12
      });
    }catch(e){
      const code=String(e?.code||"WORKER_FAILED").replace(/[^A-Za-z0-9_.-]/g,"_").slice(0,64);
      console.error("Proof deletion worker failed:",code);
    }finally{
      proofDeletionWorkerRunning=false;
    }
  };
  let proofRetentionSweepRunning=false;
  const runProofRetentionSweep=async()=>{
    if(proofRetentionSweepRunning)return;
    proofRetentionSweepRunning=true;
    try{
      await enqueueExpiredProofDeletions(pool);
      await runProofDeletionWorker();
    }catch(e){
      const code=String(e?.code||"RETENTION_SWEEP_FAILED").replace(/[^A-Za-z0-9_.-]/g,"_").slice(0,64);
      console.error("Proof retention sweep failed:",code);
    }finally{
      proofRetentionSweepRunning=false;
    }
  };
  const proofDeletionWorkerTimer=setInterval(runProofDeletionWorker,60000);
  proofDeletionWorkerTimer.unref();
  const proofRetentionTimer=setInterval(runProofRetentionSweep,24*60*60*1000);
  proofRetentionTimer.unref();
  await runProofRetentionSweep();

  app.listen(Number(process.env.PORT||3000),()=>{
    console.log("MM GAME STORE PostgreSQL server ready at http://127.0.0.1:3000");
  });
}

start().catch(e=>{
  console.error("SERVER START FAILED:",e.message);
  process.exit(1);
});
