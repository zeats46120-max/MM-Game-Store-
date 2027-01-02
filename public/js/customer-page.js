const icons=[
"https://play-lh.googleusercontent.com/Bi6Ci1rk-szbr2-zaiy1ERCwgf6ndaNX81btfma8JurIMAg-_E5erEHGT2E5U6pyRCGSaV0091Kdt6tOboL9t9Y=w240-h240",
"https://play-lh.googleusercontent.com/Se7jR6A5R0Mk9ClaIguf46yi2K3k32JsqKb3gAtrktIh3JwnFfxrQRmG9GLvdMpbxbMrReUOxzDkStxGxNo-5Q=w240-h240",
"https://play-lh.googleusercontent.com/zBZFC5bBo8gb9FvOzYuX-DkbYq6Pvu6wE1ZRg-LfAPGNF-8rved7az02rHsStrU_dq-zsmkq6iIyIJzh3iciSg=w240-h240",
"https://play-lh.googleusercontent.com/hEm5NVeEv7UfFJaK8GZdfWe7p3DB_VvYx57qIEHbR0tMV_NToziH0Vbgd6CxLiWF-iURpAe-jsC_UGUDt0diPQ=w240-h240",
"https://play-lh.googleusercontent.com/JeXWmt6zPqeb8KtLnULXWpYG9l6syolkbks5N2T4RX2D5vAqSnrnVG0nY4aN0ZqpgJezfruup_naTlXU3osuow=w240-h240",
"https://play-lh.googleusercontent.com/YQqyKaXX-63krqsfIzUEJWUWLINxcb5tbS6QVySdxbS7eZV7YB2dUjUvX27xA0TIGtfxQ5v-tQjwlT5tTB-O=w240-h240",
"https://play-lh.googleusercontent.com/hnnIRd5AAf7T2gWzwki00aA9aWMX9JUbr8N42WjGqSVEq36Ey5_T0GCvyekeBkn_rSknR3vXvF4zTkZh4j-KRw=w240-h240",
"/images/games/where-winds-meet.jpg",
"/images/games/nikke.jpg",
"/images/games/ea-fc-mobile.jpg",
"/images/games/racing-master.jpg",
"/images/games/valorant.png",
"/images/games/arena-breakout.png",
"/images/games/roblox.png",
"/images/games/whiteout-survival.jpg",
"/images/games/blood-strike.png",
"/images/games/wuthering-waves.png",
"/images/games/kingshot.jpg",
"/images/games/honkai-star-rail.png",
"/images/games/8-ball-pool.png",
"/images/games/zenless-zone-zero.png"
];
let games=[],packages=[],previewPackages=[],selectedGame='',curatedStage=false,stageRegion='',stagePackage=null,stageQuoteSequence=0;
const covers=new Map(Object.entries({"Mobile Legends":"official/com.mobile.legends","PUBG Mobile":"official/com.tencent.ig","Magic Chess: Go Go":"official/com.mobilechess.gp","Honor of Kings":"official/com.levelinfinite.sgameGlobal","Delta Force":"official/com.proxima.dfm","Genshin Impact":"official/com.miHoYo.GenshinImpact","Where Winds Meet":"official/com.netease.yysls","Blood Strike":"official/com.netease.newspike","Zenless Zone Zero":"official/com.HoYoverse.Nap","Kingshot":"official/com.run.tower.defense","Wuthering Waves":"official/com.kurogame.wutheringwaves.global","Goddess of Victory: Nikke":"official/com.proximabeta.nikke","LifeAfter":"official/com.netease.mrzhna","Identity V":"official/com.netease.idv.googleplay","Whiteout Survival":"official/com.gof.global","Love and Deepspace":"official/com.papegames.lysk.en","Sausage Man":"official/com.GlobalSoFunny.Sausage","Heartopia":"official/com.xd.xdtglobal.gp","Honkai: Star Rail":"official/com.HoYoverse.hkrpgoversea","Arena Breakout":"official/com.proximabeta.mf.uamo"}));
const currency={
  "Mobile Legends":0,"PUBG Mobile":1,"Magic Chess: Go Go":0,"Honor of Kings":2,
  "Delta Force":2,"Genshin Impact":9,"Where Winds Meet":10,"Blood Strike":2,
  "Zenless Zone Zero":8,"Kingshot":7,"Wuthering Waves":6,"Goddess of Victory: Nikke":7,
  "LifeAfter":1,"Identity V":7,"Whiteout Survival":11,"Love and Deepspace":12,
  "Sausage Man":13,"Heartopia":12,"Honkai: Star Rail":5,"Arena Breakout":14
};

function gameArtwork(g){const official=covers.get(g.supplier_game_name);return official&&curatedStage?'/images/games/'+official:icons[Number(g.id)-1];}
function stageArt(p,g){const t=p.title.toLowerCase();return /welkin/.test(t)?6:/battle pass|elite pass|season pass|strike pass|level up pass|twilight/.test(t)?15:/pass|monthly|weekly card|membership|subscription|prime|vip|card/.test(t)?3:/pack|bundle|chest|case|first |bounty|set$|lucky|deal|select|support/.test(t)?4:currency[g.supplier_game_name]??4;}
function clearStageQuote(){stageQuoteSequence++;$('stageQuoteMessage').textContent='';$('stageQuote').disabled=!stagePackage||stagePackage.preview_only===true;}
function updateStageQuote(){clearStageQuote();$('stageQuote').disabled=!stagePackage||stagePackage.preview_only===true;}

