"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {registerHealthRoute}=require("../health-endpoint");

test("health endpoint registers a shallow successful readiness response",()=>{
  let registeredPath;
  let handler;
  const app={get(path,callback){registeredPath=path;handler=callback;}};
  registerHealthRoute(app);
  assert.equal(registeredPath,"/health");
  let statusCode;
  let body;
  handler({}, {status(code){statusCode=code;return this;},json(value){body=value;return this;}});
  assert.equal(statusCode,200);
  assert.deepEqual(body,{ok:true});
});

test("health endpoint registration rejects an invalid app",()=>{
  assert.throws(()=>registerHealthRoute(null),/Express app is required/);
});
