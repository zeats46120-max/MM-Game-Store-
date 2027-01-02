require("dotenv").config();

const express=require("express");
const bcrypt=require("bcryptjs");
const helmet=require("helmet");
const rateLimit=require("express-rate-limit");
const multer=require("multer");
const path=require("path");
const fs=require("fs");
const crypto=require("crypto");
const {Pool}=require("pg");
const {getDraftPreviewPrice,buildPreviewPackages}=require("./catalog-preview");
const {registerWalletWithdrawalRoutes}=require("./wallet-withdrawals");
const {registerWalletDepositRoutes}=require("./wallet-deposits");
const {runWalletMigrations}=require("./wallet-migrations");
const {runOrderRefundLedgerMigration}=require("./order-refunds");
const {runSupplierOutboxMigration,enqueueSupplierOrder}=require("./supplier-outbox");
const {runPacketUpWebhookInboxMigration,acceptPacketUpWebhookEvent}=require("./suppliers/packetup-webhook-inbox");
const {validateOrderIdempotencyKey,createOrderRequestHash}=require("./customer-order-idempotency");
const { createProofStorageRuntime }=require("./proof-storage-runtime");
const { ensureProofDeletionOutboxSchema, ensureProofRetentionSchema, ensureLegacyApprovedProofRetentionSchema, enqueueExpiredProofDeletions, processProofDeletionBatch }=require("./proof-deletion-outbox");
const { registerPrivateProofRoutes }=require("./proof-routes");
const { createWalletDepositUploadHandler }=require("./proof-upload-handler");
const { ensureWalletDepositProofHashSchema }=require("./wallet-deposit-proof-hash");
const { isProofRetentionCleanupEnabled }=require("./proof-retention-config");
const {installGracefulShutdown}=require("./graceful-shutdown");
const {createSessionMiddleware,csrfTokenHandler,csrfProtection,admin,customer,startCustomerSession}=require("./session-security");
const {googleConfig,createGoogleAttempt,validGoogleAttempt,exchangeGoogleCode,ensureGoogleCustomerSchema,googleCustomer}=require("./google-auth");
const {reserveReferralCode,normalizeDisplayName}=require("./referral-code");
const {normalizeEmail}=require("./public/js/customer-email");
const curatedPreview=require("./curated-stage");
const curatedStage=curatedPreview.enabled();
const googleEnabled=process.env.GOOGLE_CUSTOMER_LOGIN_ENABLED==="true";
const googleOAuth=googleConfig();
if(googleEnabled&&!googleOAuth)throw new Error("Google customer login needs valid GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI");

if(!process.env.DATABASE_URL||!process.env.SESSION_SECRET){
  throw new Error("DATABASE_URL or SESSION_SECRET missing in .env");
}

const app=express();
app.set("trust proxy",1);
const pool=new Pool({
  connectionString:process.env.DATABASE_URL,
  max:10,
  connectionTimeoutMillis:10000,
  idleTimeoutMillis:30000
});
const uploadDir=path.join(__dirname,"uploads");
fs.mkdirSync(uploadDir,{recursive:true,mode:0o700});
const uploadDirStat=fs.lstatSync(uploadDir);
if(!uploadDirStat.isDirectory()||uploadDirStat.isSymbolicLink()){
  throw new Error("Proof upload directory must be a real directory");
}
fs.chmodSync(uploadDir,0o700);
const securedUploadDirStat=fs.lstatSync(uploadDir);
if(!securedUploadDirStat.isDirectory()||(securedUploadDirStat.mode&0o077)!==0){
  throw new Error("Proof upload directory permissions must be private");
}
// Validate private storage before session initialization or database migrations.
const proofStorageRuntime=createProofStorageRuntime({ uploadDir });
const proofStorage=proofStorageRuntime.storage;


pool.on("error",e=>console.error("PostgreSQL pool error:",e.message));

app.use(helmet({
  contentSecurityPolicy:{
    reportOnly:false,
    useDefaults:false,
    directives:{
      defaultSrc:["'self'"],
      baseUri:["'self'"],
      connectSrc:["'self'"],
      fontSrc:["'self'","data:"],
      formAction:["'self'"],
      frameAncestors:["'self'"],
      imgSrc:["'self'","data:","https://play-lh.googleusercontent.com"],
      manifestSrc:["'self'"],
      mediaSrc:["'self'"],
      objectSrc:["'none'"],
      scriptSrc:["'self'"],
      scriptSrcAttr:["'none'"],
      styleSrc:["'self'"],
      styleSrcAttr:["'none'"],
      workerSrc:["'self'"]
    }
  }
}));

// Render readiness: return healthy only when PostgreSQL answers a lightweight query.
app.get("/health",async(q,s)=>{
  s.set("Cache-Control","no-store");
  try{
    const result=await pool.query("SELECT 1 AS ok");
    if(!result.rowCount) return s.status(503).json({ok:false});
    return s.status(200).json({ok:true});
  }catch(_){
    return s.status(503).json({ok:false});
  }
});
// PacketUP webhook uses raw-body HMAC authentication, independent of browser sessions and CSRF.
app.post("/webhooks/packetup",
  rateLimit({windowMs:60000,limit:300,standardHeaders:true,legacyHeaders:false}),
  express.raw({type:"application/json",limit:"1mb"}),
  async(q,s)=>{
    try{
      const secrets=[
        process.env.PACKETUP_WEBHOOK_SECRET,
        process.env.PACKETUP_WEBHOOK_SECRET_PREVIOUS
      ].filter(Boolean);
      if(!secrets.length){
        return s.status(503).json({error:"Supplier webhook is not configured"});
      }
      await acceptPacketUpWebhookEvent(pool,{
        secret:secrets.length===1?secrets[0]:secrets,
        eventId:q.get("X-Webhook-Id"),
        eventType:q.get("X-Webhook-Event"),
        timestamp:q.get("X-Webhook-Timestamp"),
        signature:q.get("X-Webhook-Signature"),
        rawBody:q.body
      });
      return s.sendStatus(204);
    }catch(error){
      if(error.code==="PACKETUP_WEBHOOK_SIGNATURE_INVALID"){
        return s.status(401).json({error:"Invalid supplier webhook signature"});
      }
      if(error.code==="PACKETUP_WEBHOOK_INVALID_EVENT"){
        return s.status(400).json({error:"Invalid supplier webhook event"});
      }
      if(error.code==="PACKETUP_WEBHOOK_NOT_CONFIGURED"){
        return s.status(503).json({error:"Supplier webhook is not configured"});
      }
      if(error.code==="PACKETUP_WEBHOOK_EVENT_CONFLICT"){
        return s.status(409).json({error:"Supplier webhook event ID conflict"});
      }
      console.error("PacketUP webhook inbox error:",error.message);
      return s.status(500).json({error:"Supplier webhook could not be stored"});
    }
  }
);

app.use(express.json());
app.use(express.urlencoded({extended:true}));

app.use(createSessionMiddleware({
  pool,
  secret:process.env.SESSION_SECRET,
  isProduction:process.env.NODE_ENV==="production"
}));

 app.get("/api/csrf-token",csrfTokenHandler);
registerPrivateProofRoutes(app,{pool,getStorage:()=>proofStorage,logger:console});
app.use("/api",csrfProtection);

// Public uploads access disabled
app.use(express.static(path.join(__dirname,"public")));
if(curatedStage)require("./scripts/store-icons")(app);

const limiter=rateLimit({windowMs:900000,limit:8,standardHeaders:true,legacyHeaders:false,message:{error:"Login ကြိုးစားမှုများလွန်းပါတယ်။ ၁၅ မိနစ်စောင့်ပါ။"}});
const customerLimiter=rateLimit({windowMs:900000,limit:10});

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
      AND scp.cost IS NOT NULL AND scp.cost>0 AND UPPER(scp.currency)='USD'
  `,[packageId]);
  return r.rows[0]?.cost==null?null:r.rows[0].cost;
}

async function getEligibleSuppliers(client,packageId){
  const r=await client.query(`
    SELECT
      sp.id AS provider_id,
      sp.code AS provider_code,
      sp.name AS provider_name,
      COALESCE(NULLIF(BTRIM(gm.supplier_game_code),''),scg.supplier_game_code) AS supplier_game_code,
      COALESCE(NULLIF(BTRIM(pm.supplier_package_code),''),scp.supplier_package_code) AS supplier_package_code,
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
      COALESCE(NULLIF(BTRIM(gm.supplier_game_code),''),scg.supplier_game_code) AS supplier_game_code,
      COALESCE(NULLIF(BTRIM(pm.supplier_package_code),''),scp.supplier_package_code) AS supplier_package_code,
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

// Prices are stored to six decimal places. Work in integer micro-USD to
// avoid floating-point drift when adding a supplier price change to a promotion.
function nextManualSupplierPrice(currentUsd,oldCost,newCost){
  const toMicros=value=>{
    const n=Number(value);
    return value!=null && Number.isFinite(n) && n>0 && n<=100000000
      ? Math.round(n*1000000) : null;
  };
  const current=toMicros(currentUsd),previous=toMicros(oldCost),next=toMicros(newCost);
  if(current==null || next==null || next===0)return null;
  // No previous eligible cost means no known increase to pass through.
  // Keep the manual price unless the newly verified supplier cost is lower.
  if(previous==null)return (Math.min(current,next)/1000000).toFixed(6);
  if(next===previous)return (current/1000000).toFixed(6);
  const target=next>previous ? current+(next-previous) : Math.min(current,next);
  return (target/1000000).toFixed(6);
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
    if(newCost==null || !Number.isFinite(Number(newCost)) || Number(newCost)<=0 || Number(newCost)>100000000)continue;
    const roundedUsd=Number(newCost).toFixed(6);

    const current=await client.query(`
      SELECT p.price_usd::text AS price_usd,
             p.price::text AS price_mmk,
             p.price_source,
             p.title AS package_title,
             g.name AS game_name
      FROM packages p
      JOIN games g ON g.id=p.game_id
      WHERE p.id=$1
      FOR UPDATE OF p
    `,[id]);
    if(!current.rowCount)continue;
    const row=current.rows[0];
    const targetUsd=row.price_source==="supplier_auto" ? roundedUsd
      : row.price_source==="manual_admin" ? nextManualSupplierPrice(row.price_usd,oldCost,roundedUsd)
      : null;
    if(targetUsd==null || (row.price_usd!==null && Number(row.price_usd)===Number(targetUsd)))continue;

    // Auto prices follow the verified cost exactly. Manual promotions follow
    // only the increase amount or a decrease that crosses the manual price.
    // Retain their mode until the admin explicitly resets to Supplier Auto.
    const updated=await client.query(`
      UPDATE packages
      SET price_usd=$1::numeric,
          price=ROUND($1::numeric*$2::numeric*(1+$3::numeric/100)/10)*10
      WHERE id=$4 AND price_source=$5
      RETURNING price::text AS price_mmk
    `,[targetUsd,rate,margin,id,row.price_source]);
    if(!updated.rowCount)continue;

    await client.query(`
      INSERT INTO store_package_price_history (
        package_id,package_title,game_name,
        old_price_usd,new_price_usd,
        old_price_mmk,new_price_mmk,
        old_supplier_cost_usd,new_supplier_cost_usd
      )
      VALUES ($1,$2,$3,$4::numeric,$5::numeric,$6::numeric,$7::numeric,$8::numeric,$9::numeric)
    `,[id,row.package_title,row.game_name,row.price_usd,targetUsd,row.price_mmk,updated.rows[0].price_mmk,oldCost,roundedUsd]);
  }
}

// Customer catalog
app.get("/api/catalog",async(q,s)=>{
  try{
    const [g,p,drafts]=await Promise.all([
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
      pool.query("SELECT p.id,p.game_id,p.title,p.price,p.active FROM packages p JOIN games g ON g.id=p.game_id WHERE p.active=1 AND p.price>0 AND g.active=1 ORDER BY p.id"),
      pool.query("SELECT p.game_id,p.title,p.price,p.active,p.price_usd,g.name AS game_name FROM packages p JOIN games g ON g.id=p.game_id WHERE p.active=0 AND p.price=0 AND p.price_usd IS NULL AND g.active=1 ORDER BY p.id")
    ]);
    if(curatedStage){s.set("Cache-Control","no-store");const all=await pool.query(`SELECT g.*, COALESCE(gs.player_id_required,TRUE) AS player_id_required, COALESCE(gs.server_id_required,FALSE) AS server_id_required, COALESCE(gs.server_input_type,\'text\') AS server_input_type, COALESCE(gs.server_options,\'[]\'::jsonb) AS server_options, COALESCE(gs.server_label,\'Server ID\') AS server_label FROM games g LEFT JOIN game_topup_settings gs ON gs.game_id=g.id ORDER BY g.id`);return s.json(await curatedPreview.readCatalog(pool,all.rows));}
    s.json({games:g.rows,packages:p.rows,previewPackages:buildPreviewPackages(drafts.rows)});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Catalog load failed"});
  }
});

