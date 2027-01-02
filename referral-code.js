"use strict";
const crypto=require("node:crypto");
// Six uppercase letters/digits; exclude only O and zero.
const UPPER="ABCDEFGHIJKLMNPQRSTUVWXYZ";
const DIGITS="123456789";
const ALPHABET=UPPER+DIGITS;
const REFERRAL_CODE_LENGTH=6;
function makeReferralCode(randomInt=crypto.randomInt){
  const take=chars=>chars[randomInt(chars.length)];
  const chars=[take(UPPER),take(DIGITS),...Array.from({length:REFERRAL_CODE_LENGTH-2},()=>take(ALPHABET))];
  for(let n=chars.length-1;n>0;n--){
    const i=randomInt(n+1);[chars[n],chars[i]]=[chars[i],chars[n]];
  }
  return chars.join("");
}
async function reserveReferralCode(client,randomInt=crypto.randomInt){
  for(let n=0;n<16;n++){
    const code=makeReferralCode(randomInt);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["customer-referral:"+code]);
    const existing=await client.query("SELECT 1 FROM customers WHERE referral_code=$1",[code]);
    if(!existing.rowCount)return code;
  }
  throw new Error("Referral code allocation failed");
}
function normalizeDisplayName(value){
  if(typeof value!=="string")return null;
  const name=value.normalize("NFC").trim().replace(/\s+/gu," ");
  if([...name].length<2||[...name].length>64||!/^[\p{L}\p{M}\p{N} .,'’_-]+$/u.test(name)||!/[\p{L}\p{N}]/u.test(name))return null;
  return name;
}
module.exports={ALPHABET,makeReferralCode,reserveReferralCode,normalizeDisplayName};
