"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

for(const file of ["public/index.html","public/admin.html"]){
 test(file+" inline JavaScript parses without syntax errors",()=>{
  const html=fs.readFileSync(path.join(__dirname,"..",file),"utf8");
  const start=html.indexOf("<script>");
  const end=html.indexOf("</script>",start);
  assert.ok(start>=0&&end>start,"expected a complete inline script");
  new vm.Script(html.slice(start+8,end),{filename:file});
 });
}

test("customer wallet contains the withdrawal form and fee breakdown",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.ok(html.includes('id="walletWithdrawForm"'));
 assert.ok(html.includes('id="withdrawFeePreview"'));
 assert.ok(html.includes("Level 1 — 1% · Level 2 — 0.3% · Level 3 — 0.15% · Level 4 — 0.05%"));
});

test("withdrawal form enforces the 5,000 to 1,000,000 MMK range",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.ok(html.includes('name="amount" type="number" min="5000" max="1000000" step="1"'));
 assert.ok(html.includes("BigInt(raw)<5000n||BigInt(raw)>1000000n"));
});

test("admin wallet contains a withdrawal review queue",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/admin.html"),"utf8");
 assert.ok(html.includes('id="adminWalletWithdrawals"'));
 assert.ok(html.includes("reviewWalletWithdrawal"));
});

test("canceling withdrawal confirmation does not leave submit disabled",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 const start=html.indexOf("$('walletWithdrawForm').onsubmit");
 const end=html.indexOf("\n};",start);
 assert.ok(start>=0&&end>start,"expected withdrawal submit handler");
 const handler=html.slice(start,end);
 assert.ok(handler.indexOf("if(!confirm(")<handler.indexOf("button.disabled=true"));
});

test("withdrawal amount selector uses querySelector rather than the id-only helper",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.ok(html.includes('document.querySelector(\'#walletWithdrawForm [name="amount"]\')'));
 assert.ok(!html.includes("$('#walletWithdrawForm [name=\"amount\"]')"));
});

test("withdrawal fee validates decimal digit strings before converting to BigInt",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 assert.ok(html.includes("if(!/^[1-9][0-9]{0,11}$/.test(raw))"));
 assert.ok(html.includes("if(!/^[1-9][0-9]{0,6}$/.test(raw)||BigInt(raw)<5000n||BigInt(raw)>1000000n)"));
});

test("withdrawal submit handler asks for confirmation only once",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/index.html"),"utf8");
 const start=html.indexOf("$('walletWithdrawForm').onsubmit");
 const end=html.indexOf("\n};",start);
 assert.ok(start>=0&&end>start);
 const handler=html.slice(start,end);
 assert.equal(handler.split("if(!confirm(").length-1,1);
});