// Read-only authenticated staging quote: never commits an order or debits a wallet.
app.get("/api/customer/stage-quote",customer,async(q,s)=>{
 s.set("Cache-Control","no-store");
 if(!curatedStage)return s.sendStatus(404);
 try{
  const result=await curatedPreview.quote(pool,Number(q.query.packageId),q.query.region,q.session.customerId);
  if(!result)return s.status(409).json({error:"Package သို့မဟုတ် Region မှန်ကန်မှု အတည်မပြုနိုင်ပါ။"});
  return s.json(result);
 }catch(e){return s.status(503).json({error:"Quote unavailable"});}
});
// Account lookup uses the already-isolated PacketUP preview, not the purchasing API.
app.post("/api/customer/stage-check",customer,rateLimit({windowMs:60000,limit:5}),async(q,s)=>{
 s.set("Cache-Control","no-store");
 if(!curatedStage)return s.sendStatus(404);
 try{const {status,...result}=await curatedPreview.checkAccount(pool,q.body||{});return s.status(status).json(result);}
 catch{return s.status(503).json({error:"Account check unavailable"});}
});
// Customer login mode is server-controlled; ignore any client-side mode switch.
app.get("/api/customer/auth-mode",(q,s)=>{
  s.set("Cache-Control","no-store");
  s.json({googleEnabled:!!googleOAuth});
});
app.post("/api/customer/google/start",customerLimiter,async(q,s)=>{
  if(!googleEnabled||!googleOAuth)return s.status(503).json({error:"Google Login မဖွင့်ရသေးပါ။"});
  const entered=typeof q.body?.referralCode==="string"?q.body.referralCode.trim():"";
  const referral=entered.length<=32&&/^[A-Za-z0-9_-]+$/.test(entered)?entered:"";
  const link=q.body?.link===true;
  const linkId=link?Number(q.session?.customerId||0):null;
  if(link&&(!Number.isSafeInteger(linkId)||linkId<1))return s.status(401).json({error:"Email Account ဖြင့် အရင် Login ဝင်ပါ။"});
   const auth=createGoogleAttempt(googleOAuth,link?"":referral);
  auth.attempt.linkId=linkId;
  q.session.googleAttempt=auth.attempt;
  q.session.save(err=>{
    if(err)return s.status(500).json({error:"Google Login စတင်မရပါ။"});
    s.set("Cache-Control","no-store");
    s.json({url:auth.url});
  });
});
app.get("/api/customer/google/callback",async(q,s)=>{
  s.set("Cache-Control","no-store");
  const finish=code=>s.redirect(303,"/?google="+encodeURIComponent(code)+"#account");
  if(!googleEnabled||!googleOAuth)return finish("unavailable");
  const attempt=q.session?.googleAttempt;
  if(!validGoogleAttempt(attempt,q.query.state))return finish("invalid");
  delete q.session.googleAttempt;
  try{
    // Consume state before exchanging a single-use authorization code.
    await new Promise((resolve,reject)=>q.session.save(err=>err?reject(err):resolve()));
    if(q.query.error)return finish("cancelled");
    if(attempt.linkId!==null&&Number(q.session?.customerId)!==attempt.linkId)return finish("invalid");
    const profile=await exchangeGoogleCode(googleOAuth,attempt,q.query.code);
    const id=await googleCustomer(pool,profile,attempt.referralCode,attempt.linkId);
    startCustomerSession(q,s,id,{provider:"google",redirectTo:"/?google=success#account"});
  }catch(e){
    // Never log identity tokens, credentials or raw user information.
    if(e.code==="existing_email")return finish("existing_email");
    if(e.code==="invalid_referral")return finish("invalid_referral");
    if(e.code==="link_conflict")return finish("link_conflict");
    console.error("Google Login failed:",["invalid_token","invalid_code","google_request_failed","google_keys_invalid","google_response_invalid"].includes(e.code)?e.code:"login_failed");
    return finish("failed");
  }
});

// Email/password registration and login remain available.
app.post("/api/customer/register",customerLimiter,async(q,s)=>{
  let client=null;
  try{
    const username=normalizeDisplayName(q.body?.username);
    const email=normalizeEmail(q.body?.email);
    const password=typeof q.body?.password==="string"?q.body.password:"";

    if(!username){
      return s.status(400).json({error:"Full Name ကို ၂ လုံးမှ ၆၄ လုံးအတွင်း မှန်ကန်စွာ ထည့်ပါ။"});
    }
    if(Buffer.byteLength(password,"utf8")>72||(q.body?.confirmPassword!==undefined&&q.body.confirmPassword!==password)){
      return s.status(400).json({error:"Password နှစ်ခု ကိုက်ညီမှု ရှိမရှိ စစ်ဆေးပါ။"});
    }
    if(!email){
      return s.status(400).json({error:"မှန်ကန်သော Email Address ထည့်ပါ။ ဥပမာ name@example.com"});
    }
    if(password.length<8||password.length>72){
      return s.status(400).json({error:"Password ကို ၈ လုံးမှ ၇၂ လုံးအတွင်း ထည့်ပါ။"});
    }

    const enteredReferral=typeof q.body?.referralCode==="string"?q.body.referralCode.trim():"";
    const referralCode=enteredReferral.length<=32&&/^[A-Za-z0-9_-]+$/.test(enteredReferral)?enteredReferral:"";

    const hash=await bcrypt.hash(password,12);
    client=await pool.connect();
    await client.query("BEGIN");

    // Full names are display labels; only normalized email uniquely identifies this login.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["customer-email:"+email]);

    const exists=await client.query(
      "SELECT id FROM customers WHERE LOWER(email)=LOWER($1)",
      [email]
    );
    if(exists.rowCount){
      await client.query("ROLLBACK");
      return s.status(409).json({error:"Email အသုံးပြုပြီးသားပါ။"});
    }

    let referrerId=null;
    if(referralCode){
      const ref=await client.query(
        "SELECT id FROM customers WHERE referral_code=$1",
        [referralCode]
      );
      // Invalid, unknown or wrong-case codes are simply skipped.
      if(ref.rowCount)referrerId=ref.rows[0].id;
    }

    const ownReferralCode=await reserveReferralCode(client);
    const result=await client.query(
      `INSERT INTO customers(username,email,password_hash,created_at,referral_code,referred_by_customer_id)
       VALUES($1,$2,$3,NOW(),$4,$5) RETURNING id`,
      [username,email,hash,ownReferralCode,referrerId]
    );
    await client.query("COMMIT");
    startCustomerSession(q,s,result.rows[0].id);
  }catch(e){
    if(client)await client.query("ROLLBACK").catch(()=>{});
    if(e.code==="23505"){
      return s.status(409).json({error:"Email အသုံးပြုပြီးသားပါ။"});
    }
    console.error(e);
    s.status(500).json({error:"Registration failed"});
  }finally{
    if(client)client.release();
  }
});

