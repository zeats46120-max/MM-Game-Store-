"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs"),path=require("node:path");
const code=fs.readFileSync(path.join(__dirname,"../public/js/customer-page.js"),"utf8");
const auth=code.slice(code.indexOf("let authView"),code.indexOf("let currentRankingPeriod"));
function browser(){
 const elements=new Map(),calls=[],messages=[];
 const $=id=>{
  if(!elements.has(id))elements.set(id,{id,hidden:false,disabled:false,value:"",values:{},reset(){this.values={};this.value="";},focus(){},addEventListener(){},setAttribute(){},querySelector(){return {disabled:false}}});
  return elements.get(id);
 };
 class FormData{constructor(form){this.values=form.values;}[Symbol.iterator](){return Object.entries(this.values)[Symbol.iterator]();}}
 const context=vm.createContext({$,document:{querySelectorAll:()=>[],querySelector:()=>null},FormData,URL,CustomerEmail:require("../public/js/customer-email"),window:{location:{assign(){}}},
  accountPost:async(url,data)=>{calls.push({url,data:JSON.parse(JSON.stringify(data))});return {ok:true};},
  accountMsg:(m)=>messages.push(m),loadCustomer:async()=>{}});
 vm.runInContext(auth,context);
 return {$,calls,messages};
}
test("Create Account opens optional referral before creating any account; Skip submits no code",async()=>{
 const {$,calls}=browser();
 $("showRegister").onclick();
 $("registerForm").values={username:"အောင် မင်း",email:"fake@example.test",password:"test-pass",confirmPassword:"test-pass"};
 $("registerForm").onsubmit({preventDefault(){},target:$("registerForm")});
 assert.equal($("referralForm").hidden,false);assert.equal($("registerForm").hidden,true);assert.equal(calls.length,0);
 $("signupReferral").value="ABC12345";
 await $("skipReferral").onclick();
 assert.equal(calls.length,1);assert.equal(calls[0].url,"/api/customer/register");
 assert.equal(calls[0].data.referralCode,"");assert.equal(calls[0].data.username,"အောင် မင်း");
 assert.equal($("referralForm").hidden,true);
});
test("matching password required, Continue passes exactly entered referral code",async()=>{
 const {$,calls,messages}=browser();
 $("showRegister").onclick();
 $("registerForm").values={username:"Name",email:"fake@example.test",password:"test-pass",confirmPassword:"different"};
 $("registerForm").onsubmit({preventDefault(){},target:$("registerForm")});
 assert.equal($("referralForm").hidden,true);assert.equal(calls.length,0);assert.ok(messages.length);
 $("registerForm").values.confirmPassword="test-pass";
 $("registerForm").onsubmit({preventDefault(){},target:$("registerForm")});
 $("signupReferral").value="a7KP2XB5"; // Wrong case must not be corrected in the browser.
 await $("referralForm").onsubmit({preventDefault(){}});
 assert.equal(calls[0].data.referralCode,"a7KP2XB5");
});

test("invalid email format never reaches the referral screen or sends registration",()=>{
 const {$,calls,messages}=browser();
 $("showRegister").onclick();
 $("registerForm").values={username:"Test Name",email:"not-an-email",password:"test-pass",confirmPassword:"test-pass"};
 $("registerForm").onsubmit({preventDefault(){},target:$("registerForm")});
 assert.equal($("referralForm").hidden,true);
 assert.equal(calls.length,0);assert.ok(messages.length);
});
