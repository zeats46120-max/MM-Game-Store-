"use strict";
const express=require("express");
const path=require("node:path");
const {targetSupplierUsd}=require("../suppliers/price-target");
const Rules=require("../public/js/topup-rules");

function describe(sku,item,link){
  const {product:game,denomination:title,region,zone_label:zone="",price}=item;
  const username=/\busername\b/i.test(game);
  const numeric=["Mobile Legends","Genshin Impact","PUBG Mobile"].includes(game);
  const usd=link?.price_source==="manual_admin" ?
    targetSupplierUsd(link,link.previous,price):targetSupplierUsd({price_source:"supplier_auto"},null,price);
  return {sku,game,title,region,zone,uid:username?"Username":game==="Mobile Legends"?"User ID":"Player ID / UID",
    numeric,zoneNumeric:zone==="Zone ID" && game==="Mobile Legends",options:[],usd};
}

async function snapshot(db,products,links){
  const mapped=new Map(links.filter(x=>x.eligible).map(x=>[x.sku,x]));
  const rows=[];
  for(const [sku,item] of products){
    if(!item.available || !(+item.price>0 && +item.price<=1e8) || /steam.*login/i.test(item.product))continue;
    const row=describe(sku,item,mapped.get(sku));
    if(row.usd) rows.push(row);
  }
  const prices=await db.query(`WITH settings AS (
    SELECT COALESCE((SELECT value::numeric FROM store_settings WHERE key='usd_mmk_rate'),6000) rate,
    COALESCE((SELECT value::numeric FROM store_settings WHERE key='profit_margin_percent'),3.5) margin
  ) SELECT ROUND(u*rate*(1+margin/100)/10)*10 AS mmk, n
    FROM unnest($1::numeric[]) WITH ORDINALITY AS prices(u,n), settings ORDER BY n`,[rows.map(x=>x.usd)]);
  const items=require("./selection").pick(rows.map(({usd,...item},i)=>({...item,mmk:Number(prices.rows[i].mmk)}))
    .filter(x=>Number.isSafeInteger(x.mmk)&&x.mmk>0));
  if(!items.length || items.some(x=>!products.get(x.sku)?.available || products.get(x.sku).region!==x.region))
    throw Error("invalid snapshot");
  const games=new Set(items.map(x=>x.game));
  const store=await db.query("SELECT g.name,s.server_options FROM games g LEFT JOIN game_topup_settings s ON g.id=s.game_id AND s.server_input_type='select'");
  const aliases={"Mobile Legends: Bang Bang":"Mobile Legends","Roblox (Robux)":"Roblox Robux (Username)","Honkai Star Rail":"Honkai: Star Rail"};
  aliases["GOV: Nikke"]="Goddess of Victory: Nikke";
  for(const row of store.rows){
    if(!Array.isArray(row.server_options))continue;
    const opts=row.server_options.filter(o=>typeof o==="string" && Rules.valid(o));
    for(const item of items)if(item.game===(aliases[row.name]||row.name) && item.zone==="Server" && item.region==="GLOBAL")item.options=opts;
  }
  // UI examples for staging only. No supplier order values are inferred.
  if(process.env.MMGS_PREVIEW==="staging"){
    const menus=new Map([
      ["Identity V",["Asia","NA and EU"]],
      ["Heartopia",["Global","SEA","America","Asia","TW,HK,MO"]],
      ["LifeAfter","ArkCity AsiaSurvival ChaosCity ChaosOutpost CharlesTown CrystalthornSea EasySurvival FallForest HopeValley HopeWall IronStride LabyrinthSea LevinCity MileStone MiskaTown MountSnow MouthSwamp NancyCity NewLand Oasis Obelisk RedwoodTown SandCastle Santopany SilentIsland SimpleSurvival SnowHighlands St.Rona TwinIslands まったり村 イージーサバイバル ドベ雪山 ラッキーサバイバル リバースデー レイヴン市 地下城 墜星海畔 多貝雪山 希望の壁 希望之牆 平樂古城 新生の地 方舟基地 梅爾醫院 棘の海域 深海秘境 混沌の城 砂石の城 秋の森林 簡單生存服 聖托帕尼 萊文市 觸星山脈 諾倫半島 貝侖草原 赤杉町 重啟之地 長嶺舊港 鷺水度假村".split(" ")]
    ]);
    for(const item of items)if(item.zone==="Server" && !item.options.length && menus.has(item.game)){
      item.options=menus.get(item.game);
      item.previewOnly=true;
    }
  }
  console.log("MMGS selection",JSON.stringify([...games].map(g=>{
    const list=items.filter(x=>x.game===g);
    return [g,list.length,list[0].zone,list[0].options.length];
  })));
  const matched=store.rows.filter(x=>games.has(aliases[x.name]||x.name)).length;
  const regions=new Set(items.map(x=>x.region));
  const ml=items.filter(x=>x.game==="Mobile Legends");
  const isolated=[...new Set(ml.map(x=>x.region))].every(r=>Rules.filter(items,"Mobile Legends",r).every(x=>products.get(x.sku).region===r));
  console.log("MMGS store",JSON.stringify({games:games.size,regions:regions.size,items:items.length,
    matched,storeGames:store.rows.length,mlRegions:[...new Set(ml.map(x=>x.region))],isolated,
    zones:items.filter(i=>i.zone).length,usernames:items.filter(i=>i.uid==="Username").length,
    mapped:links.length,excluded:products.size-items.length}));
  return items;
}