// Customer login
app.post("/api/customer/login",customerLimiter,async(q,s)=>{
  try{
    const email=normalizeEmail(q.body?.email);
    const password=typeof q.body?.password==="string"?q.body.password:"";

    if(!email||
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
      console.error("Admin logout session error:",err.message);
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
  try{
    if(!q.session.customerId)return s.json({loggedIn:false});

    const r=await pool.query(
      "SELECT id,username,email,referral_code,(google_sub IS NOT NULL) AS google_linked FROM customers WHERE id=$1",
      [q.session.customerId]
    );

    if(!r.rowCount)return s.json({loggedIn:false});

    await pool.query(
      `INSERT INTO customer_daily_visits(customer_id,visit_date)
       VALUES($1,(NOW() AT TIME ZONE 'Asia/Yangon')::date)
       ON CONFLICT(customer_id,visit_date) DO NOTHING`,
      [q.session.customerId]
    );

    s.json({loggedIn:true,customer:r.rows[0]});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Account load failed"});
  }
});

app.get("/api/customer/orders",customer,async(q,s)=>{
  try{
    const r=await pool.query(
      `SELECT id,game_name,package_name,price,player_id,server_id,
       status,created_at FROM orders
       WHERE customer_id=$1 ORDER BY id DESC`,
      [q.session.customerId]
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Orders load failed"});
  }
});


// Customer rankings: separate referral and completed package purchase rankings
app.get("/api/customer/rankings",customer,async(q,s)=>{
  try{
    const period=String(q.query.period||"daily").toLowerCase();
    if(!["daily","weekly","monthly"].includes(period)){
      return s.status(400).json({error:"Ranking period မမှန်ပါ။"});
    }

    const bounds=`
      WITH bounds AS (
        SELECT
          (date_trunc(
            CASE $1 WHEN 'daily' THEN 'day'
                    WHEN 'weekly' THEN 'week'
                    ELSE 'month' END,
            NOW() AT TIME ZONE 'Asia/Yangon'
          ) AT TIME ZONE 'Asia/Yangon') AS start_at
      )
    `;

    const [referrals,purchases]=await Promise.all([
      pool.query(`${bounds}
        SELECT
          ROW_NUMBER() OVER (
            ORDER BY COUNT(DISTINCT referred.id) DESC, inviter.username ASC
          )::int AS rank,
          inviter.username,
          COUNT(DISTINCT referred.id)::int AS referred_accounts
        FROM customers inviter
        JOIN customers referred
          ON referred.referred_by_customer_id=inviter.id
        JOIN wallet_deposits d
          ON d.customer_id=referred.id
         AND d.status IN ('Completed','Approved')
        CROSS JOIN bounds b
        WHERE d.reviewed_at >= b.start_at
          AND d.reviewed_at <= NOW()
        GROUP BY inviter.id,inviter.username
        ORDER BY referred_accounts DESC,inviter.username ASC
        LIMIT 10
      `,[period]),
      pool.query(`${bounds}
        SELECT
          ROW_NUMBER() OVER (
            ORDER BY COUNT(*) DESC, COALESCE(SUM(o.price),0) DESC, c.username ASC
          )::int AS rank,
          c.username,
          COUNT(*)::int AS completed_orders,
          COALESCE(SUM(o.price),0)::numeric AS purchase_total
        FROM customers c
        JOIN orders o ON o.customer_id=c.id
        CROSS JOIN bounds b
        WHERE o.status='Completed'
          AND o.created_at >= b.start_at
          AND o.created_at <= NOW()
        GROUP BY c.id,c.username
        ORDER BY completed_orders DESC,purchase_total DESC,c.username ASC
        LIMIT 10
      `,[period])
    ]);

    s.json({
      ok:true,
      period,
      timezone:"Asia/Yangon",
      referral:referrals.rows,
      purchases:purchases.rows
    });
  }catch(e){
    console.error("Customer rankings error:",e);
    s.status(500).json({error:"Ranking load failed"});
  }
});

// Secure payment proof upload
function uploadProof(q,s,n){
  upload.single("proof")(q,s,e=>{
    if(e){
      const status=e.code==="LIMIT_FILE_SIZE"?413:400;
      return s.status(status).json({
        error:e.code==="LIMIT_FILE_SIZE"
          ?"ပုံဖိုင်အရွယ်အစား 5MB ထက် မကျော်ရပါ။"
          :"ပုံဖိုင် Upload မအောင်မြင်ပါ။"
      });
    }
    n();
  });
}

// Customer can view payment account details after login
app.get("/api/customer/wallet/payment-settings",customer,async(q,s)=>{
  try{
    const r=await pool.query(
      "SELECT payment_method,account_name,phone_number FROM wallet_payment_settings ORDER BY payment_method"
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Payment settings load failed"});
  }
});

// Customer wallet balance
app.get("/api/customer/wallet",customer,async(q,s)=>{
  try{
    await pool.query(
      "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
      [q.session.customerId]
    );
    const r=await pool.query(
      "SELECT balance FROM wallets WHERE customer_id=$1",
      [q.session.customerId]
    );
    s.json({balance:Number(r.rows[0].balance)});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Wallet load failed"});
  }
});

// Customer deposit history
app.get("/api/customer/wallet/deposits",customer,async(q,s)=>{
  try{
    const r=await pool.query(
      `SELECT id,amount,payment_method,status,created_at,reviewed_at
       FROM wallet_deposits WHERE customer_id=$1 ORDER BY id DESC`,
      [q.session.customerId]
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Deposit history load failed"});
  }
});

// Customer wallet transaction history
app.get("/api/customer/wallet/transactions",customer,async(q,s)=>{
  try{
    const r=await pool.query(
      `SELECT id,transaction_type,amount,reference_id,description,created_at
       FROM wallet_transactions WHERE customer_id=$1 ORDER BY id DESC`,
      [q.session.customerId]
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Wallet history load failed"});
  }
});

registerWalletWithdrawalRoutes(app,{pool,customer,admin,customerLimiter});

const customerDepositLimiter=rateLimit({windowMs:900000,limit:5,standardHeaders:true,legacyHeaders:false,message:{error:"Deposit တင်မှုများလွန်းပါတယ်။ ၁၅ မိနစ်စောင့်ပြီး ပြန်ကြိုးစားပါ။"}});
// Store wallet deposit proofs through the configured private storage adapter.
app.post(
  "/api/customer/wallet/deposits",
  customer,
  customerDepositLimiter,
  uploadProof,
  createWalletDepositUploadHandler({ pool, getStorage: () => proofStorage, logger: console })
);

// Place order
app.post("/api/orders",customer,async(q,s)=>{
  if(curatedStage)return s.status(403).json({error:"Staging preview only. No purchases are enabled."});
  let client;
  let inTransaction=false;

  try{
    const {gameId,packageId,playerId,serverId}=q.body || {};
    const gid=Number(gameId);
    const pid=Number(packageId);
    const idempotencyKey=q.get("Idempotency-Key")||"";
    if(!validateOrderIdempotencyKey(idempotencyKey)){
      return s.status(400).json({error:"Order request key မမှန်ပါ။ ပြန်စမ်းကြည့်ပါ။"});
    }

    if(!Number.isSafeInteger(gid)||gid<=0||
       !Number.isSafeInteger(pid)||pid<=0||
       (playerId!==undefined && typeof playerId!=="string")||
       (typeof playerId==="string" && playerId.trim().length>150)||
       (serverId!==undefined && (typeof serverId!=="string" || serverId.trim().length>50))){
      return s.status(400).json({error:"ဂိမ်း၊ Package နဲ့ Player ID မှန်ကန်စွာ ဖြည့်ပေးပါ။"});
    }

    client=await pool.connect();
    await client.query("BEGIN");
    inTransaction=true;

    const customerId=q.session.customerId;
    const requestHash=createOrderRequestHash({
      gameId:gid,
      packageId:pid,
      playerId:playerId||"",
      serverId:serverId||null
    });
    await client.query(
      "SELECT pg_advisory_xact_lock(74125,hashtext($1))",
      [String(customerId)+":"+idempotencyKey]
    );
    const priorRequest=await client.query(
      "SELECT request_hash,order_id FROM customer_order_idempotency WHERE customer_id=$1 AND idempotency_key=$2",
      [customerId,idempotencyKey]
    );
    if(priorRequest.rowCount){
      if(priorRequest.rows[0].request_hash!==requestHash){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(409).json({error:"ဒီ Order request key ကို အခြားအချက်အလက်နဲ့ အသုံးပြုပြီးသားပါ။"});
      }
      const currentWallet=await client.query(
        "SELECT balance FROM wallets WHERE customer_id=$1",
        [customerId]
      );
      await client.query("COMMIT");
      inTransaction=false;
      return s.json({
        ok:true,
        orderId:priorRequest.rows[0].order_id,
        balance:currentWallet.rows[0]?.balance ?? null,
        replayed:true
      });
    }
    await lockSupplierPricePackages(client,[pid]);

    const g=await client.query(
      "SELECT id,name FROM games WHERE id=$1 AND active=1",
      [gid]
    );
    const p=await client.query(
      "SELECT id,title,price FROM packages WHERE id=$1 AND game_id=$2 AND active=1",
      [pid,gid]
    );

    if(!g.rowCount||!p.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(400).json({error:"ရွေးချယ်ထားသော Game သို့မဟုတ် Package မတွေ့ပါ။"});
    }

    const settingResult=await client.query(
      `SELECT player_id_required,server_id_required,server_input_type,server_options
       FROM game_topup_settings WHERE game_id=$1`,
      [gid]
    );
    const settings=settingResult.rows[0] || {
      player_id_required:true,
      server_id_required:false,
      server_input_type:"text",
      server_options:[]
    };

    if(settings.player_id_required && !(playerId||"").trim()){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(400).json({error:"ဒီဂိမ်းအတွက် Player ID ဖြည့်ပေးပါ။"});
    }

    if(settings.server_id_required && !(serverId||"").trim()){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(400).json({error:"ဒီဂိမ်းအတွက် Server ID ဖြည့်ပေးပါ။"});
    }
    if(settings.server_id_required && settings.server_input_type==="select"){
      const allowed=Array.isArray(settings.server_options)?settings.server_options:[];
      if(!allowed.includes((serverId||"").trim())){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(400).json({error:"မှန်ကန်သော Server ကို ရွေးချယ်ပေးပါ။"});
      }
    }

    const price=Number(p.rows[0].price);
    if(!Number.isSafeInteger(price)||price<=0){
      throw new Error("Invalid package price");
    }

    await client.query(
      "INSERT INTO wallets(customer_id,balance) VALUES($1,0) ON CONFLICT(customer_id) DO NOTHING",
      [customerId]
    );

    const w=await client.query(
      "SELECT balance FROM wallets WHERE customer_id=$1 FOR UPDATE",
      [customerId]
    );

    if(!w.rowCount||Number(w.rows[0].balance)<price){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(400).json({
        code:"WALLET_INSUFFICIENT",
        error:"Wallet လက်ကျန်ငွေ မလုံလောက်ပါ။ အရင်ဆုံး Wallet ထဲသို့ ငွေဖြည့်ပေးပါ။"
      });
    }

    const debit=await client.query(
      `UPDATE wallets
       SET balance=balance-$1,updated_at=NOW()
       WHERE customer_id=$2 AND balance >= $1
       RETURNING balance`,
      [price,customerId]
    );

    if(!debit.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(400).json({
        code:"WALLET_INSUFFICIENT",
        error:"Wallet လက်ကျန်ငွေ မလုံလောက်ပါ။"
      });
    }

    const order=await client.query(
      `INSERT INTO orders
       (game_name,package_name,price,player_id,server_id,contact,payment,
        proof_file,customer_id,status,created_at)
       VALUES($1,$2,$3,$4,$5,'','Wallet',NULL,$6,'Pending',NOW())
       RETURNING id`,
      [
        g.rows[0].name,
        p.rows[0].title,
        price,
        (playerId||"").trim() || "N/A",
        serverId && serverId.trim() ? serverId.trim() : null,
        customerId
      ]
    );

    await client.query(
      `INSERT INTO wallet_transactions
       (customer_id,transaction_type,amount,reference_id,description)
       VALUES($1,'PURCHASE',$2,$3,$4)`,
      [
        customerId,
        price,
        String(order.rows[0].id),
        "Game package purchase"
      ]
    );

    await client.query(
      `INSERT INTO customer_order_idempotency
       (customer_id,idempotency_key,request_hash,order_id)
       VALUES($1,$2,$3,$4)`,
      [customerId,idempotencyKey,requestHash,order.rows[0].id]
    );

    // Queue only when an enabled, fully mapped supplier can receive this order.
    // The outbox row commits atomically with the wallet debit and purchase ledger.
    const dispatchableSuppliers=await getEligibleSuppliers(client,pid);
    const mappedSuppliers=dispatchableSuppliers.filter(item=>
      typeof item.supplier_game_code==="string" && item.supplier_game_code.trim() &&
      typeof item.supplier_package_code==="string" && item.supplier_package_code.trim()
    );
    if(mappedSuppliers.length){
      await enqueueSupplierOrder(client,{
        orderId:Number(order.rows[0].id),
        suppliers:mappedSuppliers
      });
    }

    await client.query("COMMIT");
    inTransaction=false;

    s.json({
      ok:true,
      orderId:order.rows[0].id,
      balance:debit.rows[0].balance
    });

  }catch(e){
    if(client&&inTransaction){
      try{await client.query("ROLLBACK");}catch(_){}
    }
    console.error("Wallet purchase error:",e);
    s.status(500).json({error:"Order တင်မရပါ။ Wallet ငွေဖြတ်မှုကို စစ်ဆေးပြီး ပြန်ကြိုးစားပါ။"});
  }finally{
    if(client)client.release();
  }
});

// Admin payment account settings
app.get("/api/admin/wallet/payment-settings",admin,async(q,s)=>{
  try{
    const r=await pool.query(
      "SELECT payment_method,account_name,phone_number FROM wallet_payment_settings ORDER BY payment_method"
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Payment settings load failed"});
  }
});

app.put("/api/admin/wallet/payment-settings",admin,async(q,s)=>{
  const settings=q.body||{};
  for(const method of ["KBZPay","WavePay"]){
    const item=settings[method];
    if(!item||typeof item.account_name!=="string"||
       typeof item.phone_number!=="string"||
       item.account_name.trim().length>100||
       item.phone_number.trim().length>30){
      return s.status(400).json({error:"အကောင့်အချက်အလက် မမှန်ပါ။"});
    }
  }
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    for(const method of ["KBZPay","WavePay"]){
      const item=settings[method];
      await client.query(
        `INSERT INTO wallet_payment_settings(payment_method,account_name,phone_number,updated_at)
         VALUES($1,$2,$3,NOW())
         ON CONFLICT(payment_method) DO UPDATE SET
         account_name=EXCLUDED.account_name,
         phone_number=EXCLUDED.phone_number,
         updated_at=NOW()`,
        [method,item.account_name.trim(),item.phone_number.trim()]
      );
    }
    await client.query("COMMIT");
    s.json({ok:true});
  }catch(e){
    await client.query("ROLLBACK");
    console.error(e);
    s.status(500).json({error:"Payment settings save failed"});
  }finally{
    client.release();
  }
});

// Admin wallet transaction history (read-only)
app.get("/api/admin/wallet/transactions",admin,async(q,s)=>{
  try{
    const term=String(q.query.search||"").trim().slice(0,100);
    const page=Math.max(1,parseInt(q.query.page,10)||1);
    const limit=20;
    const offset=(page-1)*limit;
    const pattern="%"+term+"%";
    const idTerm=/^\d+$/.test(term)?term:"";
    const allowedTypes=["DEPOSIT","REFERRAL_BONUS","PURCHASE","REFUND","ADJUSTMENT","WITHDRAWAL_DEBIT","WITHDRAWAL_PAYOUT","WITHDRAWAL_FEE","WITHDRAWAL_REFUND"];
    const type=allowedTypes.includes(String(q.query.type||""))?String(q.query.type):"";

    const [countResult,transactionResult]=await Promise.all([
      pool.query(`
        SELECT COUNT(*)::int AS total
        FROM wallet_transactions wt
        JOIN customers c ON c.id=wt.customer_id
        WHERE ($1='' OR c.username ILIKE $2 OR c.email ILIKE $2 OR c.id::text=$3)
          AND ($4='' OR wt.transaction_type=$4)
      `,[term,pattern,idTerm,type]),
      pool.query(`
        SELECT wt.id,wt.customer_id,c.username,c.email,
          COALESCE(w.balance,0)::numeric AS wallet_balance,
          wt.transaction_type,wt.amount,wt.reference_id,
          wt.description,wt.created_at
        FROM wallet_transactions wt
        JOIN customers c ON c.id=wt.customer_id
        LEFT JOIN wallets w ON w.customer_id=c.id
        WHERE ($1='' OR c.username ILIKE $2 OR c.email ILIKE $2 OR c.id::text=$3)
          AND ($4='' OR wt.transaction_type=$4)
        ORDER BY wt.id DESC
        LIMIT $5 OFFSET $6
      `,[term,pattern,idTerm,type,limit,offset])
    ]);

    const total=countResult.rows[0].total;
    s.json({
      transactions:transactionResult.rows,
      total,
      page,
      limit,
      totalPages:Math.ceil(total/limit)
    });
  }catch(e){
    console.error("Wallet transactions load failed:",e);
    s.status(500).json({error:"Wallet transactions load failed"});
  }
});

// Admin wallet deposit management
app.get("/api/admin/wallet/deposits",admin,async(q,s)=>{
  try{
    const r=await pool.query(
      `SELECT d.id,d.customer_id,c.username,c.email,d.amount,d.payment_method,
              d.proof_file,d.status,d.created_at,d.reviewed_at
       FROM wallet_deposits d
       JOIN customers c ON c.id=d.customer_id
       ORDER BY CASE WHEN d.status='Pending' THEN 0 ELSE 1 END,d.id DESC`
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Wallet deposits load failed"});
  }
});

registerWalletDepositRoutes(app,{pool,admin});

// Admin login
app.post("/api/admin/login",limiter,async(q,s)=>{
  try{
    const hash=process.env.ADMIN_PASSWORD_HASH||"";
    const username=String(q.body.username||"");
    const password=String(q.body.password||"");

    if(username.length>64||Buffer.byteLength(password,"utf8")>72){
      return s.status(400).json({error:"Login အချက်အလက် မမှန်ကန်ပါ။"});
    }

    if(username!==(process.env.ADMIN_USERNAME||"Amiga")||
       !hash||!(await bcrypt.compare(password,hash))){
      return s.status(401).json({
        error:"Username သို့မဟုတ် Password မှားနေပါတယ်။"
      });
    }

    q.session.regenerate(err=>{
      if(err)return s.status(500).json({error:"Session error"});
      q.session.admin=true;
      q.session.adminUsername=username;
      q.session.csrfToken=crypto.randomBytes(32).toString("hex");
      q.session.save(e=>{
        if(e)return s.status(500).json({error:"Session save error"});
        s.json({ok:true,csrfToken:q.session.csrfToken});
      });
    });
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Admin login failed"});
  }
});

app.post("/api/admin/logout",admin,(q,s)=>{
  q.session.destroy(err=>{
    if(err){
      return s.status(500).json({error:"Logout failed"});
    }
    s.clearCookie("connect.sid",{
      path:"/",
      httpOnly:true,
      sameSite:"lax",
      secure:process.env.NODE_ENV==="production"
    });
    s.json({ok:true});
  });
});

app.get("/api/admin/me",(q,s)=>{
  s.json({loggedIn:!!q.session?.admin});
});

// Admin orders
app.get("/api/admin/orders",admin,async(q,s)=>{
  try{
    const r=await pool.query(`
      SELECT o.*,
        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id',so.id,
              'attempt_number',so.attempt_number,
              'provider_id',so.provider_id,
              'provider_name',sp.name,
              'status',so.status,
              'attempts',so.attempts,
              'supplier_order_id',so.supplier_order_id,
              'last_error',so.last_error,
              'created_at',so.created_at,
              'updated_at',so.updated_at,
              'completed_at',so.completed_at
            ) ORDER BY so.attempt_number ASC, so.id ASC
          )
          FROM supplier_orders so
          JOIN supplier_providers sp ON sp.id=so.provider_id
          WHERE so.order_id=o.id
        ),'[]'::json) AS supplier_attempts
      FROM orders o
      ORDER BY o.id DESC
    `);
    s.json(r.rows);
  }catch(e){
    console.error("Admin orders load error:",e);
    s.status(500).json({error:"Orders load failed"});
  }
});

app.patch("/api/admin/orders/:id",admin,async(q,s)=>{
  let client;
  let inTransaction=false;

  try{
    const status=q.body?.status;
    if(!["Processing","Completed","Rejected"].includes(status)){
      return s.status(400).json({error:"Invalid status"});
    }

    const orderId=Number(q.params.id);
    if(!Number.isSafeInteger(orderId)||orderId<1){
      return s.status(400).json({error:"Order ID မမှန်ပါ။"});
    }

    client=await pool.connect();
    await client.query("BEGIN");
    inTransaction=true;

    const found=await client.query(
      "SELECT id,customer_id,price,status FROM orders WHERE id=$1 FOR UPDATE",
      [orderId]
    );

    if(!found.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Order မတွေ့ပါ။"});
    }

    const order=found.rows[0];

    if(order.status!=="Pending" && !(order.status==="Processing" && status!=="Processing")){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(409).json({error:"ဒီ Order ကို စစ်ဆေးပြီးသား ဖြစ်နိုင်ပါသည်။"});
    }

    if(status==="Completed"){
      const outboxState=await client.query(`
        SELECT id,status FROM supplier_order_outbox WHERE order_id=$1 FOR UPDATE
      `,[orderId]);
      if(outboxState.rowCount && outboxState.rows[0].status!=="Completed"){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(409).json({
          error:"Supplier submission မပြီးသေးပါ။ Supplier result အတည်ပြုပြီးမှ Completed လုပ်နိုင်ပါမည်။",
          supplier_outbox_status:outboxState.rows[0].status
        });
      }
      const supplierState=await client.query(`
        SELECT
          COUNT(*)::int AS attempt_count,
          COUNT(*) FILTER (WHERE status='Completed')::int AS completed_count,
          COUNT(*) FILTER (
            WHERE status NOT IN ('Completed','Failed')
          )::int AS unresolved_count
        FROM supplier_orders
        WHERE order_id=$1
      `,[orderId]);

      const attemptCount=Number(supplierState.rows[0]?.attempt_count||0);
      const completedCount=Number(supplierState.rows[0]?.completed_count||0);
      const unresolvedCount=Number(supplierState.rows[0]?.unresolved_count||0);

      if((outboxState.rowCount && attemptCount===0) ||
        (attemptCount>0 && (completedCount===0 || unresolvedCount>0))){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(409).json({
          error:"Supplier Attempt တစ်ခု Completed ဖြစ်ပြီးမှ Customer Order ကို Completed လုပ်နိုင်ပါမည်။"
        });
      }
    }

    if(status==="Rejected"){
      const outboxState=await client.query(`
        SELECT id,status FROM supplier_order_outbox WHERE order_id=$1 FOR UPDATE
      `,[orderId]);
      if(outboxState.rowCount && outboxState.rows[0].status==="Pending"){
        await client.query(`
          UPDATE supplier_order_outbox
          SET status='Failed',
              last_error='Cancelled before supplier submission by admin rejection',
              updated_at=NOW()
          WHERE id=$1 AND status='Pending'
        `,[outboxState.rows[0].id]);
      }else if(outboxState.rowCount &&
        !["Failed","Completed"].includes(outboxState.rows[0].status)){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(409).json({
          error:"Supplier result မသေချာသေးပါ။ Supplier Attempt ကို စစ်ဆေးပြီးမှ Refund လုပ်နိုင်ပါမည်။",
          supplier_outbox_status:outboxState.rows[0].status
        });
      }
      const unresolved=await client.query(`
        SELECT id,status
        FROM supplier_orders
        WHERE order_id=$1
          AND status <> 'Failed'
        ORDER BY id DESC
        LIMIT 1
      `,[orderId]);

      if(unresolved.rowCount){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(409).json({
          error:"Supplier result မသေချာသေးပါ။ Supplier Attempt ကို စစ်ဆေးပြီးမှ Refund လုပ်နိုင်ပါမည်။",
          supplier_status:unresolved.rows[0].status
        });
      }

      if(outboxState.rowCount && outboxState.rows[0].status==="Completed"){
        const attemptCount=await client.query(
          "SELECT COUNT(*)::int AS count FROM supplier_orders WHERE order_id=$1",
          [orderId]
        );
        if(Number(attemptCount.rows[0]?.count||0)===0){
          await client.query("ROLLBACK");
          inTransaction=false;
          return s.status(409).json({
            error:"Supplier submission လက်ခံထားကြောင်းရှိသော်လည်း Supplier Attempt မှတ်တမ်းမရှိသေးပါ။ Refund ကို ယာယီပိတ်ထားပါသည်။",
            supplier_outbox_status:"Completed"
          });
        }
      }

      if(!order.customer_id || !Number.isSafeInteger(Number(order.price)) || Number(order.price)<=0){
        throw new Error("Invalid order refund data");
      }

      const refundClaim=await client.query(
        `INSERT INTO order_refund_ledger(order_id,customer_id,amount)
         VALUES($1,$2,$3)
         ON CONFLICT(order_id) DO NOTHING
         RETURNING order_id`,
        [order.id,order.customer_id,order.price]
      );

      if(!refundClaim.rowCount){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(409).json({error:"ဒီ Order အတွက် Refund ပေးပြီးသား ဖြစ်ပါသည်။"});
      }

      const refund=await client.query(
        "UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE customer_id=$2 RETURNING balance",
        [order.price,order.customer_id]
      );

      if(!refund.rowCount){
        throw new Error("Wallet not found for order refund");
      }

      const refundTransaction=await client.query(
        `INSERT INTO wallet_transactions
         (customer_id,transaction_type,amount,reference_id,description)
         VALUES($1,'REFUND',$2,$3,$4)
         RETURNING id`,
        [
          order.customer_id,
          order.price,
          "ORDER_REFUND:"+order.id,
          "Refund for rejected game order #"+order.id
        ]
      );

      await client.query(
        "UPDATE order_refund_ledger SET wallet_transaction_id=$1 WHERE order_id=$2",
        [refundTransaction.rows[0].id,order.id]
      );
    }

    await client.query(
      "UPDATE orders SET status=$1 WHERE id=$2",
      [status,orderId]
    );

    await client.query("COMMIT");
    inTransaction=false;

    s.json({ok:true,refunded:status==="Rejected"});
  }catch(e){
    if(client&&inTransaction){
      try{await client.query("ROLLBACK");}catch(_){}
    }
    console.error("Admin order update error:",e);
    s.status(500).json({error:"Order update failed"});
  }finally{
    if(client)client.release();
  }
});

// Admin reconciliation for unknown supplier attempts.
app.post("/api/admin/orders/:orderId/supplier-attempts/:attemptId/reconcile",admin,async(q,s)=>{
  let client;
  let inTransaction=false;

  try{
    const orderId=Number(q.params.orderId);
    const attemptId=Number(q.params.attemptId);
    const nextStatus=String(q.body?.status||"");
    const reason=String(q.body?.reason||"").trim();

    if(!Number.isSafeInteger(orderId)||orderId<1||
       !Number.isSafeInteger(attemptId)||attemptId<1){
      return s.status(400).json({error:"Order ID သို့မဟုတ် Attempt ID မမှန်ပါ။"});
    }
    if(!["Completed","Failed"].includes(nextStatus)){
      return s.status(400).json({error:"Completed သို့မဟုတ် Failed ကိုသာ ရွေးနိုင်ပါသည်။"});
    }
    if(reason.length<10||reason.length>500){
      return s.status(400).json({error:"အကြောင်းပြချက်ကို စာလုံး 10 မှ 500 အတွင်း ထည့်ပါ။"});
    }

    client=await pool.connect();
    await client.query("BEGIN");
    inTransaction=true;

    const orderResult=await client.query(
      "SELECT id,status FROM orders WHERE id=$1 FOR UPDATE",
      [orderId]
    );
    if(!orderResult.rowCount){
      const e=new Error("Order မတွေ့ပါ။"); e.statusCode=404; throw e;
    }
    if(["Completed","Rejected"].includes(orderResult.rows[0].status)){
      const e=new Error("Terminal ဖြစ်ပြီးသား Order ကို Reconcile မလုပ်နိုင်ပါ။"); e.statusCode=409; throw e;
    }

    const attemptResult=await client.query(`
      SELECT id,order_id,status
      FROM supplier_orders
      WHERE id=$1 AND order_id=$2
      FOR UPDATE
    `,[attemptId,orderId]);
    if(!attemptResult.rowCount){
      const e=new Error("Supplier Attempt မတွေ့ပါ။"); e.statusCode=404; throw e;
    }
    if(attemptResult.rows[0].status!=="Unknown"){
      const e=new Error("Unknown Status ဖြစ်နေသော Attempt ကိုသာ Reconcile လုပ်နိုင်ပါသည်။"); e.statusCode=409; throw e;
    }

    if(nextStatus==="Completed"){
      const other=await client.query(`
        SELECT id,status
        FROM supplier_orders
        WHERE order_id=$1 AND id<>$2 AND status<>'Failed'
        LIMIT 1
      `,[orderId,attemptId]);
      if(other.rowCount){
        const e=new Error("အခြား Supplier Attempt များ မပြီးပြတ်သေးပါ။"); e.statusCode=409; throw e;
      }
    }

    await client.query(`
      INSERT INTO supplier_attempt_reconciliations
        (supplier_order_id,order_id,previous_status,new_status,admin_actor,reason)
      VALUES($1,$2,'Unknown',$3,$4,$5)
    `,[
      attemptId,
      orderId,
      nextStatus,
      String(q.session.adminUsername||"admin_session").slice(0,64),
      reason
    ]);

    const updated=await client.query(`
      UPDATE supplier_orders
      SET status=$3,
          completed_at=CASE WHEN $3='Completed' THEN NOW() ELSE NULL END,
          updated_at=NOW()
      WHERE id=$1 AND order_id=$2 AND status='Unknown'
      RETURNING id,status
    `,[attemptId,orderId,nextStatus]);

    if(updated.rowCount!==1){
      const e=new Error("Supplier Attempt Status ပြောင်းလဲမှု မအောင်မြင်ပါ။"); e.statusCode=409; throw e;
    }

    const outboxState=await client.query(
      "SELECT id,status FROM supplier_order_outbox WHERE order_id=$1 FOR UPDATE",
      [orderId]
    );
    if(outboxState.rowCount && outboxState.rows[0].status==="Unknown"){
      const outboxStatus=nextStatus==="Completed"?"Completed":"Failed";
      const outboxUpdate=await client.query(`
        UPDATE supplier_order_outbox
        SET status=$2,
            supplier_order_id=COALESCE(
              (SELECT supplier_order_id FROM supplier_orders WHERE id=$3),
              supplier_order_id
            ),
            lease_owner=NULL,
            lease_expires_at=NULL,
            last_error=CASE WHEN $2='Completed' THEN NULL ELSE 'Supplier attempt reconciled as failed by admin' END,
            completed_at=CASE WHEN $2='Completed' THEN NOW() ELSE NULL END,
            updated_at=NOW()
        WHERE id=$1 AND status='Unknown'
        RETURNING id
      `,[outboxState.rows[0].id,outboxStatus,attemptId]);
      if(outboxUpdate.rowCount!==1){
        const e=new Error("Supplier Outbox Reconciliation ပြောင်းလဲမှု မအောင်မြင်ပါ။"); e.statusCode=409; throw e;
      }
    }

    if(nextStatus==="Completed"){
      const parent=await client.query(`
        UPDATE orders SET status='Completed'
        WHERE id=$1 AND status IN ('Pending','Processing')
      `,[orderId]);
      if(parent.rowCount!==1){
        const e=new Error("Customer Order Status ပြောင်းလဲမှု မအောင်မြင်ပါ။"); e.statusCode=409; throw e;
      }
    }

    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true,order_id:orderId,attempt_id:attemptId,status:nextStatus});
  }catch(e){
    if(client&&inTransaction){
      try{await client.query("ROLLBACK");}catch(_){}
    }
    if(e.statusCode){
      return s.status(e.statusCode).json({error:e.message});
    }
    console.error("Supplier attempt reconciliation error:",e);
    s.status(500).json({error:"Supplier Attempt Reconciliation မအောင်မြင်ပါ။"});
  }finally{
    if(client)client.release();
  }
});

// Admin customer management
app.get("/api/admin/customers",admin,async(q,s)=>{
  try{
    const term=String(q.query.search||"").trim().slice(0,100);
    const page=Math.max(1,parseInt(q.query.page,10)||1);
    const limit=20;
    const offset=(page-1)*limit;
    const pattern="%"+term+"%";
    const idTerm=/^\\d+$/.test(term)?term:"";

    const [countResult,customerResult]=await Promise.all([
      pool.query(`
        SELECT COUNT(*)::int AS total
        FROM customers c
        WHERE ($1='' OR c.username ILIKE $2 OR c.email ILIKE $2 OR c.id::text=$3)
      `,[term,pattern,idTerm]),
      pool.query(`
        SELECT c.id,c.username,c.email,c.created_at,
          COALESCE(w.balance,0)::numeric AS wallet_balance,
          COALESCE(o.order_count,0)::int AS order_count,
          COALESCE(o.completed_total,0)::numeric AS completed_total
        FROM customers c
        LEFT JOIN wallets w ON w.customer_id=c.id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS order_count,
            COALESCE(SUM(price) FILTER (WHERE status='Completed'),0)::numeric AS completed_total
          FROM orders WHERE customer_id=c.id
        ) o ON TRUE
        WHERE ($1='' OR c.username ILIKE $2 OR c.email ILIKE $2 OR c.id::text=$3)
        ORDER BY c.id DESC
        LIMIT $4 OFFSET $5
      `,[term,pattern,idTerm,limit,offset])
    ]);

    const total=countResult.rows[0].total;
    s.json({
      customers:customerResult.rows,
      total,
      page,
      limit,
      totalPages:Math.ceil(total/limit)
    });
  }catch(e){
    console.error("Customers load failed:",e);
    s.status(500).json({error:"Customers load failed"});
  }
});
app.get("/api/admin/customers/:id/wallet",admin,async(q,s)=>{
  try{
    const customerId=Number(q.params.id);
    if(!Number.isSafeInteger(customerId)||customerId<1){
      return s.status(400).json({error:"Invalid customer ID"});
    }

    const [summaryResult,transactionResult]=await Promise.all([
      pool.query(`
        SELECT c.id,c.username,c.email,
          COALESCE(w.balance,0)::numeric AS wallet_balance,
          COALESCE(SUM(wt.amount) FILTER (WHERE wt.transaction_type='DEPOSIT'),0)::numeric AS deposit_total,
          COALESCE(SUM(wt.amount) FILTER (WHERE wt.transaction_type='REFERRAL_BONUS'),0)::numeric AS referral_bonus_total,
          COALESCE(SUM(wt.amount) FILTER (WHERE wt.transaction_type='PURCHASE'),0)::numeric AS purchase_total,
          COALESCE(SUM(wt.amount) FILTER (WHERE wt.transaction_type IN ('REFUND','WITHDRAWAL_REFUND')),0)::numeric AS refund_total
        FROM customers c
        LEFT JOIN wallets w ON w.customer_id=c.id
        LEFT JOIN wallet_transactions wt ON wt.customer_id=c.id
        WHERE c.id=$1
        GROUP BY c.id,w.balance
      `,[customerId]),
      pool.query(`
        SELECT id,transaction_type,amount,reference_id,description,created_at
        FROM wallet_transactions
        WHERE customer_id=$1
        ORDER BY id DESC
        LIMIT 50
      `,[customerId])
    ]);

    if(!summaryResult.rows.length){
      return s.status(404).json({error:"Customer not found"});
    }

    s.json({
      customer:summaryResult.rows[0],
      transactions:transactionResult.rows
    });
  }catch(e){
    console.error("Customer wallet detail load failed:",e);
    s.status(500).json({error:"Customer wallet detail load failed"});
  }
});

app.get("/api/admin/customers/:id/orders",admin,async(q,s)=>{
  try{
    const r=await pool.query(
      `SELECT id,game_name,package_name,price,player_id,server_id,payment,status,created_at
       FROM orders WHERE customer_id=$1 ORDER BY id DESC`,
      [Number(q.params.id)]
    );
    s.json(r.rows);
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Customer orders load failed"});
  }
});


// Admin sales report
app.get("/api/admin/reports/sales",admin,async(q,s)=>{
  try{
    const [summary,daily,byGame]=await Promise.all([
      pool.query(`
        SELECT
          COUNT(*)::int AS total_orders,
          COUNT(*) FILTER (WHERE created_at >= date_trunc('day',NOW()))::int AS today_orders,
          COUNT(*) FILTER (WHERE status='Pending')::int AS pending_orders,
          COUNT(*) FILTER (WHERE status='Approved')::int AS approved_orders,
          COUNT(*) FILTER (WHERE status='Rejected')::int AS rejected_orders,
          COUNT(*) FILTER (WHERE status='Completed')::int AS completed_orders,
          COALESCE(SUM(price) FILTER (WHERE status='Completed'),0)::numeric AS total_revenue,
          COALESCE(SUM(price) FILTER (WHERE status='Completed' AND created_at >= date_trunc('day',NOW())),0)::numeric AS today_revenue,
          COALESCE(SUM(price) FILTER (WHERE status='Completed' AND created_at >= date_trunc('month',NOW())),0)::numeric AS month_revenue
        FROM orders
      `),
      pool.query(`
        SELECT days.day::date AS day,
          COALESCE(SUM(o.price) FILTER (WHERE o.status='Completed'),0)::numeric AS revenue
        FROM generate_series(
          date_trunc('day',NOW()) - INTERVAL '6 days',
          date_trunc('day',NOW()),
          INTERVAL '1 day'
        ) AS days(day)
        LEFT JOIN orders o
          ON o.created_at >= days.day
         AND o.created_at < days.day + INTERVAL '1 day'
        GROUP BY days.day
        ORDER BY days.day
      `)
      ,
      pool.query(`
        SELECT
          COALESCE(g.name,NULLIF(BTRIM(o.game_name),''),'အမည်မသိဂိမ်း') AS game_name,
          COUNT(*)::int AS total_orders,
          COUNT(*) FILTER (WHERE o.status='Completed')::int AS completed_orders,
          COALESCE(SUM(o.price) FILTER (WHERE o.status='Completed'),0)::numeric AS revenue
        FROM orders o
        LEFT JOIN games g
          ON LOWER(BTRIM(g.name))=LOWER(BTRIM(o.game_name))
        GROUP BY COALESCE(g.name,NULLIF(BTRIM(o.game_name),''),'အမည်မသိဂိမ်း')
        ORDER BY revenue DESC,total_orders DESC,game_name
      `)
    ]);
    s.json({summary:summary.rows[0],daily:daily.rows,byGame:byGame.rows});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Sales report load failed"});
  }
});

// Admin customer, visitor and purchaser statistics.
app.get("/api/admin/reports/customer-stats",admin,async(q,s)=>{
  try{
    const r=await pool.query(`
      WITH bounds AS (
        SELECT (NOW() AT TIME ZONE 'Asia/Yangon')::date AS today
      )
      SELECT
        (SELECT COUNT(*)::int FROM customers) AS total_customers,
        (SELECT COALESCE(SUM(balance),0)::numeric FROM wallets) AS wallet_total,

        (SELECT COUNT(DISTINCT v.customer_id)::int
         FROM customer_daily_visits v CROSS JOIN bounds b
         WHERE v.visit_date=b.today) AS visits_today,

        (SELECT COUNT(DISTINCT v.customer_id)::int
         FROM customer_daily_visits v CROSS JOIN bounds b
         WHERE v.visit_date BETWEEN b.today-6 AND b.today) AS visits_7d,

        (SELECT COUNT(DISTINCT v.customer_id)::int
         FROM customer_daily_visits v CROSS JOIN bounds b
         WHERE v.visit_date BETWEEN b.today-29 AND b.today) AS visits_30d,

        (SELECT COUNT(DISTINCT o.customer_id)::int
         FROM orders o CROSS JOIN bounds b
         WHERE o.customer_id IS NOT NULL
           AND o.status <> 'Rejected'
           AND o.created_at >= (b.today::timestamp AT TIME ZONE 'Asia/Yangon')
           AND o.created_at <= NOW()) AS purchasers_today,

        (SELECT COUNT(DISTINCT o.customer_id)::int
         FROM orders o CROSS JOIN bounds b
         WHERE o.customer_id IS NOT NULL
           AND o.status <> 'Rejected'
           AND o.created_at >= ((b.today-6)::timestamp AT TIME ZONE 'Asia/Yangon')
           AND o.created_at <= NOW()) AS purchasers_7d,

        (SELECT COUNT(DISTINCT o.customer_id)::int
         FROM orders o CROSS JOIN bounds b
         WHERE o.customer_id IS NOT NULL
           AND o.status <> 'Rejected'
           AND o.created_at >= ((b.today-29)::timestamp AT TIME ZONE 'Asia/Yangon')
           AND o.created_at <= NOW()) AS purchasers_30d
    `);
    s.json(r.rows[0]);
  }catch(e){
    console.error("Customer statistics error:",e);
    s.status(500).json({error:"Customer statistics load failed"});
  }
});

// Admin USD/MMK pricing settings.
app.get("/api/admin/pricing-settings",admin,async(q,s)=>{
  try{
    const r=await pool.query(`
      SELECT
        MAX(value) FILTER (WHERE key='usd_mmk_rate') AS rate,
        MAX(value) FILTER (WHERE key='profit_margin_percent') AS margin_percent
      FROM store_settings
      WHERE key IN ('usd_mmk_rate','profit_margin_percent')
    `);
    s.json({
      rate:Number(r.rows[0]?.rate||6000),
      marginPercent:Number(r.rows[0]?.margin_percent??3.5)
    });
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Pricing settings load failed"});
  }
});

app.patch("/api/admin/pricing-settings",admin,async(q,s)=>{
  const rateProvided=q.body?.rate!==undefined;
  const marginProvided=q.body?.marginPercent!==undefined;
  const rate=rateProvided?Number(q.body.rate):null;
  const marginPercent=marginProvided?Number(q.body.marginPercent):null;

  if(rateProvided&&(!Number.isFinite(rate)||rate<=0||rate>100000000||Number(rate.toFixed(4))!==rate)){
    return s.status(400).json({error:"မှန်ကန်သော USD to MMK Rate ထည့်ပါ။"});
  }
  if(marginProvided&&(!Number.isFinite(marginPercent)||marginPercent<0||marginPercent>100||Number(marginPercent.toFixed(2))!==marginPercent)){
    return s.status(400).json({error:"Profit Margin ကို 0 မှ 100 အတွင်း၊ ဒသမ 2 နေရာအထိ ထည့်ပါ။"});
  }
  if(!rateProvided&&!marginProvided){
    return s.status(400).json({error:"Rate သို့မဟုတ် Profit Margin တစ်ခုခု ထည့်ပါ။"});
  }

  const client=await pool.connect();
  let inTransaction=false;
  try{
    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const packageRows=await client.query("SELECT id FROM packages ORDER BY id");
    await lockSupplierPricePackages(client,packageRows.rows.map(row=>row.id));

    const oldSettings=await client.query(`
      SELECT
        MAX(value) FILTER (WHERE key='usd_mmk_rate') AS rate,
        MAX(value) FILTER (WHERE key='profit_margin_percent') AS margin_percent
      FROM store_settings
      WHERE key IN ('usd_mmk_rate','profit_margin_percent')
    `);
    const oldRate=Number(oldSettings.rows[0]?.rate||6000);
    const oldMargin=Number(oldSettings.rows[0]?.margin_percent??3.5);

    if(rateProvided){
      await client.query(
        "UPDATE store_settings SET value=$1 WHERE key='usd_mmk_rate'",
        [rate]
      );
    }
    if(marginProvided){
      await client.query(
        "INSERT INTO store_settings(key,value) VALUES('profit_margin_percent',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
        [marginPercent]
      );
    }

    const settings=await client.query(`
      SELECT
        MAX(value) FILTER (WHERE key='usd_mmk_rate') AS rate,
        MAX(value) FILTER (WHERE key='profit_margin_percent') AS margin_percent
      FROM store_settings
      WHERE key IN ('usd_mmk_rate','profit_margin_percent')
    `);
    const currentRate=Number(settings.rows[0]?.rate||6000);
    const currentMargin=Number(settings.rows[0]?.margin_percent??3.5);

    if(oldRate!==currentRate||oldMargin!==currentMargin){
      await client.query(`
        INSERT INTO pricing_settings_history (
          old_usd_mmk_rate,new_usd_mmk_rate,
          old_profit_margin_percent,new_profit_margin_percent
        ) VALUES ($1,$2,$3,$4)
      `,[oldRate,currentRate,oldMargin,currentMargin]);
    }

    await client.query(
      "UPDATE packages SET price=ROUND(price_usd*$1::numeric*(1+$2::numeric/100)/10)*10 WHERE price_usd>0",
      [currentRate,currentMargin]
    );

    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true,rate:currentRate,marginPercent:currentMargin});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Pricing settings update failed:",e);
    s.status(500).json({error:"Pricing settings update failed"});
  }finally{
    client.release();
  }
});

// Admin catalog
app.get("/api/admin/catalog",admin,async(q,s)=>{
  try{
    const [g,p]=await Promise.all([
      pool.query(`
        SELECT g.*,
          COALESCE(gs.player_id_required, TRUE) AS player_id_required,
          COALESCE(gs.server_id_required, FALSE) AS server_id_required,
          COALESCE(gs.account_verification_enabled, FALSE) AS account_verification_enabled,
          COALESCE(gs.server_input_type,'text') AS server_input_type,
          COALESCE(gs.server_options,'[]'::jsonb) AS server_options,
          COALESCE(gs.server_label,'Server ID') AS server_label
        FROM games g
        LEFT JOIN game_topup_settings gs ON gs.game_id=g.id
        ORDER BY g.id
      `),
      pool.query("SELECT * FROM packages ORDER BY id")
    ]);
    const names=new Map(g.rows.map(game=>[Number(game.id),game.name]));
    s.json({games:g.rows,packages:p.rows.map(row=>({...row,preview_price_mmk:getDraftPreviewPrice(row,names.get(Number(row.game_id)))}))});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Admin catalog load failed"});
  }
});

app.post("/api/admin/games",admin,async(q,s)=>{
  const client=await pool.connect();
  try{
    const name=typeof q.body?.name==="string"?q.body.name.trim():"";
    if(!name||name.length>120||Buffer.byteLength(name,"utf8")>480){
      return s.status(400).json({error:"Game အမည်ကို မှန်ကန်စွာထည့်ပါ။ (အများဆုံး 120 လုံး)"});
    }

    const playerIdRequired=q.body?.playerIdRequired!==false;
    const serverIdRequired=q.body?.serverIdRequired===true;
    const accountVerificationEnabled=q.body?.accountVerificationEnabled===true;

    await client.query("BEGIN");
    const r=await client.query(
      "INSERT INTO games(name,active) VALUES($1,1) RETURNING id",
      [name]
    );
    const gameId=r.rows[0].id;

    await client.query(`
      INSERT INTO game_topup_settings
        (game_id,player_id_required,server_id_required,account_verification_enabled)
      VALUES($1,$2,$3,$4)
    `,[gameId,playerIdRequired,serverIdRequired,accountVerificationEnabled]);

    await client.query("COMMIT");
    s.json({id:gameId});
  }catch(e){
    await client.query("ROLLBACK");
    console.error(e);
    s.status(500).json({error:"Game add failed"});
  }finally{
    client.release();
  }
});

app.post("/api/admin/packages",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const gameId=Number(q.body?.gameId);
    const title=typeof q.body?.title==="string"?q.body.title.trim():"";
    const priceUsd=Number(q.body?.priceUsd);

    if(!Number.isSafeInteger(gameId)||gameId<1||gameId>2147483647||
       !title||title.length>120||Buffer.byteLength(title,"utf8")>480||
       !Number.isFinite(priceUsd)||priceUsd<=0||priceUsd>100000000||
       Number(priceUsd.toFixed(6))!==priceUsd){
      return s.status(400).json({error:"မှန်ကန်သော Package အချက်အလက်နှင့် USD ဈေးနှုန်းထည့်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const game=await client.query("SELECT id FROM games WHERE id=$1",[gameId]);
    if(!game.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Game မတွေ့ပါ။"});
    }

    const r=await client.query(
      `INSERT INTO packages(game_id,title,price,price_usd,active,price_source)
       SELECT $1,$2,
         ROUND($3::numeric *
           (SELECT value FROM store_settings WHERE key='usd_mmk_rate') *
           (1 + COALESCE((SELECT value FROM store_settings WHERE key='profit_margin_percent'),3.5)/100) / 10
         )*10,
         $3,1,'manual_admin'
       RETURNING id`,
      [gameId,title,priceUsd]
    );

    if(!r.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(500).json({error:"Exchange rate မတွေ့ပါ။"});
    }

    await client.query("COMMIT");
    inTransaction=false;
    s.json({id:r.rows[0].id});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Package add failed:",e);
    s.status(500).json({error:"Package add failed"});
  }finally{
    client.release();
  }
});

app.patch("/api/admin/packages/:id/details",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id);
    const title=typeof q.body?.title==="string"?q.body.title.trim():"";
    const priceUsd=Number(q.body?.priceUsd);
    if(!Number.isSafeInteger(id)||id<1||id>2147483647||
       !title||title.length>120||Buffer.byteLength(title,"utf8")>480||
       !Number.isFinite(priceUsd)||priceUsd<=0||priceUsd>100000000||
       Number(priceUsd.toFixed(6))!==priceUsd){
      return s.status(400).json({error:"Package အမည်၊ ID နှင့် USD ဈေးနှုန်း မှန်ကန်စွာထည့်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await lockSupplierPricePackages(client,[id]);

    const before=await client.query(`
      SELECT p.id,p.title,p.price_usd::text AS price_usd,
             p.price::text AS price_mmk,g.name AS game_name
      FROM packages p
      JOIN games g ON g.id=p.game_id
      WHERE p.id=$1
      FOR UPDATE OF p
    `,[id]);

    if(!before.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Package မတွေ့ပါ။"});
    }

    const old=before.rows[0];
    const r=await client.query(
      `UPDATE packages p
       SET title=$1,price_usd=$2,price_source='manual_admin',
           price=ROUND($2::numeric *
             (SELECT value FROM store_settings WHERE key='usd_mmk_rate') *
             (1 + COALESCE((SELECT value FROM store_settings WHERE key='profit_margin_percent'),3.5)/100) / 10
           )*10
       WHERE p.id=$3
       RETURNING p.id,p.title,p.price_usd::text AS price_usd,p.price::text AS price_mmk`,
      [title,priceUsd,id]
    );

    if(Number(old.price_usd)!==Number(r.rows[0].price_usd)){
      await client.query(`
        INSERT INTO store_package_price_history (
          package_id,package_title,old_package_title,game_name,
          old_price_usd,new_price_usd,old_price_mmk,new_price_mmk,
          old_supplier_cost_usd,new_supplier_cost_usd,change_source
        ) VALUES ($1,$2,$3,$4,$5::numeric,$6::numeric,$7::numeric,$8::numeric,NULL,NULL,'manual_admin')
      `,[
        id,r.rows[0].title,old.title,old.game_name,
        old.price_usd,r.rows[0].price_usd,old.price_mmk,r.rows[0].price_mmk
      ]);
    }

    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Manual package price update failed:",e);
    s.status(500).json({error:"Package update failed"});
  }finally{
    client.release();
  }
});

// Admin: end a manual promotion and resume the eligible supplier USD price.
app.patch("/api/admin/packages/:id/supplier-price",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id);
    if(!Number.isSafeInteger(id)||id<1||id>2147483647)return s.status(400).json({error:"Package ID မမှန်ပါ။"});
    await client.query("BEGIN");
    inTransaction=true;
    await lockSupplierPricePackages(client,[id]);
    const row=await client.query("SELECT id FROM packages WHERE id=$1 FOR UPDATE",[id]);
    if(!row.rowCount){
      await client.query("ROLLBACK");inTransaction=false;
      return s.status(404).json({error:"Package မတွေ့ပါ။"});
    }
    const cost=await getCheapestEligibleSupplierCost(client,id);
    if(cost==null || !Number.isFinite(Number(cost)) || Number(cost)<=0 || Number(cost)>100000000){
      await client.query("ROLLBACK");inTransaction=false;
      return s.status(409).json({error:"အတည်ပြုပြီး Supplier USD အရင်းဈေး မရှိသေးပါ။"});
    }
    await client.query("UPDATE packages SET price_source='supplier_auto' WHERE id=$1",[id]);
    await applySupplierPriceTransitions(client,[id],new Map([[id,cost]]));
    await client.query("COMMIT");inTransaction=false;
    s.json({ok:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Supplier price reset failed:",e);
    s.status(500).json({error:"Supplier ဈေး ပြန်ယူမရပါ။"});
  }finally{client.release();}
});

app.patch("/api/admin/games/:id",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id);
    const active=activeValue(q.body?.active);

    if(!Number.isSafeInteger(id)||id<1||id>2147483647||active===null){
      return s.status(400).json({error:"Game ID သို့မဟုတ် Active Status မမှန်ပါ။"});
    }

    const r=await pool.query(
      "UPDATE games SET active=$1 WHERE id=$2 RETURNING id",
      [active,id]
    );
    if(!r.rowCount)return s.status(404).json({error:"Game မတွေ့ပါ။"});
    s.json({ok:true});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Game update failed"});
  }
});