const $=id=>document.getElementById(id);
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function showCatalogMessage(message){
  for(const id of ['homeGames','games']){
    const notice=document.createElement('p');
    notice.setAttribute('role','status');
    notice.textContent=message;
    $(id).replaceChildren(notice);
  }
}
async function loadCatalog(){
try{
const r=await fetch('/api/catalog');
if(!r.ok)throw Error('Catalog မရရှိပါ');
const data=await r.json();curatedStage=data.curatedStage===true;games=data.games;packages=data.packages;previewPackages=Array.isArray(data.previewPackages)?data.previewPackages:[];
$('games').innerHTML=games.map(g=>`<div class="game" data-id="${g.id}">${gameArtwork(g)?`<img src="${gameArtwork(g)}" alt="" loading="lazy" decoding="async" class="game-icon-image">`:'<span class="game-fallback-icon">🎮</span>'}<b>${esc(g.name)}</b></div>`).join('');
$('gameSelect').innerHTML='<option value="">ဂိမ်းရွေးပါ / Select game</option>'+games.map(g=>`<option value="${g.id}">${esc(g.name)}</option>`).join('');
$('games').querySelectorAll('.game').forEach(el=>el.onclick=()=>openGameDetail(el.dataset.id));
$('homeGames').innerHTML=games.slice(0,4).map(g=>`<div class="game" data-id="${g.id}">${gameArtwork(g)?`<img src="${gameArtwork(g)}" alt="" class="game-icon-image">`:'<span class="game-fallback-icon">🎮</span>'}<b>${esc(g.name)}</b></div>`).join('');
$('homeGames').querySelectorAll('.game').forEach(el=>el.onclick=()=>{showAppPage('games');openGameDetail(el.dataset.id)});

if(!games.length)showCatalogMessage('လောလောဆယ် ရွေးချယ်နိုင်တဲ့ ဂိမ်း မရှိသေးပါ။ / No games available yet.');
$('gameSelect').onchange=()=>chooseGame($('gameSelect').value);
}catch(e){showCatalogMessage('ဂိမ်းစာရင်းကို ရယူမရပါ။ ပြန်ဖွင့်ကြည့်ပါ။ / Could not load games. Please reload.')}
}
function compareCatalogPackages(a,b){
 const region=s=>(String(s).match(/ — ([A-Z]{2})$/)||[])[1]||"";
 const ra=region(a.title),rb=region(b.title);
 if(ra!==rb)return ra.localeCompare(rb,"en");
 const sa=String(a.title),sb=String(b.title);
 const na=/^[\d,]+/.test(sa),nb=/^[\d,]+/.test(sb);
 if(na!==nb)return na?-1:1;
 return sa.localeCompare(sb,"en",{numeric:true,sensitivity:"base"});
}
function chooseGame(id){
if(String(id)!==selectedGame)stageRegion='';
selectedGame=String(id);
const selectedGameInfo=games.find(g=>String(g.id)===selectedGame);
const playerRequired=selectedGameInfo?.player_id_required!==false;
const serverRequired=selectedGameInfo?.server_id_required===true;
const serverType=selectedGameInfo?.server_input_type==='select'?'select':'text';
const serverOptions=Array.isArray(selectedGameInfo?.server_options)?selectedGameInfo.server_options:[];
const isRoblox=/Roblox/.test(selectedGameInfo?.name||"");
const stageGame=selectedGameInfo?.supplier_game_name||"";
$('stageCheckWrap').hidden=!curatedStage||stageGame!=='Mobile Legends';
$('stageCheckResult').textContent='';
const regions=[...new Set(previewPackages.filter(p=>String(p.game_id)===selectedGame).map(p=>p.region).filter(Boolean))];
$('stageRegionWrap').hidden=!curatedStage||regions.length<2;
if(curatedStage){if(!regions.includes(stageRegion))stageRegion=regions.includes('GLOBAL')?'GLOBAL':regions[0]||'';$('stageRegion').innerHTML=regions.map(r=>'<option value="'+esc(r)+'">'+esc(r)+'</option>').join('');$('stageRegion').value=stageRegion;}
$('curatedStageControls').hidden=!curatedStage;stagePackage=null;updateStageQuote();
$('playerIdInput').inputMode=curatedStage&&['Mobile Legends','PUBG Mobile','Genshin Impact'].includes(stageGame)?'numeric':'text';
$('serverIdInput').inputMode=curatedStage&&stageGame==='Mobile Legends'?'numeric':'text';
$('playerIdLabel').textContent=isRoblox?"Roblox Username / အသုံးပြုသူအမည်":"Player ID / ကစားသမား ID";
$('playerIdInput').placeholder=isRoblox?"Enter your exact Roblox username":"Enter your Player ID";
$('playerIdLabel').hidden=!playerRequired;
$('playerIdInput').hidden=!playerRequired;
$('playerIdInput').required=playerRequired;
$('serverIdField').hidden=!serverRequired;
$('serverIdLabel').textContent=selectedGameInfo?.server_label||'Server ID / ဆာဗာ ID';
$('serverIdInput').placeholder=curatedStage&&serverRequired&&serverType==='text'&&stageGame!=='Mobile Legends'?'Game ထဲရှိ Server အတိအကျ ထည့်ပါ':'ဥပမာ - 1234';
$('serverIdInput').hidden=serverType!=='text';
$('serverIdInput').required=serverRequired&&serverType==='text';
$('serverIdSelect').hidden=serverType!=='select';
$('serverIdSelect').required=serverRequired&&serverType==='select';
$('serverIdSelect').innerHTML='<option value="">Server ရွေးပါ / Select server</option>'+serverOptions.map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
$('serverIdInput').value='';
$('serverIdSelect').value='';
$('gameSelect').value=selectedGame;
$('games').querySelectorAll('.game').forEach(el=>el.classList.toggle('active',el.dataset.id===selectedGame));
const list=packages.filter(p=>String(p.game_id)===selectedGame).sort(compareCatalogPackages);
const previewList=previewPackages.filter(p=>String(p.game_id)===selectedGame&&(!curatedStage||p.region===stageRegion)).sort(compareCatalogPackages);
$('packagePreviewNotice').hidden=previewList.length===0;if(curatedStage)$('packagePreviewNotice').textContent='Supplier ဈေးနှုန်း စမ်းကြည့်ရန်သာ။ တကယ်ဝယ်ယူ၍ မရသေးပါ။';$('submitBtn').hidden=curatedStage;$('walletPaymentNotice').hidden=curatedStage;
$('submitBtn').disabled=list.length===0;
$('submitBtn').textContent=list.length?'အော်ဒါတင်မည် / SUBMIT ORDER':'မကြာမီ ရရှိနိုင်မည် / COMING SOON';
$('packageSelect').innerHTML='<option value="">Package ရွေးပါ / Select package</option>'+list.map(p=>`<option value="${p.id}">${esc(p.title)} — ${Number(p.price).toLocaleString()} MMK</option>`).join('');
const currencyImages = {
 '1':'mlbb-diamond.png',
 '2':'pubg-uc.webp',
 '4':'hok-token.png',
 '5':'delta-coins.png',
 '6':'genshin-crystal.webp',
 '7':'freefire-diamond.png'
};
const packageVisuals = {
 '1':{icon:'💎',label:'DIAMONDS'},
 '2':{icon:'🪙',label:'UNKNOWN CASH / UC'},
 '3':{icon:'♟️',label:'WEEKLY PASS'},
 '4':{icon:'🪙',label:'TOKENS'},
 '5':{icon:'🎖️',label:'DELTA COINS'},
 '6':{icon:'✨',label:'GENESIS CRYSTALS'},
 '7':{icon:'💎',label:'FREE FIRE DIAMONDS'}
};
const packageVisual=curatedStage?{icon:'🎮',label:({'Mobile Legends':'DIAMONDS','Magic Chess: Go Go':'DIAMONDS','PUBG Mobile':'UC','Honor of Kings':'TOKENS','Delta Force':'DELTA COINS','Genshin Impact':'GENESIS CRYSTALS'})[stageGame]||'GAME PACKAGE'}:packageVisuals[selectedGame]||{icon:'🎮',label:'GAME PACKAGE'};
$('packageCards').innerHTML=[...list,...previewList.map(p=>({...p,displayOnly:true}))].map(p=>{
 const qty=Number((p.title.match(/[\d,]+/)||[])[0]?.replace(/,/g,''))||0;
 const imageSizeClass=qty>=1000?'currency-image--large':qty>=500?'currency-image--medium':'currency-image--small';
 const image=curatedStage?'<span aria-hidden="true" class="package-sprite art'+stageArt(p,selectedGameInfo)+'"></span>':currencyImages[selectedGame]
  ? '<img class="currency-image '+imageSizeClass+'" src="/images/currency/'+currencyImages[selectedGame]+'" alt="'+packageVisual.label+'" loading="lazy">'
  : '<div class="package-art-placeholder">'+packageVisual.icon+'<small>'+packageVisual.label+'</small></div>';
 const displayOnly=p.displayOnly===true;
 const cardStart=curatedStage?'<button type="button" class="package-card stage-package" data-stage-package-id="'+Number(p.id)+'">':displayOnly?'<button type="button" class="package-card package-card--preview" disabled aria-disabled="true">':'<button type="button" class="package-card" data-package-id="'+p.id+'">';
 const shownPrice=displayOnly?'≈ '+Number(p.preview_price_mmk).toLocaleString()+' MMK':Number(p.price).toLocaleString()+' MMK';
 return cardStart+
  '<div class="package-art">'+image+
   '<div class="package-overlay"><div class="package-name">'+esc(p.title)+'</div>'+
   '<div class="package-price">'+shownPrice+'</div></div></div>'+
  '<div class="package-meta"><small class="package-currency">'+packageVisual.label+'</small>'+
  '<span class="package-hint">'+(curatedStage?'STAGING · Preview':displayOnly?'အစမ်းဈေး · Coming soon':'ရွေးချယ်ရန် / Select')+'</span></div></button>';
}).join('');
if(curatedStage){$('packageCards').querySelectorAll('.stage-package').forEach(card=>card.addEventListener('click',()=>{stagePackage=previewList.find(p=>String(p.id)===card.dataset.stagePackageId)||null;$('packageCards').querySelectorAll('.stage-package').forEach(c=>c.classList.toggle('selected',c===card));updateStageQuote();if(stagePackage?.preview_only)$('stageQuoteMessage').textContent='Supplier ရဲ့ Server သတ်မှတ်ချက် မကိုက်ညီသေးပါ။';}));return;}
$('packageCards').querySelectorAll('.package-card:not(.package-card--preview)').forEach(card=>{
 card.addEventListener('click',()=>{
  $('packageSelect').value=card.dataset.packageId;
  $('packageCards').querySelectorAll('.package-card:not(.package-card--preview)').forEach(c=>{
   const active=c===card;
   c.classList.toggle('selected',active);
   c.querySelector('.package-hint').textContent=active?'✓ ရွေးချယ်ပြီး':'ရွေးချယ်ရန် / Select';
  });
 });
});

}
function openGameDetail(id,fromPop=false){
const game=games.find(g=>String(g.id)===String(id));
if(!game)return;
const currentPage=document.querySelector('#bottomNavigation button.active')?.dataset.page||'games';
if(!fromPop)history.pushState({mmCustomer:true,page:currentPage,detailGameId:String(id)},'','#game-'+id);
chooseGame(id);
$('gameCatalogSection').hidden=true;
$('gameDetailSection').hidden=false;
$('gameDetailTitle').textContent=game.name+' — Top Up';
$('serverIdInput').value='';
$('serverIdSelect').value='';
$('playerIdInput').value='';
$('gameDetailSection').scrollIntoView({behavior:'smooth',block:'start'});
}
$('stageRegion').addEventListener('change',()=>{stageRegion=$('stageRegion').value;chooseGame(selectedGame);});
for(const id of ['playerIdInput','serverIdInput','serverIdSelect'])$(id).addEventListener('input',()=>{clearStageQuote();$('stageCheckResult').textContent='';});
$('stageCheck').addEventListener('click',async()=>{
 if(!curatedStage||$('stageCheckWrap').hidden)return;
 const region=stageRegion,uid=$('playerIdInput').value.trim(),zone=$('serverIdInput').value.trim(),game=selectedGame;
 if(!/^\d{4,20}$/.test(uid)||!/^\d{1,10}$/.test(zone)){$('stageCheckResult').textContent='Player ID နှင့် Zone ID မှန်ကန်စွာ ဖြည့်ပါ။';return;}
 $('stageCheck').disabled=true;$('stageCheckResult').textContent='စစ်ဆေးနေပါသည်…';
 try{const d=await accountPost('/api/customer/stage-check',{region,uid,zone});
 if(game===selectedGame&&region===stageRegion&&uid===$('playerIdInput').value.trim()&&zone===$('serverIdInput').value.trim())$('stageCheckResult').textContent='Account Name: '+d.nickname+' ('+region+')';
 }catch(e){if(game===selectedGame&&region===stageRegion&&uid===$('playerIdInput').value.trim()&&zone===$('serverIdInput').value.trim())$('stageCheckResult').textContent=e.message;}
 finally{$('stageCheck').disabled=false;}
});
$('stageQuote').addEventListener('click',async()=>{
 if(!curatedStage||!stagePackage||stagePackage.preview_only)return;
 const seq=++stageQuoteSequence;$('stageQuote').disabled=true;
 try{const params=new URLSearchParams({packageId:String(stagePackage.id),region:stageRegion});const res=await fetch('/api/customer/stage-quote?'+params,{cache:'no-store'});const d=await res.json();if(seq!==stageQuoteSequence)return;if(!res.ok)throw Error(res.status===401?'အရင် Login ဝင်ပါ။':d.error||'Quote မရနိုင်သေးပါ။');
 $('stageQuoteMessage').textContent='Price: '+Number(d.price).toLocaleString()+' MMK • Wallet: '+Number(d.balance).toLocaleString()+' MMK\n'+(d.enough?'လက်ကျန်ငွေ လုံလောက်ပါသည်။':'လက်ကျန်ငွေ မလုံလောက်ပါ။')+'\nအော်ဒါမတင်ပါ။ ငွေမဖြတ်ပါ။ Account Check နှင့် Wallet Quote သီးခြားစစ်ဆေးမှုသာဖြစ်ပါသည်။';
 }catch(e){if(seq===stageQuoteSequence)$('stageQuoteMessage').textContent=e.message;}finally{if(seq===stageQuoteSequence)$('stageQuote').disabled=false;}
});
$('backToGames').onclick=()=>{
if(history.state?.mmCustomer)history.back();
else{$('gameDetailSection').hidden=true;showAppPage('games');}
};

