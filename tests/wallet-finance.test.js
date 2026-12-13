"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {REFERRAL_RATES_BPS,calculateWithdrawal}=require("../wallet-finance");

test("referral commission rates are exactly four levels totaling 1.5%",()=>{
  assert.deepEqual(REFERRAL_RATES_BPS,[100,30,15,5]);
  assert.equal(REFERRAL_RATES_BPS.reduce((a,b)=>a+b,0),150);
});

test("withdrawal fee is 5% and held total includes requested amount plus fee",()=>{
  assert.deepEqual(calculateWithdrawal("10000"),{amount:"10000",feeAmount:"500",heldAmount:"10500"});
});

test("withdrawal fee rounds up to a whole MMK without undercharging",()=>{
  assert.deepEqual(calculateWithdrawal("10001"),{amount:"10001",feeAmount:"501",heldAmount:"10502"});
});

test("withdrawal rejects zero, negative, fractional, unsafe and malformed amounts",()=>{
  for(const value of ["0","-1","1.5","abc","01","1000000000000",""]) {
    assert.throws(()=>calculateWithdrawal(value),e=>e.code==="INVALID_WITHDRAWAL_AMOUNT");
  }
});
