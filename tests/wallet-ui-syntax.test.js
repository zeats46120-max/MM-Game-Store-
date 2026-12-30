"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

const root=path.join(__dirname,"..");
const read=file=>fs.readFileSync(path.join(root,file),"utf8");
const customerHtml=read("public/index.html");
const adminHtml=read("public/admin.html");
const customerJs=read("public/js/customer-page.js");
const adminJs=read("public/js/admin-page.js");
const serverJs=read("server.pg.js");
const walletFinanceJs=read("wallet-finance.js");

for(const [file,source] of [
 ["public/js/customer-page.js",customerJs],
 ["public/js/admin-page.js",adminJs]
]){
 test(file+" parses without syntax errors",()=>{
  new vm.Script(source,{filename:file});
 });
}

test("customer and admin pages load same-origin external scripts",()=>{
 assert.ok(customerHtml.includes('<script src="/js/customer-page.js" defer></script>'));
 assert.ok(adminHtml.includes('<script src="/js/admin-page.js" defer></script>'));
});

test("customer wallet contains the withdrawal form and fee breakdown",()=>{
 assert.ok(customerHtml.includes('id="walletWithdrawForm"'));
 assert.ok(customerHtml.includes('id="withdrawFeePreview"'));
 assert.ok(customerHtml.includes("Level 1 — 1% · Level 2 — 0.3% · Level 3 — 0.15% · Level 4 — 0.05%"));
});

test("withdrawal form enforces the 5,000 to 1,000,000 MMK range",()=>{
 assert.ok(customerHtml.includes('name="amount" type="number" min="5000" max="1000000" step="1"'));
 assert.ok(customerJs.includes("BigInt(raw)<5000n||BigInt(raw)>1000000n"));
});

test("withdrawal retry reuses a session-persisted idempotency key end to end",()=>{
 assert.ok(customerJs.includes("sessionStorage.getItem(withdrawalKeyStorage)"));
 assert.ok(customerJs.includes("crypto.randomUUID()"));
 assert.ok(customerJs.includes("'Idempotency-Key':requestKey"));
 assert.ok(serverJs.includes('q.get("Idempotency-Key")'));
 assert.ok(walletFinanceJs.includes("request_key=$2"));
 assert.ok(serverJs.includes("wallet_withdrawals_customer_request_key_uidx"));
});

test("admin wallet contains a withdrawal review queue",()=>{
 assert.ok(adminHtml.includes('id="adminWalletWithdrawals"'));
 assert.ok(adminJs.includes("reviewWalletWithdrawal"));
});

test("canceling withdrawal confirmation does not leave submit disabled",()=>{
 const start=customerJs.indexOf("$('walletWithdrawForm').onsubmit");
 const end=customerJs.indexOf("\n};",start);
 assert.ok(start>=0&&end>start,"expected withdrawal submit handler");
 const handler=customerJs.slice(start,end);
 assert.ok(handler.indexOf("if(!confirm(")<handler.indexOf("button.disabled=true"));
});

test("withdrawal amount selector uses querySelector rather than the id-only helper",()=>{
 assert.ok(customerJs.includes(`document.querySelector('#walletWithdrawForm [name="amount"]')`));
 assert.ok(!customerJs.includes(`$('#walletWithdrawForm [name="amount"]')`));
});

test("withdrawal fee validates decimal digit strings before converting to BigInt",()=>{
 assert.ok(customerJs.includes("if(!/^[1-9][0-9]{0,11}$/.test(raw))"));
 assert.ok(customerJs.includes("if(!/^[1-9][0-9]{0,6}$/.test(raw)||BigInt(raw)<5000n||BigInt(raw)>1000000n)"));
});

test("withdrawal submit handler asks for confirmation only once",()=>{
 const start=customerJs.indexOf("$('walletWithdrawForm').onsubmit");
 const end=customerJs.indexOf("\n};",start);
 assert.ok(start>=0&&end>start);
 const handler=customerJs.slice(start,end);
 assert.equal(handler.split("if(!confirm(").length-1,1);
});


test("customer and admin pages contain no inline style or event-handler attributes",()=>{
 for(const [file,source] of [
  ["public/index.html",customerHtml],
  ["public/admin.html",adminHtml],
  ["public/js/customer-page.js",customerJs],
  ["public/js/admin-page.js",adminJs]
 ]){
  assert.doesNotMatch(source, /\sstyle\s*=/i, file+" must not generate inline style attributes");
  assert.doesNotMatch(source, /\son[a-z]+\s*=/i, file+" must not contain inline event-handler attributes");
  assert.doesNotMatch(source, /\.style(?:\.|\s*\[)/, file+" must not mutate inline styles");
 }
});

test("admin generated actions use delegated CSP-safe event listeners",()=>{
 assert.ok(adminJs.includes("installCspAdminHandlers"));
 assert.ok(adminJs.includes("data-csp-event"));
 assert.ok(adminJs.includes("data-csp-action"));
 assert.ok(adminJs.includes("document.addEventListener(type, dispatch)"));
 assert.ok(adminJs.includes("reviewWalletWithdrawal"));
});