let pendingOrderKey='';
let pendingOrderPayload='';
try{
const savedOrderRetry=JSON.parse(sessionStorage.getItem('mmgs_pending_order_retry')||'null');
if(savedOrderRetry && typeof savedOrderRetry.key==='string' &&
   typeof savedOrderRetry.payload==='string' &&
   /^[A-Za-z0-9._:-]{16,100}$/.test(savedOrderRetry.key)){
pendingOrderKey=savedOrderRetry.key;
pendingOrderPayload=savedOrderRetry.payload;
}
}catch(_){pendingOrderKey='';pendingOrderPayload='';}

$('orderForm').onsubmit=async e=>{
e.preventDefault();
// Preview cards cannot enter the order path, even if the form is manipulated.
if(!packages.some(p=>String(p.game_id)===selectedGame && String(p.id)===$('packageSelect').value)){
 const msg=$('message');msg.hidden=false;msg.textContent='ဝယ်ယူနိုင်သော Package တစ်ခုကို ရွေးချယ်ပါ။';return;
}

try{
const auth=await fetch('/api/customer/me');
const user=await auth.json();

if(!user.loggedIn){
 showAppPage('account');
 $('accountGuest').hidden=false;
 accountMode('register');
 accountMsg('Order တင်ရန် Account ဝင်ရောက်ပါ။');
 return;
}
}catch(err){
alert('Login အခြေအနေ စစ်မရပါ။ Server ကို စစ်ဆေးပါ။');
return;
}

const btn=$('submitBtn'),msg=$('message');
const form=e.target;
const data={
 gameId:selectedGame,
 packageId:form.packageId.value,
 playerId:form.playerId.value,
 serverId:!$('serverIdSelect').hidden ? $('serverIdSelect').value : form.serverId.value,
};

if(!selectedGame){
msg.textContent='ဂိမ်းရွေးချယ်ပေးပါ။';
return;
}

btn.disabled=true;
btn.textContent='တင်နေသည်... / SUBMITTING';
msg.hidden=true;

try{
await ensureCsrfToken();

const serializedOrder=JSON.stringify(data);
if(!pendingOrderKey || pendingOrderPayload!==serializedOrder){
pendingOrderKey=(window.crypto?.randomUUID)
 ? window.crypto.randomUUID()
 : Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2);
pendingOrderPayload=serializedOrder;
try{sessionStorage.setItem('mmgs_pending_order_retry',JSON.stringify({key:pendingOrderKey,payload:pendingOrderPayload}));}catch(_){}
}

const r=await fetch('/api/orders',{
 method:'POST',
 headers:{
  'Content-Type':'application/json',
  'x-csrf-token':csrfToken,
  'Idempotency-Key':pendingOrderKey
 },
 body:JSON.stringify(data)
});

const d=await r.json();
if(!r.ok){
 if(d.code==='WALLET_INSUFFICIENT'){
  msg.hidden=false;
  showAppPage('wallet');
  await loadWallet();
  showGlobalToast('ငွေမလောက်ပါ။ ကျေးဇူးပြု၍ ငွေဖြည့်ပြီး ထပ်ကြိုးစားပါ။');
  return;
 }
 throw Error(d.error||'အော်ဒါတင်မရပါ');
}

msg.hidden=false;
msg.classList.remove('message--error');
msg.classList.add('message--success');

msg.textContent='အော်ဒါတင်ခြင်း အောင်မြင်ပါသည်။';

form.reset();
$('gameSelect').value=selectedGame;
$('serverIdInput').value='';
$('serverIdSelect').value='';
$('packageSelect').selectedIndex=0;
$('packageCards').querySelectorAll('.package-card:not(.package-card--preview)').forEach(c=>{c.classList.remove('selected');c.querySelector('.package-hint').textContent='ရွေးချယ်ရန် / Select'});

await loadWallet();
await loadMyOrders();
pendingOrderKey='';pendingOrderPayload='';
try{sessionStorage.removeItem('mmgs_pending_order_retry');}catch(_){}


}catch(err){
msg.hidden=false;
msg.classList.remove('message--success');
msg.classList.add('message--error');
msg.textContent=err.message;
}finally{
const hasBuyable=packages.some(p=>String(p.game_id)===selectedGame);
btn.disabled=!hasBuyable;
btn.textContent=hasBuyable?'အော်ဒါတင်မည် / SUBMIT ORDER':'မကြာမီ ရရှိနိုင်မည် / COMING SOON';
}
};

