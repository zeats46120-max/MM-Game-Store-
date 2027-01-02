"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {records}=require("../catalog-preview-prices.json");
const {getDraftPreviewPrice,buildPreviewPackages}=require("../catalog-preview");

test("estimated catalog prices remain separate from real orderable data",()=>{
  assert.equal(records.length,224);
  assert.equal(new Set(records.map(r=>JSON.stringify([r.game,r.package]))).size,224);
  const drafts=records.map((r,i)=>({id:i+1,game_id:1,title:r.package,game_name:r.game,active:0,price:0,price_usd:null}));
  const previews=buildPreviewPackages(drafts);
  assert.equal(previews.length,224);
  for(const p of previews){
    assert.ok(Number.isSafeInteger(p.preview_price_mmk)&&p.preview_price_mmk>0);
    assert.deepEqual(Object.keys(p).sort(),["game_id","preview_price_mmk","title"]);
  }
  const row=drafts[0];
  assert.equal(getDraftPreviewPrice({...row,active:1},row.game_name),null);
  assert.equal(getDraftPreviewPrice({...row,price:1},row.game_name),null);
  assert.equal(getDraftPreviewPrice({...row,price_usd:"1.00"},row.game_name),null);
  assert.equal(getDraftPreviewPrice({...row,title:"Unknown"},row.game_name),null);
});

test("customer previews render but are not selectable or orderable",async()=>{
  const js=fs.readFileSync(path.join(__dirname,"../public/js/customer-page.js"),"utf8");
  const block=js.slice(js.indexOf("const icons="),js.indexOf("function openGameDetail"));
  const nodes={};
  const document={getElementById:id=>nodes[id]??={innerHTML:"",hidden:false,disabled:false,value:"",querySelectorAll:()=>[],replaceChildren:()=>{}},createElement:()=>({setAttribute(){}})};
  const games=[{id:1,name:"A"},{id:2,name:"B"}];
  const packages=[{id:99,game_id:1,title:"Buyable",price:6000}];
  const previewPackages=[{game_id:1,title:"Draft A",preview_price_mmk:7000},{game_id:2,title:"Draft B",preview_price_mmk:8000}];
  const fetch=async()=>({ok:true,json:async()=>({games,packages,previewPackages})});
  const render=new Function("document","fetch","gameId",block+"\nreturn loadCatalog().then(()=>chooseGame(gameId));");
  await render(document,fetch,"2");
  assert.match(nodes.packageCards.innerHTML,/package-card--preview[^>]*disabled/);
  assert.match(nodes.packageCards.innerHTML,/Coming soon/);
  assert.doesNotMatch(nodes.packageCards.innerHTML,/data-package-id/);
  assert.doesNotMatch(nodes.packageSelect.innerHTML,/<option value="[0-9]+"/);
  assert.equal(nodes.submitBtn.disabled,true);
  assert.equal(nodes.packagePreviewNotice.hidden,false);
  await render(document,fetch,"1");
  assert.match(nodes.packageSelect.innerHTML,/value="99"/);
  assert.match(nodes.packageCards.innerHTML,/data-package-id="99"/);
  assert.equal(nodes.submitBtn.disabled,false);
  assert.match(nodes.packageCards.innerHTML,/package-card--preview[^>]*disabled/);
});
