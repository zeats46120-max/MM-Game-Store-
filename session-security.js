"use strict";

const session=require("express-session");
const PgSession=require("connect-pg-simple")(session);
const crypto=require("crypto");

function createSessionMiddleware({pool,secret,isProduction=false}){
  if(!pool||typeof secret!=="string"||!secret){
    throw new Error("PostgreSQL pool and session secret are required");
  }
  return session({
    store:new PgSession({pool,createTableIfMissing:true}),
    secret,
    resave:false,
    saveUninitialized:false,
    cookie:{
      httpOnly:true,
      sameSite:"lax",
      secure:Boolean(isProduction),
      path:"/",
      maxAge:28800000
    }
  });
}

function csrfTokenHandler(q,s){
  if(!q.session.csrfToken){
    q.session.csrfToken=crypto.randomBytes(32).toString("hex");
  }
  q.session.save(err=>{
    if(err)return s.status(500).json({error:"Security token သိမ်းမရပါ။"});
    s.set("Cache-Control","no-store");
    s.json({csrfToken:q.session.csrfToken});
  });
}

function csrfProtection(q,s,n){
  if(["GET","HEAD","OPTIONS"].includes(q.method))return n();
  const expected=String(q.session?.csrfToken||"");
  const supplied=String(q.get("x-csrf-token")||"");
  if(!expected||!supplied||
     expected.length!==supplied.length||
     !crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(supplied))){
    return s.status(403).json({error:"Security token မမှန်ပါ။ Page ကို Refresh လုပ်ပြီး ပြန်ကြိုးစားပါ။"});
  }
  n();
}

function admin(q,s,n){
  if(q.session.admin)return n();
  s.status(401).json({error:"Admin login required"});
}

function customer(q,s,n){
  if(q.session.customerId)return n();
  s.status(401).json({error:"Customer login လုပ်ပါ။"});
}

function startCustomerSession(q,s,id,{provider,redirectTo}={}){
  q.session.regenerate(err=>{
    if(err)return s.status(500).json({error:"Session error"});
    q.session.customerId=id;
    if(provider)q.session.customerProvider=provider;
    q.session.csrfToken=crypto.randomBytes(32).toString("hex");
    q.session.save(e=>{
      if(e)return s.status(500).json({error:"Session save error"});
      if(redirectTo)return s.redirect(303,redirectTo);
      s.json({ok:true,csrfToken:q.session.csrfToken});
    });
  });
}

module.exports={
  createSessionMiddleware,
  csrfTokenHandler,
  csrfProtection,
  admin,
  customer,
  startCustomerSession
};