let csrfToken='';
let csrfPromise=null;
async function ensureCsrfToken(){
 if(csrfToken)return csrfToken;
 if(csrfPromise)return csrfPromise;
 csrfPromise=(async()=>{
  const r=await fetch('/api/csrf-token',{credentials:'same-origin',cache:'no-store'});
  const d=await r.json();
  if(!r.ok||!d.csrfToken)throw Error(d.error||'Security token မရပါ');
  csrfToken=d.csrfToken;
  return csrfToken;
 })();
 try{return await csrfPromise}
 finally{csrfPromise=null}
}
const accountMsg=(t,ok=false)=>{let e=$('accountMessage');e.hidden=false;e.classList.toggle('message--success',ok);e.classList.toggle('message--error',!ok);e.textContent=t};

let globalToastTimer=null;
function showGlobalToast(message){
 const toast=$('globalToast');
 if(toast.classList.contains('show')) return;
 toast.textContent=message;
 toast.classList.add('show');
 globalToastTimer=setTimeout(()=>{
  toast.classList.remove('show');
  globalToastTimer=null;
 },3500);
}

async function accountPost(url,data){
  await ensureCsrfToken();
  let r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify(data)});
  let d=await r.json();
  if(!r.ok)throw Object.assign(Error(d.error||'လုပ်ဆောင်မရပါ'),{code:d.code||""});
  if(d.csrfToken)csrfToken=d.csrfToken;
  return d;
}
let authView="login";
let googleAvailable=false;
let googleLinked=false;
let pendingSignup=null;
let signupBusy=false;
function clearReferralHint(){$('referralHint').textContent="Code ရှိမှထည့်ပါ၊ မရှိရင် Skip လုပ်နိုင်ပါတယ်။";}

function accountMode(mode,clearMessage=true){
 authView=["login","register","referral"].includes(mode)?mode:"login";
 const login=authView==="login",register=authView==="register",referral=authView==="referral";
 $('authLoginHeading').hidden=!login;
 $('authRegisterHeading').hidden=!register;
 $('authReferralHeading').hidden=!referral;
 $('loginForm').hidden=!login;
 $('registerForm').hidden=!register;
 $('referralForm').hidden=!referral;
 $('registerSwitch').hidden=!login;
 $('loginSwitch').hidden=!register;
 $('googleLoginPanel').hidden=!googleAvailable||referral;
 $('continueGoogle').textContent=register?'Sign up with Google':'Continue with Google';
 if(clearMessage)$('accountMessage').hidden=true;
}
function resetSignup(){
 pendingSignup=null;
 $('registerForm').reset();
 $('referralForm').reset();
 clearReferralHint();
 for(const id of ["registerPassword","confirmPassword"]){
  const input=$(id);input.type="password";
  const button=document.querySelector('[data-password-target="'+id+'"]');
  if(button){button.textContent="Show";button.setAttribute("aria-pressed","false");button.setAttribute("aria-label","Show password");}
 }
}
async function loadCustomerAuthMode(){
 try{
  const r=await fetch('/api/customer/auth-mode',{cache:'no-store'});
  if(!r.ok)throw Error('mode');
  googleAvailable=(await r.json()).googleEnabled===true;
 }catch{googleAvailable=false;}
 accountMode(authView,false);
 $('continueGoogle').disabled=!googleAvailable;
 $('linkGoogleBtn').hidden=!googleAvailable||googleLinked||$('accountMember').hidden;
}
async function beginGoogle(link=false,referralCode=""){
 const btn=$(link?'linkGoogleBtn':'continueGoogle');
 if(!googleAvailable)return false;
 btn.disabled=true;
 try{
  const data=await accountPost('/api/customer/google/start',link?{link:true}:{referralCode});
  const url=new URL(data.url);
  if(url.origin!=="https://accounts.google.com"||url.pathname!=="/o/oauth2/v2/auth")throw Error('Google Login လင့်ခ် မမှန်ပါ။');
  window.location.assign(url.href);return true;
 }catch(e){accountMsg(e.message);btn.disabled=false;return false;}
}
$('continueGoogle').onclick=()=>{
 if(!googleAvailable)return;
 if(authView==="register"){
  pendingSignup={method:"google"};$('referralForm').reset();clearReferralHint();accountMode("referral");
 }else beginGoogle(false);
};
$('linkGoogleBtn').onclick=()=>beginGoogle(true);
$('showLogin').onclick=()=>{resetSignup();accountMode("login");};
$('showRegister').onclick=()=>{resetSignup();accountMode("register");};
document.querySelectorAll('[data-password-target]').forEach(button=>{
 button.addEventListener("click",()=>{
  const input=$(button.dataset.passwordTarget);
  if(!input)return;
  const show=input.type==="password";
  input.type=show?"text":"password";
  button.textContent=show?"Hide":"Show";
  button.setAttribute("aria-pressed",String(show));
  button.setAttribute("aria-label",show?"Hide password":"Show password");
 });
});
$('loginForm').onsubmit=async e=>{
 e.preventDefault();
 const btn=e.target.querySelector('button[type="submit"]');
 if(btn.disabled)return;
 const data=Object.fromEntries(new FormData(e.target));
 const email=CustomerEmail.normalizeEmail(data.email);
 if(!email){accountMsg('မှန်ကန်သော Email Address ထည့်ပါ။ ဥပမာ name@example.com');return;}
 btn.disabled=true;
 try{
  await accountPost('/api/customer/login',{...data,email});
  e.target.reset();$('loginPassword').type="password";
  const toggle=document.querySelector('[data-password-target="loginPassword"]');
  if(toggle){toggle.textContent="Show";toggle.setAttribute("aria-pressed","false");toggle.setAttribute("aria-label","Show password");}
  accountMsg('Login အောင်မြင်ပါပြီ။',true);await loadCustomer();
 }catch(x){accountMsg(x.message)}finally{btn.disabled=false;}
};
$('registerForm').onsubmit=e=>{
 e.preventDefault();
 if(signupBusy)return;
 const data=Object.fromEntries(new FormData(e.target));
 const email=CustomerEmail.normalizeEmail(data.email);
 if(!email){accountMsg('မှန်ကန်သော Email Address ထည့်ပါ။ ဥပမာ name@example.com');return;}
 data.email=email;
 if(!data.username?.trim()||!data.password||data.password!==data.confirmPassword){
  accountMsg(data.password!==data.confirmPassword?'Password နှစ်ခု မတူပါ။':'အချက်အလက်များ ဖြည့်ပေးပါ။');return;
 }
 // Keep the password only in this page's memory; do not send or store it until Continue/Skip.
 pendingSignup={method:"email",data};
 $('referralForm').reset();clearReferralHint();
 accountMode("referral");
 $('signupReferral').focus();
};
async function finishSignup(skip=false){
 if(signupBusy||!pendingSignup)return;
 const entered=skip?"":$('signupReferral').value.trim();
 const referralCode=entered.length<=32&&/^[A-Za-z0-9_-]+$/.test(entered)?entered:"";
 signupBusy=true;
 for(const id of ["finishReferral","skipReferral","backReferral"])$(id).disabled=true;
 try{
  if(pendingSignup.method==="google"){
   const started=await beginGoogle(false,referralCode);
   if(started)return;
  }else{
   await accountPost('/api/customer/register',{...pendingSignup.data,referralCode});
   resetSignup();accountMode("login");
   accountMsg("Account ဖွင့်ပြီးပါပြီ။",true);await loadCustomer();
  }
 }catch(e){accountMsg(e.message)}
 finally{
  signupBusy=false;
  for(const id of ["finishReferral","skipReferral","backReferral"])$(id).disabled=false;
 }
}
$('signupReferral').addEventListener("input",clearReferralHint);
$('referralForm').onsubmit=e=>{e.preventDefault();return finishSignup(false);};
$('skipReferral').onclick=()=>finishSignup(true);
$('backReferral').onclick=()=>{if(!signupBusy){pendingSignup=null;accountMode("register");}};
let currentRankingPeriod='daily';

