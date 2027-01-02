"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {catalog,run,mappings,summarize}=require("../scripts/packetup-preview");
const env={PACKETUP_READ_API_KEY:randomUUID(),PACKETUP_READ_API_SECRET:randomUUID()};
const product={product:"Game",denomination:"Pack",region:"GLOBAL",sku:"a",kind:"topup",price:"0.90",available:true,zone_label:"Server"};
const row={sku:"a",eligible:true,previous:"0.90",price_usd:"0.88",price_source:"manual_admin",player_id_required:true,server_id_required:true,server_input_type:"select",server_options:[]};
const read=items=>catalog(env,async(url,opts)=>{
  assert.equal(url.href,"https://packetuphub.com/v1/products");
  assert.equal(opts.method,"GET");
  assert.equal(opts.redirect,"error");
  assert.equal(opts.headers["X-Api-Key"],env.PACKETUP_READ_API_KEY);
  assert.ok(opts.headers["X-Signature"]);
  return Response.json({items});
});
test("staging guard and missing secrets",async()=>{
  assert.equal((await run(env)).state,"blocked");
  assert.equal((await run({MMGS_PREVIEW:"staging"})).state,"credentials_missing");
});
test("reject inconsistent catalog",async()=>{
  for(const items of [[],[product,product],[{...product,price:"oops"}],[{...product,currency:"EUR"}]])
    await assert.rejects(read(items));
});
test("signed catalog only, report counts only",async()=>{
  const p=await read([product,{kind:"code"}]);
  const r=summarize(p,[row,{...row,eligible:false},{...row,sku:"b"}]);
  assert.deepEqual([r.games,r.uidRequired,r.zoneRequired,r.matched,r.inactive,r.missing,r.emptyDropdowns],[1,1,1,2,1,1,2]);
  assert.ok(!JSON.stringify(r).includes(env.PACKETUP_READ_API_KEY));
});
test("auto pricing and manual promotion",()=>{
  const {targetSupplierUsd}=require("../suppliers/price-target");
  for(const [price,expected] of [["0.92","0.900000"],["0.89","0.880000"],["0.88","0.880000"],["0.87","0.870000"]]){
    assert.equal(targetSupplierUsd(row,row.previous,price),expected);
    assert.equal(targetSupplierUsd({...row,price_source:"supplier_auto"},row.previous,price),price);
  }
  assert.equal(summarize(new Map([["a",{...product,price:"0.92"}]]),[row]).changes,1);
});
test("read only rollback even on failure",async()=>{
  const calls=[];
  await assert.rejects(mappings({async query(q){calls.push(q);if(calls.length===2)throw Error();}}));
  assert.equal(calls[0],"BEGIN READ ONLY");
  assert.doesNotMatch(calls[1],/\b(UPDATE|INSERT|DELETE|CALL)\b/i);
  assert.equal(calls[2],"ROLLBACK");
});

test("catalog supports a full multi-megabyte response with a bounded limit",async()=>{
  const data=await read([product,{kind:"code",padding:"x".repeat(1100000)}]);
  assert.equal(data.size,1);
  await assert.rejects(catalog(env,async()=>new Response("{}",{headers:{"content-length":"17000000"}})),{code:"PACKETUP_RESPONSE_TOO_LARGE"});
});


const Rules=require("../public/js/topup-rules");
test("region isolation, numeric checks, server and username",()=>{
  const x={game:"A",region:"ID",zone:"Zone ID",numeric:true,zoneNumeric:true};
  assert.deepEqual(Rules.filter([x,{...x,region:"BR"},{...x,game:"B"}],"A","ID"),[x]);
  assert.ok(Rules.check(x,"00123","123"));
  for(const args of [["1",""],["abc","3"],["1","!"]])assert.ok(!Rules.check(x,...args));
  assert.ok(Rules.check({},"name_1",""));
  assert.ok(!Rules.check({},"name_1","5"));
});
test("staging routes reject orders and block account checks without capability",async t=>{
  const {appFor,describe,snapshot}=require("../scripts/topup-store");
  const items=await snapshot({query:async q=>q.includes("unnest")?{rows:[{mmk:"5590"}]}:{rows:[]}},
    new Map([["a",{...product,product:"Genshin Impact",denomination:"60 Genesis Crystals"}],["b",{...product,available:false}]]),[]);
  assert.equal(items.length,1);assert.equal(items[0].mmk,5590);assert.ok(!("usd" in items[0]));
  assert.equal(describe("a",{...product,price:"0.92"},row).usd,"0.900000");
  const app=appFor(()=>items);
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));t.after(()=>server.close());
  const base="http://127.0.0.1:"+server.address().port;
  assert.equal((await fetch(base+"/")).status,200);
  assert.equal((await fetch(base+"/api/orders",{method:"POST"})).status,404);
  const post=region=>fetch(base+"/api/check-account",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sku:"a",region,uid:"123",zone:"ABC"})});
  assert.equal((await post("GLOBAL")).status,403);assert.equal((await post("BR")).status,400);
});
test("player lookup restricts SKUs and destination",async()=>{
  const {playerLookup}=require("../scripts/topup-store");
  let hits=0;
  const lookup=playerLookup(env.PACKETUP_READ_API_KEY,env.PACKETUP_READ_API_SECRET,["a"],async(url,opts)=>{
    hits++;
    assert.equal(url.pathname,"/v1/players/check");assert.equal(opts.method,"POST");
    assert.deepEqual(JSON.parse(opts.body),{sku:"a",uid:"123",zone:"4"});
    return Response.json({result:"unavailable"});
  });
  await assert.rejects(lookup({sku:"b",uid:"123"}));
  assert.deepEqual(await lookup({sku:"a",uid:"123",zone:"4"}),{result:"unavailable"});
  assert.equal(hits,1);
});


