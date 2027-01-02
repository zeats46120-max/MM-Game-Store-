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

async function run(env){
  if(env.MMGS_PREVIEW!=="staging" || env.ENABLE_SUPPLIER_WORKER==="true") return {state:"blocked"};
  if(!env.PACKETUP_READ_API_KEY || !env.PACKETUP_READ_API_SECRET) return {state:"credentials_missing"};
  let products;
  try { products=await catalog(env); }
  catch(e){ const reason=["PACKETUP_RESPONSE_TOO_LARGE","PACKETUP_RESPONSE_READ_FAILED","PACKETUP_INVALID_RESPONSE","PACKETUP_NETWORK_ERROR","ip_not_allowed","forbidden","unauthorized"].includes(e.code)?e.code:
    ["invalid catalog","invalid topup","no topups"].includes(e.message)?e.message:"unknown";
    return {state:"catalog_failed",reason,http:Number.isInteger(e.status)?e.status:null}; }
  if(!env.STAGING_DATABASE_URL) return summarize(products);
  const {Client}=require("pg");
  const db=new Client({connectionString:env.STAGING_DATABASE_URL,connectionTimeoutMillis:10000,statement_timeout:15000});
  try {
    await db.connect();
    const info=await db.query("SELECT g.name,gs.server_input_type FROM games g LEFT JOIN game_topup_settings gs ON gs.game_id=g.id");
    console.log("Audit games",JSON.stringify(info.rows.map(x=>x.name+(x.server_input_type==="select"?"*":""))));
    const items=[...products.values()];
    console.log("Audit labels",JSON.stringify([...new Set(items.map(i=>i.zone_label))]));
    console.log("Audit titles",JSON.stringify([...new Set(items.filter(i=>/mobile legends|mlbb|pubg|genshin|roblox|free fire|honor of kings|delta force|magic chess/i.test(i.product)).map(i=>i.product+"|"+i.region+"|"+(i.zone_label||"")))]));
    return summarize(products,await mappings(db));
  } catch(e) { const reason=["42P01","42703","42501","28P01","ENOTFOUND","ECONNREFUSED","ERR_INVALID_URL","ETIMEDOUT","ECONNRESET"].includes(e.code)?e.code:"unknown"; return {...summarize(products),state:"mapping_failed",reason,column:["supplier_game_code","supplier_package_code","supplier_catalog_package_id","supplier_catalog_game_id","cost","currency","active","enabled","supplier_game_id"].find(c=>e.message?.includes(c))}; }
  finally { await db.end(); }
}

if(require.main===module){
  // No external request can trigger a run or read supplier data.
  if(process.env.PORT) require("node:http").createServer((req,res)=>{
    res.writeHead(req.url==="/health"?200:404); res.end();
  }).listen(Number(process.env.PORT),"0.0.0.0");
  run(process.env).then(summary=>console.log("MMGS preview",JSON.stringify(summary)))
    .catch(()=>console.log("MMGS preview failed"));
}
module.exports={run,catalog,summarize,mappings};
