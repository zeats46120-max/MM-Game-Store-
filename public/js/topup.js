"use strict";
(()=>{
const host=document.getElementById("supplierDetailHost");
const scope=host?host.attachShadow({mode:"open"}):document;
if(host)scope.append(document.getElementById("supplierTemplate").content.cloneNode(true));
const $=id=>scope.getElementById(id);
const covers=new Map(Object.entries({"Mobile Legends":"official/com.mobile.legends","PUBG Mobile":"official/com.tencent.ig","Magic Chess: Go Go":"official/com.mobilechess.gp","Honor of Kings":"official/com.levelinfinite.sgameGlobal","Delta Force":"official/com.proxima.dfm","Genshin Impact":"official/com.miHoYo.GenshinImpact","Where Winds Meet":"official/com.netease.yysls","Blood Strike":"official/com.netease.newspike","Zenless Zone Zero":"official/com.HoYoverse.Nap","Kingshot":"official/com.run.tower.defense","Wuthering Waves":"official/com.kurogame.wutheringwaves.global","Goddess of Victory: Nikke":"official/com.proximabeta.nikke","LifeAfter":"official/com.netease.mrzhna","Identity V":"official/com.netease.idv.googleplay","Whiteout Survival":"official/com.gof.global","Love and Deepspace":"official/com.papegames.lysk.en","Sausage Man":"official/com.GlobalSoFunny.Sausage","Heartopia":"official/com.xd.xdtglobal.gp","Honkai: Star Rail":"official/com.HoYoverse.hkrpgoversea","Arena Breakout":"official/com.proximabeta.mf.uamo"}));
const regionNames={GLOBAL:"🌐 Global",ID:"🇮🇩 Indonesia",MY:"🇲🇾 Malaysia",SG:"🇸🇬 Singapore",PH:"🇵🇭 Philippines",TR:"🇹🇷 Turkey",RU:"🇷🇺 Russia"};
let checkSKU;
let items,games,region,selected,current,verification,rev=0;
const unique=a=>[...new Set(a)];
const money=n=>n.toLocaleString("en-US")+" Ks";
function node(tag,text){const e=document.createElement(tag);e.textContent=text;return e;}
function button(text,on,fn){
  const b=node("button",text);b.setAttribute("aria-pressed",String(on));b.onclick=fn;return b;
}
function art(x){
  const t=x.title.toLowerCase();
  const file=/pass|monthly|weekly|subscription/.test(t)?null:
    ({"Mobile Legends":"mlbb-diamond.png","PUBG Mobile":"pubg-uc.webp","Free Fire":"freefire-diamond.png","Honor of Kings":"hok-token.png","Delta Force":"delta-coins.png","Genshin Impact":"genshin-crystal.webp"})[x.game];
  if(!file)return node("span",/pass|monthly|weekly|subscription/.test(t)?"🎟️":/diamond|gem|crystal/.test(t)?"💎":/coin|gold|token/.test(t)?"🪙":"🎁");
  const img=node("img","");img.src="/images/currency/"+file;img.alt="";img.loading="lazy";return img;
}
function validate(){
  rev++;
  const valid=Rules.check(current,$("uid").value,$("zone").value);
  const filled=$("uid").value||$("zone").value;
  $("notice").className=filled&&!valid?"error":"";
  $("check").hidden=current.game!=="Mobile Legends";
  $("notice").textContent=filled&&!valid?"ID နဲ့ Server အချက်အလက်ကို ပြန်စစ်ပါ။":
    current.previewOnly?"Server စာရင်းကို စမ်းကြည့်ရန်သာ ဖြစ်ပါတယ်။":current.game==="Mobile Legends"?(checkSKU?"ရွေးထားတဲ့ Region အတွက် Account စစ်ပါ။":"Account Check မရနိုင်ပါ။"):"";
  $("check").disabled=!valid||!checkSKU;

}
$("check").onclick=async()=>{
  if($("check").disabled)return;
  const token=++rev;
  $("check").disabled=true;
  $("notice").textContent="Account စစ်နေပါတယ်…";
  try{
    const res=await fetch("/api/check-account",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({sku:checkSKU,region,uid:$("uid").value,zone:$("zone").value})});
    const data=res.ok?await res.json():{};
    if(token===rev)$("notice").textContent=data.nickname?"Account • "+data.nickname:res.status===409?"Region မကိုက်ညီပါ။":res.status===404?"ဒီ Region မှာ Account မတွေ့ပါ။":"Account အတည်မပြုနိုင်ပါ။";
  }catch{if(token===rev)$("notice").textContent="စစ်ဆေးမှု မအောင်မြင်ပါ။";}
  finally{if(token===rev)$("check").disabled=false;}
};
function packages(rows){
  selected=null;current=rows[0];$("total").textContent="Package ရွေးပါ";
  $("uidLabel").textContent=current.uid;$("zoneLabel").textContent=current.zone;
  checkSKU=rows.find(x=>verification.includes(x.sku))?.sku;
  $("zoneWrap").hidden=!current.zone;
  const field=node(current.options.length?"select":"input","");
  field.id="zone";
  if(current.options.length){
    field.add(new Option("Server ရွေးပါ",""));
    current.options.forEach(v=>field.add(new Option(v,v)));
  }else{field.maxLength=128;field.autocomplete="off";}
  $("zone").replaceWith(field);
  for(const id of ["uid","zone"]){
    const e=$(id);e.value="";e.inputMode=(id==="uid"?current.numeric:current.zoneNumeric)?"numeric":"text";
    e.oninput=validate;
  }
  const special=x=>/pass|membership|subscription|weekly|monthly|card|bundle|pack|welkin|first recharge/i.test(x.title);
  const cards=[];
  for(const [label,subset] of [["Pass & Special",rows.filter(special)],["Top Up",rows.filter(x=>!special(x))]]){
   if(!subset.length)continue;
   cards.push(node("h3",label));
   cards.push(...subset.sort((a,b)=>a.mmk-b.mmk).map(x=>{
    const b=button("",false,()=>{
      selected=x;
      for(const card of $("cards").children)card.setAttribute("aria-pressed",String(card===b));
      $("total").textContent=x.title+" · "+money(x.mmk);
      if(current.game!=="Mobile Legends")validate();
    });
    b.append(art(x),node("b",x.title),node("strong",money(x.mmk)));return b;
  }));
  }
  $("cards").replaceChildren(...cards);
  validate();
}
function render(next,chosen){
  const game=chosen||$("game").value,all=items.filter(x=>x.game===game);
  if(!host)for(const tile of $("grid").children)tile.setAttribute("aria-pressed",String(tile.querySelector("b").textContent===game));
  $("detail").hidden=!all.length;
  if(!all.length){$("total").textContent="Game မတွေ့ပါ";rev++;return;}
  const regions=unique(all.map(x=>x.region)).sort((a,b)=>a==="GLOBAL"?-1:b==="GLOBAL"?1:a.localeCompare(b));
  region=next||regions[0];
  $("cover").hidden=!covers.has(game);if(covers.has(game))$("cover").src="/images/games/"+covers.get(game);
  $("name").textContent=game;
  $("regions").replaceChildren(...regions.map(r=>button(regionNames[r]||r,r===region,()=>{if(region!==r)render(r,game);})));
  const rows=Rules.filter(items,game,region);
  $("stats").textContent=regions.length+" Regions · "+rows.length+" Packages";
  const labels=unique(rows.map(x=>x.zone));
  $("variants").replaceChildren();
  if(labels.length>1){
    const select=node("select","");select.setAttribute("aria-label","Account type");
    labels.forEach(z=>select.add(new Option(z?"UID + "+z:"UID only",z)));
    select.onchange=()=>packages(rows.filter(x=>x.zone===select.value));
    $("variants").append(select);select.onchange();
  }else packages(rows);
}
function search(){
  const term=$("search").value.toLowerCase().trim();
  const list=games.filter(g=>g.toLowerCase().includes(term==="mlbb"?"mobile legends":term));
  $("grid").replaceChildren(...list.map(g=>{
    const tile=button("",false,()=>{$("game").value=g;render();$("detail").scrollIntoView({block:"start"});});
    if(covers.has(g)){const img=node("img","");img.src="/images/games/"+covers.get(g);img.alt="";tile.append(img);}
    else tile.append(node("i",g.split(" ").map(w=>w[0]).join("").slice(0,3)));
    tile.append(node("b",g));return tile;
  }));
  $("game").replaceChildren(...list.map(x=>new Option(x,x)));
  render();
}
if(host){
  window.mmStoreDetail={covers,open(data,name){
    items=data.items;
    verification=data.verification;
    render(null,name);
  }};
  return;
}
$("game").onchange=()=>render();$("search").oninput=search;
async function loadStore(){
  try{
    const r=await fetch("/api/topups",{cache:"no-store"});
    if(!r.ok)throw Error();
    ({items,verification}=await r.json());
    games=unique(items.map(x=>x.game));
    search();$("shop").hidden=false;$("loading").hidden=true;
  }catch{$("loading").textContent="စာရင်းရယူနေပါတယ်။ ခဏစောင့်ပါ…";setTimeout(loadStore,6000);}
}
loadStore();


})();