test("curated catalog retains real SKUs, isolates regions and skips unsupported denominations",()=>{
 const {pick}=require("../scripts/selection");
 const x={game:"Mobile Legends",zone:"Zone ID",region:"GLOBAL",title:"86 Diamonds",sku:"a",mmk:999};
 const rows=pick([x,{...x,region:"ID",sku:"b"},{...x,game:"Unknown"},{...x,title:"1 Mystery Pack"},{...x,region:"US"}]);
 assert.deepEqual(rows.map(r=>r.sku),["a","b"]);
 assert.ok(!Rules.check(x,"1234",""));
 assert.ok(!Rules.check({...x,zone:"Server",options:["A"]},"1234","B"));
});
test("account endpoint rejects region switches and hides wrong-region nicknames",async t=>{
 const {appFor}=require("../scripts/topup-store");
 const x={game:"Mobile Legends",zone:"Zone ID",region:"GLOBAL",numeric:true,zoneNumeric:true,sku:"a"};
 let hits=0;
 const verify=async()=>++hits===1?{result:"found",nickname:"test"}:{result:"wrong_region",nickname:"test"};
 verify.supports=sku=>sku==="a";
 const server=appFor(()=>[x],verify).listen(0,"127.0.0.1");
 await new Promise(resolve=>server.once("listening",resolve));t.after(()=>server.close());
 const call=region=>fetch("http://127.0.0.1:"+server.address().port+"/api/check-account",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({uid:"123456",zone:"234",region,sku:"a"})});
 assert.equal((await call("ID")).status,400);
 assert.equal((await (await call("GLOBAL")).json()).nickname,"test");
 const mismatch=await call("GLOBAL");
 assert.equal(mismatch.status,409);assert.ok(!(await mismatch.text()).includes("test"));
});
test("large regional sets keep ten distinct priced SKUs",()=>{
 const {pick}=require("../scripts/selection");
 const sample=Array.from({length:77},(_,i)=>({sku:String(i),title:(i+1)+" Diamonds",game:"Mobile Legends",region:"ID",zone:"Zone ID",mmk:i+1}));
 const rows=pick(sample);
 assert.equal(new Set(rows.map(x=>x.sku)).size,10);
});
test("mixed MENA passes and gold never repeat a supplier SKU",()=>{
 const {pick}=require("../scripts/selection");
 const rows=["51 Gold","105 Gold","320 Gold","540 Gold","1100 Gold","2260 Gold","5800 Gold","Ultra Skin Lucky Chest","Lucky Bag Week","Level Up Pass","Strike Pass Elite","Strike Pass Premium"].map((title,i)=>({title,game:"Blood Strike",sku:String(i),region:"MENA",mmk:100+i}));
 assert.equal(new Set(pick(rows).map(x=>x.sku)).size,10);
});
test("preview prices require matching selection, inputs and region-bound account confirmation",async t=>{
 const x={game:"Mobile Legends",zone:"Zone ID",region:"GLOBAL",numeric:true,zoneNumeric:true,sku:"a",mmk:5000};
 const verify=async()=>({result:"found",nickname:"test"});
 verify.supports=sku=>sku==="a";
 const rows=[x,{...x,region:"ID",sku:"b"},{...x,previewOnly:true,sku:"c"}];
 const server=require("../scripts/topup-store").appFor(()=>rows,verify).listen(0,"127.0.0.1");
 await new Promise(resolve=>server.once("listening",resolve));t.after(()=>server.close());
 const call=(changes={},path="checkout-preview")=>fetch("http://127.0.0.1:"+server.address().port+"/api/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...x,uid:"123456",zone:"123",balance:7000,...changes})});
 assert.equal((await call()).status,403);
 const {proof}=await (await call({},"check-account")).json();
 assert.ok(proof);
 for(const change of [{region:"ID"},{mmk:10},{sku:"c"},{game:"other"}])assert.equal((await call({proof,...change})).status,409);
 for(const change of [{balance:-1},{balance:0.5},{uid:"bad"},{zone:""}])assert.equal((await call({proof,...change})).status,400);
 for(const change of [{sku:"b",region:"ID"},{uid:"123457"},{zone:"124"}])assert.equal((await call({proof,...change})).status,403);
 for(const balance of [7000,5000,1000])assert.deepEqual(await (await call({proof,balance})).json(),{remaining:balance-5000,preview:true});
});
test("package artwork is served as a valid WebP asset with 16 tile styles",()=>{
 const fs=require("node:fs");
 const art=fs.readFileSync("public/images/currency/packages.webp");
 assert.equal(art.subarray(8,12).toString(),"WEBP");
 assert.equal(art.length,68392);
 const css=fs.readFileSync("public/css/topup.css","utf8");
 assert.equal(css.match(/\.art\d+\{/g).length,16);
});
