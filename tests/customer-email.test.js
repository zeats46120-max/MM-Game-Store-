"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {normalizeEmail}=require("../public/js/customer-email");
test("shared email format validation accepts normal email addresses, not malformed lookalikes",()=>{
 for(const v of ["Aye@example.com","user.name+shop@gmail.com","user_1@outlook.com","mail@my-domain.co.uk","  good@example.org  "])assert.equal(normalizeEmail(v),v.trim().toLowerCase());
 for(const v of ["","email","name@","@gmail.com","name@gmail","name@gmail..com","name..x@gmail.com",".name@gmail.com","name.@gmail.com","name@-gmail.com","name@gmail-.com","name@gmail.c","name@gmail.123","a b@gmail.com","a@@gmail.com","abc@.com","name@domain.com/path","a".repeat(65)+"@gmail.com",null])assert.equal(normalizeEmail(v),null);
});
