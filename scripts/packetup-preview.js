"use strict";
const {createPacketUpClient}=require("../suppliers/packetup-client");
const {targetSupplierUsd}=require("../suppliers/price-target");

async function catalog(env, transport=fetch) {
  const client=createPacketUpClient({
    timeoutMs:45000, apiKey:env.PACKETUP_READ_API_KEY, secret:env.PACKETUP_READ_API_SECRET,
    fetchImpl(url, options) {
      if (url.href!=="https://packetuphub.com/v1/products" ||
          options.method!=="GET" || options.body || options.redirect!=="error")
        throw Error("catalog only");
      return transport(url,options);
    }
  });
  const {items}=await client.getProducts();
  if (!Array.isArray(items) || !items.length) throw Error("invalid catalog");
  const seen=new Set(), products=new Map();
  for(const item of items){
    if (item.kind!=="topup") continue;
    const {sku,product,denomination,region,price,zone_label,available}=item;
    if (![sku,product,denomination,region].every(x=>typeof x==="string" && x.trim()) ||
        seen.has(sku) || typeof available!=="boolean" ||
        (zone_label!==undefined && !(typeof zone_label==="string" && zone_label.trim())) ||
        (item.currency!==undefined && item.currency!=="USD") ||
        typeof price!=="string" || !/^\d{1,9}\.\d{2,6}$/.test(price))
      throw Error("invalid topup");
    seen.add(sku);
    products.set(sku,{product,denomination,region,price,zone_label,available,
      options:["zones","servers","zone_options","server_options","dropdown"].some(key=>Array.isArray(item[key]) && item[key].length>0)});
  }
  if (!products.size) throw Error("no topups");
  return products;
}

// Same eligibility and provider constraints as getCheapestEligibleSupplierCost.
// Keep inactive PacketUP rows visible for diagnosis, never enable them.
const sql=`
WITH candidates AS (
 SELECT p.id,to_jsonb(p)->>'price_source' AS price_source,to_jsonb(p)->>'price_usd' AS price_usd,sp.code,
   COALESCE(NULLIF(BTRIM(pm.supplier_package_code),''),scp.supplier_package_code) AS sku,
   (to_jsonb(gs)->>'player_id_required')::boolean AS player_id_required,
   (to_jsonb(gs)->>'server_id_required')::boolean AS server_id_required,
   to_jsonb(gs)->>'server_input_type' AS server_input_type,to_jsonb(gs)->'server_options' AS server_options,
   sp.enabled AND pm.active AND gm.active AND scg.active AND scp.active
     AND UPPER(scp.currency)='USD' AS eligible, scp.cost
 FROM packages p
 JOIN supplier_package_mappings pm ON pm.package_id=p.id
 JOIN supplier_providers sp ON sp.id=pm.provider_id
 JOIN supplier_catalog_packages scp ON scp.id=pm.supplier_catalog_package_id AND scp.provider_id=pm.provider_id
 JOIN supplier_catalog_games scg ON scg.id=scp.supplier_game_id AND scg.provider_id=pm.provider_id
 JOIN supplier_game_mappings gm ON gm.provider_id=pm.provider_id AND gm.game_id=p.game_id
   AND gm.supplier_catalog_game_id=scg.id
 LEFT JOIN game_topup_settings gs ON gs.game_id=p.game_id
), prices AS (
 SELECT *, MIN(cost) FILTER (WHERE eligible AND cost>0) OVER (PARTITION BY id) AS previous,
 MIN(cost) FILTER (WHERE eligible AND cost>0 AND code<>'PACKETUP') OVER (PARTITION BY id) AS other
 FROM candidates
)
SELECT * FROM prices WHERE code='PACKETUP'`;

async function mappings(db){
  await db.query("BEGIN READ ONLY");
  try {
    const meta=(await db.query(`SELECT
      (SELECT count(*)::int FROM supplier_package_mappings m JOIN supplier_providers s ON s.id=m.provider_id WHERE s.code='PACKETUP') AS package_links,
      (SELECT count(*)::int FROM supplier_game_mappings m JOIN supplier_providers s ON s.id=m.provider_id WHERE s.code='PACKETUP') AS game_links,
      (SELECT count(*)::int FROM game_topup_settings gs WHERE to_jsonb(gs)->>'server_input_type'='select') AS store_dropdowns,
      (SELECT count(*)::int FROM supplier_catalog_packages sc JOIN supplier_providers s ON s.id=sc.provider_id WHERE s.code='PACKETUP') AS catalog_links,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='packages' AND column_name='price_source') AS has_price_source,
      EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='packages' AND column_name='price_usd') AS has_price_usd`)).rows[0];
    const rows=(await db.query(sql)).rows;
    rows.meta=meta;
    return rows;
  } finally { await db.query("ROLLBACK"); }
}

