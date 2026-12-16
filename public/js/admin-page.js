const $=id=>document.getElementById(id);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let csrfToken='';
// Delegated event listeners for CSP-safe static admin markup.
document.addEventListener('click', event => {
 const el=event.target.closest('[data-admin-action]'); if(!el)return;
 const action=el.dataset.adminAction, value=el.dataset.adminValue;
 switch(action){
 case 'page': showAdminPage(value,el.dataset.adminTrigger==='true'?el:null); break;
 case 'refresh': loadAll(); break; case 'logout': logout(); break; case 'back-games': backToAdminGames(); break;
 case 'owner-tab': showOwnerTab(value,el); break; case 'owner-connect': connectOwnerControlCenter(); break;
 case 'save-wallet-settings': saveWalletPaymentSettings(); break; case 'wallet-filter': filterWallet(value,el); break;
 case 'wallet-history-page': changeWalletHistoryPage(Number(value)); break; case 'supplier-close': closeSupplierDetail(); break;
 case 'supplier-tab': showSupplierTab(value,el); break; case 'supplier-cost-refresh': loadSupplierCostChanges(); break;
 case 'store-price-refresh': loadStorePackagePriceChanges(); break; case 'manual-price-refresh': loadManualPackagePriceChanges(); break;
 case 'pricing-history-refresh': loadPricingSettingsHistory(); break; case 'customer-close': closeCustomerDetail(); break;
 case 'orders-filter': filterOrders(value,el); break;
 case 'customer-detail': openCustomerDetail(Number(el.dataset.adminId)); break; case 'customer-page': changeCustomerPage(Number(el.dataset.adminStep)); break;
 case 'review-deposit': reviewWalletDeposit(Number(el.dataset.adminId),el.dataset.adminStatus); break; case 'review-withdrawal': reviewWalletWithdrawal(Number(el.dataset.adminId),el.dataset.adminStatus); break;
 case 'preview-next-supplier': previewNextSupplier(Number(el.dataset.adminId)); break; case 'reconcile-supplier-attempt': reconcileSupplierAttempt(Number(el.dataset.adminOrderId),Number(el.dataset.adminAttemptId),Number(el.dataset.adminAttemptNumber)); break;
 case 'poll-supplier-attempt': pollSupplierAttemptStatusFromUi(Number(el.dataset.adminOrderId),Number(el.dataset.adminAttemptId),Number(el.dataset.adminAttemptNumber),el); break;
 case 'supplier-check-balance': checkSupplierBalance(el); break; case 'supplier-sync-catalog': syncSupplierCatalogFromUi(el); break; case 'supplier-validate-player': validateSupplierPlayerFromUi(el); break;
 case 'toggle-supplier-status': toggleSupplierStatus(); break; case 'save-source-game': saveSupplierSourceGame(); break; case 'reset-source-game': resetSupplierSourceGame(); break;
 case 'edit-source-game': editSupplierSourceGame(Number(el.dataset.adminId)); break; case 'delete-source-game': deleteSupplierSourceGame(Number(el.dataset.adminId)); break;
 case 'save-source-package': saveSupplierSourcePackage(); break; case 'reset-source-package': resetSupplierSourcePackage(); break; case 'edit-source-package': editSupplierSourcePackage(Number(el.dataset.adminId)); break; case 'delete-source-package': deleteSupplierSourcePackage(Number(el.dataset.adminId)); break;
 case 'save-game-mapping': saveSupplierGameMapping(); break; case 'reset-game-mapping': resetSupplierGameForm(); break; case 'select-game-mapping': selectSupplierGameForMapping(Number(el.dataset.adminId)); break; case 'edit-game-mapping': editSupplierGameMapping(Number(el.dataset.adminId)); break; case 'delete-game-mapping': deleteSupplierGameMapping(Number(el.dataset.adminId)); break;
 case 'save-package-mapping': saveSupplierPackageMapping(); break; case 'reset-package-mapping': resetSupplierPackageForm(); break; case 'select-package-mapping': selectSupplierPackageForMapping(Number(el.dataset.adminId)); break; case 'edit-package-mapping': editSupplierPackageMapping(Number(el.dataset.adminId)); break; case 'delete-package-mapping': deleteSupplierPackageMapping(Number(el.dataset.adminId)); break;
 case 'open-admin-game': openAdminGame(Number(el.dataset.adminId)); break; case 'review-store-package': reviewSupplierStorePackage(Number(el.dataset.adminId)); break; case 'open-supplier-detail': openSupplierDetail(Number(el.dataset.adminId)); break;
 case 'edit-store-package': editPackage(Number(el.dataset.adminId),el.dataset.adminTitle,Number(el.dataset.adminPriceUsd)); break; case 'toggle-store-package': togglePackage(Number(el.dataset.adminId),el.dataset.adminActive==='true'); break;
 }
});
document.addEventListener('keydown', event => { if((event.key==='Enter'||event.key===' ')&&event.target.closest('[data-admin-keyboard]')){event.preventDefault();event.target.closest('[data-admin-keyboard]').click();} });
document.addEventListener('input', event => { const el=event.target.closest('[data-admin-input]'); if(!el)return; if(el.dataset.adminInput==='wallet-history-search')walletHistorySearchChanged(); if(el.dataset.adminInput==='customer-search')customerSearchChanged(); if(el.dataset.adminInput==='supplier-game-search')renderSupplierGameResults(); if(el.dataset.adminInput==='supplier-package-search')renderSupplierPackageResults(); });
document.addEventListener('change', event => { const el=event.target.closest('[data-admin-change]'); if(!el)return; if(el.dataset.adminChange==='wallet-history-type')loadWalletHistory(1); if(el.dataset.adminChange==='supplier-cost-filter')renderSupplierCostChanges(); if(el.dataset.adminChange==='order-status')updateStatus(Number(el.dataset.adminId),el.value); if(el.dataset.adminChange==='supplier-game-catalog')selectSupplierGameCatalogForMapping(); if(el.dataset.adminChange==='supplier-game-filter')renderSupplierGameResults(); if(el.dataset.adminChange==='supplier-package-catalog')selectSupplierPackageCatalogForMapping(); if(el.dataset.adminChange==='supplier-package-game-filter'||el.dataset.adminChange==='supplier-package-filter')renderSupplierPackageResults(); });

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
async function api(url,options={}){
 const method=(options.method||'GET').toUpperCase();
 const headers={'Content-Type':'application/json',...(options.headers||{})};
 if(!['GET','HEAD','OPTIONS'].includes(method)){
  await ensureCsrfToken();
  headers['x-csrf-token']=csrfToken;
 }
 const r=await fetch(url,{...options,headers,credentials:'same-origin'});
 let d={};try{d=await r.json()}catch{}
 if(!r.ok)throw Error(d.error||'လုပ်ဆောင်မှု မအောင်မြင်ပါ');
 if(d.csrfToken)csrfToken=d.csrfToken;
 return d;
}

async function loadSalesReport(){
  const box=document.getElementById('salesSummary');
  const daily=document.getElementById('dailySales');
  const gameSales=document.getElementById('gameSales');
  try{
    const r=await api('/api/admin/reports/sales');
    const c=await api('/api/admin/reports/customer-stats');
    const x=r.summary;
    const customerStatsHtml=`
      <h3>👥 Customer & Website Statistics</h3>
      <div class="stats-grid">
        <div class="stat-card"><span>စုစုပေါင်း Registered Customers</span><h2>${Number(c.total_customers).toLocaleString()}</h2></div>
        <div class="stat-card"><span>စုစုပေါင်း Wallet Balance</span><h2>${Number(c.wallet_total).toLocaleString()} MMK</h2><small>Deposit + Referral Bonus</small></div>
      </div>
      <h4>🌐 Unique Website Visitors</h4>
      <div class="stats-grid">
        <div class="stat-card"><span>ဒီနေ့</span><h2>${Number(c.visits_today).toLocaleString()}</h2><small>Unique Customers</small></div>
        <div class="stat-card"><span>၇ ရက်အတွင်း</span><h2>${Number(c.visits_7d).toLocaleString()}</h2><small>Unique Customers</small></div>
        <div class="stat-card"><span>၃၀ ရက်အတွင်း</span><h2>${Number(c.visits_30d).toLocaleString()}</h2><small>Unique Customers</small></div>
      </div>
      <h4>🛒 Unique Package Buyers</h4>
      <div class="stats-grid">
        <div class="stat-card"><span>ဒီနေ့</span><h2>${Number(c.purchasers_today).toLocaleString()}</h2><small>Unique Customers</small></div>
        <div class="stat-card"><span>၇ ရက်အတွင်း</span><h2>${Number(c.purchasers_7d).toLocaleString()}</h2><small>Unique Customers</small></div>
        <div class="stat-card"><span>၃၀ ရက်အတွင်း</span><h2>${Number(c.purchasers_30d).toLocaleString()}</h2><small>Unique Customers</small></div>
      </div>
      <small>Customer တစ်ယောက်ကို ကာလတစ်ခုအတွင်း တစ်ကြိမ်သာ ရေတွက်ထားသည်။ Rejected Orders များကို ဝယ်ယူသူစာရင်းမှ ဖယ်ထားသည်။</small>
    `;
    box.innerHTML=`
      <div class="item csp-inline-11e5j4l">
        <h3 class="csp-inline-1p2z6zr">📅 Today's Summary</h3>
        <div class="stats-grid">
          <div class="stat-card"><span>📦 Today Orders</span><h2>${Number(x.today_orders||0).toLocaleString()}</h2></div>
          <div class="stat-card"><span>💰 Today Revenue</span><h2>${Number(x.today_revenue||0).toLocaleString()} MMK</h2></div>
        </div>
      </div>
      `+customerStatsHtml+`
      <h3>📊 Sales Overview</h3>
      <div class="stats-grid">
        <div class="stat-card"><span>စုစုပေါင်းဝင်ငွေ</span><h2>${Number(x.total_revenue).toLocaleString()} MMK</h2></div>
        <div class="stat-card"><span>ဒီနေ့ရောင်းအား</span><h2>${Number(x.today_revenue).toLocaleString()} MMK</h2></div>
        <div class="stat-card"><span>ဒီလရောင်းအား</span><h2>${Number(x.month_revenue).toLocaleString()} MMK</h2></div>
        <div class="stat-card"><span>စုစုပေါင်း Orders</span><h2>${x.total_orders}</h2></div>
        <div class="stat-card completed"><span>Completed</span><h2>${x.completed_orders}</h2><small>ပြီးဆုံးသော Order</small></div>
        <div class="stat-card pending"><span>Pending</span><h2>${x.pending_orders}</h2><small>စောင့်ဆိုင်းနေသော Order</small></div>
        <div class="stat-card approved"><span>Approved</span><h2>${x.approved_orders}</h2><small>အတည်ပြုပြီး</small></div>
        <div class="stat-card rejected"><span>Rejected</span><h2>${x.rejected_orders}</h2><small>ပယ်ချထားသော Order</small></div>
      </div>
      <small>ဝင်ငွေကို Completed Orders များမှသာ တွက်ထားပါသည်။</small>`;

    daily.innerHTML=r.daily.length?r.daily.map(d=>
      `<p>${new Date(d.day).toLocaleDateString()} — ${Number(d.revenue).toLocaleString()} MMK</p>`
    ).join(''):'<p>Order မရှိသေးပါ။</p>';

    const chart=document.getElementById('salesChart');
    const rows=r.daily||[];
    const max=Math.max(1,...rows.map(d=>Number(d.revenue)));
    chart.innerHTML=rows.map(d=>{
      const amount=Number(d.revenue);
      const height=Math.round(Math.max(4,amount/max*130));
      return `<div class="csp-inline-125cr2e">
        <strong class="csp-inline-fpgi12">${amount.toLocaleString()}<small class="csp-inline-1iheb9w"> MMK</small></strong>
        <div class="sales-chart-bar" data-bar-height="${height}" title="${amount.toLocaleString()} MMK"></div>
        <small class="csp-inline-vrom5h">${new Date(d.day).toLocaleDateString('en-GB',{day:'2-digit',month:'2-digit'})}</small>
      </div>`;
    }).join('');
    chart.querySelectorAll('.sales-chart-bar').forEach(bar=>{
      bar.style.height=(Number(bar.dataset.barHeight)||4)+'px';
    });

    gameSales.innerHTML=(r.byGame||[]).length?`
      <div class="csp-inline-372o7v">
      <table class="csp-inline-1jxvoet">
        <thead><tr>
          <th class="csp-inline-1nbux1w">Game</th>
          <th class="csp-inline-1muylqp">Orders</th>
          <th class="csp-inline-1muylqp">Completed</th>
          <th class="csp-inline-1nk9qhz">Revenue (MMK)</th>
        </tr></thead>
        <tbody>${r.byGame.map(g=>`
          <tr>
            <td class="csp-inline-ma6tm4">${esc(g.game_name)}</td>
            <td class="csp-inline-170nyqx">${Number(g.total_orders)}</td>
            <td class="csp-inline-170nyqx">${Number(g.completed_orders)}</td>
            <td class="csp-inline-h1a242">${Number(g.revenue).toLocaleString()} MMK</td>
          </tr>`).join('')}
        </tbody>
      </table></div>`:'<p>Order မရှိသေးပါ။</p>';
  }catch(e){
    box.textContent='Sales Report ဖတ်မရပါ။ Admin Login ဝင်ထားကြောင်း စစ်ပါ။';
    daily.textContent='';
    if(gameSales)gameSales.textContent='';
  }
}
let allCustomers=[];
let customerPage=1;
let customerTotalPages=1;
let customerTotal=0;
let customerSearchTimer=null;

function renderCustomers(){
 const box=$('customers');
 box.innerHTML=allCustomers.length?allCustomers.map(c=>`<div class="item">
  <b>${esc(c.username)}</b><br>
  <small>Customer ID: #${Number(c.id)} · ${esc(c.email)}</small>
  <p>Wallet Balance: <b>${Number(c.wallet_balance).toLocaleString()} MMK</b></p>
  <p>Orders: ${Number(c.order_count)} ခု</p>
  <p>Completed ဝယ်ယူငွေ: ${Number(c.completed_total).toLocaleString()} MMK</p>
  <button class="secondary" data-admin-action="customer-detail" data-admin-id="${Number(c.id)}">Customer အသေးစိတ် ကြည့်ရန် →</button>
 </div>`).join(''):'<p>ရှာဖွေမှုနှင့် ကိုက်ညီသော Customer မရှိပါ။</p>';

 box.innerHTML+=`<div class="item csp-inline-ltou01">
  <span>စုစုပေါင်း ${Number(customerTotal).toLocaleString()} ယောက် · စာမျက်နှာ ${customerPage} / ${customerTotalPages}</span>
  <div class="csp-inline-mm2ujz">
   <button class="secondary" type="button" data-admin-action="customer-page" data-admin-step="-1" ${customerPage<=1?'disabled':''}>← Previous</button>
   <button class="secondary" type="button" data-admin-action="customer-page" data-admin-step="1" ${customerPage>=customerTotalPages?'disabled':''}>Next →</button>
  </div>
 </div>`;
}

async function loadCustomers(page=1){
 try{
  customerPage=Math.max(1,page);
  const term=$('customerSearch')?.value.trim()||'';
  $('customers').textContent='Customer စာရင်း ရှာဖွေနေပါသည်...';
  const result=await api('/api/admin/customers?search='+encodeURIComponent(term)+'&page='+customerPage);
  allCustomers=result.customers||[];
  customerTotal=Number(result.total)||0;
  customerTotalPages=Math.max(1,Number(result.totalPages)||1);
  customerPage=Number(result.page)||1;
  renderCustomers();
 }catch(e){
  $('customers').textContent='Customer စာရင်း ဖတ်မရပါ: '+e.message;
 }
}

function customerSearchChanged(){
 clearTimeout(customerSearchTimer);
 customerSearchTimer=setTimeout(()=>loadCustomers(1),300);
}

