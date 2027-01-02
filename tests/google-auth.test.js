"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const {googleConfig,createGoogleAttempt,validGoogleAttempt,createGoogleTokenVerifier,exchangeGoogleCode}=require("../google-auth");
const env={GOOGLE_CUSTOMER_LOGIN_ENABLED:"true",GOOGLE_CLIENT_ID:"test.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET:"not-real",GOOGLE_REDIRECT_URI:"https://example.test/api/customer/google/callback"};
const config=googleConfig(env);
test("Google auth is opt-in and redirect is constrained",()=>{
  assert.equal(googleConfig({}),null);
  assert.equal(googleConfig({...env,GOOGLE_REDIRECT_URI:"http://example.test/api/customer/google/callback"}),null);
  assert.equal(googleConfig({...env,GOOGLE_REDIRECT_URI:"https://example.test/other"}),null);
  assert.ok(config);
  const {url,attempt}=createGoogleAttempt(config,"REF",1000);
  const u=new URL(url);
  assert.equal(u.origin,"https://accounts.google.com");
  assert.equal(u.searchParams.get("scope"),"openid email profile");
  assert.equal(u.searchParams.get("redirect_uri"),config.redirectUri);
  assert.equal(u.searchParams.get("state"),attempt.state);
  assert.equal(u.searchParams.get("nonce"),attempt.nonce);
  assert.equal(u.searchParams.get("code_challenge_method"),"S256");
  assert.equal(u.searchParams.get("code_challenge"),crypto.createHash("sha256").update(attempt.verifier).digest("base64url"));
  assert.equal(validGoogleAttempt(attempt,attempt.state,1001),true);
  assert.equal(validGoogleAttempt(attempt,"incorrect",1001),false);
  assert.equal(validGoogleAttempt(attempt,attempt.state,999999),false);
});
test("Google ID token requires Google's signature and correct session claims",async()=>{
  const {publicKey,privateKey}=crypto.generateKeyPairSync("rsa",{modulusLength:2048});
  const jwk={...publicKey.export({format:"jwk"}),kid:"test-key",alg:"RS256",use:"sig"};
  const now=1700000000000,sec=now/1000;
  let fetchCount=0;
  const verify=createGoogleTokenVerifier({now:()=>now,fetchImpl:async(url,opts)=>{
    fetchCount++;assert.equal(url,"https://www.googleapis.com/oauth2/v3/certs");
    assert.equal(opts.redirect,"error");return new Response(JSON.stringify({keys:[jwk]}),{headers:{"cache-control":"max-age=600"}});
  }});
  const payload={iss:"https://accounts.google.com",aud:config.clientId,sub:"1234567",email:"Test@example.com",email_verified:true,exp:sec+600,iat:sec,nonce:"one-time",name:"Test User"};
  function sign(p,header={alg:"RS256",kid:"test-key"}){
    const enc=v=>Buffer.from(JSON.stringify(v)).toString("base64url");
    const body=enc(header)+"."+enc(p);
    return body+"."+crypto.sign("RSA-SHA256",Buffer.from(body),privateKey).toString("base64url");
  }
  const token=sign(payload);
  assert.deepEqual(await verify(token,config,"one-time"),{sub:"1234567",email:"test@example.com",name:"Test User"});
  for(const patch of [{aud:"wrong"},{nonce:"wrong"},{iss:"https://bad.test"},{exp:sec-1},{iat:sec+1000},{email_verified:false},{sub:""}])
    await assert.rejects(verify(sign({...payload,...patch}),config,"one-time"),e=>e.code==="invalid_token");
  await assert.rejects(verify(sign(payload,{alg:"none",kid:"test-key"}),config,"one-time"),e=>e.code==="invalid_token");
  const [h,p,s]=token.split(".");
  await assert.rejects(verify(h+"."+p+"."+Buffer.alloc(256).toString("base64url"),config,"one-time"),e=>e.code==="invalid_token");
  assert.equal(fetchCount,1);
});
test("OAuth code exchange only uses trusted HTTPS token endpoint, PKCE and verified token",async()=>{
  const {attempt}=createGoogleAttempt(config);
  const profile=await exchangeGoogleCode(config,attempt,"one-use-code",{
    fetchImpl:async(url,opts)=>{
      assert.equal(url,"https://oauth2.googleapis.com/token");
      assert.equal(opts.redirect,"error");
      assert.equal(opts.body.get("code_verifier"),attempt.verifier);
      assert.equal(opts.body.get("code"),"one-use-code");
      assert.equal(opts.body.get("client_secret"),config.clientSecret);
      return new Response(JSON.stringify({id_token:"test-id-token"}));
    },
    verify:async(token,passedConfig,nonce)=>{
      assert.equal(token,"test-id-token");assert.equal(passedConfig,config);assert.equal(nonce,attempt.nonce);
      return {sub:"test"};
    }
  });
  assert.deepEqual(profile,{sub:"test"});
});
