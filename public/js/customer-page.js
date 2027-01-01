const icons=[
"https://play-lh.googleusercontent.com/Bi6Ci1rk-szbr2-zaiy1ERCwgf6ndaNX81btfma8JurIMAg-_E5erEHGT2E5U6pyRCGSaV0091Kdt6tOboL9t9Y=w240-h240",
"https://play-lh.googleusercontent.com/Se7jR6A5R0Mk9ClaIguf46yi2K3k32JsqKb3gAtrktIh3JwnFfxrQRmG9GLvdMpbxbMrReUOxzDkStxGxNo-5Q=w240-h240",
"https://play-lh.googleusercontent.com/zBZFC5bBo8gb9FvOzYuX-DkbYq6Pvu6wE1ZRg-LfAPGNF-8rved7az02rHsStrU_dq-zsmkq6iIyIJzh3iciSg=w240-h240",
"https://play-lh.googleusercontent.com/hEm5NVeEv7UfFJaK8GZdfWe7p3DB_VvYx57qIEHbR0tMV_NToziH0Vbgd6CxLiWF-iURpAe-jsC_UGUDt0diPQ=w240-h240",
"https://play-lh.googleusercontent.com/JeXWmt6zPqeb8KtLnULXWpYG9l6syolkbks5N2T4RX2D5vAqSnrnVG0nY4aN0ZqpgJezfruup_naTlXU3osuow=w240-h240",
"https://play-lh.googleusercontent.com/YQqyKaXX-63krqsfIzUEJWUWLINxcb5tbS6QVySdxbS7eZV7YB2dUjUvX27xA0TIGtfxQ5v-tQjwlT5tTB-O=w240-h240",
"https://play-lh.googleusercontent.com/hnnIRd5AAf7T2gWzwki00aA9aWMX9JUbr8N42WjGqSVEq36Ey5_T0GCvyekeBkn_rSknR3vXvF4zTkZh4j-KRw=w240-h240"
];
let games=[],packages=[],selectedGame='';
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
const data=await r.json();games=data.games;packages=data.packages;
$('games').innerHTML=games.map(g=>`<div class="game" data-id="${g.id}">${icons[Number(g.id)-1]?`<img src="${icons[Number(g.id)-1]}" alt="" class="game-icon-image">`:'<span class="game-fallback-icon">🎮</span>'}<b>${esc(g.name)}</b></div>`).join('');
$('gameSelect').innerHTML='<option value="">ဂိမ်းရွေးပါ / Select game</option>'+games.map(g=>`<option value="${g.id}">${esc(g.name)}</option>`).join('');
$('games').querySelectorAll('.game').forEach(el=>el.onclick=()=>openGameDetail(el.dataset.id));
$('homeGames').innerHTML=games.slice(0,4).map(g=>`<div class="game" data-id="${g.id}">${icons[Number(g.id)-1]?`<img src="${icons[Number(g.id)-1]}" alt="" class="game-icon-image">`:'<span class="game-fallback-icon">🎮</span>'}<b>${esc(g.name)}</b></div>`).join('');
$('homeGames').querySelectorAll('.game').forEach(el=>el.onclick=()=>{showAppPage('games');openGameDetail(el.dataset.id)});