async function loadCustomerRankings(period=currentRankingPeriod){
  currentRankingPeriod=period;
  const referral=$('referralRankingList');
  const purchases=$('packageRankingList');
  const message=$('rankingMessage');

  referral.textContent='Ranking ရယူနေသည်...';
  purchases.textContent='Ranking ရယူနေသည်...';
  message.textContent='';

  try{
    const r=await fetch('/api/customer/rankings?period='+encodeURIComponent(period));
    const d=await r.json();
    if(!r.ok)throw Error(d.error||'Ranking load failed');

    referral.innerHTML=d.referral.length
      ? d.referral.map(x=>'<div class="order-card record-reveal"><b>#'+
        Number(x.rank)+'</b> — '+esc(x.username)+'<br><small>အတည်ပြုဖိတ်ခေါ်အကောင့်: '+
        Number(x.referred_accounts).toLocaleString()+'</small></div>').join('')
      : 'ဒီကာလအတွင်း Ranking မရှိသေးပါ။';

    purchases.innerHTML=d.purchases.length
      ? d.purchases.map(x=>'<div class="order-card record-reveal"><b>#'+
        Number(x.rank)+'</b> — '+esc(x.username)+'<br><small>Completed Packages: '+
        Number(x.completed_orders).toLocaleString()+' · စုစုပေါင်း: '+
        Number(x.purchase_total).toLocaleString()+' MMK</small></div>').join('')
      : 'ဒီကာလအတွင်း Ranking မရှိသေးပါ။';

    document.querySelectorAll('[data-ranking-period]').forEach(b=>{
      b.classList.toggle('active',b.dataset.rankingPeriod===period);
    });
  }catch(e){
    referral.textContent='Ranking ရယူ၍မရပါ။';
    purchases.textContent='Ranking ရယူ၍မရပါ။';
    message.textContent=e.message;
  }
}

document.querySelectorAll('[data-ranking-period]').forEach(b=>{
  b.addEventListener('click',()=>loadCustomerRankings(b.dataset.rankingPeriod));
});

async function loadCustomer(){
  try{
    const r=await fetch('/api/customer/me');
    const d=await r.json();
    if(!r.ok)throw Error(d.error||'Account load failed');

    $('accountGuest').hidden=!!d.loggedIn;
    $('accountMember').hidden=!d.loggedIn;
    $('accountSection').classList.toggle('auth-guest',!d.loggedIn);
    googleLinked=d.loggedIn&&d.customer?.google_linked===true;
    $('linkGoogleBtn').hidden=!d.loggedIn||!googleAvailable||googleLinked;

    if(d.loggedIn){
      $('accountWelcome').textContent='မင်္ဂလာပါ၊ '+d.customer.username; $('myReferralCode').textContent=d.customer.referral_code||'—';
      restorePendingWithdrawalForCustomer(d.customer.id);
      Promise.allSettled([loadMyOrders(),loadWallet()]);
    }else{currentCustomerId='';
    }
  }catch(e){
    console.error(e);
  }
}



const recordPages={};

function renderRecordPage(id,items,renderer,emptyText){
  const el=$(id);
  const page=recordPages[id];
  if(!items.length){
    el.textContent=emptyText;
    return;
  }
  const shown=Math.min(page.shown,items.length);
  el.innerHTML=items.slice(0,shown).map(renderer).join('')+
    (shown<items.length?
      '<button type="button" class="show-more-button">Show More · ထပ်ကြည့်ရန်</button>':'');
  const btn=el.querySelector('.show-more-button');
  if(btn)btn.onclick=()=>{
    page.shown=Math.min(page.shown+5,items.length);
    renderRecordPage(id,items,renderer,emptyText);
  };
}

function resetRecordPage(id,items){
  recordPages[id]={shown:5,items};
}


let walletPaymentSettings=[];
function renderWalletPaymentDetails(){
 const selected=document.querySelector('.wallet-pay-card input:checked');
 const box=$('walletPaymentDetails');
 if(!selected){box.textContent='ငွေပေးချေမှုနည်းလမ်း ရွေးချယ်ပါ။';return;}
 const item=walletPaymentSettings.find(x=>x.payment_method===selected.value);
 if(!item||(!item.account_name&&!item.phone_number)){
  box.textContent='Admin မှ ငွေလက်ခံအကောင့် အချက်အလက် မထည့်ရသေးပါ။';
  return;
 }
 box.innerHTML='<b>'+esc(selected.value)+' ငွေလက်ခံအကောင့်</b><br>'+
  'အကောင့်အမည်: '+esc(item.account_name||'မရှိသေးပါ')+'<br>'+
  'ဖုန်းနံပါတ်: <strong>'+esc(item.phone_number||'မရှိသေးပါ')+'</strong>';
}