function changeCustomerPage(direction){
 const next=customerPage+direction;
 if(next>=1&&next<=customerTotalPages)loadCustomers(next);
}
async function openCustomerDetail(id){
 const customer=allCustomers.find(c=>Number(c.id)===Number(id));
 if(!customer)return;
 $('customers').classList.add('hidden');
 $('customerSearch').classList.add('hidden');
 $('customerDetail').classList.remove('hidden');
 $('customerDetailContent').innerHTML='<p>Customer အသေးစိတ် ဖတ်ရှုနေပါသည်...</p>';
 try{
  const [orders,walletData]=await Promise.all([
   api('/api/admin/customers/'+id+'/orders'),
   api('/api/admin/customers/'+id+'/wallet')
  ]);
  const w=walletData.customer;
  const transactions=walletData.transactions||[];
  const labels={
   DEPOSIT:'Deposit',
   REFERRAL_BONUS:'Refer Bonus',
   PURCHASE:'Purchase',
   REFUND:'Refund',
   ADJUSTMENT:'Adjustment',
   WITHDRAWAL:'Withdrawal (Amount + Fee Held)',
   WITHDRAWAL_REFUND:'Withdrawal Refund'
  };
  $('customerDetailContent').innerHTML=`
   <div class="page-heading"><div><small>CUSTOMER PROFILE</small><h2>${esc(customer.username)}</h2><p>Customer ID: #${Number(customer.id)}</p></div></div>
   <div class="stats-grid">
    <div class="stat-card"><span>Email</span><h3>${esc(customer.email||'—')}</h3></div>
    <div class="stat-card"><span>Wallet Balance</span><h2>${Number(w.wallet_balance||0).toLocaleString()} MMK</h2></div>
    <div class="stat-card"><span>Total Orders</span><h2>${Number(customer.order_count).toLocaleString()}</h2></div>
    <div class="stat-card"><span>Completed Purchase</span><h2>${Number(customer.completed_total).toLocaleString()} MMK</h2></div>
   </div>
   <p><b>Registered:</b> ${esc(customer.created_at?new Date(customer.created_at).toLocaleString():'—')}</p>
   <h3 class="csp-inline-5h2xn1">💰 Wallet Summary</h3>
   <div class="stats-grid">
    <div class="stat-card"><span>Deposit စုစုပေါင်း</span><h2>${Number(w.deposit_total||0).toLocaleString()} MMK</h2></div>
    <div class="stat-card"><span>Refer Bonus စုစုပေါင်း</span><h2>${Number(w.referral_bonus_total||0).toLocaleString()} MMK</h2></div>
    <div class="stat-card"><span>Purchase စုစုပေါင်း</span><h2>${Number(w.purchase_total||0).toLocaleString()} MMK</h2></div>
    <div class="stat-card"><span>Refund စုစုပေါင်း</span><h2>${Number(w.refund_total||0).toLocaleString()} MMK</h2></div>
   </div>
   <h3 class="csp-inline-5h2xn1">💳 Wallet Transaction History (${transactions.length})</h3>
   ${transactions.length?transactions.map(t=>`
    <div class="item">
     <b>${esc(labels[t.transaction_type]||t.transaction_type||'')}</b>
     <p>ပမာဏ: <b>${Number(t.amount||0).toLocaleString()} MMK</b></p>
     <p><small>${esc(t.description||'')}${t.reference_id?' · Ref: '+esc(t.reference_id):''}</small></p>
     <p><small>${esc(t.created_at?new Date(t.created_at).toLocaleString():'—')}</small></p>
    </div>
   `).join(''):'<p>Wallet Transaction မရှိသေးပါ။</p>'}
   <h3 class="csp-inline-5h2xn1">📦 Order History (${orders.length})</h3>
   ${orders.length?`<div class="csp-inline-372o7v"><table class="csp-inline-bgyqcy">
    <thead><tr><th>Order</th><th>Game / Package</th><th>Player ID</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
    <tbody>${orders.map(o=>`<tr>
     <td>#${Number(o.id)}</td>
     <td>${esc(o.game_name||'')}<br><small>${esc(o.package_name||'')}</small></td>
     <td>${esc(o.player_id||'—')}<br><small>${esc(o.server_id||'')}</small></td>
     <td>${Number(o.price).toLocaleString()} MMK</td>
     <td>${esc(o.status||'')}</td>
     <td>${esc(o.created_at?new Date(o.created_at).toLocaleString():'—')}</td>
    </tr>`).join('')}</tbody></table></div>`:'<p>Order မရှိသေးပါ။</p>'}
  `;
 }catch(e){
  $('customerDetailContent').innerHTML='<p>Customer Detail ဖတ်မရပါ: '+esc(e.message)+'</p>';
 }
}
function closeCustomerDetail(){
 $('customerDetail').classList.add('hidden');
 $('customers').classList.remove('hidden');
 $('customerSearch').classList.remove('hidden');
}


let allWalletDeposits=[];
let walletFilter='Pending';
let adminWithdrawalPage=1;
let adminWithdrawalTotalPages=1;

function filterWallet(status,button){
 walletFilter=status;
 document.querySelectorAll('#walletTabs .status-tab').forEach(x=>x.classList.remove('active'));
 if(button)button.classList.add('active');
 renderWalletDeposits();
}

function renderWalletDeposits(){
 const counts={Pending:0,Completed:0,Rejected:0};
 allWalletDeposits.forEach(d=>{
  const st=d.status==='Approved'?'Completed':d.status;
  if(counts[st]!==undefined)counts[st]++;
 });
 $('walletPendingCount').textContent=counts.Pending;
 $('walletCompletedCount').textContent=counts.Completed;
 $('walletRejectedCount').textContent=counts.Rejected;

 const list=allWalletDeposits.filter(d=>(d.status==='Approved'?'Completed':d.status)===walletFilter);
 if(!list.length){
  $('walletDeposits').innerHTML='<p class="empty-status">ဒီအမျိုးအစားမှာ မှတ်တမ်းမရှိသေးပါ။</p>';
  return;
 }
 const statusClasses={Pending:'admin-status-pending',Completed:'admin-status-completed',Rejected:'admin-status-rejected'};
 $('walletDeposits').innerHTML=list.map(d=>{
  const id=Number(d.id);
  const status=d.status==='Approved'?'Completed':d.status;
  return `<div class="item">
   <b>Deposit #${id}</b>
   <p>Customer: ${esc(d.username)} (${esc(d.email)})</p>
   <p>ပမာဏ: <b>${Number(d.amount).toLocaleString()} MMK</b></p>
   <p>Payment: ${esc(d.payment_method)}</p>
   <p>Status: <strong class="${statusClasses[status]||'admin-status-default'}">${status}</strong></p>
   <p><small>${new Date(d.created_at).toLocaleString()}</small></p>
   <p><a href="/api/wallet/deposits/${id}/proof" target="_blank" rel="noopener">ငွေလွှဲ Screenshot ကြည့်ရန်</a></p>
   ${status==='Pending'?`
    <button data-admin-action="review-deposit" data-admin-id="${id}" data-admin-status="Completed">Completed / ငွေဖြည့်အောင်မြင်</button>
    <button class="danger" data-admin-action="review-deposit" data-admin-id="${id}" data-admin-status="Rejected">Rejected / ပယ်ချမည်</button>
   `:''}
  </div>`;
 }).join('');
}

async function loadWalletDeposits(){
 try{
  allWalletDeposits=await api('/api/admin/wallet/deposits');
  renderWalletDeposits();
  await loadWalletWithdrawals();
 }catch(e){
  $('walletDeposits').textContent=e.message;
 }
}
async function loadWalletWithdrawals(page=adminWithdrawalPage){
 const box=$('adminWalletWithdrawals');if(!box)return;
 try{
  const data=await api('/api/admin/wallet/withdrawals?'+new URLSearchParams({page:String(page),limit:'10'}).toString());
  const rows=Array.isArray(data.items)?data.items:[];
  adminWithdrawalPage=Number(data.page)||1;
  adminWithdrawalTotalPages=Math.max(1,Number(data.totalPages)||1);
  if(!rows.length){box.innerHTML='<p class="empty-status">Withdrawal တောင်းဆိုမှု မရှိသေးပါ။</p>';return;}
  box.innerHTML=rows.map(w=>{
   const id=Number(w.id),pending=w.status==='Pending';
   return '<div class="item"><b>Withdrawal #'+id+' · '+esc(w.username)+'</b>'+    '<p>Customer: '+esc(w.email)+' (#'+Number(w.customer_id)+')</p>'+    '<p>ထုတ်ယူမည့်ငွေ: <b>'+Number(w.amount).toLocaleString()+' MMK</b></p>'+    '<p>Fee 5%: '+Number(w.fee_amount).toLocaleString()+' MMK · Held: <b>'+Number(w.held_amount).toLocaleString()+' MMK</b></p>'+    '<p>ဖုန်း: '+esc(w.phone_number)+' · အကောင့်: '+esc(w.account_name)+'</p>'+    '<p>Status: <b>'+esc(w.status)+'</b></p>'+    (w.rejection_reason?'<p>Reject reason: '+esc(w.rejection_reason)+'</p>':'')+    '<p><small>'+new Date(w.created_at).toLocaleString()+'</small></p>'+    (pending?'<button data-admin-action="review-withdrawal" data-admin-id="'+id+'" data-admin-status="Completed">Completed / ငွေလွှဲပြီး</button> <button class="danger" data-admin-action="review-withdrawal" data-admin-id="'+id+'" data-admin-status="Rejected">Rejected / ပြန်အမ်း</button>':'')+    '</div>';
  }).join('')+
  '<div class="admin-record-pagination"><button type="button" data-withdrawal-page="prev" '+(adminWithdrawalPage<=1?'disabled':'')+'>Previous</button><span>Page '+adminWithdrawalPage+' / '+adminWithdrawalTotalPages+' · Total '+Number(data.total||0)+'</span><button type="button" data-withdrawal-page="next" '+(adminWithdrawalPage>=adminWithdrawalTotalPages?'disabled':'')+'>Next</button></div>';
  box.querySelector('[data-withdrawal-page="prev"]')?.addEventListener('click',()=>loadWalletWithdrawals(adminWithdrawalPage-1));
  box.querySelector('[data-withdrawal-page="next"]')?.addEventListener('click',()=>loadWalletWithdrawals(adminWithdrawalPage+1));
 }catch(e){box.textContent=e.message;}
}
async function reviewWalletWithdrawal(id,status){
 let rejection_reason='';
 if(status==='Rejected'){
  rejection_reason=prompt('Reject လုပ်ရသည့်အကြောင်းရင်း ထည့်ပါ။')||'';
  if(!rejection_reason.trim())return;
 }
 const action=status==='Completed'?'ငွေလွှဲပြီးကြောင်း အတည်ပြုရန်':'ငွေအပြည့်ပြန်အမ်းရန်';
 if(!confirm('Withdrawal #'+id+' ကို '+action+' သေချာပါသလား?'))return;
 try{
  await api('/api/admin/wallet/withdrawals/'+id,{method:'PATCH',body:JSON.stringify({status,rejection_reason})});
  alert('Withdrawal #'+id+' ကို '+status+' လုပ်ပြီးပါပြီ။');
 }catch(e){alert(e.message);}
 await loadWalletWithdrawals();
}

async function reviewWalletDeposit(id,status){
 const action=status==='Completed'?'Wallet ထဲ ငွေထည့်ရန်':'ပယ်ချရန်';
 if(!confirm('Deposit #'+id+' ကို '+action+' သေချာပါသလား?'))return;
 try{
  await api('/api/admin/wallet/deposits/'+id,{
   method:'PATCH',
   body:JSON.stringify({status})
  });
  alert('Deposit #'+id+' ကို '+status+' လုပ်ပြီးပါပြီ။');
  await loadWalletDeposits();
 }catch(e){
  alert(e.message);
  await loadWalletDeposits();
 }
}


let walletHistoryPage=1;
let walletHistoryTotalPages=1;
let walletHistorySearchTimer=null;

function walletHistorySearchChanged(){
 clearTimeout(walletHistorySearchTimer);
 walletHistorySearchTimer=setTimeout(()=>loadWalletHistory(1),300);
}

function changeWalletHistoryPage(direction){
 const next=walletHistoryPage+direction;
 if(next>=1&&next<=walletHistoryTotalPages)loadWalletHistory(next);
}

async function loadWalletHistory(page=1){
 const list=$('walletHistoryList');
 if(!list)return;
 walletHistoryPage=page;
 list.innerHTML='<p>Wallet မှတ်တမ်းဖတ်ရှုနေပါသည်...</p>';
 try{
  const search=$('walletHistorySearch').value.trim();
  const type=$('walletHistoryType').value;
  const params=new URLSearchParams({search,page:String(page),type});
  const data=await api('/api/admin/wallet/transactions?'+params.toString());
  const rows=data.transactions||[];
  walletHistoryTotalPages=Math.max(1,Number(data.totalPages)||1);
  $('walletHistoryPageInfo').textContent='Page '+walletHistoryPage+' / '+walletHistoryTotalPages+' · စုစုပေါင်း '+Number(data.total||0);
  $('walletHistoryPagination').style.display=Number(data.total||0)>0?'flex':'none';
  const labels={
   DEPOSIT:'Deposit',
   REFERRAL_BONUS:'Refer Bonus',
   PURCHASE:'Purchase',
   REFUND:'Refund',
   ADJUSTMENT:'Adjustment',
   WITHDRAWAL:'Withdrawal (Amount + Fee Held)',
   WITHDRAWAL_REFUND:'Withdrawal Refund'
  };
  if(!rows.length){
   list.innerHTML='<p class="empty-status">Wallet Transaction မှတ်တမ်း မရှိသေးပါ။</p>';
   return;
  }
  list.innerHTML=rows.map(t=>`
   <div class="item">
    <b>${esc(t.username||'Customer')} · #${Number(t.customer_id)}</b>
    <p><small>${esc(t.email||'')}</small></p>
    <p>အမျိုးအစား: <b>${esc(labels[t.transaction_type]||t.transaction_type||'')}</b></p>
    <p>ပမာဏ: <b>${Number(t.amount||0).toLocaleString()} MMK</b></p>
    <p>လက်ရှိ Wallet Balance: <b>${Number(t.wallet_balance||0).toLocaleString()} MMK</b></p>
    <p><small>${esc(t.description||'')}${t.reference_id?' · Ref: '+esc(t.reference_id):''}</small></p>
    <p><small>${esc(t.created_at?new Date(t.created_at).toLocaleString():'—')}</small></p>
   </div>
  `).join('');
 }catch(e){
  list.innerHTML='<p>Wallet History ဖတ်မရပါ: '+esc(e.message)+'</p>';
 }
}

let allAdminOrders=[];
let orderFilter='Pending';

function filterOrders(status,button){
 orderFilter=status;
 document.querySelectorAll('#orderTabs .status-tab').forEach(x=>x.classList.remove('active'));
 if(button)button.classList.add('active');
 renderAdminOrders();
}

const supplierPollFeedback=new Map();

function formatSupplierModeLabel(mode){
 const normalized=String(mode||'').toLowerCase();
 if(normalized==='mock')return 'Mock Mode';
 if(normalized==='sandbox')return 'Sandbox Mode';
 if(normalized==='live')return 'Live Mode (Blocked in UI)';
 return 'Unavailable';
}

function getSupplierStatusBadgeClass(status){
 if(status==='Completed')return 'supplier-status-badge-completed';
 if(status==='Failed')return 'supplier-status-badge-failed';
 if(status==='Unknown')return 'supplier-status-badge-unknown';
 return 'supplier-status-badge-default';
}

