"use strict";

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

function targetSupplierUsd(row, oldCost, roundedUsd) {
  return row.price_source==="supplier_auto" ? roundedUsd
    : row.price_source==="manual_admin" ? nextManualSupplierPrice(row.price_usd,oldCost,roundedUsd)
    : null;
}
module.exports = {targetSupplierUsd};