app.patch("/api/admin/games/:id/settings",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id), body=q.body||{};
    const playerRequired=body.playerIdRequired;
    const serverRequired=body.serverIdRequired;
    const accountVerification=body.accountVerificationEnabled;
    const inputType=body.serverInputType;
    const label=typeof body.serverLabel==="string"?body.serverLabel.trim():"";
    const rawOptions=body.serverOptions;

    if(!Number.isSafeInteger(id)||id<1||
       typeof playerRequired!=="boolean"||
       typeof serverRequired!=="boolean"||
       typeof accountVerification!=="boolean"||
       !["text","select"].includes(inputType)||
       !label||label.length>60||
       !Array.isArray(rawOptions)||rawOptions.length>50){
      return s.status(400).json({error:"Invalid game ID settings"});
    }

    const options=[];
    for(const item of rawOptions){
      if(typeof item!=="string") return s.status(400).json({error:"Invalid server option"});
      const v=item.trim();
      if(!v||v.length>50||options.includes(v))
        return s.status(400).json({error:"Invalid server option"});
      options.push(v);
    }
    if(serverRequired&&inputType==="select"&&options.length===0)
      return s.status(400).json({error:"Server options are required"});

    const found=await pool.query("SELECT id FROM games WHERE id=$1",[id]);
    if(!found.rowCount) return s.status(404).json({error:"Game not found"});

    await pool.query(`
      INSERT INTO game_topup_settings
      (game_id,player_id_required,server_id_required,account_verification_enabled,server_input_type,server_options,server_label)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)
      ON CONFLICT(game_id) DO UPDATE SET
        player_id_required=EXCLUDED.player_id_required,
        server_id_required=EXCLUDED.server_id_required,
        account_verification_enabled=EXCLUDED.account_verification_enabled,
        server_input_type=EXCLUDED.server_input_type,
        server_options=EXCLUDED.server_options,
        server_label=EXCLUDED.server_label,
        updated_at=NOW()
    `,[id,playerRequired,serverRequired,accountVerification,inputType,JSON.stringify(options),label]);

    s.json({ok:true});
  }catch(e){
    console.error(e);
    s.status(500).json({error:"Game ID settings update failed"});
  }
});

