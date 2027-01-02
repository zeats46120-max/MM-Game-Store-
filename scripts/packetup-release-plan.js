"use strict";
// Read-only release plan. No provider purchase, wallet debit, SQL write or deployment.
const manifest=require("./packetup-curated-release.json");
function buildPlan(items,existingGames,selection=manifest){
 if(!Array.isArray(items)||!Array.isArray(existingGames))throw new TypeError("catalog and game list required");
 const sku=new Map();
 for(const item of items){if(typeof item?.sku!=="string"||sku.has(item.sku))throw new Error("invalid or duplicate supplier SKU");sku.set(item.sku,item)}
 const outcomes=[];
 for(const p of selection.packages){
  const g=selection.games[p.game],x=sku.get(p.sku);
  if(!g||!x||x.kind!=="topup"||x.product!==p.game||x.region!==p.region||x.denomination!==p.denomination||Boolean(x.zone_label)!==g.serverRequired){outcomes.push({sku:p.sku,status:"mapping_mismatch"});continue}
  if(!x.available){outcomes.push({sku:p.sku,status:"unavailable"});continue}
  if(typeof x.price!=="string"||!/^\d{1,12}\.\d{2,6}$/.test(x.price)||!/[1-9]/.test(x.price)){outcomes.push({sku:p.sku,status:"invalid_price"});continue}
  outcomes.push({sku:p.sku,status:"valid",game:g.storeGame,region:p.region,title:p.denomination+" — "+p.region,supplierUsd:x.price});
 }
 const names=Object.values(selection.games).map(g=>g.storeGame),existing=new Set(existingGames.map(g=>typeof g==="string"?g:g.name));
 return {games:names.length,selectedPackages:selection.packages.length,existingGames:names.filter(n=>existing.has(n)),newGames:names.filter(n=>!existing.has(n)),validPackages:outcomes.filter(x=>x.status==="valid").length,blockedPackages:outcomes.filter(x=>x.status!=="valid"),packageRows:outcomes.filter(x=>x.status==="valid"),apply:false};
}
module.exports={buildPlan};