async function pollSupplierAttemptStatusFromUi(orderId,attemptId,attemptNumber,button){
 if(!Number.isSafeInteger(orderId)||!Number.isSafeInteger(attemptId))return;
 const key=`${orderId}:${attemptId}`;
 const box=$(`supplierPollResult_${orderId}_${attemptId}`);
 if(button){
  button.disabled=true;
  button.textContent='Polling...';
 }
 if(box){
  box.innerHTML='<div class="supplier-action-result">Supplier status ကို စစ်ဆေးနေပါသည်...</div>';
 }
 try{
  const result=await api(`/api/admin/orders/${encodeURIComponent(orderId)}/supplier-attempts/${encodeURIComponent(attemptId)}/poll`,{
   method:'POST'
  });
  let tone='supplier-action-result-success';
  let summary='';
  if(result.timedOut){
   tone='supplier-action-result-warning';
   summary=`Attempt #${attemptNumber}: Timeout ဖြစ်သွားပါသည် — Status ကို Unknown/Unchanged အဖြစ် ထိန်းသိမ်းထားပြီး Completed မလုပ်ပါ။${result.warning?' ('+result.warning+')':''}`;
  }else if(result.unchanged){
   const currentStatus=result.attempt?.status||'Unknown';
   tone=currentStatus==='Unknown'?'supplier-action-result-warning':'supplier-action-result';
   summary=`Attempt #${attemptNumber}: Status မပြောင်းလဲပါ (${currentStatus})။`+(result.polledStatus?` Polled status: ${result.polledStatus} — Unknown attempt ဖြစ်၍ manual reconciliation လိုအပ်ပါသည်။`:'');
  }else{
   const nextStatus=result.attempt?.status||'Unknown';
   tone=nextStatus==='Unknown'?'supplier-action-result-warning':nextStatus==='Failed'?'supplier-action-result-error':'supplier-action-result-success';
   summary=`Attempt #${attemptNumber}: Status updated -> ${nextStatus}`+(result.order_status?` | Order: ${result.order_status}`:'');
  }
  const modeText=result.mode?` [${formatSupplierModeLabel(result.mode)}]`:'';
  supplierPollFeedback.set(key,{tone,text:summary+modeText});
  if(result.unchanged){
   const liveBox=$(`supplierPollResult_${orderId}_${attemptId}`);
   if(liveBox){
    liveBox.innerHTML=`<div class="supplier-action-result ${tone}">${esc(summary+modeText)}</div>`;
   }
  }else{
   await loadAll();
  }
 }catch(e){
  const msg=e.message||'Supplier status poll မအောင်မြင်ပါ။';
  supplierPollFeedback.set(key,{tone:'supplier-action-result-error',text:`Poll Error: ${msg}`});
  const liveBox=$(`supplierPollResult_${orderId}_${attemptId}`);
  if(liveBox){
   liveBox.innerHTML=`<div class="supplier-action-result supplier-action-result-error">${esc('Poll Error: '+msg)}</div>`;
  }
 }finally{
  if(button&&button.isConnected){
   button.disabled=false;
   button.textContent='Poll Status';
  }
 }
}

async function reconcileSupplierAttempt(orderId,attemptId,attemptNumber){
 const status=prompt(
  `Order #${orderId} — Supplier Attempt #${attemptNumber}\\n`+
  `အတည်ပြုမည့် Result ကို ရွေးပါ: Completed သို့မဟုတ် Failed`,
  ''
 );
 if(status===null)return;
 const nextStatus=status.trim();
 if(!['Completed','Failed'].includes(nextStatus)){
  alert('Completed သို့မဟုတ် Failed ကိုသာ ထည့်နိုင်ပါသည်။');
  return;
 }
 const reason=prompt('Reconciliation အကြောင်းပြချက် (အနည်းဆုံး စာလုံး 10 လုံး):');
 if(reason===null)return;
 if(reason.trim().length<10||reason.trim().length>500){
  alert('အကြောင်းပြချက်ကို စာလုံး 10 မှ 500 အတွင်း ထည့်ပါ။');
  return;
 }
 if(!confirm(
  `Order #${orderId} / Attempt #${attemptNumber} ကို ${nextStatus} အဖြစ် အတည်ပြုမှာ သေချာပါသလား?\\n`+
  `ဤလုပ်ဆောင်ချက်ကို ပြန်ပြင်၍မရပါ။`
 ))return;
 try{
  await api(`/api/admin/orders/${orderId}/supplier-attempts/${attemptId}/reconcile`,{
   method:'POST',
   body:JSON.stringify({status:nextStatus,reason:reason.trim()})
  });
  alert('Supplier Attempt ကို '+nextStatus+' အဖြစ် Reconcile လုပ်ပြီးပါပြီ။');
  await loadAll();
 }catch(e){
  alert(e.message||'Reconciliation မအောင်မြင်ပါ။');
 }
}

async function previewNextSupplier(orderId){
 try{
  const x=await api(`/api/admin/orders/${orderId}/next-supplier-preview`);
  if(x.supplier){
   alert(
    `Order #${x.order_id} — Next Supplier Preview\\n`+
    `Supplier: ${x.supplier.provider_name}\\n`+
    `Cost: ${x.supplier.cost} ${x.supplier.currency}\\n`+
    `Attempt: #${x.attempt_number}\\n`+
    `Read-only: ${x.read_only?'Yes':'No'}`
   );
  }else{
   const reasons={
    order_not_found:'Order မတွေ့ပါ။',
    order_terminal:'Order သည် Completed သို့မဟုတ် Rejected ဖြစ်ပြီးသားပါ။',
    package_not_found_or_ambiguous:'Game / Package ကို တစ်ခုတည်း အတိအကျ မသတ်မှတ်နိုင်ပါ။',
    supplier_already_completed:'Supplier တစ်ခုက Completed ဖြစ်ပြီးသားပါ။',
    supplier_attempt_unresolved:'ယခင် Supplier Attempt ရလဒ်ကို အရင်စစ်ဆေးရန် လိုအပ်ပါသည်။',
    all_suppliers_failed_or_exhausted:'Eligible Supplier များအားလုံးကို စမ်းပြီးပါပြီ။',
    no_eligible_supplier:'လက်ရှိ Eligible Supplier မရှိပါ။'
   };
   alert(
    `Order #${x.order_id} — Next Supplier Preview\\n`+
    `အခြေအနေ: ${reasons[x.reason]||x.reason}\\n`+
    `Read-only: ${x.read_only?'Yes':'No'}`
   );
  }
 }catch(e){
  alert(e.message||'Supplier Preview မရနိုင်ပါ။');
 }
}

function renderAdminOrders(){
 const normalized=allAdminOrders.map(x=>({...x,status:x.status==='Approved'?'Completed':x.status}));
 const counts={Pending:0,Processing:0,Completed:0,Rejected:0};
 normalized.forEach(x=>{if(counts[x.status]!==undefined)counts[x.status]++});
 $('orderPendingCount').textContent=counts.Pending;
 $('orderProcessingCount').textContent=counts.Processing;
 $('orderCompletedCount').textContent=counts.Completed;
 $('orderRejectedCount').textContent=counts.Rejected;

 const list=normalized.filter(x=>x.status===orderFilter);
 $('orders').innerHTML=list.length?list.map(x=>`
  <div class="item">
   <b>Order #${x.id}</b>
   <p>${esc(x.game_name)} — ${esc(x.package_name)}</p>
   <p>Player ID: ${esc(x.player_id)}</p>
   ${x.server_id?`<p>Server ID: ${esc(x.server_id)}</p>`:'' }
   <p>${esc(x.contact)} | ${esc(x.payment)}</p>
   <p><b>${Number(x.price).toLocaleString()} MMK</b></p>
   <p>Status: <strong>${esc(x.status)}</strong></p>
   <button type="button" data-admin-action="preview-next-supplier" data-admin-id="${Number(x.id)}">Next Supplier Preview</button>
   ${Array.isArray(x.supplier_attempts)&&x.supplier_attempts.length?`
    <div class="csp-inline-bg3yek">
     <b>Supplier Attempt History (${x.supplier_attempts.length})</b>
     ${x.supplier_attempts.map(a=>{
      const pollKey=`${Number(x.id)}:${Number(a.id)}`;
      const pollMsg=supplierPollFeedback.get(pollKey);
      const canPoll=!['Completed','Failed'].includes(a.status);
      return `
      <div class="supplier-attempt-card ${a.status==='Completed'?'supplier-attempt-completed':a.status==='Failed'?'supplier-attempt-failed':a.status==='Unknown'?'supplier-attempt-unknown':'supplier-attempt-default'}" data-attempt-id="${Number(a.id)}" data-attempt-status="${esc(a.status)}">
       <b>Attempt #${Number(a.attempt_number)||1} — ${esc(a.provider_name||'Unknown Supplier')}</b>
       <p class="csp-inline-1ly0f0n">Status: <span class="supplier-status-badge ${getSupplierStatusBadgeClass(a.status)}">${esc(a.status)}</span> | Retry: ${Number(a.attempts)||0}</p>
       ${a.supplier_order_id?`<p class="csp-inline-9ymgzx">Supplier Order ID: ${esc(a.supplier_order_id)}</p>`:''}
       ${a.last_error?`<p class="csp-inline-19qa6ka">Error: ${esc(a.last_error)}</p>`:''}
       <small>Created: ${esc(a.created_at?new Date(a.created_at).toLocaleString():'—')}<br>Updated: ${esc(a.updated_at?new Date(a.updated_at).toLocaleString():'—')}</small>
       ${a.status==='Unknown'?`<p class="csp-inline-p5eheu">သတိပြုရန် (Unknown) — Timeout / Partial / Review ရလဒ် မသေချာသေးပါ။ Completed မသတ်မှတ်ပါနှင့် — Failover / Refund မလုပ်ရပါ။</p>`:''}
       <div class="supplier-attempt-actions">
        ${canPoll?`<button type="button" class="secondary" data-admin-action="poll-supplier-attempt" data-admin-order-id="${Number(x.id)}" data-admin-attempt-id="${Number(a.id)}" data-admin-attempt-number="${Number(a.attempt_number)||1}">Poll Status</button>`:''}
        ${a.status==='Unknown'?`<button type="button" data-admin-action="reconcile-supplier-attempt" data-admin-order-id="${Number(x.id)}" data-admin-attempt-id="${Number(a.id)}" data-admin-attempt-number="${Number(a.attempt_number)||1}">Reconcile Unknown Attempt</button>`:''}
       </div>
       <div class="supplier-poll-result" id="supplierPollResult_${Number(x.id)}_${Number(a.id)}">${pollMsg?`<div class="supplier-action-result ${esc(pollMsg.tone)}">${esc(pollMsg.text)}</div>`:''}</div>
      </div>
     `;
     }).join('')}
    </div>
   `:''}
   ${x.proof_file?`<p><a href="/api/orders/${x.id}/proof" target="_blank">ငွေလွှဲ Screenshot ကြည့်ရန်</a></p>`:'<small>Screenshot မတင်ထားပါ</small>'}
   ${['Pending','Processing'].includes(x.status)?`
    <select data-admin-change="order-status" data-admin-id="${Number(x.id)}">
     ${x.status==='Pending'?'<option value="Pending" selected>Pending</option><option value="Processing">Processing</option>':'<option value="Processing" selected>Processing</option>'}
     <option value="Completed">Completed</option>
     <option value="Rejected">Rejected</option>
    </select>
   `:''}
  </div>`).join(''):'<p class="empty-status">ဒီအမျိုးအစားမှာ Order မရှိသေးပါ။</p>';
}

let currentAdminPage='dashboard';
function showAdminPage(name,button,fromPop=false){
 currentAdminPage=name;
 if(!fromPop){
  const state={mmAdmin:true,page:name,gameId:null};
  if(history.state?.mmAdmin)history.pushState(state,'','#admin-'+name);
  else history.replaceState(state,'','#admin-'+name);
 }
 const pages={
  dashboard:'dashboardPage',
  games:'gameSection',
  suppliers:'suppliersPage',
  'supplier-cost-changes':'supplierCostChangesPage',
  wallet:'walletPage',
  customers:'customersPage',
  orders:'ordersPage',
  reports:'reportsPage',
  'owner-control':'ownerControlPage'
 };
 document.querySelectorAll('.admin-page').forEach(el=>el.classList.add('hidden'));
 const target=$(pages[name]);
 if(target)target.classList.remove('hidden');
 loadAdminPageData(name);
 document.querySelectorAll('.nav-item').forEach(el=>el.classList.remove('active'));
 if(button)button.classList.add('active');
 else{
  const nav=[...document.querySelectorAll('.nav-item')];
  const index={dashboard:0,games:1,suppliers:2,'supplier-cost-changes':3,wallet:4,customers:5,orders:6,reports:7,'owner-control':8}[name];
  if(nav[index])nav[index].classList.add('active');
 }
}
let adminGames=[];
let adminPackages=[];
let selectedAdminGameId=null;
let selectedSupplierId=null;
let currentSupplierDetail=null;
let currentSupplierRuntime=null;
let currentSupplierCatalog={games:[],packages:[]};
let currentSupplierSourceCatalog={games:[],packages:[]};
let currentSupplierPriceHistory=[];

function closeSupplierDetail(){
 selectedSupplierId=null;
 currentSupplierDetail=null;
 currentSupplierRuntime=null;
 $('supplierDetail').classList.add('hidden');
 $('supplierList').classList.remove('hidden');
}

function isSupplierAdapterSafeMode(adapter){
 if(!adapter)return false;
 const mode=String(adapter.mode||'').toLowerCase();
 return mode==='mock'||mode==='sandbox';
}

function getSupplierModeBadgeClass(mode){
 const normalized=String(mode||'').toLowerCase();
 if(normalized==='mock')return 'supplier-mode-badge-mock';
 if(normalized==='sandbox')return 'supplier-mode-badge-sandbox';
 if(normalized==='live')return 'supplier-mode-badge-live';
 return 'supplier-mode-badge-unavailable';
}

function renderSupplierAdapterPanel(supplier,runtimeResult){
 const providerCode=runtimeResult.ok&&runtimeResult.result?.adapter?.providerCode
  ?runtimeResult.result.adapter.providerCode
  :(supplier.code||'—');
 const adapter=runtimeResult.ok?(runtimeResult.result?.adapter||null):null;
 const mode=adapter?String(adapter.mode||'').toLowerCase():'unavailable';
 const safeMode=isSupplierAdapterSafeMode(adapter);
 const isLiveBlocked=Boolean(adapter&&mode==='live');
 const readiness=adapter?[
  {label:'API Key',ready:Boolean(adapter.hasApiKey)},
  {label:'API Secret',ready:Boolean(adapter.hasApiSecret)},
  {label:'Webhook Secret',ready:Boolean(adapter.hasWebhookSecret)},
  {label:'Live Orders Gate',ready:false,text:adapter.liveOrdersEnabled?'Enabled on server (Blocked in UI)':'Disabled (SUPPLIER_LIVE_ORDERS_ENABLED=false)'}
 ]:[];

 return `
  <div class="supplier-adapter-panel" id="supplierAdapterRuntimePanel" data-provider-code="${esc(providerCode)}" data-adapter-mode="${esc(mode)}">
   <div class="supplier-adapter-header">
    <h3>Supplier Adapter Runtime</h3>
    <span class="supplier-mode-badge ${getSupplierModeBadgeClass(mode)}" id="supplierAdapterModeBadge">${esc(adapter?formatSupplierModeLabel(mode):'Adapter Unavailable')}</span>
   </div>
   ${!runtimeResult.ok?`
    <div class="supplier-action-result supplier-action-result-error" id="supplierRuntimeError">
     Runtime status load failed: ${esc(runtimeResult.error?.message||'Adapter runtime အခြေအနေဖတ်မရပါ။')}
    </div>
   `:`
    <p><b>Provider Code:</b> <span id="supplierRuntimeProviderCode">${esc(providerCode)}</span></p>
    <p><b>Adapter Availability:</b> <span id="supplierRuntimeAvailability">${adapter?'Available':'Not implemented for this provider'}</span></p>
    <p><b>Runtime Mode:</b> <span id="supplierRuntimeMode">${esc(adapter?formatSupplierModeLabel(mode):'Unavailable')}</span></p>
    ${adapter?`
     <div class="supplier-readiness-list" id="supplierRuntimeReadiness">
      ${readiness.map(item=>`
       <div class="supplier-readiness-item">
        <b>${esc(item.label)}:</b> ${esc(item.text||(item.ready?'Configured':'Not configured'))}
       </div>
      `).join('')}
     </div>
    `:''}
    ${isLiveBlocked?`
     <div class="supplier-action-result supplier-action-result-warning" id="supplierLiveBlockedNotice">
      Live Mode actions are blocked in this Admin UI. Only Mock or Sandbox mode is permitted for Balance Check, Catalog Sync, and Player ID Validation.
     </div>
    `:''}
   `}

   <div class="supplier-adapter-section">
    <h4>Balance Check (Manual Only)</h4>
    <p>Page load တွင် အလိုအလျောက်မစစ်ပါ။ ခလုတ်နှိပ်မှသာ Adapter balance ကို စစ်ဆေးပါမည်။</p>
    <div class="supplier-action-row">
     <button type="button" class="secondary" id="supplierBalanceCheckBtn" data-admin-action="supplier-check-balance" ${safeMode?'':'disabled'}>Check Balance</button>
    </div>
    <div id="supplierBalanceResult"></div>
   </div>

   <div class="supplier-adapter-section">
    <h4>Catalog Sync</h4>
    <p>သတိပြုရန် — Catalog Sync သည် Supplier Catalog နှင့် mapped Store Package Pricing မှတ်တမ်းများကို ပြောင်းလဲစေနိုင်ပါသည်။ Supplier ကို အလိုအလျောက် Enable မလုပ်ပါ။</p>
    <div class="supplier-action-row">
     <button type="button" id="supplierSyncCatalogBtn" data-admin-action="supplier-sync-catalog" ${safeMode?'':'disabled'}>Sync Supplier Catalog</button>
    </div>
    <div id="supplierSyncResult"></div>
   </div>

   <div class="supplier-adapter-section">
    <h4>Player ID Validation</h4>
    <p>Player ID မှန်ကန်မှုကိုသာ စစ်ဆေးပါသည်။ Order တင်ခြင်း သို့မဟုတ် Wallet ငွေဖြတ်ခြင်း မပြုလုပ်ပါ။</p>
    <div class="supplier-validate-grid">
     <input id="supplierValidateProductCode" placeholder="Product Code / SKU (e.g. mlbb-86-global)" autocomplete="off" ${safeMode?'':'disabled'}>
     <input id="supplierValidatePlayerId" placeholder="Player ID / UID" autocomplete="off" ${safeMode?'':'disabled'}>
     <input id="supplierValidateServerId" placeholder="Server / Zone ID (Optional)" autocomplete="off" ${safeMode?'':'disabled'}>
    </div>
    <div class="supplier-action-row">
     <button type="button" class="secondary" id="supplierValidatePlayerBtn" data-admin-action="supplier-validate-player" ${safeMode?'':'disabled'}>Validate Player ID</button>
    </div>
    <div id="supplierValidateResult"></div>
   </div>
  </div>
 `;
}

