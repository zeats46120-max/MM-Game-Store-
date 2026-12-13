"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

for(const file of ["public/index.html","public/admin.html"]){
 test(file+" inline JavaScript parses without syntax errors",()=>{
  const html=fs.readFileSync(path.join(__dirname,"..",file),"utf8");
  const scripts=[...html.matchAll(/<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi)];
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

test("admin wallet contains a withdrawal review queue",()=>{
 const html=fs.readFileSync(path.join(__dirname,"..","public/admin.html"),"utf8");
 assert.match(html,/id="adminWalletWithdrawals"/);
 assert.match(html,/reviewWalletWithdrawal/);
});
