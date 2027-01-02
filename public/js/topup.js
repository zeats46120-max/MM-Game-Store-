"use strict";
const $=id=>document.getElementById(id);
const covers=new Map(Object.entries({"Mobile Legends":"1.png","PUBG Mobile":"2.png","Magic Chess: Go Go":"3.png","Honor of Kings":"4.png","Delta Force":"5.png","Genshin Impact":"6.png","Free Fire":"7.png","Roblox Robux (Username)":"roblox.png","Honkai: Star Rail":"honkai-star-rail.png","Zenless Zone Zero":"zenless-zone-zero.png","Wuthering Waves":"wuthering-waves.png"}));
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
  $("notice").textContent=filled&&!valid?"ID နဲ့ Server အချက်အလက်ကို ပြန်စစ်ပါ။":
    !verification.length?"Read-only အဆင့်မှာ Account Name စစ်လို့ မရသေးပါ။":!selected?"Package ရွေးပါ။":"";
  $("check").disabled=!verification.includes(selected?.sku)||!valid||!selected;
}
$("check").onclick=async()=>{
  if($("check").disabled)return;
  const token=++rev;
  $("check").disabled=true;
  try{
    const res=await fetch("/api/check-account",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({sku:selected.sku,region,uid:$("uid").value,zone:$("zone").value})});
    const data=res.ok?await res.json():{};
    if(token===rev)$("notice").textContent=data.nickname?"Account • "+data.nickname:"Account အတည်မပြုနိုင်ပါ။";
  }catch{if(token===rev)$("notice").textContent="စစ်ဆေးမှု မအောင်မြင်ပါ။";}
  finally{if(token===rev)$("check").disabled=false;}
};
function packages(rows){
  selected=null;current=rows[0];$("total").textContent="Package ရွေးပါ";
  $("uidLabel").textContent=current.uid;$("zoneLabel").textContent=current.zone;
  $("zoneWrap").hidden=!current.zone;
  for(const id of ["uid","zone"]){
    const e=$(id);e.value="";e.inputMode=(id==="uid"?current.numeric:current.zoneNumeric)?"numeric":"text";
    e.oninput=validate;
  }
  $("cards").replaceChildren(...rows.sort((a,b)=>a.mmk-b.mmk).map(x=>{
    const b=button("",false,()=>{
      selected=x;
      for(const card of $("cards").children)card.setAttribute("aria-pressed",String(card===b));
      $("total").textContent=x.title+" · "+money(x.mmk);
      validate();
    });
    b.append(art(x),node("b",x.title),node("strong",money(x.mmk)));return b;
  }));
  validate();
}
function render(next){
  const game=$("game").value,all=items.filter(x=>x.game===game);
  $("detail").hidden=!all.length;
  if(!all.length){$("total").textContent="Game မတွေ့ပါ";rev++;return;}
  const regions=unique(all.map(x=>x.region)).sort((a,b)=>a==="GLOBAL"?-1:b==="GLOBAL"?1:a.localeCompare(b));
  region=next||regions[0];
  $("cover").hidden=!covers.has(game);if(covers.has(game))$("cover").src="/images/games/"+covers.get(game);
  $("name").textContent=game;
  $("regions").replaceChildren(...regions.map(r=>button(r,r===region,()=>{if(region!==r)render(r);})));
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
  $("game").replaceChildren(...list.map(x=>new Option(x,x)));
  render();
}
$("game").onchange=()=>render();$("search").oninput=search;
async function loadStore(){
  try{
    const r=await fetch("/api/topups",{cache:"no-store"});
    if(!r.ok)throw Error();
    ({items,verification}=await r.json());
    games=unique(items.map(x=>x.game)).sort((a,b)=>a==="Mobile Legends"?-1:b==="Mobile Legends"?1:a.localeCompare(b));
    search();$("shop").hidden=false;$("loading").hidden=true;
  }catch{$("loading").textContent="စာရင်းရယူနေပါတယ်။ ခဏစောင့်ပါ…";setTimeout(loadStore,6000);}
}
loadStore();