let walletBalanceValue=0;
const withdrawalRequestStorageKey='mmgs.withdrawalRequest.v2';
const withdrawalUuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let pendingWithdrawalRequest=null;
let currentCustomerId='';
let withdrawalSubmitting=false;
function readPendingWithdrawalRequest(){
 try{
  const raw=sessionStorage.getItem(withdrawalRequestStorageKey);
  if(!raw)return null;
  const saved=JSON.parse(raw);
  const p=saved&&saved.payload;
  if(!saved||!withdrawalUuidPattern.test(saved.key||'')||
     typeof saved.owner!=='string'||!saved.owner||
     !p||!Number.isSafeInteger(p.amount)||p.amount<1||
     !['KBZPay','WavePay'].includes(p.payment_method)||
     typeof p.account_name!=='string'||p.account_name.trim().length<2||p.account_name.trim().length>100||
     typeof p.account_number!=='string'||p.account_number.trim().length<3||p.account_number.trim().length>30)return null;
  return {key:saved.key,owner:saved.owner,payload:{
   amount:p.amount,payment_method:p.payment_method,
   account_name:p.account_name,account_number:p.account_number
  }};
 }catch(_){return null;}
}
function savePendingWithdrawalRequest(record){
 try{
  sessionStorage.setItem(withdrawalRequestStorageKey,JSON.stringify(record));
  pendingWithdrawalRequest=record;
  return true;
 }catch(_){return false;}
}
function clearPendingWithdrawalRequest(){
 pendingWithdrawalRequest=null;
 try{sessionStorage.removeItem(withdrawalRequestStorageKey);}catch(_){}
}
function lockWithdrawalFields(locked){
 ['amount','payment_method','account_name','account_number'].forEach(name=>{
  withdrawalForm.elements[name].disabled=locked;
 });
}
function restorePendingWithdrawalForCustomer(customerId){
 currentCustomerId=String(customerId||'');
 pendingWithdrawalRequest=readPendingWithdrawalRequest();
 if(!pendingWithdrawalRequest)return;
 if(pendingWithdrawalRequest.owner!==currentCustomerId){
  lockWithdrawalFields(true);
  $('submitWithdrawalBtn').disabled=true;
  $('withdrawalMessage').textContent='အခြားအကောင့်တစ်ခု၏ မပြီးဆုံးသေးသော Withdrawal Request ရှိနေပါသည်။ မူလအကောင့်သို့ ပြန်ဝင်ပြီး Request ကို အရင်အတည်ပြုပါ။';
  return;
 }
 const p=pendingWithdrawalRequest.payload;
 withdrawalForm.elements.amount.value=String(p.amount);
 withdrawalForm.elements.payment_method.value=p.payment_method;
 withdrawalForm.elements.account_name.value=p.account_name;
 withdrawalForm.elements.account_number.value=p.account_number;
 lockWithdrawalFields(true);
 $('withdrawalMessage').textContent='မပြီးဆုံးသေးသော Request တစ်ခုကို ပြန်လည်စစ်ဆေးနေပါသည်။ အချက်အလက်များကို မပြောင်းဘဲ အောက်ပါခလုတ်ဖြင့် Request Key အဟောင်းအတိုင်း ပြန်တင်ပါ။ Server က အရင်လက်ခံပြီးသားဖြစ်ပါက ထပ်မံငွေမဖြတ်ဘဲ မူလ Withdrawal ကို ပြန်ပြပါမည်။';
 updateWithdrawalSummary();
}
function updateWithdrawalSummary(){
 const form=$('walletWithdrawalForm');
 if(!form)return;
 const payout=Number(form.elements.amount.value);
 const valid=Number.isSafeInteger(payout)&&payout>0;
 const fee=valid?Number((BigInt(payout)*5n+50n)/100n):0;
 const total=valid?payout+fee:0;
 const enough=valid&&Number.isSafeInteger(total)&&walletBalanceValue>=total;
 const summary=$('withdrawalSummary');
 if(!valid){
  summary.innerHTML='ပမာဏထည့်လိုက်ပါက 5% ဝန်ဆောင်ခနှင့် စုစုပေါင်းဖြတ်မည့်ငွေကို ပြသပါမည်။';
 }else{
  summary.innerHTML='<b>ထုတ်ယူမည့်ငွေ:</b> '+payout.toLocaleString()+' MMK<br>'+
   '<b>ဝန်ဆောင်ခ (5%):</b> '+fee.toLocaleString()+' MMK<br>'+
   '<b>Wallet မှ စုစုပေါင်းဖြတ်မည့်ငွေ:</b> '+total.toLocaleString()+' MMK<br>'+
   '<small>လက်ရှိလက်ကျန်: '+walletBalanceValue.toLocaleString()+' MMK</small><br>'+
   (enough?'<b>ငွေလက်ကျန် လုံလောက်ပါသည်။</b>':'<b class="wallet-warning">သတိပေးချက် — 5% ဝန်ဆောင်ခအပါအဝင် '+total.toLocaleString()+' MMK လိုအပ်ပါသည်။ လက်ကျန်ငွေ မလုံလောက်ပါ။</b>');
 }
 $('submitWithdrawalBtn').disabled=withdrawalSubmitting||
  (pendingWithdrawalRequest?pendingWithdrawalRequest.owner!==currentCustomerId:!enough);
}
async function loadWallet(){
  try{
    const [br,dr,tr,wr,pr]=await Promise.all([
      fetch('/api/customer/wallet',{cache:'no-store'}),
      fetch('/api/customer/wallet/deposits',{cache:'no-store'}),
      fetch('/api/customer/wallet/transactions',{cache:'no-store'}),
      fetch('/api/customer/wallet/withdrawals',{cache:'no-store'}),
      fetch('/api/customer/wallet/payment-settings',{cache:'no-store'})
    ]);
    const [b,d,t,w,p]=await Promise.all([br.json(),dr.json(),tr.json(),wr.json(),pr.json()]);
    if(!br.ok||!dr.ok||!tr.ok||!wr.ok||!pr.ok)
      throw Error(b.error||d.error||t.error||w.error||'Wallet load failed');
    walletPaymentSettings=p;
    walletBalanceValue=Number(b.balance)||0;
    $('walletBalance').textContent=walletBalanceValue.toLocaleString()+' MMK';
    renderWalletPaymentDetails();
    updateWithdrawalSummary();

    const statusColors={Pending:'#d99000',Approved:'#15945b',Completed:'#15945b',Rejected:'#d34b5b'};
    resetRecordPage('walletDeposits',d);
    renderRecordPage('walletDeposits',d,x=>
      '<div class="order-card record-reveal"><b>Deposit #'+Number(x.id)+'</b> — '+
      Number(x.amount).toLocaleString()+' MMK<br>'+
      esc(x.payment_method)+' · <strong class="wallet-status">'+esc(x.status)+'</strong><br>'+
      '<small>'+new Date(x.created_at).toLocaleString()+'</small>'+
      '<br><a href="/api/wallet/deposits/'+Number(x.id)+'/proof" target="_blank" rel="noopener">Screenshot ကြည့်ရန်</a></div>',
      'ငွေဖြည့်မှတ်တမ်း မရှိသေးပါ။'
    );
    resetRecordPage('walletWithdrawals',w);
    renderRecordPage('walletWithdrawals',w,x=>
      '<div class="order-card record-reveal"><b>Withdrawal #'+Number(x.id)+'</b> · '+
      esc(x.payment_method)+'<br>'+
      'ထုတ်ယူငွေ: '+Number(x.payout_amount).toLocaleString()+' MMK<br>'+
      'ဝန်ဆောင်ခ 5%: '+Number(x.fee_amount).toLocaleString()+' MMK<br>'+
      'စုစုပေါင်းဖြတ်ငွေ: '+Number(x.total_debit).toLocaleString()+' MMK<br>'+
      'လက်ခံအကောင့်: '+esc(x.account_name)+' · '+esc(x.account_number)+'<br>'+
      '<strong class="wallet-status">'+esc(x.status)+'</strong><br>'+
      '<small>'+new Date(x.created_at).toLocaleString()+'</small></div>',
      'Withdrawal မှတ်တမ်း မရှိသေးပါ။'
    );
    resetRecordPage('walletTransactions',t);
    renderRecordPage('walletTransactions',t,x=>{
      const labels={
       REFERRAL_BONUS:'Refer Bonus',WITHDRAWAL_DEBIT:'Withdrawal Debit',
       WITHDRAWAL_PAYOUT:'Withdrawal Payout',WITHDRAWAL_FEE:'Withdrawal Fee',
       WITHDRAWAL_REFUND:'Withdrawal Refund'
      };
      const label=labels[x.transaction_type]||x.transaction_type;
      const amount=Number(x.amount).toLocaleString();
      return '<div class="order-card record-reveal"><b>'+esc(label)+'</b> — '+amount+' MMK<br>'+
       esc(x.description||'')+'<br><small>'+new Date(x.created_at).toLocaleString()+'</small></div>';
    },'Transaction မရှိသေးပါ။');
  }catch(e){
    $('walletBalance').textContent='မရရှိနိုင်ပါ';
    $('walletDeposits').textContent=e.message;
    $('walletWithdrawals').textContent=e.message;
  }
}