async function checkSupplierBalance(button){
 if(!selectedSupplierId||!isSupplierAdapterSafeMode(currentSupplierRuntime?.adapter))return;
 const box=$('supplierBalanceResult');
 if(button){
  button.disabled=true;
  button.textContent='Checking...';
 }
 if(box)box.innerHTML='<div class="supplier-action-result">Balance စစ်ဆေးနေပါသည်...</div>';
 try{
  const data=await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/balance');
  const b=data.balance||{};
  const modeLabel=formatSupplierModeLabel(b.mode||currentSupplierRuntime?.adapter?.mode);
  if(box){
   box.innerHTML=`
    <div class="supplier-action-result supplier-action-result-success">
     <p><b>Mode:</b> <span class="supplier-mode-badge ${getSupplierModeBadgeClass(b.mode||currentSupplierRuntime?.adapter?.mode)}">${esc(modeLabel)}</span></p>
     <p><b>Available Balance:</b> ${esc(b.available??'0.00')} ${esc(b.currency||'USD')}</p>
     <p><b>Held:</b> ${esc(b.held??'0.00')} ${esc(b.currency||'USD')}${b.lowBalance?' — <strong>Low Balance Warning</strong>':''}</p>
    </div>`;
  }
 }catch(e){
  if(box){
   box.innerHTML=`<div class="supplier-action-result supplier-action-result-error">Balance Check Error: ${esc(e.message||'Balance စစ်ဆေးမရပါ။')}</div>`;
  }
 }finally{
  if(button&&button.isConnected){
   button.disabled=!isSupplierAdapterSafeMode(currentSupplierRuntime?.adapter);
   button.textContent='Check Balance';
  }
 }
}

async function syncSupplierCatalogFromUi(button){
 if(!selectedSupplierId||!isSupplierAdapterSafeMode(currentSupplierRuntime?.adapter))return;
 const supplierName=currentSupplierDetail?.supplier?.name||'this supplier';
 const modeLabel=formatSupplierModeLabel(currentSupplierRuntime?.adapter?.mode);
 const warning=
  `${supplierName} (${modeLabel}) အတွက် Catalog Sync လုပ်မှာ သေချာပါသလား?\n\n`+
  `သတိပြုရန်: Supplier Catalog နှင့် mapped Store Package Pricing မှတ်တမ်းများ ပြောင်းလဲသွားနိုင်ပါသည်။\n`+
  `ဤလုပ်ဆောင်ချက်သည် Supplier ကို အလိုအလျောက် Enable မလုပ်ပါ (Customer Wallet ကိုလည်း မထိခိုက်ပါ)။`;
 if(!confirm(warning))return;

 const box=$('supplierSyncResult');
 if(button){
  button.disabled=true;
  button.textContent='Syncing...';
 }
 if(box)box.innerHTML='<div class="supplier-action-result">Supplier catalog ကို Sync လုပ်နေပါသည်...</div>';
 try{
  const result=await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/sync-catalog',{
   method:'POST'
  });
  const syncedMode=formatSupplierModeLabel(result.mode||currentSupplierRuntime?.adapter?.mode);
  const supplierId=encodeURIComponent(selectedSupplierId);
  const [d,sourceCatalog,historyResult]=await Promise.all([
   api('/api/admin/suppliers/'+supplierId),
   api('/api/admin/suppliers/'+supplierId+'/catalog'),
   api('/api/admin/suppliers/'+supplierId+'/price-history').then(r=>({ok:true,r})).catch(()=>({ok:false}))
  ]);
  currentSupplierDetail=d;
  currentSupplierSourceCatalog={
   games:Array.isArray(sourceCatalog.games)?sourceCatalog.games:[],
   packages:Array.isArray(sourceCatalog.packages)?sourceCatalog.packages:[]
  };
  if(historyResult.ok&&Array.isArray(historyResult.r?.history)){
   currentSupplierPriceHistory=historyResult.r.history;
  }
  renderSupplierSourceCatalog();
  renderSupplierMappingTabs();
  if(box){
   box.innerHTML=`
    <div class="supplier-action-result supplier-action-result-success">
     <p><b>Catalog Sync Completed</b> <span class="supplier-mode-badge ${getSupplierModeBadgeClass(result.mode)}">${esc(syncedMode)}</span></p>
     <p>Games Upserted: <b>${Number(result.gamesUpserted)||0}</b> | Packages Upserted: <b>${Number(result.packagesUpserted)||0}</b></p>
     <p>Price Changes Recorded: <b>${Number(result.priceChangesRecorded)||0}</b> | Affected Store Packages: <b>${Number(result.affectedStorePackages)||0}</b></p>
     <small>Supplier Status: ${d.supplier?.enabled?'Enabled':'Disabled'} (Unchanged)</small>
    </div>`;
  }
 }catch(e){
  if(box){
   box.innerHTML=`<div class="supplier-action-result supplier-action-result-error">Catalog Sync Error: ${esc(e.message||'Catalog sync မအောင်မြင်ပါ။')}</div>`;
  }
 }finally{
  if(button&&button.isConnected){
   button.disabled=!isSupplierAdapterSafeMode(currentSupplierRuntime?.adapter);
   button.textContent='Sync Supplier Catalog';
  }
 }
}

async function validateSupplierPlayerFromUi(button){
 if(!selectedSupplierId||!isSupplierAdapterSafeMode(currentSupplierRuntime?.adapter))return;
 const productCode=($('supplierValidateProductCode')?.value||'').trim();
 const playerId=($('supplierValidatePlayerId')?.value||'').trim();
 const serverId=($('supplierValidateServerId')?.value||'').trim();
 const box=$('supplierValidateResult');
 if(!productCode||!playerId){
  if(box){
   box.innerHTML='<div class="supplier-action-result supplier-action-result-warning">Product Code နှင့် Player ID နှစ်ခုလုံး ဖြည့်သွင်းပါ။</div>';
  }
  return;
 }
 if(button){
  button.disabled=true;
  button.textContent='Validating...';
 }
 if(box)box.innerHTML='<div class="supplier-action-result">Player ID ကို စစ်ဆေးနေပါသည်...</div>';
 try{
  const data=await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/validate-player',{
   method:'POST',
   body:JSON.stringify({productCode,playerId,serverId:serverId||null})
  });
  const v=data.validation||{};
  const statusText=String(v.status||'unknown');
  const tone=statusText==='valid'?'supplier-action-result-success':'supplier-action-result-warning';
  const modeLabel=formatSupplierModeLabel(v.mode||currentSupplierRuntime?.adapter?.mode);
  if(box){
   box.innerHTML=`
    <div class="supplier-action-result ${tone}">
     <p><b>Validation Status:</b> ${esc(statusText)} <span class="supplier-mode-badge ${getSupplierModeBadgeClass(v.mode||currentSupplierRuntime?.adapter?.mode)}">${esc(modeLabel)}</span></p>
     ${v.nickname?`<p><b>Nickname:</b> ${esc(v.nickname)}</p>`:''}
     ${v.accountRegion?`<p><b>Account Region:</b> ${esc(v.accountRegion)}</p>`:''}
     ${v.productRegion?`<p><b>Product Region:</b> ${esc(v.productRegion)}</p>`:''}
     <small>Validation only — Order မတင်ထားပါ။</small>
    </div>`;
  }
 }catch(e){
  if(box){
   box.innerHTML=`<div class="supplier-action-result supplier-action-result-error">Player Validation Error: ${esc(e.message||'Player ID စစ်ဆေးမရပါ။')}</div>`;
  }
 }finally{
  if(button&&button.isConnected){
   button.disabled=!isSupplierAdapterSafeMode(currentSupplierRuntime?.adapter);
   button.textContent='Validate Player ID';
  }
 }
}

function showSupplierTab(tab,button){
 ['details','catalog','games','packages','pricing'].forEach(name=>{
  $('supplierTab'+name.charAt(0).toUpperCase()+name.slice(1)).classList.toggle('hidden',name!==tab);
 });
 document.querySelectorAll('#supplierDetailTabs .status-tab').forEach(el=>el.classList.remove('active'));
 if(button)button.classList.add('active');
}

async function toggleSupplierStatus(){
 const d=currentSupplierDetail;
 if(!d||!d.supplier||!selectedSupplierId)return;
 const supplier=d.supplier;
 const enabled=!Boolean(supplier.enabled);
 const action=enabled?'Enable':'Disable';
 const warning=enabled
  ?'Enable '+supplier.name+' for supplier pricing eligibility?\\n\\nEligible active mappings may automatically affect Store Package Prices. This does NOT connect the API or submit orders.'
  :'Disable '+supplier.name+'?\\n\\nAnother eligible supplier may become the cheapest source and Store Package Prices may be recalculated. If no eligible supplier remains, prices will stay unchanged.';
 if(!confirm(warning))return;
 try{
  await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/status',{
   method:'PUT',
   body:JSON.stringify({enabled})
  });
  await openSupplierDetail(selectedSupplierId);
  await loadSuppliers();
  alert(supplier.name+' ကို '+(enabled?'Enabled':'Disabled')+' ပြောင်းပြီးပါပြီ။');
 }catch(e){
  alert(e.message||'Supplier Status ပြောင်းလဲမရပါ။');
 }
}

async function openSupplierDetail(id){
 selectedSupplierId=Number(id);
 $('supplierList').classList.add('hidden');
 $('supplierDetail').classList.remove('hidden');
 $('supplierDetailName').textContent='Loading supplier...';
 $('supplierDetailCode').textContent='';
 $('supplierTabDetails').textContent='အသေးစိတ်ဖတ်ရှုနေပါသည်...';
 try{
  const supplierId=encodeURIComponent(selectedSupplierId);
  const [d,catalog,sourceCatalog,historyResult,runtimeResult]=await Promise.all([
   api('/api/admin/suppliers/'+supplierId),
   api('/api/admin/catalog'),
   api('/api/admin/suppliers/'+supplierId+'/catalog'),
   api('/api/admin/suppliers/'+supplierId+'/price-history')
    .then(result=>({ok:true,result}))
    .catch(error=>({ok:false,error})),
   api('/api/admin/suppliers/'+supplierId+'/runtime')
    .then(result=>({ok:true,result}))
    .catch(error=>({ok:false,error}))
  ]);
  if(selectedSupplierId!==Number(id))return;
  currentSupplierDetail=d;
  currentSupplierRuntime=runtimeResult.ok?runtimeResult.result:null;
  currentSupplierCatalog={
   games:Array.isArray(catalog.games)?catalog.games:[],
   packages:Array.isArray(catalog.packages)?catalog.packages:[]
  };
  currentSupplierSourceCatalog={
   games:Array.isArray(sourceCatalog.games)?sourceCatalog.games:[],
   packages:Array.isArray(sourceCatalog.packages)?sourceCatalog.packages:[]
  };
  currentSupplierPriceHistory=historyResult.ok&&Array.isArray(historyResult.result.history)
   ?historyResult.result.history:[];
  if(!historyResult.ok)console.error('Supplier price history load failed:',historyResult.error);
  const x=d.supplier;
  $('supplierDetailName').textContent=x.name;
  $('supplierDetailCode').textContent='Code: '+x.code;
  $('supplierTabDetails').innerHTML=`
   <h3>Supplier Information</h3>
   <p><b>Name:</b> ${esc(x.name)}</p>
   <p><b>Code:</b> ${esc(x.code)}</p>
   <p><b>API URL:</b> ${esc(x.base_url||'Not configured')}</p>
   <p><b>Status:</b> ${x.enabled?'Enabled':'Disabled'}</p>
   <button type="button" data-admin-action="toggle-supplier-status" class="supplier-toggle-btn ${x.enabled?'supplier-toggle-btn-disable':'supplier-toggle-btn-enable'}">${x.enabled?'Disable Supplier':'Enable Supplier'}</button>
   <p><b>Created:</b> ${esc(x.created_at?new Date(x.created_at).toLocaleString():'—')}</p>
   <p>ဤခလုတ်သည် Supplier Pricing Eligibility ကိုသာ ပြောင်းလဲပါသည်။ API ချိတ်ဆက်ခြင်း၊ Order ပို့ခြင်း မလုပ်ပါ။</p>
   ${renderSupplierAdapterPanel(x,runtimeResult)}`;
  renderSupplierSourceCatalog();
  renderSupplierMappingTabs();
  showSupplierTab('details',document.querySelector('#supplierDetailTabs .status-tab'));
 }catch(e){
  $('supplierTabDetails').innerHTML=`<p class="empty-status">${esc(e.message||'Supplier အသေးစိတ်ဖတ်မရပါ။')}</p>`;
 }
}



async function reloadSupplierSourceCatalog(){
 const result=await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/catalog');
 currentSupplierSourceCatalog={
  games:Array.isArray(result.games)?result.games:[],
  packages:Array.isArray(result.packages)?result.packages:[]
 };
 renderSupplierSourceCatalog();
}

function resetSupplierSourceGame(){
 $('sourceGameId').value='';
 $('sourceGameName').value='';
 $('sourceGameCode').value='';
 $('sourceGameActive').checked=false;
 $('sourceGameFormTitle').textContent='Supplier Game အသစ်ထည့်ရန်';
 $('sourceGameMessage').textContent='';
}

async function saveSupplierSourceGame(){
 const id=$('sourceGameId').value;
 const name=$('sourceGameName').value.trim();
 const code=$('sourceGameCode').value.trim();
 const message=$('sourceGameMessage');
 if(!name){message.textContent='Supplier Game Name ဖြည့်ပါ။';return;}
 try{
  await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/catalog/games'+(id?'/'+encodeURIComponent(id):''),{
   method:id?'PUT':'POST',
   body:JSON.stringify({
    name,
    supplier_game_code:code,
    active:$('sourceGameActive').checked
   })
  });
  await reloadSupplierSourceCatalog();
  $('sourceGameMessage').textContent='Supplier Game သိမ်းပြီးပါပြီ။';
  resetSupplierSourceGame();
 }catch(e){message.textContent=e.message||'Supplier Game သိမ်းမရပါ။';}
}

function editSupplierSourceGame(id){
 const g=(currentSupplierSourceCatalog.games||[]).find(x=>Number(x.id)===Number(id));
 if(!g)return;
 $('sourceGameId').value=g.id;
 $('sourceGameName').value=g.name||'';
 $('sourceGameCode').value=g.supplier_game_code||'';
 $('sourceGameActive').checked=!!g.active;
 $('sourceGameFormTitle').textContent='Supplier Game ပြင်ဆင်ရန်';
 $('sourceGameMessage').textContent='ပြင်ဆင်ပြီး Save ကိုနှိပ်ပါ။';
}

async function deleteSupplierSourceGame(id){
 if(!confirm('ဒီ Supplier Game နှင့် ၎င်း၏ Package Catalog များကို ဖျက်မှာ သေချာပါသလား။'))return;
 try{
  await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/catalog/games/'+encodeURIComponent(id),{method:'DELETE'});
  await reloadSupplierSourceCatalog();
  resetSupplierSourceGame();
  resetSupplierSourcePackage();
 }catch(e){alert(e.message||'Supplier Game ဖျက်မရပါ။');}
}