app.patch("/api/admin/packages/:id",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id);
    const active=activeValue(q.body?.active);
    if(!Number.isSafeInteger(id)||id<1||id>2147483647||active===null){
      return s.status(400).json({error:"Package ID သို့မဟုတ် Active Status မမှန်ပါ။"});
    }
    await client.query("BEGIN");
    inTransaction=true;
    await lockSupplierPricePackages(client,[id]);
    // Draft packages cannot become buyable until the administrator records a real positive base cost.
    const draft=await client.query("SELECT price,price_usd FROM packages WHERE id=$1 FOR UPDATE",[id]);
    if(!draft.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Package မတွေ့ပါ။"});
    }
    if(active===1 && (!Number.isSafeInteger(Number(draft.rows[0].price)) ||
        Number(draft.rows[0].price)<=0 || !Number.isFinite(Number(draft.rows[0].price_usd)) ||
        Number(draft.rows[0].price_usd)<=0)){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(409).json({error:"Package အရင်းဈေး အရင်သတ်မှတ်ပေးပါ။"});
    }
    const r=await client.query(
      "UPDATE packages SET active=$1 WHERE id=$2 RETURNING id",
      [active,id]
    );
    if(!r.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Package မတွေ့ပါ။"});
    }
    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error(e);
    s.status(500).json({error:"Package update failed"});
  }finally{
    client.release();
  }
});