const withdrawalForm=$('walletWithdrawalForm');
withdrawalForm.elements.amount.addEventListener('input',updateWithdrawalSummary);
function releasePendingWithdrawalAfterDefinitiveRejection(){
 clearPendingWithdrawalRequest();
 lockWithdrawalFields(false);
 $('withdrawalMessage').textContent='ဒီ Request ကို Server က လက်မခံခဲ့ပါ။ အချက်အလက်ပြင်ဆင်ပြီး အသစ်တင်နိုင်ပါပြီ။';
}
withdrawalForm.onsubmit=async e=>{
 e.preventDefault();
 if(withdrawalSubmitting)return;
 const form=e.target;
 let record=pendingWithdrawalRequest;
 let payload;
 if(record){
  if(record.owner!==currentCustomerId||!currentCustomerId){
   $('withdrawalMessage').textContent='မူလအကောင့်ဖြင့် Login ဝင်ပြီးမှ မပြီးဆုံးသေးသော Request ကို ပြန်တင်နိုင်ပါမည်။';
   return;
  }
  payload=record.payload;
 }else{
  const payout=Number(form.elements.amount.value);
  const paymentMethod=form.elements.payment_method.value;
  const accountName=form.elements.account_name.value.trim();
  const accountNumber=form.elements.account_number.value.trim();
  const fee=Number.isSafeInteger(payout)&&payout>0?Number((BigInt(payout)*5n+50n)/100n):0;
  const total=payout+fee;
  if(!currentCustomerId||!Number.isSafeInteger(payout)||payout<1||
     !Number.isSafeInteger(total)||walletBalanceValue<total||
     !['KBZPay','WavePay'].includes(paymentMethod)||
     accountName.length<2||accountName.length>100||
     accountNumber.length<3||accountNumber.length>30){
   $('withdrawalMessage').textContent='ပမာဏ၊ 5% ဝန်ဆောင်ခ၊ လက်ကျန်ငွေနှင့် လက်ခံအကောင့်အချက်အလက်များကို ပြန်စစ်ပါ။';
   updateWithdrawalSummary();
   return;
  }
  payload={amount:payout,payment_method:paymentMethod,account_name:accountName,account_number:accountNumber};
  record={key:crypto.randomUUID(),owner:currentCustomerId,payload};
  if(!savePendingWithdrawalRequest(record)){
   $('withdrawalMessage').textContent='ဒီ Browser Session မှာ Request ကို လုံခြုံစွာမသိမ်းနိုင်ပါ။ Storage ခွင့်ပြုချက်ဖွင့်ပြီးမှ ပြန်တင်ပါ။';
   return;
  }
  lockWithdrawalFields(true);
 }
 const btn=$('submitWithdrawalBtn');
 withdrawalSubmitting=true;
 btn.disabled=true;
 btn.textContent='တင်နေသည်...';
 try{
  await ensureCsrfToken();
  const r=await fetch('/api/customer/wallet/withdrawals',{
   method:'POST',
   headers:{'Content-Type':'application/json','x-csrf-token':csrfToken},
   body:JSON.stringify({
    amount:payload.amount,
    request_key:record.key,
    payment_method:payload.payment_method,
    account_name:payload.account_name,
    account_number:payload.account_number
   })
  });
  const d=await r.json();
  if(!r.ok){
   if(r.status===400)releasePendingWithdrawalAfterDefinitiveRejection();
   throw Error(d.error||'Withdrawal တင်မရပါ။');
  }
  $('withdrawalMessage').textContent='Withdrawal #'+d.withdrawalId+' တင်ပြီးပါပြီ။ ထုတ်ယူငွေ '+Number(d.payoutAmount).toLocaleString()+' MMK၊ ဝန်ဆောင်ခ '+Number(d.feeAmount).toLocaleString()+' MMK။ Admin စစ်ဆေးရန် စောင့်ပါ။';
  clearPendingWithdrawalRequest();
  lockWithdrawalFields(false);
  form.reset();
  await loadWallet();
 }catch(err){
  $('withdrawalMessage').textContent=err.message+(pendingWithdrawalRequest?' — Request အခြေအနေ မသေချာသေးပါက အချက်အလက်မပြောင်းဘဲ တူညီသော Request ကို ပြန်တင်ပါ။':'');
  await loadWallet();
 }finally{
  withdrawalSubmitting=false;
  btn.textContent='SUBMIT WITHDRAWAL / ငွေထုတ်တင်မည်';
  updateWithdrawalSummary();
 };
};

$('refreshWallet').onclick=loadWallet;


document.querySelectorAll('[data-wallet-amount]').forEach(btn=>{
  btn.addEventListener('click',()=>{
    const input=document.querySelector('#walletDepositForm [name="amount"]');
    input.value=btn.dataset.walletAmount;
    document.querySelectorAll('[data-wallet-amount]').forEach(b=>b.classList.remove('active'));
    btn.classList.add('active');
  });
});
document.querySelectorAll('.wallet-pay-card input').forEach(input=>{
  input.addEventListener('change',()=>{
    document.querySelectorAll('.wallet-pay-card').forEach(card=>card.classList.remove('selected'));
    input.closest('.wallet-pay-card').classList.add('selected');
    renderWalletPaymentDetails();
  });
});

$('walletDepositForm').onsubmit=async e=>{
  e.preventDefault();
  const form=e.target;
  const amount=Number(form.elements.amount.value);
  if(!Number.isSafeInteger(amount)||amount<5000||amount>1000000){
    $('walletMessage').textContent='5,000 မှ 1,000,000 MMK အတွင်း ထည့်ပါ။';
    return;
  }
  try{
    await ensureCsrfToken();
    const r=await fetch('/api/customer/wallet/deposits',{
      method:'POST',
      headers:{'x-csrf-token':csrfToken},
      body:new FormData(form)
    });
    const d=await r.json();
    if(!r.ok)throw Error(d.error||'Deposit တင်မရပါ။');
    $('walletMessage').textContent='Deposit #'+d.depositId+' တင်ပြီးပါပြီ။ Admin အတည်ပြုရန် စောင့်ပါ။';
    form.reset();
    await loadWallet();
  }catch(x){
    $('walletMessage').textContent=x.message;
  }
};

let knownOrderStatuses=null;


async function loadMyOrders(){
  const el=$('myOrders');
  try{
    const r=await fetch('/api/customer/orders',{cache:'no-store'});
    const a=await r.json();
    if(!r.ok)throw Error(a.error||'မရပါ');

    $('totalOrders').textContent=a.length;
    $('completedOrders').textContent=a.filter(o=>['Completed','Approved'].includes(String(o.status||''))).length;
    $('orderNotification').hidden=true;

    if(!a.length){
      el.textContent='အော်ဒါမှတ်တမ်း မရှိသေးပါ။';
      return;
    }

    resetRecordPage('myOrders',a);
    renderRecordPage('myOrders',a,o=>{
      const status=o.status==='Approved'?'Completed':(o.status||'Pending');
      const statusClass=({Pending:'pending',Processing:'processing',Completed:'completed',Rejected:'rejected'})[status]||'unknown';
      return '<div class="order-card record-reveal"><div class="order-top"><span class="order-id">Order #'+
      Number(o.id)+'</span><span class="order-status order-status--'+statusClass+'">'+esc(status)+'</span></div><b>'+
      esc(o.game_name)+'</b><br>'+esc(o.package_name)+'<br><span class="order-price">'+
      Number(o.price).toLocaleString()+' MMK</span><br>Player ID: '+esc(o.player_id)+
      (o.server_id?'<br>Server ID: '+esc(o.server_id):'')+'<br><small>'+
      new Date(o.created_at).toLocaleString()+'</small></div>';
    },
      'အော်ဒါမှတ်တမ်း မရှိသေးပါ။'
    );
  }catch(e){
    el.textContent=e.message;
  }
}

$('refreshOrders').onclick=loadMyOrders;

$('logoutBtn').onclick=async()=>{
  try{
    await ensureCsrfToken();
    const r=await fetch('/api/customer/logout',{method:'POST',headers:{'x-csrf-token':csrfToken}});
    const d=await r.json();
    if(!r.ok)throw Error(d.error||'Logout မအောင်မြင်ပါ');
    csrfToken='';
    $('accountMember').hidden=true;
    $('accountGuest').hidden=false;
    $('myOrders').innerHTML='';
    knownOrderStatuses=null;
    $('orderNotification').hidden=true;
    accountMsg('Logout လုပ်ပြီးပါပြီ။',true);
    await loadCustomer();
  }catch(e){accountMsg(e.message)}
};


