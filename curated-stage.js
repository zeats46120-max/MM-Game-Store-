"use strict";
// Isolated integration preview; production cannot use the staging supplier mappings.
const STAGING_SERVICE="srv-dcd3cg7b9u1s738dj1bg";
function enabled(env=process.env){
 const requested=env.MMGS_CURATED_STAGE==="true";
 if(requested&&env.RENDER_SERVICE_ID!==STAGING_SERVICE)throw Error("Curated preview must use the designated staging service");
 return requested;
}
const CATALOG_SQL=`
SELECT s.package_id AS id,p.game_id,p.title,s.region,s.game AS supplier_game_name,
       p.price AS preview_price_mmk,
       (s.game IN ('LifeAfter','Identity V','Heartopia')) AS preview_only
FROM mmgs_packetup_staging_20270102 s
JOIN packages p ON p.id=s.package_id AND p.active=0 AND p.price>0
JOIN games g ON g.id=p.game_id
JOIN supplier_package_mappings m ON m.package_id=p.id AND m.supplier_package_code=s.sku AND NOT m.active
JOIN supplier_providers sp ON sp.id=m.provider_id AND sp.code='PACKETUP' AND NOT sp.enabled
JOIN supplier_catalog_packages c ON c.id=m.supplier_catalog_package_id AND c.provider_id=sp.id AND c.supplier_package_code=s.sku AND NOT c.active AND c.currency='USD' AND c.cost>0
JOIN supplier_catalog_games cg ON cg.id=c.supplier_game_id AND cg.provider_id=sp.id AND cg.supplier_game_code=s.game AND NOT cg.active
JOIN supplier_game_mappings gm ON gm.provider_id=sp.id AND gm.game_id=p.game_id AND gm.supplier_catalog_game_id=cg.id AND NOT gm.active
WHERE p.price_usd>0 AND s.region<>''`;
async function readCatalog(pool,games){
 const r=await pool.query(CATALOG_SQL+" ORDER BY s.game,s.region,p.id");
 const ids=new Map();
 const priority=["Mobile Legends","PUBG Mobile","Magic Chess: Go Go","Honor of Kings","Delta Force","Genshin Impact","Where Winds Meet","Blood Strike","Zenless Zone Zero","Kingshot","Wuthering Waves","Goddess of Victory: Nikke","LifeAfter","Identity V","Whiteout Survival","Love and Deepspace","Sausage Man","Heartopia","Honkai: Star Rail","Arena Breakout"];
 const unique=new Set();
 for(const p of r.rows){
  if(unique.has(p.id))throw Error("Duplicate curated package");
  unique.add(p.id);ids.set(p.game_id,p.supplier_game_name);
 }
 return {curatedStage:true,games:games.filter(g=>ids.has(g.id)).map(g=>({...g,supplier_game_name:ids.get(g.id)})).sort((a,b)=>priority.indexOf(a.supplier_game_name)-priority.indexOf(b.supplier_game_name)),packages:[],previewPackages:r.rows};
}
async function quote(pool,packageId,region,customerId){
 if(!Number.isSafeInteger(packageId)||packageId<1||typeof region!=="string"||!region||region.length>20||!Number.isSafeInteger(Number(customerId))||Number(customerId)<1)return null;
 const r=await pool.query("SELECT p.id,p.region,p.preview_price_mmk,p.preview_only,COALESCE(w.balance,0) AS balance FROM ("+CATALOG_SQL+") p LEFT JOIN wallets w ON w.customer_id=$3 WHERE p.id=$1 AND p.region=$2",[packageId,region,customerId]);
 if(r.rowCount!==1||r.rows[0].preview_only)return null;
 const price=Number(r.rows[0].preview_price_mmk),balance=Number(r.rows[0].balance);
 if(!Number.isSafeInteger(price)||price<=0||!Number.isSafeInteger(balance)||balance<0)return null;
 return {price,balance,enough:balance>=price,remaining:balance-price,preview:true,accountVerified:false};
}
module.exports={enabled,readCatalog,quote};
