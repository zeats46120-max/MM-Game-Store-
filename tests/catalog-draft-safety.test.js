const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const read=p=>fs.readFileSync(path.join(__dirname,"..",p),"utf8");

test("catalog drafts cannot be activated before a positive base and sale price",async()=>{
 const source=read("server.pg.js");
 const route=source.slice(source.indexOf('app.patch("/api/admin/packages/:id",'),source.indexOf("// Admin: save or update supplier game mapping"));
 for(const [price,price_usd,active,status,writes] of [[0,null,1,409,0],[500,0,1,409,0],[500,"0.10",1,200,1],[0,null,0,200,1]]){
  let handler, updated=0, result=200;
  const client={async query(sql){
   if(sql.includes("SELECT price,price_usd"))return {rowCount:1,rows:[{price,price_usd}]};
   if(sql.includes("UPDATE packages SET active"))updated++;
   return {rowCount:1,rows:[{id:1}]};
  },release(){}};
  vm.runInNewContext(route,{app:{patch(_p,_a,h){handler=h}},admin(){},pool:{async connect(){return client}},activeValue:x=>x,lockSupplierPricePackages:async()=>{},console});
  const res={status(s){result=s;return this},json(){return this}};
  await handler({params:{id:"1"},body:{active}},res);
  assert.equal(result,status);assert.equal(updated,writes);
 }
});
test("public buyable catalog cannot include zero-price or inactive-game packages",()=>{
 const s=read("server.pg.js");const route=s.slice(s.indexOf('app.get("/api/catalog"'),s.indexOf('app.get("/api/catalog"')+2200);
 assert.match(route,/JOIN games g ON g\.id=p\.game_id WHERE p\.active=1 AND p\.price>0 AND g\.active=1/);
});
test("customer forms sort by amount, group region packages and label Roblox username",()=>{
 const s=read("public/js/customer-page.js");
 const nodes=new Map();const doc={getElementById(id){if(!nodes.has(id))nodes.set(id,{querySelectorAll:()=>[],addEventListener(){}});return nodes.get(id)}};
 const games=[{id:1,name:"Roblox (Robux)",player_id_required:true,server_id_required:false},{id:2,name:"Valorant",player_id_required:true,server_id_required:false}];
 const packages=[{id:1,game_id:1,title:"1000 Robux",price:30},{id:2,game_id:1,title:"50 Robux",price:10},{id:3,game_id:2,title:"1000 VP — TH",price:20},{id:4,game_id:2,title:"475 VP — SG",price:20},{id:5,game_id:2,title:"475 VP — TH",price:20}];
 const context=vm.createContext({document:doc,games,packages,previewPackages:[]});
 const code=s.slice(s.indexOf("const $=id=>"),s.indexOf("function showCatalogMessage"))+"\nlet selectedGame='',curatedStage=false,stageRegion='',stagePackage=null,stageQuoteSequence=0;function clearStageQuote(){stageQuoteSequence++;$('stageQuoteMessage').textContent='';$('stageQuote').disabled=!stagePackage||stagePackage.preview_only===true;}\nfunction updateStageQuote(){clearStageQuote();$('stageQuote').disabled=!stagePackage||stagePackage.preview_only===true;}\n\n\n"+s.slice(s.indexOf("function compareCatalogPackages"),s.indexOf("function openGameDetail"))+"\nthis.chooseGame=chooseGame;";
 vm.runInContext(code,context);context.chooseGame(1);
 assert.match(nodes.get("playerIdLabel").textContent,/Roblox Username/);
 let html=nodes.get("packageSelect").innerHTML;assert.ok(html.indexOf("50 Robux")<html.indexOf("1000 Robux"));
 context.chooseGame(2);assert.match(nodes.get("playerIdLabel").textContent,/Player ID/);
 assert.equal(nodes.get("serverIdField").hidden,true);html=nodes.get("packageSelect").innerHTML;
 assert.ok(html.indexOf("475 VP — SG")<html.indexOf("475 VP — TH")&&html.indexOf("475 VP — TH")<html.indexOf("1000 VP — TH"));
});
test("admin draft renders price pending and disables activation until priced",()=>{
 const s=read("public/js/admin-page.js");const elem={innerHTML:""};
 const data=[{id:2,game_id:1,title:"100 Diamonds",price:5500,price_usd:"1",active:0},{id:1,game_id:1,title:"25 Diamonds",price:0,price_usd:null,active:0,preview_price_mmk:1200}];
 const code=s.slice(s.indexOf("function compareCatalogPackages"),s.indexOf("function renderAdminGames"))+"\nrenderAdminPackages()";
 vm.runInNewContext(code,{$:()=>elem,esc:String,adminPackages:data,selectedAdminGameId:1});
 assert.match(elem.innerHTML,/Price pending/);assert.match(elem.innerHTML,/Estimate: ≈ 1,200 MMK/);assert.match(elem.innerHTML,/disabled title=/);
 assert.ok(elem.innerHTML.indexOf("25 Diamonds")<elem.innerHTML.indexOf("100 Diamonds"));
 assert.doesNotMatch(elem.innerHTML,/0\.000000 USD/);
});