if(!games.length)showCatalogMessage('လောလောဆယ် ရွေးချယ်နိုင်တဲ့ ဂိမ်း မရှိသေးပါ။ / No games available yet.');
$('gameSelect').onchange=()=>chooseGame($('gameSelect').value);
}catch(e){showCatalogMessage('ဂိမ်းစာရင်းကို ရယူမရပါ။ ပြန်ဖွင့်ကြည့်ပါ။ / Could not load games. Please reload.')}
}
function chooseGame(id){
selectedGame=String(id);
const selectedGameInfo=games.find(g=>String(g.id)===selectedGame);
const playerRequired=selectedGameInfo?.player_id_required!==false;
const serverRequired=selectedGameInfo?.server_id_required===true;
const serverType=selectedGameInfo?.server_input_type==='select'?'select':'text';
const serverOptions=Array.isArray(selectedGameInfo?.server_options)?selectedGameInfo.server_options:[];
$('playerIdLabel').hidden=!playerRequired;
$('playerIdInput').hidden=!playerRequired;
$('playerIdInput').required=playerRequired;
$('serverIdField').hidden=!serverRequired;
$('serverIdLabel').textContent=selectedGameInfo?.server_label||'Server ID / ဆာဗာ ID';
$('serverIdInput').hidden=serverType!=='text';
$('serverIdInput').required=serverRequired&&serverType==='text';
$('serverIdSelect').hidden=serverType!=='select';
$('serverIdSelect').required=serverRequired&&serverType==='select';
$('serverIdSelect').innerHTML='<option value="">Server ရွေးပါ / Select server</option>'+serverOptions.map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
$('serverIdInput').value='';
$('serverIdSelect').value='';
$('gameSelect').value=selectedGame;
$('games').querySelectorAll('.game').forEach(el=>el.classList.toggle('active',el.dataset.id===selectedGame));
const list=packages.filter(p=>String(p.game_id)===selectedGame);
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
const packageVisual=packageVisuals[selectedGame]||{icon:'🎮',label:'GAME PACKAGE'};
$('packageCards').innerHTML=list.map(p=>{
 const qty=Number((p.title.match(/[\d,]+/)||[])[0]?.replace(/,/g,''))||0;
 const imageSizeClass=qty>=1000?'currency-image--large':qty>=500?'currency-image--medium':'currency-image--small';
 const image=currencyImages[selectedGame]
  ? '<img class="currency-image '+imageSizeClass+'" src="/images/currency/'+currencyImages[selectedGame]+'" alt="'+packageVisual.label+'" loading="lazy">'
  : '<div class="package-art-placeholder">'+packageVisual.icon+'<small>'+packageVisual.label+'</small></div>';
 return '<button type="button" class="package-card" data-package-id="'+p.id+'">'+
  '<div class="package-art">'+image+
   '<div class="package-overlay"><div class="package-name">'+esc(p.title)+'</div>'+
   '<div class="package-price">'+Number(p.price).toLocaleString()+' MMK</div></div></div>'+
  '<div class="package-meta"><small class="package-currency">'+packageVisual.label+'</small>'+
  '<span class="package-hint">ရွေးချယ်ရန် / Select</span></div></button>';
}).join('');
$('packageCards').querySelectorAll('.package-card').forEach(card=>{
 card.addEventListener('click',()=>{
  $('packageSelect').value=card.dataset.packageId;
  $('packageCards').querySelectorAll('.package-card').forEach(c=>{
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
$('backToGames').onclick=()=>{
if(history.state?.mmCustomer)history.back();
else{$('gameDetailSection').hidden=true;showAppPage('games');}
};

$('orderForm').onsubmit=async e=>{
e.preventDefault();

try{
const auth=await fetch('/api/customer/me');
const user=await auth.json();

if(!user.loggedIn){
 showAppPage('account');
 $('accountGuest').hidden=false;
 accountMode('register');
 accountMsg('Order တင်ရန် Account ဖွင့်ပါ။ Account ရှိပြီးသားဆိုရင် Login ဝင်နိုင်ပါတယ်။');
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

const requestKey=getOrderRequestKey(data);
const r=await fetch('/api/orders',{
 method:'POST',
 headers:{
  'Content-Type':'application/json',
  'x-csrf-token':csrfToken,
  'Idempotency-Key':requestKey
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
clearOrderRequestKey();
msg.textContent='အော်ဒါတင်ခြင်း အောင်မြင်ပါသည်။';

form.reset();
$('gameSelect').value=selectedGame;
$('serverIdInput').value='';
$('serverIdSelect').value='';
$('packageSelect').selectedIndex=0;
$('packageCards').querySelectorAll('.package-card').forEach(c=>{c.classList.remove('selected');c.querySelector('.package-hint').textContent='ရွေးချယ်ရန် / Select'});

await loadWallet();
await loadMyOrders();

}catch(err){
msg.hidden=false;
msg.classList.remove('message--success');
msg.classList.add('message--error');
msg.textContent=err.message;
}finally{
btn.disabled=false;
btn.textContent='အော်ဒါတင်မည် / SUBMIT ORDER';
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
  if(!r.ok)throw Error(d.error||'လုပ်ဆောင်မရပါ');
  if(d.csrfToken)csrfToken=d.csrfToken;
  return d;
}
function accountMode(m){$('loginForm').hidden=m!=='login';$('registerForm').hidden=m!=='register';$('accountMessage').hidden=true}
$('showLogin').onclick=()=>accountMode('login');
$('showRegister').onclick=()=>accountMode('register');
$('loginForm').onsubmit=async e=>{e.preventDefault();try{await accountPost('/api/customer/login',Object.fromEntries(new FormData(e.target)));e.target.reset();accountMsg('Login အောင်မြင်ပါပြီ။',true);await loadCustomer()}catch(x){accountMsg(x.message)}};
$('registerForm').onsubmit=async e=>{e.preventDefault();try{await accountPost('/api/customer/register',Object.fromEntries(new FormData(e.target)));e.target.reset();accountMsg('Account ဖွင့်ပြီးပါပြီ။',true);await loadCustomer()}catch(x){accountMsg(x.message)}};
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

    if(d.loggedIn){
      $('accountWelcome').textContent='မင်္ဂလာပါ၊ '+d.customer.username; $('myReferralCode').textContent=d.customer.referral_code||'—';
      Promise.allSettled([loadMyOrders(),loadWallet()]);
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

async function loadWallet(){
 try{
  const [br,dr,tr,pr,wr]=await Promise.all([
   fetch('/api/customer/wallet',{cache:'no-store',credentials:'same-origin'}),
   fetch('/api/customer/wallet/deposits',{cache:'no-store',credentials:'same-origin'}),
   fetch('/api/customer/wallet/transactions',{cache:'no-store',credentials:'same-origin'}),
   fetch('/api/customer/wallet/payment-settings',{cache:'no-store',credentials:'same-origin'}),
   fetch('/api/customer/wallet/withdrawals',{cache:'no-store',credentials:'same-origin'})
  ]);
  const [b,d,t,p,w]=await Promise.all([br.json(),dr.json(),tr.json(),pr.json(),wr.json()]);
  walletPaymentSettings=p;renderWalletPaymentDetails();
  if(!br.ok||!dr.ok||!tr.ok||!pr.ok||!wr.ok)throw Error(b.error||d.error||t.error||p.error||w.error||'Wallet load failed');
  $('walletBalance').textContent=Number(b.balance).toLocaleString()+' MMK';
  const statusClasses={Pending:'pending',Approved:'completed',Completed:'completed',Rejected:'rejected'};
  resetRecordPage('walletDeposits',d);
  renderRecordPage('walletDeposits',d,x=>'<div class="order-card record-reveal"><b>Deposit #'+Number(x.id)+'</b> — '+Number(x.amount).toLocaleString()+' MMK<br>'+esc(x.payment_method)+' · <strong class="wallet-status wallet-status--'+(statusClasses[x.status]||'unknown')+'">'+esc(x.status)+'</strong><br><small>'+new Date(x.created_at).toLocaleString()+'</small><br><a href="/api/wallet/deposits/'+Number(x.id)+'/proof" target="_blank" rel="noopener">Screenshot ကြည့်ရန်</a></div>','ငွေဖြည့်မှတ်တမ်း မရှိသေးပါ။');
  resetRecordPage('walletTransactions',t);
  renderRecordPage('walletTransactions',t,x=>{
   const isReferral=x.transaction_type==='REFERRAL_BONUS',label=isReferral?'Refer Bonus':x.transaction_type;
   const amount=(isReferral?'+':'')+Number(x.amount).toLocaleString();
   return '<div class="order-card record-reveal"><b>'+label+'</b> — '+amount+' MMK<br>'+esc(x.description||'')+'<br><small>'+new Date(x.created_at).toLocaleString()+'</small></div>';
  },'Transaction မရှိသေးပါ။');
  resetRecordPage('walletWithdrawals',w);
  renderRecordPage('walletWithdrawals',w,item=>'<div class="order-card record-reveal"><b>Withdrawal #'+Number(item.id)+'</b> — '+Number(item.amount).toLocaleString()+' MMK<br>Fee: '+Number(item.fee_amount).toLocaleString()+' MMK · Held: '+Number(item.held_amount).toLocaleString()+' MMK<br>'+esc(item.payment_method||'မသတ်မှတ်ထား')+' · '+esc(item.phone_number)+' · '+esc(item.account_name)+'<br>Status: <b>'+esc(item.status)+'</b>'+(item.rejection_reason?'<br>အကြောင်းရင်း: '+esc(item.rejection_reason):'')+'<br><small>'+new Date(item.created_at).toLocaleString()+'</small></div>','Withdrawal မှတ်တမ်း မရှိသေးပါ။');
 }catch(e){$('walletBalance').textContent='မရရှိနိုင်ပါ';$('walletMessage').textContent=e.message;}
}
$('refreshWallet').onclick=loadWallet;
const withdrawalAmountInput=document.querySelector('#walletWithdrawForm [name="amount"]');
function updateWithdrawalFeePreview(){
 const raw=String(withdrawalAmountInput.value);
 if(!/^[1-9][0-9]{0,11}$/.test(raw)){$('withdrawFeePreview').textContent='Fee 5%: 0 MMK · စုစုပေါင်းထိန်းမည့်ငွေ: 0 MMK';return;}
 const amount=BigInt(raw),fee=(amount*5n+99n)/100n;
 $('withdrawFeePreview').textContent='Fee 5%: '+fee.toLocaleString()+' MMK · စုစုပေါင်းထိန်းမည့်ငွေ: '+(amount+fee).toLocaleString()+' MMK';
}
withdrawalAmountInput.addEventListener('input',updateWithdrawalFeePreview);
let withdrawalKeyFallback=null,withdrawalPayloadFallback=null;
const orderKeyStorage="mmgs:wallet-order:pending";
let orderKeyFallback=null,orderPayloadFallback=null;
function getOrderRequestKey(payload){
 const serialized=JSON.stringify(payload);
 try{
  const saved=JSON.parse(sessionStorage.getItem(orderKeyStorage)||"null");
  if(saved&&saved.payload===serialized&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.key))return saved.key;
  const key=crypto.randomUUID();sessionStorage.setItem(orderKeyStorage,JSON.stringify({payload:serialized,key}));return key;
 }catch{
  if(orderKeyFallback&&orderPayloadFallback===serialized)return orderKeyFallback;
  orderPayloadFallback=serialized;orderKeyFallback=crypto.randomUUID();return orderKeyFallback;
 }
}
function clearOrderRequestKey(){
 orderKeyFallback=null;orderPayloadFallback=null;
 try{sessionStorage.removeItem(orderKeyStorage);}catch{}
}
const withdrawalKeyStorage="mmgs:wallet-withdrawal:pending";
function getWithdrawalRequestKey(payload){
 try{
  const saved=JSON.parse(sessionStorage.getItem(withdrawalKeyStorage)||"null");
  if(saved&&saved.payload===payload&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.key))return saved.key;
  const key=crypto.randomUUID();sessionStorage.setItem(withdrawalKeyStorage,JSON.stringify({payload,key}));return key;
 }catch{
  if(withdrawalKeyFallback&&withdrawalPayloadFallback===payload)return withdrawalKeyFallback;
  withdrawalPayloadFallback=payload;withdrawalKeyFallback=crypto.randomUUID();return withdrawalKeyFallback;
 }
}
function clearWithdrawalRequestKey(){
 withdrawalKeyFallback=null;withdrawalPayloadFallback=null;
 try{sessionStorage.removeItem(withdrawalKeyStorage);}catch{}
}
$('walletWithdrawForm').onsubmit=async event=>{
 event.preventDefault();const form=event.target,button=form.querySelector('button[type="submit"]'),raw=String(form.elements.amount.value);
 if(!/^[1-9][0-9]{0,6}$/.test(raw)||BigInt(raw)<5000n||BigInt(raw)>1000000n){$('withdrawalMessage').textContent='ငွေထုတ်ပမာဏကို 5,000 မှ 1,000,000 MMK အတွင်း ထည့်ပါ။';return;}
 if(button.disabled)return;
 const amount=BigInt(raw),fee=(amount*5n+99n)/100n,total=amount+fee;
 if(!confirm('ထုတ်ယူမည့်ပမာဏ '+amount.toLocaleString()+' MMK + Fee '+fee.toLocaleString()+' MMK = စုစုပေါင်း '+total.toLocaleString()+' MMK ကို Wallet မှ ယာယီထိန်းမည်။ ဆက်လုပ်မလား?'))return;
 button.disabled=true;button.textContent='တင်နေပါသည်…';
 try{
  await ensureCsrfToken();
  const payload=new URLSearchParams(new FormData(form));
  const requestKey=getWithdrawalRequestKey(payload.toString());
  const response=await fetch('/api/customer/wallet/withdrawals',{method:'POST',credentials:'same-origin',headers:{'x-csrf-token':csrfToken,'Idempotency-Key':requestKey},body:payload});
  const data=await response.json();if(!response.ok)throw Error(data.error||'Withdrawal request မအောင်မြင်ပါ။');
  clearWithdrawalRequestKey();
  $('withdrawalMessage').textContent='Withdrawal #'+data.withdrawalId+' တင်ပြီးပါပြီ။ Admin စစ်ဆေးရန် စောင့်ပါ။';
  form.reset();updateWithdrawalFeePreview();await loadWallet();
 }catch(error){$('withdrawalMessage').textContent=error.message;}
 finally{button.disabled=false;button.textContent='SUBMIT WITHDRAWAL / ငွေထုတ်တင်မည်';}
};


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

history.replaceState({mmCustomer:true,page:'home',detailGameId:null},'','#home');
showAppPage('home',true);
ensureCsrfToken()
  .then(()=>loadCustomer())
  .catch(e=>{
    console.error('CSRF preload failed:',e);
    loadCustomer();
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



// Hide broken game icon images without inline onerror attributes.
document.addEventListener('error',event=>{
  const image=event.target;
  if(image instanceof HTMLImageElement && image.classList.contains('game-icon-image')) image.hidden=true;
},true);
