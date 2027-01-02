/* Practical internet-email syntax shared by browser and server.
   This checks the address format, not ownership or deliverability. */
(function(root,factory){
  const api=factory();
  if(typeof module==="object"&&module.exports)module.exports=api;
  else root.CustomerEmail=api;
})(typeof globalThis==="object"?globalThis:this,function(){
  "use strict";
  function normalizeEmail(value){
    if(typeof value!=="string")return null;
    const email=value.trim().toLowerCase();
    if(!email||email.length>254)return null;
    const parts=email.split("@");
    if(parts.length!==2)return null;
    const [local,domain]=parts;
    if(!local||local.length>64||local.startsWith(".")||local.endsWith(".")||local.includes("..")||
      !/^[a-z0-9.!#$%&'*+/=?^_{}|~\x60-]+$/.test(local))return null;
    const labels=domain.split(".");
    if(domain.length>253||labels.length<2||
       labels.some(label=>!(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))))return null;
    const tld=labels[labels.length-1];
    if(!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld))return null;
    return email;
  }
  return {normalizeEmail};
});