function summarize(products, rows){
  const all=[...products.values()];
  const result={games:new Set(all.map(x=>x.product)).size,topupSKUs:products.size,
    uidRequired:products.size,zoneRequired:all.filter(x=>x.zone_label).length,
    supplierDropdowns:all.filter(x=>x.options).length,available:all.filter(x=>x.available).length,positiveUSD:all.filter(x=>Number(x.price)>0).length,mappingChecked:!!rows};
  if (!rows) return result;
  let matched=0,missing=0,inactive=0,fieldMismatch=0,dropdowns=0,emptyDropdowns=0,previewed=0,changes=0;
  for(const row of rows){
    const item=products.get(row.sku);
    if(!item){ missing++; continue; }
    matched++;
    if(!row.player_id_required || row.server_id_required!==!!item.zone_label) fieldMismatch++;
    if(row.server_input_type==="select" && row.server_id_required){
      dropdowns++;
      if(!Array.isArray(row.server_options)||!row.server_options.length) emptyDropdowns++;
    }
    if(!row.eligible || !item.available || !(Number(item.price)>0 && Number(item.price)<=1e8)){
      inactive++; continue;
    }
    const best=Math.min(Number(item.price),row.other==null?Infinity:Number(row.other));
    const target=targetSupplierUsd(row,row.previous,best.toFixed(6));
    if(target!==null){ previewed++; if(Number(target)!==Number(row.price_usd)) changes++; }
  }
  return {...result,...rows.meta,matched,missing,inactive,fieldMismatch,dropdowns,emptyDropdowns,previewed,changes};
}


// Optional, owner-authorized one-shot MLBB region diagnostic. Only checks the
// two catalog regions; never enables the public lookup route or places orders.
// The test account comes from temporary environment values, never source/logs.
let mlbbRegionProbeAttempted=false;
async function probeMlbbRegion(env,products,makeLookup=require("./topup-store").playerLookup){
  const uid=env.MMGS_MLBB_PROBE_UID,zone=env.MMGS_MLBB_PROBE_ZONE;
  if(env.MMGS_PREVIEW!=="staging" || env.MMGS_MLBB_PROBE!=="1" ||
      !/^[0-9]{4,20}$/.test(uid||"") || !/^[0-9]{1,10}$/.test(zone||""))return null;
  const regions=["GLOBAL","ID"];
  const selected=Object.fromEntries(regions.map(region=>[region,[...products.entries()]
    .filter(([,p])=>p.product==="Mobile Legends" && p.region===region && p.available && p.zone_label &&
      /^[0-9]+(?:\s*\+\s*[0-9]+)?\s+Diamonds?$/i.test(p.denomination))
    .sort((a,b)=>Number(a[1].price)-Number(b[1].price))
    .slice(0,2).map(([sku])=>sku)]));
  const verify=makeLookup(env.PACKETUP_READ_API_KEY,env.PACKETUP_READ_API_SECRET,Object.values(selected).flat());
  const results=[],names=[];
  const safeRegion=v=>typeof v==="string" && /^[A-Za-z0-9_-]{1,24}$/.test(v)?v:null;
  for(const region of regions){
    if(!selected[region].length){results.push({region,result:"no_sku"});continue;}
    for(const sku of selected[region]){
      let entry={region};
      try{
        const data=await verify({sku,uid,zone});
        entry.result=["found","wrong_region","not_found","unavailable"].includes(data?.result)?data.result:"unknown";
        entry.accountRegion=safeRegion(data?.account_region);
        entry.productRegion=safeRegion(data?.product_region);
        entry.nicknamePresent=typeof data?.nickname==="string" && !!data.nickname.trim();
        if(entry.nicknamePresent)names.push(data.nickname.trim());
      }catch(e){
        entry.result="error";entry.http=Number.isInteger(e.status)?e.status:null;
        entry.code=["forbidden","unauthorized","ip_not_allowed","product_not_found","product_unavailable","rate_limited","PACKETUP_NETWORK_ERROR"].includes(e.code)?e.code:"other";
      }
      results.push(entry);
      // If unsupported or temporarily unavailable, try at most a second SKU.
      if(!["unavailable","not_found"].includes(entry.result) && !(entry.result==="error" && entry.code==="product_unavailable"))break;
    }
  }
  return {results,nicknameMatches:names.length>1?names.every(n=>n===names[0]):null};
}

