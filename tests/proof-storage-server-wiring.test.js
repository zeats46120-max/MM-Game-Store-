"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const server = fs.readFileSync(require("node:path").join(__dirname, "..", "server.pg.js"), "utf8");

function section(start, end) {
  const from = server.indexOf(start);
  assert.notEqual(from, -1, "missing section start: " + start);
  const to = server.indexOf(end, from);
  assert.notEqual(to, -1, "missing section end: " + end);
  return server.slice(from, to);
}

test("proof storage remains local by default and requires explicit S3 driver configuration", () => {
  assert.match(server, /process\.env\.PROOF_STORAGE_DRIVER\|\|"local"/);
  assert.match(server, /!\["local","s3"\]\.includes\(proofStorageDriver\)/);
  assert.match(server, /proofStorageDriver==="s3"\?createS3ProofStorageFromEnv\(\):null/);
});

test("deposit upload validates the actual image signature before storage and persists only the returned reference", () => {
  const upload = section(
    'app.post("/api/customer/wallet/deposits"',
    '// Private wallet deposit screenshot'
  );
  const signatureCheck = upload.indexOf('if(!ext)');
  const storageWrite = upload.indexOf('proofRuntime.storeUpload');
  const databaseWrite = upload.indexOf('storedProof.reference');
  assert.ok(signatureCheck >= 0 && storageWrite > signatureCheck);
  assert.ok(databaseWrite > storageWrite);
  assert.match(upload, /enqueueProofStorageOrphan\(pool,"s3:v1:"\+orphanKey\)/);
});

test("private order proof access keeps admin-or-owner authorization before storage reads", () => {
  const route = section(
    'app.get("/api/orders/:id/proof"',
    "// Secure payment proof upload"
  );
  const adminQuery = route.indexOf('if(q.session?.admin)');
  const ownerQuery = route.indexOf('q.session.customerId');
  const unauthorized = route.indexOf('return s.status(401)');
  const storageRead = route.indexOf('sendPrivateProof');
  assert.ok(adminQuery >= 0);
  assert.ok(ownerQuery > adminQuery);
  assert.ok(unauthorized > ownerQuery);
  assert.ok(storageRead > unauthorized);
});

test("private deposit proof access keeps admin-or-owner authorization before storage reads", () => {
  const route = section(
    'app.get("/api/wallet/deposits/:id/proof"',
    "// Place order"
  );
  const adminQuery = route.indexOf('if(q.session?.admin)');
  const ownerQuery = route.indexOf('q.session.customerId');
  const unauthorized = route.indexOf('return s.status(401)');
  const storageRead = route.indexOf('sendPrivateProof');
  assert.ok(adminQuery >= 0);
  assert.ok(ownerQuery > adminQuery);
  assert.ok(unauthorized > ownerQuery);
  assert.ok(storageRead > unauthorized);
});

test("private proof responses preserve no-store and nosniff headers and stream S3 bodies through the app", () => {
  const helper = section("async function sendPrivateProof", "async function discardUpload");
  assert.match(helper, /Cache-Control","private, no-store"/);
  assert.match(helper, /X-Content-Type-Options","nosniff"/);
  assert.match(helper, /await pipeline\(opened\.body,response\)/);
  assert.match(server, /scheduleDepositProofCleanup\(pool,uploadDir,\{storage:proofStorage\}\)/);
});
