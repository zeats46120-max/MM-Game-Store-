"use strict";
const Rules={
  valid(value,numeric=false){
    return typeof value==="string" && value.length>0 && value.length<=128 && value===value.trim() &&
      !/[\x00-\x1f\x7f]/.test(value) && (!numeric || /^\d+$/.test(value));
  },
  filter(items,game,region){
    return items.filter(i=>i.game===game && i.region===region);
  },
  check(item,uid,zone){
    if(item?.game==="Mobile Legends" && (!/^[0-9]{4,20}$/.test(uid)||!/^[0-9]{1,10}$/.test(zone)))return false;
    return !!item && Rules.valid(uid,item.numeric) && (item.zone ?
      Rules.valid(zone,item.zoneNumeric) && (!item.options?.length || item.options.includes(zone)) : !zone);
  }
};
if(typeof module!=="undefined")module.exports=Rules;