async function run(env,publish){
  if(env.MMGS_PREVIEW!=="staging" || env.ENABLE_SUPPLIER_WORKER==="true") return {state:"blocked"};
  if(!env.PACKETUP_READ_API_KEY || !env.PACKETUP_READ_API_SECRET) return {state:"credentials_missing"};
  let products;
  try { products=await catalog(env); }
  catch(e){ const reason=["PACKETUP_RESPONSE_TOO_LARGE","PACKETUP_RESPONSE_READ_FAILED","PACKETUP_INVALID_RESPONSE","PACKETUP_NETWORK_ERROR","ip_not_allowed","forbidden","unauthorized"].includes(e.code)?e.code:
    ["invalid catalog","invalid topup","no topups"].includes(e.message)?e.message:"unknown";
    return {state:"catalog_failed",reason,http:Number.isInteger(e.status)?e.status:null}; }
  if(!mlbbRegionProbeAttempted && env.MMGS_MLBB_PROBE==="1"){
    mlbbRegionProbeAttempted=true;
    try{console.log("MMGS MLBB region probe",JSON.stringify(await probeMlbbRegion(env,products)));}
    catch{console.log("MMGS MLBB region probe failed");}
  }
  if(!env.STAGING_DATABASE_URL) return summarize(products);
  const {Client}=require("pg");
  const db=new Client({connectionString:env.STAGING_DATABASE_URL,connectionTimeoutMillis:10000,statement_timeout:15000});
  try {
    await db.connect();
    let links=await mappings(db);
    if(publish){
      await db.query("BEGIN READ ONLY");
      let items;
      try {items=await require("./topup-store").snapshot(db,products,links);}
      finally{await db.query("ROLLBACK");}
      await require("./stage-links").link(db,items,products);
      publish(items);
      links=await mappings(db);
      if(env.MMGS_RUN_ISOLATED_TESTS==="1" && !globalThis.mmgsChecked){
        globalThis.mmgsChecked=true;
        const {spawn}=require("node:child_process");
        const proc=spawn(process.execPath,["--test","--test-reporter=tap","tests/supplier-outbox-worker.test.js","tests/supplier-failure-refund.integration.test.js","tests/packetup-webhook-processor.test.js"],{env:{TEST_DATABASE_URL:env.STAGING_DATABASE_URL},stdio:["ignore","pipe","ignore"]});
        let results="";
        proc.stdout.on("data",chunk=>results+=chunk);
        proc.on("close",code=>console.log("MMGS isolated tests",code,results.match(/^# (?:pass|fail|skipped) [0-9]+/gm)?.join(" ")));
      }
    }
    return summarize(products,links);
  } catch(e) { console.log("MMGS mapping diagnostic",/^[0-9A-Z]{5}$/.test(e.code)?e.code:"other",e.stack?.match(/stage-links.js:[0-9]+/)?.[0]);const reason=["42P01","42703","42501","28P01","ENOTFOUND","ECONNREFUSED","ERR_INVALID_URL","ETIMEDOUT","ECONNRESET"].includes(e.code)?e.code:"unknown"; return {...summarize(products),state:"mapping_failed",reason,column:["supplier_game_code","supplier_package_code","supplier_catalog_package_id","supplier_catalog_game_id","cost","currency","active","enabled","supplier_game_id"].find(c=>e.message?.includes(c))}; }
  finally { await db.end(); }
}

if(require.main===module && process.env.MMGS_PREVIEW==="staging"){
  let cache=null,expires=0;
  const getSnapshot=()=>Date.now()<expires?cache:null;
  const store=require("./topup-store");
  let checker;
  const lookup=payload=>checker(payload);
  lookup.supports=sku=>!!checker?.supports(sku);
  store.appFor(getSnapshot,lookup).listen(Number(process.env.PORT)||3000,"0.0.0.0");
  async function refresh(){
    try{
      const summary=await run(process.env,items=>{
        const approved=items.filter(x=>x.game==="Mobile Legends" && x.zone==="Zone ID" && /^\d+ Diamonds?$/i.test(x.title)).map(x=>x.sku);
        checker=store.playerLookup(process.env.PACKETUP_READ_API_KEY,process.env.PACKETUP_READ_API_SECRET,approved);
        cache=items;expires=Date.now()+900000;});
      console.log("MMGS preview",JSON.stringify(summary));

    }catch{console.log("MMGS preview failed");}
    setTimeout(refresh,getSnapshot()?600000:90000).unref();
  }
  refresh();
}
module.exports={run,catalog,summarize,mappings};


