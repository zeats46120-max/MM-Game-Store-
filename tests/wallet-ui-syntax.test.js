"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

for(const file of ["public/index.html","public/admin.html"]){
 test(file+" inline JavaScript parses without syntax errors",()=>{
  const html=fs.readFileSync(path.join(__dirname,"..",file),"utf8");
  const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length>0,"expected at least one inline script");
  for(let i=0;i<scripts.length;i++){
   const source=scripts[i][1].trim();
   if(source)new vm.Script(source,{filename:file+"#script-"+i});
  }
 });
}

test("customer wallet contains the withdrawal form and fee breakdown",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.match(html,/id="walletWithdrawForm"/);
 assert.match(html,/id="withdrawFeePreview"/);
 assert.match(html,/Level 1 — 1% · Level 2 — 0\.3% · Level 3 — 0\.15% · Level 4 — 0\.05%/);
});

test("withdrawal form enforces the 5,000 to 1,000,000 MMK range",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.match(html,/<input name="amount" type="number" min="5000" max="1000000" step="1"/);
 assert.match(html,/BigInt\(rawAmount\)<5000n\|\|BigInt\(rawAmount\)>1000000n/);
});

test("admin wallet contains a withdrawal review queue",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/admin.html"),"utf8");
 assert.match(html,/id="adminWalletWithdrawals"/);
 assert.match(html,/reviewWalletWithdrawal/);
});

test("canceling withdrawal confirmation does not leave submit disabled",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 const start=html.indexOf("$('walletWithdrawForm').onsubmit");
 const end=html.indexOf("\n\n\ndocument.querySelectorAll('[data-wallet-amount]')",start);
 assert.ok(start>=0&&end>start,"expected withdrawal submit handler");
 const handler=html.slice(start,end);
 assert.ok(handler.indexOf("if(!confirm(")<handler.indexOf("submitButton.disabled=true"),
   "confirmation must happen before disabling the submit button");
});


test("withdrawal amount selector uses querySelector rather than the id-only helper",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.ok(html.includes("document.querySelector('#walletWithdrawForm [name=\"amount\"]')"));
 assert.ok(!html.includes("$('#walletWithdrawForm [name=\"amount\"]')"));
});

test("withdrawal fee validates decimal digit strings before converting to BigInt",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.ok(html.includes("if(!/^[1-9][0-9]{0,11}$/.test(raw))"));
 assert.ok(html.includes("if(!/^[1-9][0-9]{0,6}$/.test(rawAmount)||BigInt(rawAmount)<5000n||BigInt(rawAmount)>1000000n)"));
});


test("withdrawal submit handler asks for confirmation only once",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 const start=html.indexOf("$('walletWithdrawForm').onsubmit");
 const end=html.indexOf("\n};",start);
 assert.ok(start>=0&&end>start);
 const handler=html.slice(start,end);
 assert.equal((handler.match(/if\(!confirm\(/g)||[]).length,1);
});