function resetSupplierSourcePackage(){
 $('sourcePackageId').value='';
 $('sourcePackageGame').value=$('sourcePackageGame').options.length?$('sourcePackageGame').options[0].value:'';
 $('sourcePackageName').value='';
 $('sourcePackageCode').value='';
 $('sourcePackageCost').value='';
 $('sourcePackageCurrency').value='USD';
 $('sourcePackageActive').checked=false;
 $('sourcePackageFormTitle').textContent='Supplier Package အသစ်ထည့်ရန်';
 $('sourcePackageMessage').textContent='';
}

async function saveSupplierSourcePackage(){
 const id=$('sourcePackageId').value;
 const gameId=Number($('sourcePackageGame').value);
 const name=$('sourcePackageName').value.trim();
 const code=$('sourcePackageCode').value.trim();
 const costText=$('sourcePackageCost').value.trim();
 const cost=costText===''?null:Number(costText);
 const currency=$('sourcePackageCurrency').value;
 const message=$('sourcePackageMessage');
 if(!gameId){message.textContent='Supplier Game ရွေးပါ။';return;}
 if(!name){message.textContent='Supplier Package Name ဖြည့်ပါ။';return;}
 if(cost!==null&&(!Number.isFinite(cost)||cost<0)){message.textContent='Supplier Cost မှန်ကန်စွာ ဖြည့်ပါ။';return;}
 try{
  await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/catalog/packages'+(id?'/'+encodeURIComponent(id):''),{
   method:id?'PUT':'POST',
   body:JSON.stringify({
    supplier_game_id:gameId,
    name,
    supplier_package_code:code,
    cost,
    currency,
    active:$('sourcePackageActive').checked
   })
  });
  await reloadSupplierSourceCatalog();
  $('sourcePackageMessage').textContent='Supplier Package သိမ်းပြီးပါပြီ။';
  resetSupplierSourcePackage();
 }catch(e){message.textContent=e.message||'Supplier Package သိမ်းမရပါ။';}
}

function editSupplierSourcePackage(id){
 const pkg=(currentSupplierSourceCatalog.packages||[]).find(x=>Number(x.id)===Number(id));
 if(!pkg)return;
 $('sourcePackageId').value=pkg.id;
 $('sourcePackageGame').value=String(pkg.supplier_game_id);
 $('sourcePackageName').value=pkg.name||'';
 $('sourcePackageCode').value=pkg.supplier_package_code||'';
 $('sourcePackageCost').value=pkg.cost==null?'':pkg.cost;
 $('sourcePackageCurrency').value=pkg.currency||'USD';
 $('sourcePackageActive').checked=!!pkg.active;
 $('sourcePackageFormTitle').textContent='Supplier Package ပြင်ဆင်ရန်';
 $('sourcePackageMessage').textContent='ပြင်ဆင်ပြီး Save ကိုနှိပ်ပါ။';
}

async function deleteSupplierSourcePackage(id){
 if(!confirm('ဒီ Supplier Package ကို ဖျက်မှာ သေချာပါသလား။'))return;
 try{
  await api('/api/admin/suppliers/'+encodeURIComponent(selectedSupplierId)+'/catalog/packages/'+encodeURIComponent(id),{method:'DELETE'});
  await reloadSupplierSourceCatalog();
  resetSupplierSourcePackage();
 }catch(e){alert(e.message||'Supplier Package ဖျက်မရပါ။');}
}

function renderSupplierSourceCatalog(){
 const box=$('supplierTabCatalog');
 if(!box)return;
 const data=currentSupplierSourceCatalog||{games:[],packages:[]};
 const games=data.games||[];
 const packages=data.packages||[];

 box.innerHTML=`
  <h3>Supplier Game Catalog</h3>
  <p>Supplier မှရရှိထားသော Game စာရင်းကို သီးခြားမှတ်တမ်းတင်ရန်</p>
  <div class="item csp-inline-gce0h3">
   <h4 id="sourceGameFormTitle">Supplier Game အသစ်ထည့်ရန်</h4>
   <input type="hidden" id="sourceGameId">
   <label>Supplier Game Name</label>
   <input id="sourceGameName" maxlength="255" placeholder="ဥပမာ - Mobile Legends" class="csp-inline-1rpkqy5">
   <label>Supplier Game Code (မရှိသေးလျှင် အလွတ်ထားနိုင်သည်)</label>
   <input id="sourceGameCode" maxlength="255" placeholder="Supplier Game Code" class="csp-inline-1rpkqy5">
   <label class="csp-inline-1mfhbw3">
    <input id="sourceGameActive" type="checkbox"> Catalog Active
   </label>
   <button type="button" data-admin-action="save-source-game">Save Supplier Game</button>
   <button type="button" class="secondary" data-admin-action="reset-source-game">Clear</button>
   <p id="sourceGameMessage"></p>
  </div>
  <div id="sourceGameList">
   ${games.map(g=>`
    <div class="item csp-inline-sl7v5s">
     <b>${esc(g.name)}</b>
     <p>Code: ${esc(g.supplier_game_code||'မထည့်ရသေးပါ')}</p>
     <small>${g.active?'Active':'Inactive'}</small>
     <div class="row">
      <button type="button" class="secondary" data-admin-action="edit-source-game" data-admin-id="${Number(g.id)}">Edit</button>
      <button type="button" class="secondary" data-admin-action="delete-source-game" data-admin-id="${Number(g.id)}">Delete</button>
     </div>
    </div>`).join('')||'<p>Supplier Game မရှိသေးပါ။</p>'}
  </div>
  <hr class="csp-inline-isppz5">
  <h3>Supplier Package Catalog</h3>
  <p>Supplier Game တစ်ခုချင်းစီအောက်တွင် Package နှင့် ကုန်ကျစရိတ်ကို မှတ်တမ်းတင်ရန်</p>
  <div class="item csp-inline-gce0h3">
   <h4 id="sourcePackageFormTitle">Supplier Package အသစ်ထည့်ရန်</h4>
   <input type="hidden" id="sourcePackageId">
   <label>Supplier Game</label>
   <select id="sourcePackageGame" class="csp-inline-1rpkqy5">
    ${games.map(g=>`<option value="${Number(g.id)}">${esc(g.name)}</option>`).join('')}
   </select>
   <label>Supplier Package Name</label>
   <input id="sourcePackageName" maxlength="255" placeholder="ဥပမာ - 86 Diamonds" class="csp-inline-1rpkqy5">
   <label>Supplier Package Code (မရှိသေးလျှင် အလွတ်ထားနိုင်သည်)</label>
   <input id="sourcePackageCode" maxlength="255" placeholder="Supplier Package Code" class="csp-inline-1rpkqy5">
   <label>Supplier Cost</label>
   <input id="sourcePackageCost" type="number" min="0" step="0.000001" placeholder="ဥပမာ - 1.250000" class="csp-inline-1rpkqy5">
   <label>Currency</label>
   <select id="sourcePackageCurrency" class="csp-inline-1rpkqy5">
    <option value="USD">USD</option>
    <option value="MMK">MMK</option>
    <option value="THB">THB</option>
    <option value="SGD">SGD</option>
    <option value="MYR">MYR</option>
    <option value="PHP">PHP</option>
    <option value="IDR">IDR</option>
   </select>
   <label class="csp-inline-1mfhbw3">
    <input id="sourcePackageActive" type="checkbox"> Catalog Active
   </label>
   <button type="button" data-admin-action="save-source-package">Save Supplier Package</button>
   <button type="button" class="secondary" data-admin-action="reset-source-package">Clear</button>
   <p id="sourcePackageMessage"></p>
  </div>
  <div id="sourcePackageList">
   ${packages.map(pkg=>`
    <div class="item csp-inline-sl7v5s">
     <b>${esc(pkg.supplier_game_name)} — ${esc(pkg.name)}</b>
     <p>Code: ${esc(pkg.supplier_package_code||'မထည့်ရသေးပါ')}</p>
     <p>Cost: ${pkg.cost==null?'မထည့်ရသေးပါ':Number(pkg.cost).toFixed(6)} ${esc(pkg.currency)}</p>
     <small>${pkg.active?'Active':'Inactive'}</small>
     <div class="row">
      <button type="button" class="secondary" data-admin-action="edit-source-package" data-admin-id="${Number(pkg.id)}">Edit</button>
      <button type="button" class="secondary" data-admin-action="delete-source-package" data-admin-id="${Number(pkg.id)}">Delete</button>
     </div>
    </div>`).join('')||'<p>Supplier Package မရှိသေးပါ။</p>'}
  </div>`;
}

function renderSupplierMappingTabs(){
 const d=currentSupplierDetail;
 if(!d)return;
 const games=currentSupplierCatalog.games;
 const packages=currentSupplierCatalog.packages;
 const gameMap=Array.isArray(d.gameMappings)?d.gameMappings:[];
 const packageMap=Array.isArray(d.packageMappings)?d.packageMappings:[];

 $('supplierTabGames').innerHTML=`
  <h3>Game Mapping</h3>
  <p>လက်ရှိ Mapping: ${gameMap.length}</p>
  <div class="item csp-inline-gce0h3">
   <h4>Game Mapping အသစ်ထည့်ရန် / ပြင်ရန်</h4>
   <label>Game ရွေးပါ</label>
   <select id="supplierGameSelect" class="csp-inline-1rpkqy5">
    ${games.map(g=>`<option value="${Number(g.id)}">${esc(g.name)}</option>`).join('')}
   </select>
   <label>Supplier Catalog Game ရွေးပါ</label>
   <select id="supplierGameCatalogSelect" data-admin-change="supplier-game-catalog" class="csp-inline-1rpkqy5">
    <option value="">-- Catalog Game မရွေးပါ (Manual Code) --</option>
    ${(currentSupplierSourceCatalog.games||[]).map(g=>`<option value="${Number(g.id)}">${esc(g.name)}${g.supplier_game_code?' — '+esc(g.supplier_game_code):' — Code မရှိသေးပါ'}</option>`).join('')}
   </select>
   <label>Supplier Game Code (လိုအပ်ပါက ကိုယ်တိုင်ထည့်နိုင်သည်)</label>
   <input id="supplierGameCode" type="text" maxlength="255" placeholder="Supplier Game Code" class="csp-inline-1rpkqy5">
   <label class="csp-inline-1mfhbw3">
    <input id="supplierGameActive" type="checkbox"> Mapping Active
   </label>
   <button type="button" data-admin-action="save-game-mapping">Save Game Mapping</button>
   <button type="button" class="secondary" data-admin-action="reset-game-mapping">Clear</button>
   <p id="supplierGameMessage"></p>
  </div>
  <h4>Game ရှာရန်</h4>
  <input id="supplierGameSearch" type="search" placeholder="Game နာမည် ရိုက်ရှာပါ..." data-admin-input="supplier-game-search" class="csp-inline-1xthsek">
  <select id="supplierGameStatusFilter" data-admin-change="supplier-game-filter" class="csp-inline-2c6t87">
   <option value="all">All Games</option>
   <option value="mapped">Mapped သာပြရန်</option>
   <option value="unmapped">Not Mapped သာပြရန်</option>
  </select>
  <p id="supplierGameResultCount"></p>
  <div id="supplierGameResults"></div>`;

 $('supplierTabPackages').innerHTML=`
  <h3>Package Mapping</h3>
  <p>လက်ရှိ Mapping: ${packageMap.length}</p>
  <div class="item csp-inline-gce0h3">
   <h4>Package Mapping အသစ်ထည့်ရန် / ပြင်ရန်</h4>
   <label>Package ရွေးပါ</label>
   <select id="supplierPackageSelect" class="csp-inline-1rpkqy5">
    ${packages.map(pkg=>{
     const g=games.find(v=>Number(v.id)===Number(pkg.game_id));
     return `<option value="${Number(pkg.id)}">${esc(g?.name||'Unknown Game')} — ${esc(pkg.title)}</option>`;
    }).join('')}
   </select>
   <label>Supplier Catalog Package ရွေးပါ</label>
   <select id="supplierPackageCatalogSelect" data-admin-change="supplier-package-catalog" class="csp-inline-1rpkqy5">
    <option value="">-- Catalog Package မရွေးပါ (Manual Code) --</option>
    ${(currentSupplierSourceCatalog.packages||[]).map(pkg=>`<option value="${Number(pkg.id)}">${esc(pkg.supplier_game_name||'Unknown Game')} — ${esc(pkg.name)} — ${pkg.cost==null?'Cost မရှိသေးပါ':Number(pkg.cost).toFixed(6)+' '+esc(pkg.currency)}${pkg.supplier_package_code?' — '+esc(pkg.supplier_package_code):' — Code မရှိသေးပါ'}</option>`).join('')}
   </select>
   <label>Supplier Package Code (လိုအပ်ပါက ကိုယ်တိုင်ထည့်နိုင်သည်)</label>
   <input id="supplierPackageCode" type="text" maxlength="255" placeholder="Supplier Package Code" class="csp-inline-1rpkqy5">
   <label class="csp-inline-1mfhbw3">
    <input id="supplierPackageActive" type="checkbox"> Mapping Active
   </label>
   <button type="button" data-admin-action="save-package-mapping">Save Package Mapping</button>
   <button type="button" class="secondary" data-admin-action="reset-package-mapping">Clear</button>
   <p id="supplierPackageMessage"></p>
  </div>
  <h4>Package ရှာရန်</h4>
  <input id="supplierPackageSearch" type="search" placeholder="Package နာမည် သို့မဟုတ် Supplier Code ရိုက်ရှာပါ..." data-admin-input="supplier-package-search" class="csp-inline-1xthsek">
  <select id="supplierPackageGameFilter" data-admin-change="supplier-package-game-filter" class="csp-inline-1xthsek">
   <option value="all">Game အားလုံး</option>
   ${games.map(g=>`<option value="${Number(g.id)}">${esc(g.name)}</option>`).join('')}
  </select>
  <select id="supplierPackageStatusFilter" data-admin-change="supplier-package-filter" class="csp-inline-2c6t87">
   <option value="all">All Packages</option>
   <option value="mapped">Mapped သာပြရန်</option>
   <option value="unmapped">Not Mapped သာပြရန်</option>
  </select>
  <p id="supplierPackageResultCount"></p>
  <div id="supplierPackageResults"></div>`;

 $('supplierTabPricing').innerHTML=`
  <h3>Supplier Pricing</h3>
  <p>Store ရောင်းဈေးနှင့် Supplier ကုန်ကျစရိတ်ကို သီးခြားစစ်ဆေးရန်</p>
  ${packageMap.length?packageMap.map(m=>{
   const storePrice=Number(m.price_usd);
   const supplierCost=m.supplier_cost==null?null:Number(m.supplier_cost);
   const currency=String(m.supplier_currency||'USD').toUpperCase();
   const comparable=Number.isFinite(storePrice)&&supplierCost!==null&&Number.isFinite(supplierCost)&&currency==='USD';
   const loss=comparable&&storePrice<supplierCost;
   return `
   <div class="item csp-inline-gce0h3">
    <b>${esc(m.game_name)} — ${esc(m.package_title)}</b>
    <p>Supplier Catalog: ${m.supplier_catalog_package_name?esc(m.supplier_catalog_game_name||'')+' — '+esc(m.supplier_catalog_package_name):'မချိတ်ဆက်ရသေးပါ'}</p>
    <p>Supplier Code: ${esc(m.mapped_supplier_package_code||'မထည့်ရသေးပါ')}</p>
    <p>Store Package Price: ${Number.isFinite(storePrice)?'$'+storePrice.toFixed(4):'မရှိသေးပါ'} USD</p>
    <p>Supplier Cost: ${supplierCost===null||!Number.isFinite(supplierCost)?'မထည့်ရသေးပါ':supplierCost.toFixed(6)+' '+esc(currency)}</p>
    ${loss?'<p class="csp-inline-1880feo">သတိပေးချက် — Supplier Cost သည် Store USD Price ထက် မြင့်နေပါသည်။</p>':''}
    ${supplierCost!==null&&currency!=='USD'?'<small>Currency မတူသောကြောင့် USD Store Price နှင့် တိုက်ရိုက်မနှိုင်းယှဉ်ထားပါ။</small>':''}
   </div>`;
  }).join(''):'<p>Supplier Package Mapping မရှိသေးပါ။</p>'}
  <small>Store Package Price သည် Customer ရောင်းဈေးတွက်ချက်ရာတွင် အသုံးပြုသော USD တန်ဖိုးဖြစ်ပြီး Supplier Cost နှင့် မတူပါ။ ဤနှိုင်းယှဉ်မှုသည် USD တန်ဖိုးများအတွက်သာ ဖြစ်သည်။</small>

  <h3 class="csp-inline-xusqff">Supplier Cost Change History</h3>
  <p>Supplier Package Cost ပြောင်းလဲမှုမှတ်တမ်း (နောက်ဆုံး ၂၀၀ ခု)</p>
  ${(currentSupplierPriceHistory||[]).length?currentSupplierPriceHistory.map(h=>`
   <div class="item csp-inline-gce0h3">
    <b>${esc(h.supplier_game_name||'Unknown Game')} — ${esc(h.package_name)}</b>
    <p>Cost အဟောင်း: ${h.old_cost==null?'မရှိသေးပါ':Number(h.old_cost).toFixed(6)+' '+esc(h.old_currency)}</p>
    <p>Cost အသစ်: ${h.new_cost==null?'မရှိတော့ပါ':Number(h.new_cost).toFixed(6)+' '+esc(h.new_currency)}</p>
    <small>ပြောင်းလဲသည့်အချိန်: ${esc(h.changed_at?new Date(h.changed_at).toLocaleString():'—')}</small>
   </div>`).join(''):'<p>Supplier Cost ပြောင်းလဲမှုမှတ်တမ်း မရှိသေးပါ။</p>'}
  <small>မှတ်ချက်: Cost သို့မဟုတ် Currency ပြောင်းလဲသည့်အခါမှသာ History မှတ်တမ်းအသစ် ထည့်သွင်းပါသည်။</small>`;

 renderSupplierGameResults();
 renderSupplierPackageResults();
}

