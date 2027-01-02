"use strict";

const {records}=require("./catalog-preview-prices.json");
const key=(game,title)=>JSON.stringify([game,title]);
const prices=new Map(records.map(r=>[key(r.game,r.package),r.preview_mmk]));

// Estimates are deliberately separate from the actual purchase price and base USD.
// Only explicitly unpriced inactive drafts are eligible.
function getDraftPreviewPrice(row,gameName){
  if(!row || Number(row.active)!==0 || Number(row.price)!==0 || row.price_usd!==null)return null;
  const value=prices.get(key(gameName,row.title));
  return Number.isSafeInteger(value)&&value>0?value:null;
}

function buildPreviewPackages(rows){
  return rows.flatMap(row=>{
    const preview_price_mmk=getDraftPreviewPrice(row,row.game_name);
    // No actual orderable package ID, sale price, or active flag is returned.
    return preview_price_mmk===null?[]:[{game_id:row.game_id,title:row.title,preview_price_mmk}];
  });
}
module.exports={getDraftPreviewPrice,buildPreviewPackages};