// Admin: save or update supplier game mapping
app.post("/api/admin/suppliers/:id/game-mappings",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const providerId=Number(q.params.id);
    const gameId=Number(q.body.game_id);
    const catalogGameId=q.body.supplier_catalog_game_id==null||q.body.supplier_catalog_game_id===""
      ?null:Number(q.body.supplier_catalog_game_id);
    let code=String(q.body.supplier_game_code||"").trim();
    const active=q.body.active===undefined?false:q.body.active;

    if(!Number.isSafeInteger(providerId)||providerId<1||
       !Number.isSafeInteger(gameId)||gameId<1||
       (catalogGameId!==null&&(!Number.isSafeInteger(catalogGameId)||catalogGameId<1))||
       code.length>255||typeof active!=="boolean"){
      return s.status(400).json({error:"Game Mapping အချက်အလက် မမှန်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const affected=await client.query(`
      SELECT DISTINCT p.id AS package_id
      FROM packages p
      JOIN supplier_package_mappings pm
        ON pm.package_id=p.id AND pm.provider_id=$1
      WHERE p.game_id=$2
      ORDER BY p.id
    `,[providerId,gameId]);

    const packageIds=await lockSupplierPricePackages(
      client,affected.rows.map(row=>row.package_id)
    );
    const oldCosts=await captureSupplierPriceCosts(client,packageIds);

    if(catalogGameId!==null){
      const catalog=await client.query(`
        SELECT supplier_game_code
        FROM supplier_catalog_games
        WHERE id=$1 AND provider_id=$2
      `,[catalogGameId,providerId]);

      if(!catalog.rowCount){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(400).json({error:"Supplier Catalog Game မတွေ့ပါ။"});
      }
      code=String(catalog.rows[0].supplier_game_code||"").trim();
    }

    const r=await client.query(`
      INSERT INTO supplier_game_mappings
        (provider_id,game_id,supplier_game_code,supplier_catalog_game_id,active)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(provider_id,game_id)
      DO UPDATE SET
        supplier_game_code=EXCLUDED.supplier_game_code,
        supplier_catalog_game_id=EXCLUDED.supplier_catalog_game_id,
        active=EXCLUDED.active
      RETURNING id,provider_id,game_id,supplier_game_code,supplier_catalog_game_id,active
    `,[providerId,gameId,code||null,catalogGameId,active]);

    await applySupplierPriceTransitions(client,packageIds,oldCosts);
    await client.query("COMMIT");
    inTransaction=false;

    s.json({ok:true,mapping:r.rows[0]});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    if(e.code==="23505")return s.status(409).json({error:"ဒီ Supplier Game Code ကို အသုံးပြုပြီးသားပါ။"});
    if(e.code==="23503")return s.status(400).json({error:"Supplier သို့မဟုတ် Game မတွေ့ပါ။"});
    console.error("Supplier game mapping save failed:",e);
    s.status(500).json({error:"Game Mapping သိမ်းမရပါ။"});
  }finally{
    client.release();
  }
});

// Admin: delete supplier game mapping
app.delete("/api/admin/suppliers/:id/game-mappings/:mappingId",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const providerId=Number(q.params.id);
    const mappingId=Number(q.params.mappingId);

    if(!Number.isSafeInteger(providerId)||providerId<1||
       !Number.isSafeInteger(mappingId)||mappingId<1){
      return s.status(400).json({error:"Mapping ID မမှန်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const mapping=await client.query(`
      SELECT game_id
      FROM supplier_game_mappings
      WHERE id=$1 AND provider_id=$2
    `,[mappingId,providerId]);

    if(!mapping.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Game Mapping မတွေ့ပါ။"});
    }

    const affected=await client.query(`
      SELECT DISTINCT p.id AS package_id
      FROM packages p
      JOIN supplier_package_mappings pm
        ON pm.package_id=p.id AND pm.provider_id=$1
      WHERE p.game_id=$2
      ORDER BY p.id
    `,[providerId,mapping.rows[0].game_id]);

    const packageIds=await lockSupplierPricePackages(
      client,affected.rows.map(row=>row.package_id)
    );
    const oldCosts=await captureSupplierPriceCosts(client,packageIds);

    await client.query(
      "DELETE FROM supplier_game_mappings WHERE id=$1 AND provider_id=$2",
      [mappingId,providerId]
    );

    await applySupplierPriceTransitions(client,packageIds,oldCosts);
    await client.query("COMMIT");
    inTransaction=false;

    s.json({ok:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Supplier game mapping delete failed:",e);
    s.status(500).json({error:"Game Mapping ဖျက်မရပါ။"});
  }finally{
    client.release();
  }
});

// Admin: save or update supplier package mapping
app.post("/api/admin/suppliers/:id/package-mappings",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const providerId=Number(q.params.id);
    const packageId=Number(q.body.package_id);
    const catalogPackageId=q.body.supplier_catalog_package_id==null||q.body.supplier_catalog_package_id===""
      ?null:Number(q.body.supplier_catalog_package_id);
    let code=String(q.body.supplier_package_code||"").trim();
    const active=q.body.active===undefined?false:q.body.active;

    if(!Number.isSafeInteger(providerId)||providerId<1||
       !Number.isSafeInteger(packageId)||packageId<1||
       (catalogPackageId!==null&&(!Number.isSafeInteger(catalogPackageId)||catalogPackageId<1))||
       code.length>255||typeof active!=="boolean"){
      return s.status(400).json({error:"Package Mapping အချက်အလက် မမှန်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await lockSupplierPricePackages(client,[packageId]);
    const oldSupplierCosts=await captureSupplierPriceCosts(client,[packageId]);

    if(catalogPackageId!==null){
      const catalog=await client.query(`
        SELECT supplier_package_code
        FROM supplier_catalog_packages
        WHERE id=$1 AND provider_id=$2
      `,[catalogPackageId,providerId]);
      if(!catalog.rowCount){
        await client.query("ROLLBACK");
        inTransaction=false;
        return s.status(400).json({error:"Supplier Catalog Package မတွေ့ပါ။"});
      }
      code=String(catalog.rows[0].supplier_package_code||"").trim();
    }

    const r=await client.query(`
      INSERT INTO supplier_package_mappings
        (provider_id,package_id,supplier_package_code,supplier_catalog_package_id,active)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(provider_id,package_id)
      DO UPDATE SET
        supplier_package_code=EXCLUDED.supplier_package_code,
        supplier_catalog_package_id=EXCLUDED.supplier_catalog_package_id,
        active=EXCLUDED.active
      RETURNING id,provider_id,package_id,supplier_package_code,supplier_catalog_package_id,active
    `,[providerId,packageId,code||null,catalogPackageId,active]);

    await applySupplierPriceTransitions(client,[packageId],oldSupplierCosts);
    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true,mapping:r.rows[0]});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    if(e.code==="23505")return s.status(409).json({error:"ဒီ Supplier Package Code ကို အသုံးပြုပြီးသားပါ။"});
    if(e.code==="23503")return s.status(400).json({error:"Supplier သို့မဟုတ် Package မတွေ့ပါ။"});
    console.error("Supplier package mapping save failed:",e);
    s.status(500).json({error:"Package Mapping သိမ်းမရပါ။"});
  }finally{
    client.release();
  }
});

// Admin: delete supplier package mapping
app.delete("/api/admin/suppliers/:id/package-mappings/:mappingId",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const providerId=Number(q.params.id);
    const mappingId=Number(q.params.mappingId);
    if(!Number.isSafeInteger(providerId)||providerId<1||
       !Number.isSafeInteger(mappingId)||mappingId<1){
      return s.status(400).json({error:"Mapping ID မမှန်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");
    const found=await client.query(`
      SELECT package_id
      FROM supplier_package_mappings
      WHERE id=$1 AND provider_id=$2
    `,[mappingId,providerId]);
    if(!found.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Package Mapping မတွေ့ပါ။"});
    }

    const packageId=Number(found.rows[0].package_id);
    await lockSupplierPricePackages(client,[packageId]);
    const oldSupplierCosts=await captureSupplierPriceCosts(client,[packageId]);

    const r=await client.query(
      "DELETE FROM supplier_package_mappings WHERE id=$1 AND provider_id=$2 RETURNING id",
      [mappingId,providerId]
    );
    if(!r.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Package Mapping မတွေ့ပါ။"});
    }

    await applySupplierPriceTransitions(client,[packageId],oldSupplierCosts);
    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Supplier package mapping delete failed:",e);
    s.status(500).json({error:"Package Mapping ဖျက်မရပါ။"});
  }finally{
    client.release();
  }
});

// Admin: supplier detail with existing game and package mappings
app.get("/api/admin/suppliers/:id",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id);
    if(!Number.isSafeInteger(id)||id<1){
      return s.status(400).json({error:"Invalid supplier ID"});
    }

    const provider=await pool.query(
      `SELECT id,code,name,base_url,enabled,created_at,updated_at
       FROM supplier_providers WHERE id=$1`,
      [id]
    );
    if(!provider.rowCount)return s.status(404).json({error:"Supplier မတွေ့ပါ။"});

    const [games,packages]=await Promise.all([
      pool.query(`
        SELECT m.id,m.game_id,g.name AS game_name,
               m.supplier_catalog_game_id,
               cg.name AS supplier_catalog_game_name,
               COALESCE(m.supplier_game_code,cg.supplier_game_code) AS supplier_game_code,
               m.active
        FROM supplier_game_mappings m
        JOIN games g ON g.id=m.game_id
        LEFT JOIN supplier_catalog_games cg
          ON cg.id=m.supplier_catalog_game_id
         AND cg.provider_id=m.provider_id
        WHERE m.provider_id=$1
        ORDER BY g.name
      `,[id]),
      pool.query(`
        SELECT m.id,m.package_id,p.title AS package_title,
               p.game_id,g.name AS game_name,p.price_usd,
               m.supplier_catalog_package_id,
               scp.name AS supplier_catalog_package_name,
               scp.supplier_package_code,
               scp.cost AS supplier_cost,
               scp.currency AS supplier_currency,
               scg.name AS supplier_catalog_game_name,
               COALESCE(m.supplier_package_code,scp.supplier_package_code) AS mapped_supplier_package_code,
               m.active
        FROM supplier_package_mappings m
        JOIN packages p ON p.id=m.package_id
        JOIN games g ON g.id=p.game_id
        LEFT JOIN supplier_catalog_packages scp
          ON scp.id=m.supplier_catalog_package_id
         AND scp.provider_id=m.provider_id
        LEFT JOIN supplier_catalog_games scg
          ON scg.id=scp.supplier_game_id
         AND scg.provider_id=m.provider_id
        WHERE m.provider_id=$1
        ORDER BY g.name,p.id
      `,[id])
    ]);

    s.set("Cache-Control","no-store");
    s.json({
      supplier:provider.rows[0],
      gameMappings:games.rows,
      packageMappings:packages.rows
    });
  }catch(e){
    console.error("Supplier detail load failed:",e);
    s.status(500).json({error:"Supplier အသေးစိတ်ဖတ်မရပါ။"});
  }
});

// Admin: store package price change history
app.get("/api/admin/store-package-price-history",admin,async(q,s)=>{
  try{
    const history=await pool.query(`
      SELECT id,package_id,package_title,old_package_title,game_name,
             old_price_usd,new_price_usd,
             old_price_mmk,new_price_mmk,
             old_supplier_cost_usd,new_supplier_cost_usd,
             change_source,changed_at
      FROM store_package_price_history
      ORDER BY changed_at DESC,id DESC
      LIMIT 200
    `);
    s.set("Cache-Control","no-store");
    s.json({ok:true,history:history.rows});
  }catch(e){
    console.error("Store package price history load failed:",e);
    s.status(500).json({error:"Store Package Price History ဖတ်မရပါ။"});
  }
});

// Admin: pricing settings change history
app.get("/api/admin/pricing-settings-history",admin,async(q,s)=>{
  try{
    const history=await pool.query(`
      SELECT id,old_usd_mmk_rate,new_usd_mmk_rate,
             old_profit_margin_percent,new_profit_margin_percent,
             changed_at
      FROM pricing_settings_history
      ORDER BY changed_at DESC,id DESC
      LIMIT 200
    `);
    s.set("Cache-Control","no-store");
    s.json({ok:true,history:history.rows});
  }catch(e){
    console.error("Pricing settings history load failed:",e);
    s.status(500).json({error:"Pricing Settings History ဖတ်မရပါ။"});
  }
});

// Admin: supplier package price history
app.get("/api/admin/suppliers/:id/price-history",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id);
    if(!Number.isSafeInteger(id)||id<1){
      return s.status(400).json({error:"Invalid supplier ID"});
    }

    const provider=await pool.query(
      "SELECT id,name FROM supplier_providers WHERE id=$1",[id]
    );
    if(!provider.rowCount){
      return s.status(404).json({error:"Supplier not found"});
    }

    const history=await pool.query(`
      SELECT h.id,h.supplier_catalog_package_id,h.package_name,
             h.old_cost,h.new_cost,h.old_currency,h.new_currency,
             h.changed_at,scg.name AS supplier_game_name,
             (SELECT CASE WHEN COUNT(*)=1 THEN MAX(m.package_id) ELSE NULL END
                FROM supplier_package_mappings m
               WHERE m.provider_id=h.provider_id
                 AND m.supplier_catalog_package_id=h.supplier_catalog_package_id
             ) AS store_package_id
      FROM supplier_price_history h
      LEFT JOIN supplier_catalog_packages p
        ON p.id=h.supplier_catalog_package_id
       AND p.provider_id=h.provider_id
      LEFT JOIN supplier_catalog_games scg
        ON scg.id=p.supplier_game_id
       AND scg.provider_id=h.provider_id
      WHERE h.provider_id=$1
      ORDER BY h.changed_at DESC,h.id DESC
      LIMIT 200
    `,[id]);

    s.set("Cache-Control","no-store");
    s.json({ok:true,supplier:provider.rows[0],history:history.rows});
  }catch(e){
    console.error("Supplier price history load failed:",e);
    s.status(500).json({error:"Could not load supplier price history"});
  }
});

// Admin: supplier catalog - list games and packages
app.get("/api/admin/suppliers/:id/catalog",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id);
    if(!Number.isSafeInteger(id)||id<1){
      return s.status(400).json({error:"Invalid supplier ID"});
    }
    const provider=await pool.query(
      "SELECT id FROM supplier_providers WHERE id=$1",[id]
    );
    if(!provider.rowCount)return s.status(404).json({error:"Supplier not found"});

    const games=await pool.query(`
      SELECT * FROM supplier_catalog_games
      WHERE provider_id=$1 ORDER BY name,id
    `,[id]);
    const packages=await pool.query(`
      SELECT p.*,g.name AS supplier_game_name
      FROM supplier_catalog_packages p
      JOIN supplier_catalog_games g ON g.id=p.supplier_game_id
      WHERE p.provider_id=$1 ORDER BY g.name,p.name,p.id
    `,[id]);

    s.set("Cache-Control","no-store");
    s.json({ok:true,games:games.rows,packages:packages.rows});
  }catch(e){
    console.error("Supplier catalog list error:",e);
    s.status(500).json({error:"Could not load supplier catalog"});
  }
});

// Admin: add supplier catalog game
app.post("/api/admin/suppliers/:id/catalog/games",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id);
    const name=String(q.body?.name||"").trim();
    const rawCode=String(q.body?.supplier_game_code||"").trim();
    const code=rawCode||null;
    if(!Number.isSafeInteger(id)||id<1)return s.status(400).json({error:"Invalid supplier ID"});
    if(!name||name.length>255)return s.status(400).json({error:"Game name is required (max 255)"});
    if(rawCode.length>255)return s.status(400).json({error:"Supplier game code is too long"});

    const r=await pool.query(`
      INSERT INTO supplier_catalog_games(provider_id,name,supplier_game_code,active)
      VALUES($1,$2,$3,$4) RETURNING *
    `,[id,name,code,q.body?.active===true]);
    s.status(201).json({ok:true,game:r.rows[0]});
  }catch(e){
    if(e.code==="23505")return s.status(409).json({error:"ဒီ Supplier Game Code ကို အသုံးပြုပြီးသားပါ"});
    if(e.code==="23503")return s.status(404).json({error:"Supplier not found"});
    console.error("Supplier catalog game create error:",e);
    s.status(500).json({error:"Could not create supplier game"});
  }
});

// Admin: update supplier catalog game
app.put("/api/admin/suppliers/:id/catalog/games/:gameId",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id),gameId=Number(q.params.gameId);
    const name=String(q.body?.name||"").trim();
    const rawCode=String(q.body?.supplier_game_code||"").trim();

    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(gameId)||gameId<1)
      return s.status(400).json({error:"Invalid ID"});
    if(!name||name.length>255||rawCode.length>255)
      return s.status(400).json({error:"Invalid game name or code"});

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const affected=await client.query(`
      SELECT DISTINCT pm.package_id
      FROM supplier_package_mappings pm
      JOIN supplier_catalog_packages cp
        ON cp.id=pm.supplier_catalog_package_id
      WHERE pm.provider_id=$1 AND cp.supplier_game_id=$2
      ORDER BY pm.package_id
    `,[id,gameId]);

    const packageIds=await lockSupplierPricePackages(
      client,affected.rows.map(row=>row.package_id)
    );
    const oldCosts=await captureSupplierPriceCosts(client,packageIds);

    const r=await client.query(`
      UPDATE supplier_catalog_games
      SET name=$3,supplier_game_code=$4,active=$5,updated_at=NOW()
      WHERE provider_id=$1 AND id=$2
      RETURNING *
    `,[id,gameId,name,rawCode||null,q.body?.active===true]);

    if(!r.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Supplier game not found"});
    }

    await applySupplierPriceTransitions(client,packageIds,oldCosts);
    await client.query("COMMIT");
    inTransaction=false;

    s.json({ok:true,game:r.rows[0]});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    if(e.code==="23505")return s.status(409).json({error:"ဒီ Supplier Game Code ကို အသုံးပြုပြီးသားပါ"});
    console.error("Supplier catalog game update error:",e);
    s.status(500).json({error:"Could not update supplier game"});
  }finally{
    client.release();
  }
});

// Admin: delete supplier catalog game and its catalog packages
app.delete("/api/admin/suppliers/:id/catalog/games/:gameId",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id),gameId=Number(q.params.gameId);

    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(gameId)||gameId<1)
      return s.status(400).json({error:"Invalid ID"});

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const affected=await client.query(`
      SELECT DISTINCT pm.package_id
      FROM supplier_package_mappings pm
      JOIN supplier_catalog_packages cp
        ON cp.id=pm.supplier_catalog_package_id
      WHERE pm.provider_id=$1 AND cp.supplier_game_id=$2
      ORDER BY pm.package_id
    `,[id,gameId]);

    const packageIds=await lockSupplierPricePackages(
      client,affected.rows.map(row=>row.package_id)
    );
    const oldCosts=await captureSupplierPriceCosts(client,packageIds);

    const r=await client.query(
      "DELETE FROM supplier_catalog_games WHERE provider_id=$1 AND id=$2 RETURNING id",
      [id,gameId]
    );

    if(!r.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Supplier game not found"});
    }

    await applySupplierPriceTransitions(client,packageIds,oldCosts);
    await client.query("COMMIT");
    inTransaction=false;

    s.json({ok:true,deleted:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Supplier catalog game delete error:",e);
    s.status(500).json({error:"Could not delete supplier game"});
  }finally{
    client.release();
  }
});

// Admin: add supplier catalog package
app.post("/api/admin/suppliers/:id/catalog/packages",admin,async(q,s)=>{
  try{
    const id=Number(q.params.id),gameId=Number(q.body?.supplier_game_id);
    const name=String(q.body?.name||"").trim();
    const rawCode=String(q.body?.supplier_package_code||"").trim();
    const currency=String(q.body?.currency||"USD").trim().toUpperCase();
    const costRaw=q.body?.cost;
    const cost=costRaw==null||costRaw===""?null:Number(costRaw);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(gameId)||gameId<1)return s.status(400).json({error:"Invalid supplier or game ID"});
    if(!name||name.length>255||rawCode.length>255)return s.status(400).json({error:"Invalid package name or code"});
    if(!/^[A-Z]{3,8}$/.test(currency))return s.status(400).json({error:"Invalid currency"});
    if(cost!==null&&(!Number.isFinite(cost)||cost<0))return s.status(400).json({error:"Invalid supplier cost"});

    const r=await pool.query(`
      INSERT INTO supplier_catalog_packages
        (provider_id,supplier_game_id,name,supplier_package_code,cost,currency,active)
      SELECT $1,g.id,$3,$4,$5,$6,$7
      FROM supplier_catalog_games g
      WHERE g.id=$2 AND g.provider_id=$1
      RETURNING *
    `,[id,gameId,name,rawCode||null,cost,currency,q.body?.active===true]);
    if(!r.rowCount)return s.status(404).json({error:"Supplier game not found"});
    s.status(201).json({ok:true,package:r.rows[0]});
  }catch(e){
    if(e.code==="23505")return s.status(409).json({error:"ဒီ Supplier Package Code ကို အသုံးပြုပြီးသားပါ"});
    console.error("Supplier catalog package create error:",e);
    s.status(500).json({error:"Could not create supplier package"});
  }
});

// Admin: update supplier catalog package and record cost changes atomically.
app.put("/api/admin/suppliers/:id/catalog/packages/:packageId",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id),packageId=Number(q.params.packageId);
    const gameId=Number(q.body?.supplier_game_id);
    const name=String(q.body?.name||"").trim();
    const rawCode=String(q.body?.supplier_package_code||"").trim();
    const currency=String(q.body?.currency||"USD").trim().toUpperCase();
    const costRaw=q.body?.cost;
    const cost=costRaw==null||costRaw===""?null:Number(costRaw);

    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(packageId)||packageId<1||!Number.isSafeInteger(gameId)||gameId<1){
      return s.status(400).json({error:"Invalid ID"});
    }
    if(!name||name.length>255||rawCode.length>255||!/^[A-Z]{3,8}$/.test(currency)){
      return s.status(400).json({error:"Invalid package details"});
    }
    if(cost!==null&&(!Number.isFinite(cost)||cost<0)){
      return s.status(400).json({error:"Invalid supplier cost"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const mapped=await client.query(`
      SELECT DISTINCT package_id
      FROM supplier_package_mappings
      WHERE provider_id=$1 AND supplier_catalog_package_id=$2
      ORDER BY package_id
    `,[id,packageId]);
    const affectedPackageIds=await lockSupplierPricePackages(
      client,mapped.rows.map(row=>row.package_id)
    );
    const oldSupplierCosts=await captureSupplierPriceCosts(client,affectedPackageIds);

    const old=await client.query(`
      SELECT p.id,p.name,p.cost,p.currency
      FROM supplier_catalog_packages p
      JOIN supplier_catalog_games g
        ON g.id=$3 AND g.provider_id=p.provider_id
      WHERE p.id=$2 AND p.provider_id=$1
      FOR UPDATE OF p
    `,[id,packageId,gameId]);

    if(!old.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Supplier package or game not found"});
    }

    const previous=old.rows[0];
    const oldCost=previous.cost===null?null:Number(previous.cost);
    const changed=oldCost!==cost||String(previous.currency).toUpperCase()!==currency;

    const updated=await client.query(`
      UPDATE supplier_catalog_packages p
      SET supplier_game_id=g.id,name=$4,supplier_package_code=$5,
          cost=$6,currency=$7,active=$8,updated_at=NOW()
      FROM supplier_catalog_games g
      WHERE p.id=$2 AND p.provider_id=$1
        AND g.id=$3 AND g.provider_id=$1
      RETURNING p.*
    `,[id,packageId,gameId,name,rawCode||null,cost,currency,q.body?.active===true]);

    if(!updated.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Supplier package or game not found"});
    }

    if(changed){
      await client.query(`
        INSERT INTO supplier_price_history
          (provider_id,supplier_catalog_package_id,package_name,
           old_cost,new_cost,old_currency,new_currency)
        VALUES($1,$2,$3,$4,$5,$6,$7)
      `,[id,packageId,previous.name,oldCost,cost,previous.currency,currency]);
    }

    await applySupplierPriceTransitions(
      client,affectedPackageIds,oldSupplierCosts
    );
    await client.query("COMMIT");
    inTransaction=false;
    s.json({ok:true,package:updated.rows[0],price_changed:changed});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    if(e.code==="23505")return s.status(409).json({error:"ဒီ Supplier Package Code ကို အသုံးပြုပြီးသားပါ"});
    console.error("Supplier catalog package update error:",e);
    s.status(500).json({error:"Could not update supplier package"});
  }finally{
    client.release();
  }
});

// Admin: delete supplier catalog package
app.delete("/api/admin/suppliers/:id/catalog/packages/:packageId",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const id=Number(q.params.id),packageId=Number(q.params.packageId);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(packageId)||packageId<1)
      return s.status(400).json({error:"Invalid ID"});

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const mapped=await client.query(`
      SELECT DISTINCT package_id
      FROM supplier_package_mappings
      WHERE provider_id=$1 AND supplier_catalog_package_id=$2
      ORDER BY package_id
    `,[id,packageId]);

    const packageIds=await lockSupplierPricePackages(
      client,mapped.rows.map(row=>row.package_id)
    );
    const oldCosts=await captureSupplierPriceCosts(client,packageIds);

    const r=await client.query(
      "DELETE FROM supplier_catalog_packages WHERE provider_id=$1 AND id=$2 RETURNING id",
      [id,packageId]
    );

    if(!r.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Supplier package not found"});
    }

    await applySupplierPriceTransitions(client,packageIds,oldCosts);
    await client.query("COMMIT");
    inTransaction=false;

    s.json({ok:true,deleted:true});
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Supplier catalog package delete error:",e);
    s.status(500).json({error:"Could not delete supplier package"});
  }finally{
    client.release();
  }
});

// Admin: enable or disable supplier with automatic package repricing
app.put("/api/admin/suppliers/:id/status",admin,async(q,s)=>{
  const client=await pool.connect();
  let inTransaction=false;
  try{
    const providerId=Number(q.params.id);
    const enabled=q.body?.enabled;

    if(!Number.isSafeInteger(providerId)||providerId<1||typeof enabled!=="boolean"){
      return s.status(400).json({error:"Supplier ID သို့မဟုတ် Status မမှန်ပါ။"});
    }

    await client.query("BEGIN");
    inTransaction=true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const provider=await client.query(
      "SELECT id,code,name,enabled FROM supplier_providers WHERE id=$1 FOR UPDATE",
      [providerId]
    );
    if(!provider.rowCount){
      await client.query("ROLLBACK");
      inTransaction=false;
      return s.status(404).json({error:"Supplier မတွေ့ပါ။"});
    }

    const affected=await client.query(`
      SELECT DISTINCT package_id
      FROM supplier_package_mappings
      WHERE provider_id=$1
      ORDER BY package_id
    `,[providerId]);

    const packageIds=await lockSupplierPricePackages(
      client,affected.rows.map(row=>row.package_id)
    );
    const oldCosts=await captureSupplierPriceCosts(client,packageIds);

    await client.query(
      "UPDATE supplier_providers SET enabled=$1,updated_at=NOW() WHERE id=$2",
      [enabled,providerId]
    );

    await applySupplierPriceTransitions(client,packageIds,oldCosts);
    await client.query("COMMIT");
    inTransaction=false;

    s.set("Cache-Control","no-store");
    s.json({
      ok:true,
      supplier:{
        id:provider.rows[0].id,
        code:provider.rows[0].code,
        name:provider.rows[0].name,
        enabled
      },
      affected_packages:packageIds.length
    });
  }catch(e){
    if(inTransaction)await client.query("ROLLBACK").catch(()=>{});
    console.error("Supplier status update failed:",e);
    s.status(500).json({error:"Supplier Status ပြောင်းလဲမရပါ။"});
  }finally{
    client.release();
  }
});

// Admin: read-only supplier failover preview
app.get("/api/admin/orders/:id/next-supplier-preview",admin,async(q,s)=>{
  try{
    const orderId=Number(q.params.id);
    if(!Number.isSafeInteger(orderId)||orderId<=0){
      return s.status(400).json({error:"Invalid order ID"});
    }

    const preview=await getNextSupplierForOrder(pool,orderId);

    s.set("Cache-Control","no-store");
    return s.json({
      order_id:orderId,
      reason:preview.reason,
      attempt_number:preview.attempt_number||null,
      supplier:preview.supplier?{
        provider_id:preview.supplier.provider_id,
        provider_code:preview.supplier.provider_code,
        provider_name:preview.supplier.provider_name,
        supplier_game_code:preview.supplier.supplier_game_code,
        supplier_package_code:preview.supplier.supplier_package_code,
        cost:preview.supplier.cost,
        currency:preview.supplier.currency
      }:null,
      read_only:true
    });
  }catch(e){
    console.error("Supplier preview failed:",e);
    return s.status(500).json({error:"Supplier Preview မရနိုင်ပါ။"});
  }
});

// Admin: read-only supplier registry
app.get("/api/admin/suppliers",admin,async(q,s)=>{
  try{
    const r=await pool.query(`
      SELECT id,code,name,enabled,base_url,created_at,updated_at
      FROM supplier_providers
      ORDER BY id
    `);
    s.set("Cache-Control","no-store");
    s.json({suppliers:r.rows});
  }catch(e){
    console.error("Admin suppliers load failed:",e);
    s.status(500).json({error:"Supplier စာရင်းဖတ်မရပါ။"});
  }
});

app.get("/admin",(q,s)=>{
  s.sendFile(path.join(__dirname,"public","admin.html"));
});

async function start(){
  await pool.query("SELECT 1");
  await ensureGoogleCustomerSchema(pool);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_daily_visits (
      id BIGSERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      visit_date DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(customer_id,visit_date)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS customer_daily_visits_date_idx
    ON customer_daily_visits(visit_date,customer_id)
  `);

  // USD package pricing and editable USD-to-MMK exchange rate.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store_settings (
      key TEXT PRIMARY KEY,
      value NUMERIC(14,4) NOT NULL
    )
  `);
  await pool.query(`
    INSERT INTO store_settings(key,value)
    VALUES('usd_mmk_rate',6000),('profit_margin_percent',3.5)
    ON CONFLICT(key) DO NOTHING
  `);
  await pool.query(`
    ALTER TABLE packages
    ADD COLUMN IF NOT EXISTS price_usd NUMERIC(18,6),
    ADD COLUMN IF NOT EXISTS price_source TEXT NOT NULL DEFAULT 'supplier_auto'
      CHECK(price_source IN ('supplier_auto','manual_admin'))
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema=current_schema()
          AND table_name='packages'
          AND column_name='price_usd'
          AND (numeric_precision<>18 OR numeric_scale<>6)
      ) THEN
        ALTER TABLE packages
        ALTER COLUMN price_usd TYPE NUMERIC(18,6)
        USING price_usd::numeric(18,6);
      END IF;
    END $$
  `);
  await pool.query(`
    UPDATE packages
    SET price_usd=ROUND(price::numeric/6000,4)
    WHERE price_usd IS NULL AND price>0
  `);

  // Supplier integration foundation. Disabled until a real provider is configured.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_providers (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      base_url TEXT,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_game_mappings (
      id SERIAL PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      supplier_game_code TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(provider_id, game_id),
      UNIQUE(provider_id, supplier_game_code)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_package_mappings (
      id SERIAL PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE,
      package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
      supplier_package_code TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(provider_id, package_id),
      UNIQUE(provider_id, supplier_package_code)
    )
  `);

  // Manual supplier catalog. Separate from store catalog and mappings.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_catalog_games (
      id SERIAL PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE,
      supplier_game_code TEXT,
      name TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS supplier_catalog_games_code_unique
    ON supplier_catalog_games(provider_id, supplier_game_code)
    WHERE supplier_game_code IS NOT NULL AND supplier_game_code <> ''
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_catalog_packages (
      id SERIAL PRIMARY KEY,
      provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE,
      supplier_game_id INTEGER NOT NULL REFERENCES supplier_catalog_games(id) ON DELETE CASCADE,
      supplier_package_code TEXT,
      name TEXT NOT NULL,
      cost NUMERIC(18,6),
      currency TEXT NOT NULL DEFAULT 'USD',
      active BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS supplier_catalog_packages_code_unique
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
    ALTER COLUMN old_price_usd DROP NOT NULL,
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

  await runSupplierOutboxMigration(pool);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_order_idempotency (
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL CHECK(char_length(idempotency_key) BETWEEN 16 AND 100),
      request_hash TEXT NOT NULL CHECK(char_length(request_hash)=64),
      order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(customer_id,idempotency_key)
    )
  `);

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

  await runPacketUpWebhookInboxMigration(pool);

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



  await runWalletMigrations(pool);

  await ensureWalletDepositProofHashSchema(pool);

  // Prepare durable proof retention state. The deletion worker is opt-in only.
  await ensureProofDeletionOutboxSchema(pool);
  await ensureProofRetentionSchema(pool);
  await ensureLegacyApprovedProofRetentionSchema(pool);
  console.info("[PROOF_STORAGE] selected driver: "+proofStorageRuntime.driver);
  let stopProofCleanup=()=>proofStorageRuntime.close();
  if(isProofRetentionCleanupEnabled()){
    let proofDeletionWorkerRunning=false;
    const runProofDeletionWorker=async()=>{
      if(proofDeletionWorkerRunning)return;
      proofDeletionWorkerRunning=true;
      try{
        await processProofDeletionBatch({pool,storage:proofStorageRuntime.storage,batchSize:10,leaseSeconds:600,maxAttempts:12});
      }catch(e){
        const code=String(e?.code||"WORKER_FAILED").replace(/[^A-Za-z0-9_.-]/g,"_").slice(0,64);
        console.error("Proof deletion worker failed:",code);
      }finally{proofDeletionWorkerRunning=false;}
    };
    let proofRetentionSweepRunning=false;
    const runProofRetentionSweep=async()=>{
      if(proofRetentionSweepRunning)return;
      proofRetentionSweepRunning=true;
      try{await enqueueExpiredProofDeletions(pool);await runProofDeletionWorker();}
      catch(e){
        const code=String(e?.code||"RETENTION_SWEEP_FAILED").replace(/[^A-Za-z0-9_.-]/g,"_").slice(0,64);
        console.error("Proof retention sweep failed:",code);
      }finally{proofRetentionSweepRunning=false;}
    };
    const proofDeletionWorkerTimer=setInterval(runProofDeletionWorker,60000);
    proofDeletionWorkerTimer.unref();
    const proofRetentionTimer=setInterval(runProofRetentionSweep,5*60*1000);
    proofRetentionTimer.unref();
    stopProofCleanup=()=>{
      clearInterval(proofDeletionWorkerTimer);
      clearInterval(proofRetentionTimer);
      proofStorageRuntime.close();
    };
    await runProofRetentionSweep();
    console.info("[PROOF_RETENTION] cleanup enabled");
  }else{
    console.info("[PROOF_RETENTION] cleanup disabled; deletion worker not started");
  }


  await runOrderRefundLedgerMigration(pool);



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

  const server=app.listen(Number(process.env.PORT||3000),()=>{
    console.log("MM GAME STORE PostgreSQL server ready at http://127.0.0.1:3000");
  });
  installGracefulShutdown({
    server,
    pool,
    stopTasks:[stopProofCleanup]
  });
}

start().catch(e=>{
  console.error("SERVER START FAILED:",e.message);
  process.exit(1);
});