function renderSupplierGameResults(){
 const box=$('supplierGameResults');
 if(!box)return;
 const games=currentSupplierCatalog.games;
 const mappings=currentSupplierDetail?.gameMappings||[];
 const query=($('supplierGameSearch')?.value||'').trim().toLowerCase();
 const status=$('supplierGameStatusFilter')?.value||'all';
 const filtered=games.filter(g=>{
  const m=mappings.find(v=>Number(v.game_id)===Number(g.id));
  const matchesName=String(g.name||'').toLowerCase().includes(query);
  const matchesStatus=status==='all'||(status==='mapped'?!!m:!m);
  return matchesName&&matchesStatus;
 });
 $('supplierGameResultCount').textContent=`တွေ့ရှိမှု ${filtered.length} / ${games.length}`;
 box.innerHTML=filtered.map(g=>{
  const m=mappings.find(v=>Number(v.game_id)===Number(g.id));
  return `<div class="item csp-inline-sl7v5s">
   <b>${esc(g.name)}</b>
   <p>Supplier Code: ${esc(m?.supplier_game_code||'Not mapped')}</p>
   <small>${m?(m.active?'Active':'Inactive'):'Mapping မရှိသေးပါ'}</small>
   <button type="button" data-admin-action="select-game-mapping" data-admin-id="${Number(g.id)}">ရွေးမည်</button>
   ${m?`<div class="row">
    <button type="button" class="secondary" data-admin-action="edit-game-mapping" data-admin-id="${Number(g.id)}">Edit</button>
    <button type="button" class="secondary" data-admin-action="delete-game-mapping" data-admin-id="${Number(m.id)}">Delete</button>
   </div>`:''}
  </div>`;
 }).join('')||'<p>ရှာဖွေမှုနှင့် ကိုက်ညီသော Game မရှိပါ။</p>';
}

function renderSupplierPackageResults(){
 const box=$('supplierPackageResults');
 if(!box)return;
 const packages=currentSupplierCatalog.packages;
 const games=currentSupplierCatalog.games;
 const mappings=currentSupplierDetail?.packageMappings||[];
 const query=($('supplierPackageSearch')?.value||'').trim().toLowerCase();
 const gameFilter=$('supplierPackageGameFilter')?.value||'all';
 const status=$('supplierPackageStatusFilter')?.value||'all';
 const filtered=packages.filter(pkg=>{
  const m=mappings.find(v=>Number(v.package_id)===Number(pkg.id));
  const g=games.find(v=>Number(v.id)===Number(pkg.game_id));
  const searchable=[pkg.title,m?.supplier_package_code,g?.name].join(' ').toLowerCase();
  const matchesSearch=searchable.includes(query);
  const matchesGame=gameFilter==='all'||Number(pkg.game_id)===Number(gameFilter);
  const matchesStatus=status==='all'||(status==='mapped'?!!m:!m);
  return matchesSearch&&matchesGame&&matchesStatus;
 });
 $('supplierPackageResultCount').textContent=`တွေ့ရှိမှု ${filtered.length} / ${packages.length}`;
 box.innerHTML=filtered.map(pkg=>{
  const m=mappings.find(v=>Number(v.package_id)===Number(pkg.id));
  const g=games.find(v=>Number(v.id)===Number(pkg.game_id));
  return `<div class="item csp-inline-sl7v5s">
   <b>${esc(g?.name||'Unknown Game')} — ${esc(pkg.title)}</b>
   <p>Supplier Code: ${esc(m?.supplier_package_code||'Not mapped')}</p>
   <small>${m?(m.active?'Active':'Inactive'):'Mapping မရှိသေးပါ'}</small>
   <button type="button" data-admin-action="select-package-mapping" data-admin-id="${Number(pkg.id)}">ရွေးမည်</button>
   ${m?`<div class="row">
    <button type="button" class="secondary" data-admin-action="edit-package-mapping" data-admin-id="${Number(pkg.id)}">Edit</button>
    <button type="button" class="secondary" data-admin-action="delete-package-mapping" data-admin-id="${Number(m.id)}">Delete</button>
   </div>`:''}
  </div>`;
 }).join('')||'<p>ရှာဖွေမှုနှင့် ကိုက်ညီသော Package မရှိပါ။</p>';
}


function selectSupplierGameForMapping(gameId){
 const select=$('supplierGameSelect');
 if(!select)return;
 select.value=String(gameId);
 const m=(currentSupplierDetail?.gameMappings||[]).find(v=>Number(v.game_id)===Number(gameId));
 $('supplierGameCode').value=m?.supplier_game_code||'';
 $('supplierGameActive').checked=!!m?.active;
 $('supplierGameMessage').textContent='Game ကို ရွေးပြီးပါပြီ။ Supplier Code ထည့်ပြီး Save လုပ်နိုင်ပါပြီ။';
 $('supplierGameCode').focus();
}

function selectSupplierPackageForMapping(packageId){
 const select=$('supplierPackageSelect');
 if(!select)return;
 select.value=String(packageId);
 const m=(currentSupplierDetail?.packageMappings||[]).find(v=>Number(v.package_id)===Number(packageId));
 $('supplierPackageCode').value=m?.supplier_package_code||'';
 $('supplierPackageActive').checked=!!m?.active;
 $('supplierPackageMessage').textContent='Package ကို ရွေးပြီးပါပြီ။ Supplier Code ထည့်ပြီး Save လုပ်နိုင်ပါပြီ။';
 $('supplierPackageCode').focus();
}

function selectSupplierGameCatalogForMapping(){
 const id=Number($('supplierGameCatalogSelect')?.value||0);
 const item=(currentSupplierSourceCatalog.games||[]).find(v=>Number(v.id)===id);
 if(item){
  $('supplierGameCode').value=item.supplier_game_code||'';
  $('supplierGameMessage').textContent='Supplier Catalog Game ရွေးပြီးပါပြီ။';
 }
}

function selectSupplierPackageCatalogForMapping(){
 const id=Number($('supplierPackageCatalogSelect')?.value||0);
 const item=(currentSupplierSourceCatalog.packages||[]).find(v=>Number(v.id)===id);
 if(item){
  $('supplierPackageCode').value=item.supplier_package_code||'';
  $('supplierPackageMessage').textContent='Supplier Catalog Package ရွေးပြီးပါပြီ။';
 }
}

function resetSupplierGameForm(){
 if($('supplierGameCatalogSelect'))$('supplierGameCatalogSelect').value='';
 if($('supplierGameCode'))$('supplierGameCode').value='';
 if($('supplierGameActive'))$('supplierGameActive').checked=false;
 if($('supplierGameMessage'))$('supplierGameMessage').textContent='';
}

function resetSupplierPackageForm(){
 if($('supplierPackageCatalogSelect'))$('supplierPackageCatalogSelect').value='';
 if($('supplierPackageCode'))$('supplierPackageCode').value='';
 if($('supplierPackageActive'))$('supplierPackageActive').checked=false;
 if($('supplierPackageMessage'))$('supplierPackageMessage').textContent='';
}

function editSupplierGameMapping(gameId){
 const m=(currentSupplierDetail?.gameMappings||[]).find(v=>Number(v.game_id)===Number(gameId));
 if(!m)return;
 $('supplierGameSelect').value=String(gameId);
 $('supplierGameCatalogSelect').value=m.supplier_catalog_game_id?String(m.supplier_catalog_game_id):'';
 $('supplierGameCode').value=m.supplier_game_code||'';
 $('supplierGameActive').checked=!!m.active;
 $('supplierGameMessage').textContent='ပြင်ဆင်ပြီး Save ကိုနှိပ်ပါ။';
}

function editSupplierPackageMapping(packageId){
 const m=(currentSupplierDetail?.packageMappings||[]).find(v=>Number(v.package_id)===Number(packageId));
 if(!m)return;
 $('supplierPackageSelect').value=String(packageId);
 $('supplierPackageCatalogSelect').value=m.supplier_catalog_package_id?String(m.supplier_catalog_package_id):'';
 $('supplierPackageCode').value=m.mapped_supplier_package_code||m.supplier_package_code||'';
 $('supplierPackageActive').checked=!!m.active;
 $('supplierPackageMessage').textContent='ပြင်ဆင်ပြီး Save ကိုနှိပ်ပါ။';
}

async function saveSupplierGameMapping(){
 const gameId=Number($('supplierGameSelect').value);
 const catalogId=Number($('supplierGameCatalogSelect')?.value||0)||null;
 const code=$('supplierGameCode').value.trim();
 const message=$('supplierGameMessage');
 if(!gameId||(!catalogId&&!code)){
  message.textContent='Game ရွေးပြီး Supplier Catalog Game သို့မဟုတ် Supplier Code ဖြည့်ပါ။';
  return;
 }
 try{
  await api('/api/admin/suppliers/'+selectedSupplierId+'/game-mappings',{
   method:'POST',
   body:JSON.stringify({
    game_id:gameId,
    supplier_catalog_game_id:catalogId,
    supplier_game_code:code,
    active:$('supplierGameActive').checked
   })
  });
  await openSupplierDetail(selectedSupplierId);
  showSupplierTab('games',document.querySelectorAll('#supplierDetailTabs .status-tab')[2]);
 }catch(e){message.textContent=e.message||'Game Mapping သိမ်းမရပါ။';}
}

async function deleteSupplierGameMapping(mappingId){
 if(!confirm('ဒီ Game Mapping ကို ဖျက်မှာ သေချာပါသလား။'))return;
 try{
  await api('/api/admin/suppliers/'+selectedSupplierId+'/game-mappings/'+mappingId,{method:'DELETE'});
  await openSupplierDetail(selectedSupplierId);
  showSupplierTab('games',document.querySelectorAll('#supplierDetailTabs .status-tab')[2]);
 }catch(e){alert(e.message||'Game Mapping ဖျက်မရပါ။');}
}

async function saveSupplierPackageMapping(){
 const packageId=Number($('supplierPackageSelect').value);
 const catalogId=Number($('supplierPackageCatalogSelect')?.value||0)||null;
 const code=$('supplierPackageCode').value.trim();
 const message=$('supplierPackageMessage');
 if(!packageId||(!catalogId&&!code)){
  message.textContent='Package ရွေးပြီး Supplier Catalog Package သို့မဟုတ် Supplier Code ဖြည့်ပါ။';
  return;
 }
 try{
  await api('/api/admin/suppliers/'+selectedSupplierId+'/package-mappings',{
   method:'POST',
   body:JSON.stringify({
    package_id:packageId,
    supplier_catalog_package_id:catalogId,
    supplier_package_code:code,
    active:$('supplierPackageActive').checked
   })
  });
  await openSupplierDetail(selectedSupplierId);
  showSupplierTab('packages',document.querySelectorAll('#supplierDetailTabs .status-tab')[3]);
 }catch(e){message.textContent=e.message||'Package Mapping သိမ်းမရပါ။';}
}

async function deleteSupplierPackageMapping(mappingId){
 if(!confirm('ဒီ Package Mapping ကို ဖျက်မှာ သေချာပါသလား။'))return;
 try{
  await api('/api/admin/suppliers/'+selectedSupplierId+'/package-mappings/'+mappingId,{method:'DELETE'});
  await openSupplierDetail(selectedSupplierId);
  showSupplierTab('packages',document.querySelectorAll('#supplierDetailTabs .status-tab')[3]);
 }catch(e){alert(e.message||'Package Mapping ဖျက်မရပါ။');}
}

function openAdminGame(id,fromPop=false){
 const game=adminGames.find(g=>Number(g.id)===Number(id));
 if(!game)return;
 if(!fromPop)history.pushState({mmAdmin:true,page:'games',gameId:Number(id)},'','#admin-game-'+id);
 selectedAdminGameId=Number(id);
 $('adminGameTitle').textContent=game.name+' — Game & Package Management';
 $('gameSelect').value=String(id);
 $('settingGameActive').checked=!!Number(game.active);
 $('settingPlayerRequired').checked=!!game.player_id_required;
 $('settingServerRequired').checked=!!game.server_id_required;
 $('settingServerLabel').value=game.server_label||'Server ID';
 $('settingServerType').value=game.server_input_type==='select'?'select':'text';
 $('settingServerOptions').value=Array.isArray(game.server_options)?game.server_options.join('\n'):'';
 $('settingAccountVerification').checked=!!game.account_verification_enabled;
 $('gameSettingsMessage').textContent='';
 $('serverOptionsWrap').style.display=$('settingServerType').value==='select'?'block':'none';
 document.querySelectorAll('.admin-page').forEach(section=>section.classList.add('hidden'));
 $('packageSection').classList.remove('hidden');
 renderAdminPackages();
 $('packageSection').scrollIntoView({behavior:'smooth',block:'start'});
}

function backToAdminGames(){
 if(history.state?.mmAdmin)history.back();
 else{selectedAdminGameId=null;showAdminPage('games');}
}

function renderAdminPackages(){
 const list=adminPackages.filter(p=>Number(p.game_id)===Number(selectedAdminGameId));
 $('packages').innerHTML=list.length ? list.map(p=>`<div class="item" id="store-package-${Number(p.id)}"><b>${esc(p.title)}</b> — $${Number(p.price_usd||0).toFixed(6)} USD<br><strong>${Number(p.price).toLocaleString()} MMK</strong><br><small>Package ID: ${p.id} | ${p.active?'ဖွင့်ထားသည်':'ပိတ်ထားသည်'}</small><div class="row"><button data-admin-action="edit-store-package" data-admin-id="${Number(p.id)}" data-admin-title="${esc(p.title)}" data-admin-price-usd="${Number(p.price_usd||0)}">အမည်/USD ဈေးပြင်</button><button class="secondary" data-admin-action="toggle-store-package" data-admin-id="${Number(p.id)}" data-admin-active="${!p.active}">${p.active?'ပိတ်မည်':'ပြန်ဖွင့်မည်'}</button></div></div>`).join('') : '<p>ဒီ Game အတွက် Package မရှိသေးပါ။ အပေါ်က Form မှာ အသစ်ထည့်နိုင်ပါတယ်။';
}

function renderAdminGames(){
 $('games').innerHTML=adminGames.map(g=>`<div class="game-admin-card csp-inline-1imlfss" data-game-id="${g.id}" data-admin-action="open-admin-game" data-admin-id="${Number(g.id)}"><div class="game-admin-icon">🎮</div><h4>${esc(g.name)}</h4><p class="game-admin-status">${Number(g.active)?'● ဖွင့်ထားသည်':'○ ပိတ်ထားသည်'}</p><button type="button" data-admin-action="open-admin-game" data-admin-id="${Number(g.id)}">Game စီမံရန် →</button></div>`).join('')||'Game မရှိပါ';
}

