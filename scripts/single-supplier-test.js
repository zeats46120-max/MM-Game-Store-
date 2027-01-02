"use strict";
const {createPacketUpClient,normalizeUsdCeiling}=require("../suppliers/packetup-client");
const SKU="mobile-legends-12-diamonds-2";
const CEILING="0.254";
const REFERENCE="mmgs-approved-single-test-20270102-amiga-12";
const APPROVAL="amiga-12-global-once-20270102";
const EXPIRES=Date.parse("2027-01-02T15:45:00Z");
function config(env,now=Date.now()){
 if(env.SUPPLIER_WORKER_MODE!=="single_test"||env.ENABLE_SUPPLIER_WORKER!=="false"||env.RENDER_SERVICE_ID!=="srv-dcsgt8n40ujc73f4dh30"||env.MMGS_TEST_APPROVAL!==APPROVAL||now>EXPIRES)throw Error("single_test_not_authorized");
 if(!/^\d{10}$/.test(env.MMGS_TEST_UID||"")||!/^\d{5}$/.test(env.MMGS_TEST_ZONE||"")||env.MMGS_TEST_EXPECTED_NAME!=="Amiga")throw Error("single_test_target_invalid");
 if(!env.PACKETUP_API_KEY||!env.PACKETUP_API_SECRET)throw Error("single_test_credentials_missing");
 return {uid:env.MMGS_TEST_UID,zone:env.MMGS_TEST_ZONE,expectedName:env.MMGS_TEST_EXPECTED_NAME,apiKey:env.PACKETUP_API_KEY,secret:env.PACKETUP_API_SECRET};
}
function micros(v){const norm=normalizeUsdCeiling(v);const [whole,frac]=norm.split(".");return BigInt(whole)*1000000n+BigInt(frac.padEnd(6,"0"));}
function moneyWithinCap(v){try{return micros(v)<=micros(CEILING)}catch{return false}}
function guardedTransport(cfg,transport=fetch){
 let posted=false;let allowedOrderId=null;
 const fn=async(url,options)=>{
  if(url.origin!=="https://packetuphub.com"||options.redirect!=="error")throw Error("test_network_destination_blocked");
  const path=url.pathname+url.search, method=options.method;
  if(method==="GET"&&path==="/v1/orders?limit=20")return transport(url,options);
  if(method==="GET"&&allowedOrderId&&path==="/v1/orders/"+encodeURIComponent(allowedOrderId))return transport(url,options);
  const body=options.body&&JSON.parse(options.body);
  if(body?.sku!==SKU||body?.uid!==cfg.uid||body?.zone!==cfg.zone)throw Error("test_target_blocked");
  if(method==="POST"&&path==="/v1/players/check"&&Object.keys(body).length===3)return transport(url,options);
  if(method==="POST"&&path==="/v1/orders"&&!posted&&body.quantity===1&&body.max_unit_price===CEILING&&Object.keys(body).length===5&&options.headers["Idempotency-Key"]===REFERENCE){
    posted=true;
    return transport(url,options);
  }
  throw Error("test_network_action_blocked");
 };
 fn.allowOrder=id=>{if(typeof id!=="string"||!/^[0-9a-f-]{36}$/i.test(id))throw Error("test_order_id_invalid");allowedOrderId=id};
 return fn;
}
function validReference(o,cfg){
 return o?.reference===REFERENCE&&o?.sku===SKU&&Number(o?.quantity)===1&&String(o?.uid)===cfg.uid&&(!o.zone||String(o.zone)===cfg.zone)&&moneyWithinCap(o?.unit_price)&&moneyWithinCap(o?.total)&&typeof o.id==="string"&&/^[0-9a-f-]{36}$/i.test(o.id);
}
async function runApprovedTest(env,{transport=fetch,now=()=>Date.now(),sleep=ms=>new Promise(r=>setTimeout(r,ms)),log=console.log}={}){
 const cfg=config(env,now());
 const guarded=guardedTransport(cfg,transport);
 const client=createPacketUpClient({apiKey:cfg.apiKey,secret:cfg.secret,fetchImpl:guarded,timeoutMs:20000,now});
 // This is a strictly isolated test against the supplier, not a real MMGS customer wallet.
 // Inspect only the recent records needed to recognize our permanent idempotency reference.
 const recent=await client.listRecentOrders(20);
 if(!Array.isArray(recent?.items))throw Error("test_recent_orders_invalid");
 const match=recent.items.filter(o=>o.reference===REFERENCE);
 if(match.length>1)throw Error("test_duplicate_reference");
 let order=match[0];
 if(!order){
   const player=await client.checkPlayer({sku:SKU,uid:cfg.uid,zone:cfg.zone});
   if(player?.result!=="found"||player?.nickname?.trim()!==cfg.expectedName||(player.account_region&&player.account_region!=="GLOBAL"))throw Error("test_account_mismatch");
   if(now()>EXPIRES)throw Error("test_approval_expired");
   log("MMGS single approved test: verified player; submitting one fixed-price capped request.");
   order=await client.createOrder({sku:SKU,quantity:1,uid:cfg.uid,zone:cfg.zone,maxUnitPrice:CEILING,idempotencyKey:REFERENCE});
 }else log("MMGS single approved test: existing reference found; no new purchase request.");
 if(!validReference(order,cfg))throw Error("test_order_response_mismatch_manual_review");
 guarded.allowOrder(order.id);
 for(let i=0;i<30;i++){
  const current=await client.getOrder(order.id);
  if(!validReference(current,cfg)||current.id!==order.id)throw Error("test_status_response_mismatch_manual_review");
  if(current.status==="completed"&&Array.isArray(current.items)&&current.items.length===1&&current.items[0].status==="delivered"){
    log("MMGS SINGLE TEST COMPLETED "+JSON.stringify({reference:REFERENCE,orderNumber:current.number,unitPrice:current.unit_price,total:current.total,status:current.status,delivered:true}));
    return {status:"completed",reference:REFERENCE,number:current.number,total:current.total};
  }
  if(current.status==="failed"&&Array.isArray(current.items)&&current.items.length===1&&current.items[0].status==="failed"){
    log("MMGS SINGLE TEST FAILED "+JSON.stringify({reference:REFERENCE,orderNumber:current.number,status:current.status}));
    return {status:"failed",reference:REFERENCE,number:current.number};
  }
  if(current.status!=="processing")throw Error("test_status_requires_manual_review");
  await sleep(10000);
 }
 log("MMGS SINGLE TEST PENDING: no further purchase request; verify original reference.");
 return {status:"processing",reference:REFERENCE};
}
module.exports={runApprovedTest,config,guardedTransport,validReference,REFERENCE,CEILING,SKU};
