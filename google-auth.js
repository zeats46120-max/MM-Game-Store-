"use strict";
const crypto=require("node:crypto");
const bcrypt=require("bcryptjs");
const GOOGLE_AUTH="https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN="https://oauth2.googleapis.com/token";
const GOOGLE_KEYS="https://www.googleapis.com/oauth2/v3/certs";
const TTL=10*60*1000;
function authError(code){return Object.assign(new Error(code),{code});}
function googleConfig(env=process.env){
  if(env.GOOGLE_CUSTOMER_LOGIN_ENABLED!=="true")return null;
  const clientId=String(env.GOOGLE_CLIENT_ID||"").trim();
  const clientSecret=String(env.GOOGLE_CLIENT_SECRET||"").trim();
  let redirect;
  try{redirect=new URL(env.GOOGLE_REDIRECT_URI||"");}catch{return null;}
  if(!/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(clientId)||
     !clientSecret || redirect.protocol!=="https:" || redirect.username || redirect.password ||
     redirect.pathname!=="/api/customer/google/callback" || redirect.search || redirect.hash)return null;
  return {clientId,clientSecret,redirectUri:redirect.href};
}
function random(){return crypto.randomBytes(32).toString("base64url");}
function equal(a,b){
  if(typeof a!=="string"||typeof b!=="string")return false;
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length&&crypto.timingSafeEqual(x,y);
}
function createGoogleAttempt(config,referralCode="",now=Date.now()){
  const state=random(),nonce=random(),verifier=random();
  const challenge=crypto.createHash("sha256").update(verifier).digest("base64url");
  const url=new URL(GOOGLE_AUTH);
  url.search=new URLSearchParams({client_id:config.clientId,redirect_uri:config.redirectUri,
    response_type:"code",scope:"openid email profile",state,nonce,code_challenge:challenge,
    code_challenge_method:"S256",prompt:"select_account"}).toString();
  return {url:url.href,attempt:{state,nonce,verifier,referralCode,expiresAt:now+TTL}};
}
function validGoogleAttempt(attempt,state,now=Date.now()){
  return !!attempt && Number.isFinite(attempt.expiresAt) && attempt.expiresAt>=now &&
    attempt.expiresAt<=now+TTL && equal(attempt.state,state);
}
function parsePart(part){
  if(!/^[A-Za-z0-9_-]+$/.test(part))throw authError("invalid_token");
  try{return JSON.parse(Buffer.from(part,"base64url").toString("utf8"));}catch{throw authError("invalid_token");}
}
async function fetchJson(url,options,fetchImpl=fetch){
  const response=await fetchImpl(url,{...options,redirect:"error",signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw authError("google_request_failed");
  const body=await response.text();
  if(body.length>262144)throw authError("google_response_invalid");
  try{return {data:JSON.parse(body),headers:response.headers};}catch{throw authError("google_response_invalid");}
}
// Only Google's fixed HTTPS JWKS endpoint is trusted. Never follow token-supplied URLs.
function createGoogleTokenVerifier({fetchImpl=fetch,now=()=>Date.now()}={}){
  let keys=[],expires=0,lastFetch=0,pending=null;
  async function getKeys(kid){
    const t=now();
    if(t<expires && (keys.some(k=>k.kid===kid)||t-lastFetch<60000))return keys;
    if(!pending){
      pending=(async()=>{
        const {data,headers}=await fetchJson(GOOGLE_KEYS,{method:"GET"},fetchImpl);
        if(!Array.isArray(data?.keys)||!data.keys.length)throw authError("google_keys_invalid");
        keys=data.keys.filter(k=>k?.kty==="RSA" && typeof k.kid==="string" &&
          (k.alg==null||k.alg==="RS256") && (k.use==null||k.use==="sig"));
        if(!keys.length)throw authError("google_keys_invalid");
        const max=Number(/max-age=(\d+)/i.exec(headers?.get?.("cache-control")||"")?.[1]||300);
        lastFetch=now();expires=lastFetch+Math.max(30,Math.min(3600,max))*1000;
        return keys;
      })().finally(()=>{pending=null;});
    }
    return pending;
  }
  return async function verify(token,config,nonce){
    if(typeof token!=="string"||token.length>20000||!nonce)throw authError("invalid_token");
    const parts=token.split(".");
    if(parts.length!==3||!parts.every(p=>/^[A-Za-z0-9_-]+$/.test(p)))throw authError("invalid_token");
    const header=parsePart(parts[0]);
    if(header?.alg!=="RS256"||typeof header.kid!=="string"||header.kid.length>256)throw authError("invalid_token");
    const jwk=(await getKeys(header.kid)).find(k=>k.kid===header.kid);
    if(!jwk)throw authError("invalid_token");
    let verified=false;
    try{
      verified=crypto.verify("RSA-SHA256",Buffer.from(parts[0]+"."+parts[1]),
        crypto.createPublicKey({key:jwk,format:"jwk"}),Buffer.from(parts[2],"base64url"));
    }catch{}
    if(!verified)throw authError("invalid_token");
    const p=parsePart(parts[1]),seconds=Math.floor(now()/1000);
    if(!p||!["accounts.google.com","https://accounts.google.com"].includes(p.iss)||
       p.aud!==config.clientId||(p.azp!=null&&p.azp!==config.clientId)||
       !Number.isInteger(p.exp)||p.exp<=seconds||!Number.isInteger(p.iat)||p.iat>seconds+60||
       !equal(p.nonce,nonce)||typeof p.sub!=="string"||!/^[-_A-Za-z0-9]{1,255}$/.test(p.sub)||
       ![true,"true"].includes(p.email_verified)||typeof p.email!=="string"||
       p.email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email))throw authError("invalid_token");
    return {sub:p.sub,email:p.email.trim().toLowerCase(),name:typeof p.name==="string"?p.name.slice(0,100):""};
  };
}
const verifyGoogleToken=createGoogleTokenVerifier();
async function exchangeGoogleCode(config,attempt,code,{fetchImpl=fetch,verify=verifyGoogleToken}={}){
  if(typeof code!=="string"||!code||code.length>4096)throw authError("invalid_code");
  const body=new URLSearchParams({code,client_id:config.clientId,client_secret:config.clientSecret,
    redirect_uri:config.redirectUri,grant_type:"authorization_code",code_verifier:attempt.verifier});
  const {data}=await fetchJson(GOOGLE_TOKEN,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body},fetchImpl);
  return verify(data?.id_token,config,attempt.nonce);
}
async function ensureGoogleCustomerSchema(pool){
  await pool.query("ALTER TABLE customers ADD COLUMN IF NOT EXISTS google_sub TEXT");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS customers_google_sub_unique_idx ON customers(google_sub) WHERE google_sub IS NOT NULL");
}
async function googleCustomer(pool,profile,referralCode="",linkId=null){
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    // Serialize registration across instances; never merge a wallet based only on email.
    for(const k of ["google-sub:"+profile.sub,"customer-email:"+profile.email].sort())
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[k]);
    const existing=await c.query("SELECT id FROM customers WHERE google_sub=$1",[profile.sub]);
    if(linkId!==null){
      if(!Number.isSafeInteger(linkId)||linkId<1)throw authError("link_conflict");
      const local=await c.query("SELECT id,email,google_sub FROM customers WHERE id=$1 FOR UPDATE",[linkId]);
      const row=local.rows[0];
      if(!row||String(row.email).toLowerCase()!==profile.email||
        (row.google_sub!=null&&row.google_sub!==profile.sub)||
        (existing.rowCount&&Number(existing.rows[0].id)!==linkId))throw authError("link_conflict");
      if(row.google_sub==null)await c.query("UPDATE customers SET google_sub=$1 WHERE id=$2",[profile.sub,linkId]);
      await c.query("COMMIT");return row.id;
    }
    if(existing.rowCount){
      await c.query("COMMIT");return existing.rows[0].id;
    }
    const collision=await c.query("SELECT id FROM customers WHERE LOWER(email)=LOWER($1)",[profile.email]);
    if(collision.rowCount)throw authError("existing_email");
    let ref=null;
    if(referralCode){
      const result=await c.query("SELECT id FROM customers WHERE UPPER(referral_code)=UPPER($1)",[referralCode]);
      if(!result.rowCount)throw authError("invalid_referral");
      ref=result.rows[0].id;
    }
    const stem=(profile.name||profile.email.split("@")[0]).replace(/[^A-Za-z0-9_]/g,"").slice(0,18)||"Player";
    const username=stem+"_"+crypto.randomBytes(5).toString("hex");
    const hash=await bcrypt.hash(crypto.randomBytes(32).toString("hex"),12);
    const ownRef="MMGS"+crypto.randomBytes(5).toString("hex").toUpperCase();
    const created=await c.query(
      "INSERT INTO customers(username,email,password_hash,created_at,referral_code,referred_by_customer_id,google_sub) VALUES($1,$2,$3,NOW(),$4,$5,$6) RETURNING id",
      [username,profile.email,hash,ownRef,ref,profile.sub]);
    await c.query("COMMIT");return created.rows[0].id;
  }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
}
module.exports={googleConfig,createGoogleAttempt,validGoogleAttempt,createGoogleTokenVerifier,exchangeGoogleCode,ensureGoogleCustomerSchema,googleCustomer};
