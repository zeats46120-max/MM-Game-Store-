"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {makeReferralCode,reserveReferralCode,normalizeDisplayName}=require("../referral-code");
test("new referral codes contain 8 uppercase letters/digits, excluding O and zero",()=>{
 for(let i=0;i<200;i++){
  const code=makeReferralCode();
  assert.match(code,/^[A-NP-Z1-9]{8}$/);
  assert.match(code,/[A-Z]/);assert.match(code,/[1-9]/);
 }
});
test("referral allocation retries a collision within the transaction",async()=>{
 let checks=0,locks=0;
 const c={query:async(sql,args)=>{
  if(sql.includes("advisory")){locks++;assert.match(args[0],/^customer-referral:[A-NP-Z1-9]{8}$/);return {};}
  assert.match(sql,/referral_code=\$1/);checks++;
  return {rowCount:checks===1?1:0};
 }};
 assert.match(await reserveReferralCode(c),/^[A-NP-Z1-9]{8}$/);
 assert.equal(locks,2);assert.equal(checks,2);
});
test("full names permit Burmese and spaces, not markup or controls",()=>{
 assert.equal(normalizeDisplayName("  Aye   Aye  "),"Aye Aye");
 assert.equal(normalizeDisplayName("အောင် မင်း"),"အောင် မင်း");
 assert.equal(normalizeDisplayName("<script>"),null);
 assert.equal(normalizeDisplayName(""),null);
});