async function loadWalletPaymentSettings(){
 const data=await api('/api/admin/wallet/payment-settings');
 const map=Object.fromEntries(data.map(x=>[x.payment_method,x]));
 $('adminKbzName').value=map.KBZPay?.account_name||'';
 $('adminKbzPhone').value=map.KBZPay?.phone_number||'';
 $('adminWaveName').value=map.WavePay?.account_name||'';
 $('adminWavePhone').value=map.WavePay?.phone_number||'';
}

async function saveWalletPaymentSettings(){
 const btn=$('saveWalletPaymentSettings');
 const msg=$('walletPaymentSettingsMessage');
 const payload={
  KBZPay:{account_name:$('adminKbzName').value.trim(),phone_number:$('adminKbzPhone').value.trim()},
  WavePay:{account_name:$('adminWaveName').value.trim(),phone_number:$('adminWavePhone').value.trim()}
 };
 btn.disabled=true;
 msg.textContent='သိမ်းဆည်းနေပါသည်...';
 try{
  await api('/api/admin/wallet/payment-settings',{method:'PUT',body:JSON.stringify(payload)});
  msg.textContent='အကောင့်အချက်အလက်များ သိမ်းဆည်းပြီးပါပြီ။';
 }catch(e){
  msg.textContent=e.message;
 }finally{
  btn.disabled=false;
 }
}


let supplierCostChangeHistory=[];

async function loadSupplierCostChanges(){
 const box=$('supplierCostChangesList');
 if(!box)return;
 box.textContent='Supplier Cost History ဖတ်ရှုနေပါသည်...';
 try{
  const data=await api('/api/admin/suppliers');
  const suppliers=Array.isArray(data.suppliers)?data.suppliers:[];
  const results=await Promise.all(suppliers.map(async supplier=>{
   try{
    const d=await api('/api/admin/suppliers/'+encodeURIComponent(supplier.id)+'/price-history');
    return (Array.isArray(d.history)?d.history:[]).map(h=>({...h,supplier_id:String(supplier.id),supplier_name:supplier.name}));
   }catch(e){
    console.error('Supplier history load failed:',supplier.name,e);
    return [];
   }
  }));
  supplierCostChangeHistory=results.flat()
   .sort((a,b)=>new Date(b.changed_at||0)-new Date(a.changed_at||0))
   .slice(0,200);

  const filter=$('supplierCostSupplierFilter');
  if(filter){
   const selected=filter.value||'all';
   filter.innerHTML='<option value="all">Supplier အားလုံး</option>'+
    suppliers.map(x=>`<option value="${esc(String(x.id))}">${esc(x.name)}</option>`).join('');
   filter.value=suppliers.some(x=>String(x.id)===selected)?selected:'all';
  }
  renderSupplierCostChanges();
 }catch(e){
  console.error(e);
  box.innerHTML=`<p class="empty-status">${esc(e.message||'History ဖတ်မရပါ။')}</p>`;
 }
}

function reviewSupplierStorePackage(packageId){
 const pkg=adminPackages.find(p=>Number(p.id)===Number(packageId));
 if(!pkg){
  alert('သက်ဆိုင်ရာ Store Package မတွေ့ပါ။ Package စာရင်းကို Refresh လုပ်ပြီး ပြန်စမ်းပါ။');
  return;
 }
 openAdminGame(Number(pkg.game_id));
 setTimeout(()=>{
  const card=document.getElementById('store-package-'+Number(packageId));
  if(card)card.scrollIntoView({behavior:'smooth',block:'center'});
 },150);
}

function renderSupplierCostChanges(){
 const box=$('supplierCostChangesList');
 if(!box)return;
 const supplier=$('supplierCostSupplierFilter')?.value||'all';
 const type=$('supplierCostTypeFilter')?.value||'all';
 const rows=supplierCostChangeHistory.filter(h=>{
  const old=h.old_cost==null?null:Number(h.old_cost);
  const next=h.new_cost==null?null:Number(h.new_cost);
  const same=old!==null&&next!==null&&(h.old_currency||'')===(h.new_currency||'');
  const kind=same&&next>old?'increase':same&&next<old?'decrease':'other';
  return (supplier==='all'||String(h.supplier_id)===supplier)&&(type==='all'||kind===type);
 });
 if(!rows.length){
  box.innerHTML='<p class="empty-status">ရွေးချယ်ထားသော Filter အတွက် မှတ်တမ်းမရှိသေးပါ။</p>';
  return;
 }
 box.innerHTML=rows.map(h=>{
  const old=h.old_cost==null?null:Number(h.old_cost);
  const next=h.new_cost==null?null:Number(h.new_cost);
  const oc=h.old_currency||'', nc=h.new_currency||'';
  const same=old!==null&&next!==null&&oc===nc;
  const up=same&&next>old, down=same&&next<old;
  const trendClass=up?'price-trend-up':down?'price-trend-down':'price-trend-neutral';
  const label=up?'▲ Cost တက်':down?'▼ Cost ကျ':'Cost / Currency ပြောင်းလဲ';
  const oldText=old===null?'မရှိသေးပါ':old.toFixed(6)+' '+oc;
  const newText=next===null?'မရှိတော့ပါ':next.toFixed(6)+' '+nc;
  const diff=same?Math.abs(next-old).toFixed(6)+' '+nc:'—';
  return `<div class="item csp-inline-1agvsiw">
   <div class="csp-inline-m2z8q3">
    <b>${esc(h.supplier_name||'Supplier')} · ${esc(h.supplier_game_name||'Unknown Game')} — ${esc(h.package_name||'—')}</b>
    <strong class="${trendClass}">${label}</strong>
   </div>
   <p>Cost အဟောင်း: <b>${esc(oldText)}</b></p>
   <p>Cost အသစ်: <b>${esc(newText)}</b></p>
   <p>ပြောင်းလဲပမာဏ: <b class="${trendClass}">${esc(diff)}</b></p>
   <small>${esc(h.changed_at?new Date(h.changed_at).toLocaleString():'—')}</small>
   ${h.store_package_id?`<div class="csp-inline-jm24uy"><button type="button" class="secondary" data-admin-action="review-store-package" data-admin-id="${Number(h.store_package_id)}">Review Price →</button></div>`:''}
  </div>`;
 }).join('');
}

let storePackagePriceChangeHistory=[];

async function loadStorePackagePriceChanges(){
 const box=$('storePackagePriceChangesList');
 if(!box)return;
 box.textContent='Store Package Price History ဖတ်ရှုနေပါသည်...';
 try{
  const data=await api('/api/admin/store-package-price-history');
  storePackagePriceChangeHistory=Array.isArray(data.history)?data.history:[];
  renderStorePackagePriceChanges();
 }catch(e){
  console.error(e);
  box.innerHTML=`<p class="empty-status">${esc(e.message||'Store Price History ဖတ်မရပါ။')}</p>`;
 }
}

function renderStorePackagePriceChanges(){
 const box=$('storePackagePriceChangesList');
 if(!box)return;
 const rows=storePackagePriceChangeHistory.filter(h=>h.change_source!=='manual_admin');
 if(!rows.length){
  box.innerHTML='<p class="empty-status">Store Package Price ပြောင်းလဲမှု မှတ်တမ်းမရှိသေးပါ။</p>';
  return;
 }
 const usd=v=>v==null?'—':'$'+Number(v).toFixed(6);
 const mmk=v=>v==null?'—':Number(v).toLocaleString()+' MMK';
 box.innerHTML=rows.map(h=>{
  const oldPrice=Number(h.old_price_usd),newPrice=Number(h.new_price_usd);
  const up=newPrice>oldPrice,down=newPrice<oldPrice;
  const trendClass=up?'price-trend-up':down?'price-trend-down':'price-trend-neutral';
  const label=up?'▲ Store Price တက်':down?'▼ Store Price ကျ':'Store Price ပြောင်းလဲ';
  return `<div class="item csp-inline-1agvsiw">
   <div class="csp-inline-m2z8q3">
    <b>${esc(h.game_name||'—')} — ${esc(h.package_title||'—')}</b>
    <strong class="${trendClass}">${label}</strong>
   </div>
   <p>Store Price: <b>${usd(h.old_price_usd)} → ${usd(h.new_price_usd)}</b></p>
   <p>Customer Price: <b>${mmk(h.old_price_mmk)} → ${mmk(h.new_price_mmk)}</b></p>
   <p>Cheapest Supplier Cost: <b>${usd(h.old_supplier_cost_usd)} → ${usd(h.new_supplier_cost_usd)}</b></p>
   <small>${esc(h.changed_at?new Date(h.changed_at).toLocaleString():'—')}</small>
  </div>`;
 }).join('');
}

let manualPackagePriceHistory=[];
let pricingSettingsHistory=[];

async function loadManualPackagePriceChanges(){
 const box=$('manualPackagePriceChangesList');
 if(!box)return;
 box.textContent='Manual Package Price History ဖတ်ရှုနေပါသည်...';
 try{
  const data=await api('/api/admin/store-package-price-history');
  manualPackagePriceHistory=(Array.isArray(data.history)?data.history:[])
   .filter(h=>h.change_source==='manual_admin');
  renderManualPackagePriceChanges();
 }catch(e){
  console.error(e);
  box.innerHTML=`<p class="empty-status">${esc(e.message||'Manual Package Price History ဖတ်မရပါ။')}</p>`;
 }
}

function renderManualPackagePriceChanges(){
 const box=$('manualPackagePriceChangesList');
 if(!box)return;
 if(!manualPackagePriceHistory.length){
  box.innerHTML='<p class="empty-status">Manual Package Price ပြောင်းလဲမှု မှတ်တမ်းမရှိသေးပါ။</p>';
  return;
 }
 const usd=v=>v==null?'—':'$'+Number(v).toFixed(6);
 const mmk=v=>v==null?'—':Number(v).toLocaleString()+' MMK';
 box.innerHTML=manualPackagePriceHistory.map(h=>`
  <div class="item csp-inline-1agvsiw">
   <b>${esc(h.game_name||'—')} — ${esc(h.old_package_title||h.package_title||'—')} → ${esc(h.package_title||'—')}</b>
   <p>Store USD: <b>${usd(h.old_price_usd)} → ${usd(h.new_price_usd)}</b></p>
   <p>Customer MMK: <b>${mmk(h.old_price_mmk)} → ${mmk(h.new_price_mmk)}</b></p>
   <small>Manual Admin · ${esc(h.changed_at?new Date(h.changed_at).toLocaleString():'—')}</small>
  </div>
 `).join('');
}

async function loadPricingSettingsHistory(){
 const box=$('pricingSettingsHistoryList');
 if(!box)return;
 box.textContent='Pricing Settings History ဖတ်ရှုနေပါသည်...';
 try{
  const data=await api('/api/admin/pricing-settings-history');
  pricingSettingsHistory=Array.isArray(data.history)?data.history:[];
  renderPricingSettingsHistory();
 }catch(e){
  console.error(e);
  box.innerHTML=`<p class="empty-status">${esc(e.message||'Pricing Settings History ဖတ်မရပါ။')}</p>`;
 }
}

function renderPricingSettingsHistory(){
 const box=$('pricingSettingsHistoryList');
 if(!box)return;
 if(!pricingSettingsHistory.length){
  box.innerHTML='<p class="empty-status">Pricing Settings ပြောင်းလဲမှု မှတ်တမ်းမရှိသေးပါ။</p>';
  return;
 }
 const rate=v=>v==null?'—':Number(v).toLocaleString(undefined,{maximumFractionDigits:4});
 const margin=v=>v==null?'—':Number(v).toFixed(2)+'%';
 box.innerHTML=pricingSettingsHistory.map(h=>`
  <div class="item csp-inline-1agvsiw">
   <b>USD / MMK Rate</b>
   <p><b>${rate(h.old_usd_mmk_rate)} → ${rate(h.new_usd_mmk_rate)}</b></p>
   <b>Profit Margin</b>
   <p><b>${margin(h.old_profit_margin_percent)} → ${margin(h.new_profit_margin_percent)}</b></p>
   <small>${esc(h.changed_at?new Date(h.changed_at).toLocaleString():'—')}</small>
  </div>
 `).join('');
}

function renderDashboardRecentOrders(){
 const box=$('dashboardRecentOrdersList');
 if(!box)return;
 const rows=[...allAdminOrders]
  .sort((a,b)=>new Date(b.created_at||0)-new Date(a.created_at||0))
  .slice(0,5);
 if(!rows.length){
  box.innerHTML='<p>Order မရှိသေးပါ။</p>';
  return;
 }
 box.innerHTML=rows.map(x=>{
  const status=x.status==='Approved'?'Completed':(x.status||'Pending');
  return `<div class="item csp-inline-12av3ui">
   <b>Order #${Number(x.id)}</b>
   <p>${esc(x.game_name||'—')} — ${esc(x.package_name||'—')}</p>
   <p>Player ID: ${esc(x.player_id||'—')}</p>
   <p><b>${Number(x.price||0).toLocaleString()} MMK</b>
   · <strong>${esc(status)}</strong></p>
   <small>${esc(x.created_at?new Date(x.created_at).toLocaleString():'—')}</small>
  </div>`;
 }).join('');
}

async function loadSuppliers(){
 const box=$('supplierList');
 if(!box)return;
 box.textContent='Supplier စာရင်းဖတ်ရှုနေပါသည်...';
 try{
  const d=await api('/api/admin/suppliers');
  const suppliers=Array.isArray(d.suppliers)?d.suppliers:[];
  box.innerHTML=suppliers.length?suppliers.map(x=>`
   <div class="item csp-inline-17llqlt" role="button" tabindex="0" data-admin-action="open-supplier-detail" data-admin-id="${Number(x.id)}" data-admin-keyboard="true">
    <div class="csp-inline-r3qloj">
     <div>
      <h3 class="csp-inline-1bj1sen">${esc(x.name)}</h3>
      <small>Code: ${esc(x.code)}</small>
     </div>
     <strong class="${x.enabled?'supplier-state-enabled':'supplier-state-disabled'}">${x.enabled?'Enabled':'Disabled'}</strong>
    </div>
    <p class="csp-inline-fv6nuc">API URL: ${esc(x.base_url||'Not configured')}</p>
    <small>Connection: ${x.enabled?'Configuration enabled':'No API connection configured'}</small>
   </div>
  `).join(''):'<p class="empty-status">Supplier မရှိသေးပါ။</p>';
 }catch(e){
  box.innerHTML=`<p class="empty-status">${esc(e.message||'Supplier စာရင်းဖတ်မရပါ။')}</p>`;
 }
}

async function loadPricingSettings(){
 const d=await api('/api/admin/pricing-settings');
 $('usdMmkRate').value=d.rate;
 $('profitMarginPercent').value=d.marginPercent??3.5;
 $('pricingRateMessage').textContent='လက်ရှိနှုန်း: 1 USD = '+Number(d.rate).toLocaleString()+' MMK';
 $('profitMarginMessage').textContent='လက်ရှိ Profit Margin: '+Number(d.marginPercent??3.5)+'%';
}
async function loadAdminCatalog(){
 const c=await api('/api/admin/catalog');
 adminGames=c.games||[];
 adminPackages=c.packages||[];
 renderAdminGames();
 $('gameSelect').innerHTML=adminGames.map(g=>`<option value="${g.id}">${esc(g.name)}</option>`).join('');
 renderAdminPackages();
}

async function loadAdminOrders(){
 allAdminOrders=await api('/api/admin/orders');
 renderAdminOrders();
 renderDashboardRecentOrders();
}

