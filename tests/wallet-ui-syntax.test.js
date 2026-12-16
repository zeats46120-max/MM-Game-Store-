"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

function readPageSource(file){
 const html=fs.readFileSync(path.join(__dirname,"..",file),"utf8");
 const script=file==="public/admin.html"?"public/js/admin-page.js":"public/js/customer-page.js";
 return html+"\\n"+fs.readFileSync(path.join(__dirname,"..",script),"utf8");
}

for(const [file,scriptFile] of [["public/index.html","public/js/customer-page.js"],["public/admin.html","public/js/admin-page.js"]]){
 test(file+" external JavaScript parses without syntax errors",()=>{
  const source=fs.readFileSync(path.join(__dirname,"..",scriptFile),"utf8");
  new vm.Script(source,{filename:scriptFile});
 });
}

test("customer wallet contains the withdrawal form and fee breakdown",()=>{
 const html=readPageSource("public/index.html");
 assert.match(html,/id="walletWithdrawForm"/);
 assert.match(html,/id="withdrawFeePreview"/);
 assert.match(html,/Level 1 — 1% · Level 2 — 0\.3% · Level 3 — 0\.15% · Level 4 — 0\.05%/);
});

test("withdrawal form enforces the 5,000 to 1,000,000 MMK range",()=>{
 const html=readPageSource("public/index.html");
 assert.match(html,/<input name="amount" type="number" min="5000" max="1000000" step="1"/);
 assert.match(html,/BigInt\(rawAmount\)<5000n\|\|BigInt\(rawAmount\)>1000000n/);
});

test("admin wallet contains a withdrawal review queue",()=>{
 const html=readPageSource("public/admin.html");
 assert.match(html,/id="adminWalletWithdrawals"/);
 assert.match(html,/reviewWalletWithdrawal/);
});

test("canceling withdrawal confirmation does not leave submit disabled",()=>{
 const html=readPageSource("public/index.html");
 const start=html.indexOf("$('walletWithdrawForm').onsubmit");
 const end=html.indexOf("\n\n\ndocument.querySelectorAll('[data-wallet-amount]')",start);
 assert.ok(start>=0&&end>start,"expected withdrawal submit handler");
 const handler=html.slice(start,end);
 assert.ok(handler.indexOf("if(!confirm(")<handler.indexOf("submitButton.disabled=true"),
   "confirmation must happen before disabling the submit button");
});


test("withdrawal amount selector uses querySelector rather than the id-only helper",()=>{
 const html=readPageSource("public/index.html");
 assert.ok(html.includes("document.querySelector('#walletWithdrawForm [name=\"amount\"]')"));
 assert.ok(!html.includes("$('#walletWithdrawForm [name=\"amount\"]')"));
});

test("withdrawal fee validates decimal digit strings before converting to BigInt",()=>{
 const html=readPageSource("public/index.html");
 assert.ok(html.includes("if(!/^[1-9][0-9]{0,11}$/.test(raw))"));
 assert.ok(html.includes("if(!/^[1-9][0-9]{0,6}$/.test(rawAmount)||BigInt(rawAmount)<5000n||BigInt(rawAmount)>1000000n)"));
});


test("withdrawal submit handler asks for confirmation only once",()=>{
 const html=readPageSource("public/index.html");
 const start=html.indexOf("$('walletWithdrawForm').onsubmit");
 const end=html.indexOf("\n};",start);
 assert.ok(start>=0&&end>start);
 const handler=html.slice(start,end);
 assert.equal((handler.match(/if\(!confirm\(/g)||[]).length,1);
});

test("customer and admin withdrawal interfaces expose server-side previous/next pagination controls",()=>{
 const customer=fs.readFileSync(path.join(__dirname,"..","public/js/customer-page.js"),"utf8");
 const admin=fs.readFileSync(path.join(__dirname,"..","public/js/admin-page.js"),"utf8");
 assert.ok(customer.includes("new URLSearchParams({page:String(page),limit:'10'})"));
 assert.ok(customer.includes("data.items"));
 assert.ok(customer.includes("data-withdrawal-page=\"prev\""));
 assert.ok(customer.includes("data-withdrawal-page=\"next\""));
 assert.ok(admin.includes("/api/admin/wallet/withdrawals?'+new URLSearchParams({page:String(page),limit:'10'})"));
 assert.ok(admin.includes("adminWithdrawalTotalPages"));
 assert.ok(admin.includes("data-withdrawal-page=\"prev\""));
 assert.ok(admin.includes("data-withdrawal-page=\"next\""));
});