function showWalletView(view='home'){
  const views={home:$('walletHomeView'),deposit:$('walletDepositView'),withdraw:$('walletWithdrawalView'),activity:$('walletActivityView')};
  Object.entries(views).forEach(([key,el])=>{if(el)el.hidden=key!==view;});
  if(view==='deposit')loadWallet();
  if(view==='withdraw')loadWallet();
  if(view==='activity')loadWallet();
  window.scrollTo({top:0,behavior:'smooth'});
}
document.querySelectorAll('[data-wallet-view]').forEach(button=>{
  button.addEventListener('click',()=>showWalletView(button.dataset.walletView));
});

function showAppPage(page,fromPop=false){
  if(!fromPop){
    const state={mmCustomer:true,page,detailGameId:null};
    if(history.state?.mmCustomer)history.pushState(state,'','#'+page);
    else history.replaceState(state,'','#'+page);
  }
  const home=$('homePage');
  const account=$('accountSection');
  const catalog=$('gameCatalogSection');
  const detail=$('gameDetailSection');
  home.hidden=page!=='home';
  account.classList.toggle('app-hidden',!['account','wallet','orders'].includes(page));
  const refer=$('referSection');
  refer.hidden=page!=='refer';
  catalog.hidden=page!=='games';
  if(page!=='games')detail.hidden=true;

  const guest=$('accountGuest');
  const member=$('accountMember');
  const loggedIn=!member.hidden;

  // Account sub-sections remain in the same DOM so existing functions keep working.
  const profile=account.querySelector('.profile-panel');
  const stats=$('accountStats');
  const wallet=$('walletSection');
  const orderHeading=account.querySelector('.orders-heading');
  const notification=$('orderNotification');
  const orders=$('myOrders');
  const logout=$('logoutBtn');
  const linkGoogle=$('linkGoogleBtn');
  const title=account.querySelector('.section-title');
  const note=account.querySelector(':scope > .note');

  if(page==='wallet'||page==='orders'){
    if(title)title.classList.add('app-hidden');
    if(note)note.classList.add('app-hidden');
    guest.classList.add('app-hidden');
    if(profile)profile.classList.add('app-hidden');
    if(stats)stats.classList.add('app-hidden');
    wallet.classList.toggle('app-hidden',page!=='wallet');
    if(orderHeading)orderHeading.classList.toggle('app-hidden',page!=='orders');
    notification.classList.toggle('app-hidden',page!=='orders');
    orders.classList.toggle('app-hidden',page!=='orders');
    logout.classList.toggle('app-hidden',page==='wallet');
    linkGoogle.classList.add('app-hidden');

    if(!loggedIn){guest.classList.remove('app-hidden');}
    if(page==='wallet'&&loggedIn)loadWallet();
    if(page==='orders'&&loggedIn)loadMyOrders();
  }else{
    if(title)title.classList.remove('app-hidden');
    if(note)note.classList.remove('app-hidden');
    guest.classList.remove('app-hidden');
    if(profile)profile.classList.remove('app-hidden');
    if(stats)stats.classList.remove('app-hidden');
    wallet.classList.remove('app-hidden');
    if(orderHeading)orderHeading.classList.remove('app-hidden');
    notification.classList.remove('app-hidden');
    orders.classList.remove('app-hidden');
    logout.classList.remove('app-hidden');
    linkGoogle.classList.remove('app-hidden');
  }
  if(page==='refer'){
    const code=$('myReferralCode')?.textContent||'—';
    $('referPageCode').textContent=code;
    if(loggedIn)loadCustomerRankings('daily');
    else $('rankingMessage').textContent='Ranking ကြည့်ရန် Login ဝင်ပါ။';
  }
  document.querySelectorAll('#bottomNavigation button').forEach(b=>
    b.classList.toggle('active',b.dataset.page===page)
  );
  window.scrollTo({top:0,behavior:'smooth'});
}
document.querySelectorAll('#bottomNavigation button').forEach(b=>
  b.addEventListener('click',()=>showAppPage(b.dataset.page))
);
window.addEventListener('popstate',e=>{
  const state=e.state;
  if(!state?.mmCustomer){
    $('gameDetailSection').hidden=true;
    showAppPage('home',true);
    return;
  }
  showAppPage(state.page||'home',true);
  if(state.detailGameId)openGameDetail(state.detailGameId,true);
  else $('gameDetailSection').hidden=true;
});
$('viewAllGames').onclick=()=>showAppPage('games');
$('heroExploreGames').onclick=()=>showAppPage('games');

const googleResult=new URLSearchParams(location.search).get("google");
const landingPage=googleResult?"account":"home";
history.replaceState({mmCustomer:true,page:landingPage,detailGameId:null},'',location.pathname+"#"+landingPage);
showAppPage(landingPage,true);
Promise.allSettled([ensureCsrfToken(),loadCustomerAuthMode()]).then(async()=>{
 await loadCustomer();
 const messages={success:"Google Login အောင်မြင်ပါပြီ။",existing_email:"ဒီ Email နဲ့ Account ရှိပြီးသားပါ။ Email/Password နဲ့ Login ဝင်ပြီး Link Google နှိပ်ပါ။",link_conflict:"Google Account နဲ့ Website Email မကိုက်ညီပါ။ မူလ Email နဲ့ ပြန်စစ်ပါ။",invalid_referral:"Referral Code မတွေ့ပါ။ ပြန်စစ်ပါ။",cancelled:"Google Login ဖျက်သိမ်းခဲ့ပါသည်။",invalid:"Google Login အချိန်ကျော်သွားပါသည်။ ပြန်စမ်းပါ။",failed:"Google Login မအောင်မြင်ပါ။ ပြန်စမ်းပါ။",unavailable:"Google Login ခေတ္တမရနိုင်ပါ။"};
 if(googleResult)accountMsg(messages[googleResult]||messages.failed,googleResult==="success");
});
loadCatalog();

/* ===== MM GAME STORE MENU + THEME CONTROLS ===== */
(()=>{
 const menu=$('sideMenu');
 const backdrop=$('menuBackdrop');
 const openMenu=()=>{
   menu.classList.add('open');
   menu.setAttribute('aria-hidden','false');
   backdrop.hidden=false;
 };
 const closeMenu=()=>{
   menu.classList.remove('open');
   menu.setAttribute('aria-hidden','true');
   backdrop.hidden=true;
 };
 $('menuToggle').addEventListener('click',openMenu);
 $('menuClose').addEventListener('click',closeMenu);
 backdrop.addEventListener('click',closeMenu);
 document.querySelectorAll('[data-menu-page]').forEach(button=>{
   button.addEventListener('click',()=>{
     closeMenu();
     showAppPage(button.dataset.menuPage);
   });
 });
 document.addEventListener('keydown',event=>{
   if(event.key==='Escape')closeMenu();
 });

 document.querySelectorAll('[data-store-year]').forEach(el=>el.textContent=String(new Date().getFullYear()));
 const themeButton=$('themeToggle');
 let savedTheme='dark';
 try{savedTheme=localStorage.getItem('mmgs-theme')||'dark';}catch(e){}
 const applyTheme=theme=>{
   document.body.classList.toggle('light-theme',theme==='light');
   const themeColor=document.querySelector('meta[name="theme-color"]');
   if(themeColor)themeColor.content=theme==='light'?'#f4f9ff':'#071426';
   themeButton.textContent=theme==='light'?'🌙':'☀️';
   themeButton.setAttribute('aria-label',theme==='light'?'Switch to dark theme':'Switch to light theme');
   try{localStorage.setItem('mmgs-theme',theme);}catch(e){}
 };
 applyTheme(savedTheme==='light'?'light':'dark');
 themeButton.addEventListener('click',()=>{
   applyTheme(document.body.classList.contains('light-theme')?'dark':'light');
 });
})();



// Replace unavailable game icon images with a visual fallback without inline handlers.
document.addEventListener('error',event=>{
  const image=event.target;
  if(image instanceof HTMLImageElement && image.classList.contains('game-icon-image')) {
    const fallback=document.createElement('span');
    fallback.className='game-fallback-icon';
    fallback.textContent='🎮';
    image.replaceWith(fallback);
  }
},true);