async function connectOwnerControlCenter(){
 const button=$('ownerBridgeConnect');
 const status=$('ownerServerStatus');
 const message=$('ownerBridgeMessage');
 const queue=$('ownerApprovalQueue');
 const recovery=$('ownerRecoveryHistory');
 if(!button||!status||!message||!queue||!recovery)return;
 button.disabled=true;
 status.textContent='Connecting…';
 message.textContent='Admin Session နှင့် Local Bridge ကို စစ်ဆေးနေသည်…';
 try{
  const sessionResponse=await fetch('/api/admin/me',{credentials:'same-origin',cache:'no-store'});
  const session=await sessionResponse.json();
  if(!sessionResponse.ok||!session.loggedIn)throw Error('Admin Login မဝင်ရသေးပါ။ ပြန်လည် Login ဝင်ပါ။');
  const base='http://127.0.0.1:41737';
  async function read(path){
   const response=await fetch(base+path,{method:'GET',mode:'cors',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});
   let data={};try{data=await response.json()}catch{}
   if(!response.ok||data.ok!==true)throw Error(data.error||'Local Owner Bridge မှ အချက်အလက်မရပါ။');
   return data;
  }
  const [connection,approvalData,checkpointData,recoveryData]=await Promise.all([
   read('/api/owner/status'),
   read('/api/owner/approvals'),
   read('/api/owner/checkpoint'),
   read('/api/owner/recovery')
  ]);
  if(!connection.connected||connection.readOnly!==true||!Array.isArray(approvalData.requests))throw Error('Local Bridge response ကို အတည်မပြုနိုင်ပါ။');
  const requests=approvalData.requests;
  const pending=requests.filter(item=>item.status==='pending').length;
  status.textContent='Connected · Read-only';
  status.style.color='var(--cyan)';
  $('ownerHeroState').textContent='Connected';
  $('ownerOverviewConnection').textContent='Connected · Read-only';
  $('ownerPendingCount').textContent=String(pending);
  $('ownerHistoryCount').textContent=String(approvalData.total);
  $('ownerOverviewPending').textContent=String(pending)+' Pending';
  $('ownerOverviewHistory').textContent=String(approvalData.total)+' Records';
  if(requests.length){
   queue.innerHTML=requests.map(item=>'<div class="item csp-inline-8q454e"><strong>'+esc(item.action||'Owner Request')+'</strong><p class="csp-inline-1ly0f0n">'+esc(item.scope||'')+'</p><small>'+esc(item.status||'unknown')+' · '+esc(item.createdAt||'')+'</small></div>').join('');
  }else queue.textContent='Approval Request မရှိသေးပါ။';
  const cp=checkpointData.checkpoint;
  const rec=recoveryData.recoveryRecord;
  recovery.innerHTML='<p>Checkpoint v'+esc(cp.version)+' · Sequence '+esc(cp.sequence)+'</p><p>Digest: <code>'+esc(cp.digest)+'</code></p>'+(rec?'<p>နောက်ဆုံး consumed Approval: '+esc(rec.approvalId)+'</p><p>ယခင် Sequence: '+esc(rec.previousCheckpoint.sequence)+' → လက်ရှိ Sequence: '+esc(rec.checkpoint.sequence)+'</p>':'<p>Recovery Record မရှိသေးပါ။ (ပုံမှန်အခြေအနေ)</p>')+(approvalData.truncated?'<p>နောက်ဆုံး Request ၅၀ ခုသာ ပြထားသည်။</p>':'');
  message.textContent='Owner Server ချိတ်ဆက်မှု အောင်မြင်သည်။ Request များကို ဒီစာမျက်နှာတွင်ဖတ်ရှုပြီး Local Approval Inbox မှသာ Owner Access Code ဖြင့် ဆုံးဖြတ်ပါ။';
 }catch(error){
  status.textContent='Not Connected';
  status.style.color='var(--gold)';
  $('ownerHeroState').textContent='Not Connected';
  $('ownerOverviewConnection').textContent='Not Connected';
  message.textContent=error.message||'Owner Server ချိတ်ဆက်မှု မအောင်မြင်ပါ။';
 }finally{
  button.disabled=false;
 }
}

async function loadAdminPageData(name=currentAdminPage){
 try{
  switch(name){
   case 'dashboard':
    await Promise.all([loadSalesReport(),loadPricingSettings(),loadAdminOrders()]);
    break;
   case 'games':
    await loadAdminCatalog();
    break;
   case 'suppliers':
    await loadSuppliers();
    break;
   case 'supplier-cost-changes':
    await Promise.all([
     loadSupplierCostChanges(),
     loadStorePackagePriceChanges(),
     loadManualPackagePriceChanges(),
     loadPricingSettingsHistory()
    ]);
    break;
   case 'wallet':
    await Promise.all([
     loadWalletDeposits(),
     loadWalletPaymentSettings(),
     loadWalletHistory(1)
    ]);
    break;
   case 'customers':
    await loadCustomers();
    break;
   case 'orders':
    await loadAdminOrders();
    break;
   case 'reports':
    await loadSalesReport();
    break;
  }
 }catch(e){
  $('msg').textContent=e.message||'ဒီစာမျက်နှာ၏ Data ကို ဖတ်မရပါ။';
 }
}

async function loadAll(){
 return loadAdminPageData(currentAdminPage);
}
async function toggleGame(id,active){
 try{
  await api('/api/admin/games/'+id,{method:'PATCH',body:JSON.stringify({active})});
  const game=adminGames.find(g=>Number(g.id)===Number(id));
  if(game){game.active=active?1:0;renderAdminGames();}
 }catch(e){alert(e.message)}
}
$('settingServerType').onchange=()=>{
 $('serverOptionsWrap').style.display=$('settingServerType').value==='select'?'block':'none';
};
$('gameSettingsForm').onsubmit=async e=>{
 e.preventDefault();
 if(!selectedAdminGameId)return;
 const form=e.target;
 const btn=form.querySelector('button[type="submit"]');
 const status=$('gameSettingsMessage');
 const type=$('settingServerType').value;
 const options=type==='select'?$ ('settingServerOptions').value.split('\n').map(x=>x.trim()).filter(Boolean):[];

 if(type==='select'&&$('settingServerRequired').checked&&!options.length){
  status.textContent='✖ မအောင်မြင်ပါ — Server Dropdown ရွေးချယ်စရာများ ထည့်ပါ။';
  status.style.color='#ff6677';
  return;
 }
 if(btn){btn.disabled=true;btn.textContent='သိမ်းဆည်းနေသည်...';}
 status.textContent='⏳ Settings သိမ်းဆည်းနေပါသည်...';
 status.style.color='#20d9e8';

 try{
  const currentGame=adminGames.find(g=>Number(g.id)===Number(selectedAdminGameId));
  const desiredActive=$('settingGameActive').checked;
  if(currentGame&&!!Number(currentGame.active)!==desiredActive){
   await api('/api/admin/games/'+selectedAdminGameId,{
    method:'PATCH',body:JSON.stringify({active:desiredActive})
   });
  }
  await api('/api/admin/games/'+selectedAdminGameId+'/settings',{
   method:'PATCH',
   body:JSON.stringify({
    playerIdRequired:$('settingPlayerRequired').checked,
    serverIdRequired:$('settingServerRequired').checked,
    accountVerificationEnabled:$('settingAccountVerification').checked,
    serverInputType:type,
    serverOptions:options,
    serverLabel:$('settingServerLabel').value.trim()||'Server ID'
   })
  });
  await loadAll();
  const game=adminGames.find(g=>Number(g.id)===Number(selectedAdminGameId));
  if(game){
   $('settingGameActive').checked=!!Number(game.active);
   $('settingPlayerRequired').checked=!!game.player_id_required;
   $('settingServerRequired').checked=!!game.server_id_required;
   $('settingAccountVerification').checked=!!game.account_verification_enabled;
   $('settingServerLabel').value=game.server_label||'Server ID';
   $('settingServerType').value=game.server_input_type==='select'?'select':'text';
   $('settingServerOptions').value=Array.isArray(game.server_options)?game.server_options.join('\n'):'';
   $('serverOptionsWrap').style.display=game.server_input_type==='select'?'block':'none';
  }
  status.textContent='✔ အောင်မြင်ပါသည် — Settings သိမ်းဆည်းပြီးပါပြီ။';
  status.style.color='#35d995';
 }catch(err){
  status.textContent='✖ မအောင်မြင်ပါ — '+(err.message||'သိမ်းဆည်းရာတွင် ပြဿနာရှိနေပါသည်။');
  status.style.color='#ff6677';
 }finally{
  if(btn){btn.disabled=false;btn.textContent='Settings သိမ်းမည်';}
 }
};
async function togglePackage(id,active){try{await api('/api/admin/packages/'+id,{method:'PATCH',body:JSON.stringify({active})});await loadAll()}catch(e){alert(e.message)}}
async function editPackage(id,title,priceUsd){
 const t=prompt('Package အမည်',title);if(t===null)return;
 const p=prompt('ဈေးနှုန်း (USD)',priceUsd);if(p===null)return;
 try{
  await api('/api/admin/packages/'+id+'/details',{method:'PATCH',body:JSON.stringify({title:t,priceUsd:p})});
  alert('USD ဈေးနှုန်း ပြင်ပြီးပါပြီ');
  await loadAll();
 }catch(e){alert(e.message)}
}

async function updateStatus(id,status){
 if(!['Processing','Completed','Rejected'].includes(status))return;
 if(!confirm('Order #'+id+' ကို '+status+' လုပ်မှာ သေချာပါသလား?')){await loadAll();return}
 try{
  await api('/api/admin/orders/'+id,{method:'PATCH',body:JSON.stringify({status})});
  await loadAll();
 }catch(e){alert(e.message);await loadAll()}
}
$('login').onsubmit=async e=>{
e.preventDefault();
const btn=e.target.querySelector('button[type="submit"]');
if(btn){btn.disabled=true;btn.textContent='ဝင်ရောက်နေသည်...';}
$('msg').textContent='Login စစ်ဆေးနေပါသည်...';
try{
await api('/api/admin/login',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(e.target)))});
const session=await api('/api/admin/me',{cache:'no-store'});
if(!session.loggedIn)throw Error('Admin Session မတည်မြဲပါ။ Browser Cookie ကို စစ်ဆေးပြီး ပြန်ဝင်ပါ။');
$('loginBox').classList.add('hidden');
$('panel').classList.remove('hidden');
showAdminPage('dashboard');
$('msg').textContent='';

}catch(err){
$('msg').textContent=err.message;
}finally{
if(btn){btn.disabled=false;btn.textContent='Login';}
}
};
$('gameForm').onsubmit=async e=>{
e.preventDefault();
try{
const form=e.target;
await api('/api/admin/games',{
method:'POST',
body:JSON.stringify({
name:new FormData(form).get('name'),
playerIdRequired:form.elements.playerIdRequired.checked,
serverIdRequired:form.elements.serverIdRequired.checked,
accountVerificationEnabled:form.elements.accountVerificationEnabled.checked
})
});
form.reset();
form.elements.playerIdRequired.checked=true;
alert('Game နှင့် ID Settings ထည့်ပြီးပါပြီ');
await loadAll();
}catch(err){alert(err.message)}
};
$('packageForm').onsubmit=async e=>{
 e.preventDefault();
 if(!selectedAdminGameId){alert('Game တစ်ခုကို အရင်ရွေးပါ။');return}
 try{
  const data=Object.fromEntries(new FormData(e.target));
  data.gameId=String(selectedAdminGameId);
  await api('/api/admin/packages',{method:'POST',body:JSON.stringify(data)});
  e.target.reset();
  alert('USD Package ထည့်ပြီးပါပြီ');
  await loadAll();
 }catch(err){alert(err.message)}
};
$('pricingRateForm').onsubmit=async e=>{
 e.preventDefault();
 try{
  const rate=$('usdMmkRate').value;
  await api('/api/admin/pricing-settings',{method:'PATCH',body:JSON.stringify({rate})});
  alert('Exchange Rate ပြင်ပြီးပါပြီ။ Package MMK ဈေးများလည်း အလိုအလျောက်ပြောင်းပြီးပါပြီ။');
  await loadAll();
 }catch(err){alert(err.message)}
};

$('profitMarginForm').onsubmit=async e=>{
 e.preventDefault();
 try{
  const marginPercent=$('profitMarginPercent').value;
  const d=await api('/api/admin/pricing-settings',{
   method:'PATCH',
   body:JSON.stringify({marginPercent})
  });
  $('profitMarginMessage').textContent='လက်ရှိ Profit Margin: '+Number(d.marginPercent).toFixed(2)+'%';
  alert('Profit Margin ပြင်ပြီးပါပြီ။ Package MMK ဈေးများလည်း အလိုအလျောက်ပြောင်းပြီးပါပြီ။');
  await loadAll();
 }catch(err){alert(err.message)}
};

async function logout(){try{await api('/api/admin/logout',{method:'POST'});location.reload()}catch(e){alert(e.message)}}
window.addEventListener('popstate',e=>{
 const state=e.state;
 if(!state?.mmAdmin)return;
 if(state.gameId)openAdminGame(state.gameId,true);
 else{selectedAdminGameId=null;showAdminPage(state.page||'dashboard',null,true);}
});
api('/api/admin/me').then(d=>{
if(d.loggedIn){
$('loginBox').classList.add('hidden');
$('panel').classList.remove('hidden');
showAdminPage('dashboard');

}
}).catch(e=>{
$('loginBox').classList.remove('hidden');
$('panel').classList.add('hidden');
$('msg').textContent='Session စစ်ဆေးမရပါ။ Login ပြန်ဝင်ပါ။';
});

/* AMI_COMPANION_INTERACTIONS */
(()=>{
 const root=document.getElementById('amiCompanion');
 const launcher=document.getElementById('amiLauncher');
 const chat=document.getElementById('amiChat');
 const close=document.getElementById('amiChatClose');
 if(!root||!launcher||!chat||!close)return;

 const storageKey='mmgs_ami_position_v1';
 let startX=0,startY=0,originX=0,originY=0,dragging=false,moved=false;

 function openChat(){
  chat.classList.add('open');
  chat.setAttribute('aria-hidden','false');
 }
 function closeChat(){
  chat.classList.remove('open');
  chat.setAttribute('aria-hidden','true');
 }
 function toggleChat(){
  if(chat.classList.contains('open'))closeChat();
  else openChat();
 }
 function clampPosition(x,y){
  const maxX=Math.max(0,window.innerWidth-root.offsetWidth);
  const maxY=Math.max(0,window.innerHeight-root.offsetHeight);
  return {
   x:Math.min(Math.max(0,x),maxX),
   y:Math.min(Math.max(0,y),maxY)
  };
 }
 function setPosition(x,y,save=true){
  const pos=clampPosition(Number(x)||0,Number(y)||0);
  root.style.left=pos.x+'px';
  root.style.top=pos.y+'px';
  root.style.right='auto';
  root.style.bottom='auto';
  if(save){
   try{localStorage.setItem(storageKey,JSON.stringify(pos));}catch(e){}
  }
 }
 window.amiSetPosition=(x,y)=>setPosition(x,y);
 window.amiReturnToPreferredPosition=()=>{
  try{localStorage.removeItem(storageKey);}catch(e){}
  root.style.left='';
  root.style.top='';
  root.style.right='';
  root.style.bottom='';
 };

 try{
  const saved=JSON.parse(localStorage.getItem(storageKey)||'null');
  if(saved&&Number.isFinite(saved.x)&&Number.isFinite(saved.y)){
   requestAnimationFrame(()=>setPosition(saved.x,saved.y,false));
  }
 }catch(e){}

 launcher.addEventListener('pointerdown',e=>{
  if(e.button!==undefined&&e.button!==0)return;
  const rect=root.getBoundingClientRect();
  startX=e.clientX;
  startY=e.clientY;
  originX=rect.left;
  originY=rect.top;
  dragging=true;
  moved=false;
  try{launcher.setPointerCapture(e.pointerId);}catch(err){}
 });
 launcher.addEventListener('pointermove',e=>{
  if(!dragging)return;
  const dx=e.clientX-startX;
  const dy=e.clientY-startY;
  if(Math.abs(dx)>5||Math.abs(dy)>5)moved=true;
  if(moved)setPosition(originX+dx,originY+dy);
 });
 function finishDrag(){
  if(!dragging)return;
  dragging=false;
  if(!moved)toggleChat();
 }
 launcher.addEventListener('pointerup',finishDrag);
 launcher.addEventListener('pointercancel',()=>{dragging=false;});
 launcher.addEventListener('keydown',e=>{
  if(e.key==='Enter'||e.key===' '){
   e.preventDefault();
   toggleChat();
  }
 });
 close.addEventListener('click',closeChat);
 window.addEventListener('resize',()=>{
  const left=parseFloat(root.style.left);
  const top=parseFloat(root.style.top);
  if(Number.isFinite(left)&&Number.isFinite(top))setPosition(left,top);
 });
})();


function showOwnerTab(tab,button){
 const ids={overview:'ownerTabOverview',approvals:'ownerTabApprovals',history:'ownerTabHistory',security:'ownerTabSecurity'};
 Object.entries(ids).forEach(([key,id])=>{
  const panel=document.getElementById(id);
  if(panel)panel.classList.toggle('hidden',key!==tab);
 });
 document.querySelectorAll('.owner-app-tab').forEach(el=>el.classList.toggle('active',el===button));
}