function appFor(getSnapshot,verify=null){
  const app=express();
  app.set("trust proxy",1);
  app.disable("x-powered-by");
  app.use(require("helmet")({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'"],frameAncestors:["'self'"]}}}));
  app.use((req,res,next)=>{res.set("X-Robots-Tag","noindex, nofollow");next();});
  app.get("/health",(_,res)=>res.sendStatus(200));
  const root=path.resolve(__dirname,"../public");
  app.get("/mobile",(_,res)=>res.send('<!doctype html><title>Mobile view</title><iframe title="Mobile view" width="360" height="790" src="/"></iframe>'));
  app.get("/game",(_,res)=>res.sendFile(path.join(root,"topup.html")));
  const fs=require("node:fs");
  const detail=fs.readFileSync(path.join(root,"topup.html"),"utf8").split('<div id="detail">')[1].split("</section>")[0];
  const home=fs.readFileSync(path.join(root,"index.html"),"utf8")
    .replace("<body>",'<body data-supplier-stage="true">')
    .replace('id="gameDetailTitle"', 'hidden id="gameDetailTitle"')
    .replace('<form id="orderForm">','<div id="supplierDetailHost"></div><template id="supplierTemplate"><link rel="stylesheet" href="/css/topup.css"><div class="embedded"><div id="detail">'+detail+'<p id="total"></p></div></template><form hidden id="orderForm">')
    .replace('<script src="/js/customer-page.js"', '<script src="/js/topup-rules.js" defer></script><script src="/js/topup.js" defer></script><script src="/js/customer-page.js"');
  app.get(["/","/index.html"],(_,res)=>res.type("html").send(home));
  for(const f of ["js/customer-page.js","css/customer-page.css","css/myanmar.css"]){
    app.get("/"+f,(_,res)=>res.sendFile(path.join(root,f)));
  }
  for(const file of ["js/topup-rules.js","js/topup.js","css/topup.css","fonts/mmgs-myanmar.woff"]){
    app.get("/"+file,(_,res)=>res.sendFile(path.join(root,file)));
  }
  require("./store-icons")(app);
  app.use("/images",express.static(path.join(root,"images"),{index:false}));
  app.get("/api/topups",(_,res)=>{
    const items=getSnapshot();
    res.set("Cache-Control","no-store");
    if(!items)return res.sendStatus(503);
    res.json({items,verification:verify ? items.filter(x=>verify.supports(x.sku)).map(x=>x.sku):[]});
  });
  app.post("/api/check-account",require("express-rate-limit").rateLimit({limit:10,windowMs:60000}),
    express.json({limit:"2kb"}),async(req,res)=>{
      res.set("Cache-Control","no-store");
      const {sku,uid,zone="",region}=req.body||{};
      const item=getSnapshot()?.find(x=>x.sku===sku && x.region===region);
      if(!Rules.check(item,uid,zone))return res.sendStatus(400);
      if(item.game==="Mobile Legends" && (!/^[0-9]{4,20}$/.test(uid)||!/^[0-9]{1,10}$/.test(zone)))return res.sendStatus(400);
      if(!verify?.supports(item.sku))return res.sendStatus(403);
      try{
        const data=await verify({sku,uid,...(zone?{zone}:{})});
        if(data.result==="wrong_region" || (data.account_region && data.account_region!==region))return res.sendStatus(409);
        if(data.result==="found" && typeof data.nickname==="string" && data.nickname.trim())
          return res.json({nickname:data.nickname});
        return res.sendStatus(data.result==="not_found"?404:422);
      }catch{res.sendStatus(503);}
    });
  app.use((err,req,res,next)=>res.sendStatus(400));
  return app;
}
module.exports={appFor,snapshot,describe};

// Requires separate approval and credentials. Never enabled for read-only preview.
module.exports.playerLookup=function(apiKey,secret,approved,transport=fetch){
  const allowed=new Set(approved);
  const {createPacketUpClient}=require("../suppliers/packetup-client");
  const client=createPacketUpClient({apiKey,secret,fetchImpl(url,opts){
    if(url.href!=="https://packetuphub.com/v1/players/check" || opts.method!=="POST" || opts.redirect!=="error")
      throw Error("player check only");
    return transport(url,opts);
  }});
  const verify=async payload=>{
    if(!allowed.has(payload.sku))throw Error("unsupported");
    return client.checkPlayer(payload);
  };
  verify.supports=sku=>allowed.has(sku);
  return verify;
};

