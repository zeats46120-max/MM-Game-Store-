"use strict";
// Standby is deliberately inert. Only explicit activation with matching Render service ID permits the real worker.
function selectMode(env){
 const mode=env.SUPPLIER_WORKER_MODE||"standby";
 if(mode==="single_test"){require("./single-supplier-test").config(env);return mode;}
 if(mode==="standby"){
  if(env.ENABLE_SUPPLIER_WORKER==="true")throw new Error("Standby cannot enable supplier purchasing.");
  return mode;
 }
 if(mode!=="live")throw new Error("Unrecognized supplier worker mode.");
 if(env.ENABLE_SUPPLIER_WORKER!=="true"||!env.RENDER_SERVICE_ID||env.RENDER_SERVICE_ID!==env.MMGS_APPROVED_WORKER_ID)throw new Error("Supplier live mode needs explicit enablement on the approved Render worker.");
 if(!env.DATABASE_URL||!env.PACKETUP_API_KEY||!env.PACKETUP_API_SECRET)throw new Error("Live worker requires database and supplier credentials.");
 return mode;
}
if(require.main===module){
 const mode=selectMode(process.env);
 if(mode==="live")require("../supplier-worker.pg");
 else if(mode==="single_test"){
  const timer=setInterval(()=>{},60000);
  const stop=()=>clearInterval(timer);process.once("SIGTERM",stop);process.once("SIGINT",stop);
  require("./single-supplier-test").runApprovedTest(process.env).then(r=>console.log("MMGS single test ended: "+r.status)).catch(e=>console.error("MMGS SINGLE TEST BLOCKED OR UNCERTAIN: "+String(e.code||e.message).replace(/[^a-zA-Z0-9_-]/g,"").slice(0,100)+". No new reference will be used."));
 }
 else{
  console.log("MMGS supplier worker ready: STANDBY; no database writes, no supplier requests, no purchases.");
  const timer=setInterval(()=>console.log("MMGS supplier worker heartbeat: STANDBY"),300000);
  function stop(){clearInterval(timer);console.log("MMGS supplier worker stopped safely.");}
  process.once("SIGTERM",stop);
  process.once("SIGINT",stop);
 }
}
module.exports={selectMode};
