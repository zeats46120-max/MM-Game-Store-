"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");
const routes = fs.readFileSync(path.join(__dirname, "..", "proof-storage", "routes.js"), "utf8");

function section(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, "missing section start: " + start);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, "missing section end: " + end);
  return source.slice(from, to);
}

test("proof storage remains local by default and requires explicit S3 driver configuration", () => {
  assert.match(server, /process\.env\.PROOF_STORAGE_DRIVER\|\|"local"/);
  assert.match(server, /!\["local","s3"\]\.includes\(proofStorageDriver\)/);
  assert.match(server, /proofStorageDriver==="s3"\?createS3ProofStorageFromEnv\(\):null/);
});

test("deposit upload validates the actual image signature before storage and persists only the returned reference", () => {
  const upload = fs.readFileSync(path.join(__dirname, "..", "proof-storage", "deposit-upload.js"), "utf8");
  const signatureCheck = upload.indexOf("const extension = detectProofImage(head);");
  const storageWrite = upload.indexOf("const storedProof = await proofRuntime.storeUpload");
  const databaseWrite = upload.indexOf("VALUES($1,$2,$3,$4) RETURNING id");
  assert.ok(signatureCheck >= 0 && storageWrite > signatureCheck);
  assert.ok(databaseWrite > storageWrite);
  assert.match(upload, /enqueueProofStorageOrphan\(pool, "s3:v1:" \+ orphanKey\)/);
  assert.match(upload, /proofInsertStarted = true/);
  assert.match(upload, /proofInsertCompleted = true/);
  assert.match(upload, /proofInsertStarted && !proofInsertCompleted/);
  assert.match(upload, /object preserved for reconciliation/);
  assert.match(server, /const \{createDepositProofUploadHandler\}=require\("\.\/proof-storage\/deposit-upload"\)/);
  assert.match(server, /app\.post\("\/api\/customer\/wallet\/deposits",customer,uploadProof,createDepositProofUploadHandler\(/);
});

test("both private proof routes retain admin-or-owner authorization before the shared storage read", () => {
  assert.match(routes, /path: "\/api\/orders\/:id\/proof", table: "orders"/);
  assert.match(routes, /path: "\/api\/wallet\/deposits\/:id\/proof", table: "wallet_deposits"/);
  const handler = section(routes, "if (request.session?.admin)", "await sendPrivateProof(");
  assert.ok(handler.indexOf("request.session?.admin") >= 0);
  assert.ok(handler.indexOf("request.session?.customerId") > handler.indexOf("request.session?.admin"));
  assert.ok(handler.indexOf("return response.status(401)") > handler.indexOf("request.session?.customerId"));
  assert.match(server, /registerPrivateProofDownloadRoutes\(app,\{pool,runtime:proofRuntime\}\)/);
});

test("private proof responses preserve no-store and nosniff headers and stream S3 bodies through the app", () => {
  const helper = section(routes, "async function sendPrivateProof", "function registerPrivateProofDownloadRoutes");
  assert.match(helper, /Cache-Control", "private, no-store"/);
  assert.match(helper, /X-Content-Type-Options", "nosniff"/);
  assert.match(helper, /await pipeline\(opened\.body, response\)/);
  assert.match(server, /scheduleDepositProofCleanup\(pool,\s*uploadDir,\s*\{\s*storage:\s*proofStorage\s*\}\)/);
});

test("migration apply CLI requires a distinct staging database URL and explicit confirmation", () => {
  const cli = fs.readFileSync(path.join(__dirname, "..", "scripts", "proof-storage-migrate.js"), "utf8");
  assert.match(cli, /PROOF_MIGRATION_DATABASE_URL/);
  assert.match(cli, /sameDatabaseTarget\(migrationDatabaseUrl,\s*process\.env\.DATABASE_URL\)/);
  assert.match(cli, /PROOF_MIGRATION_ENV\s*!==\s*"staging"/);
  assert.match(cli, /PROOF_MIGRATION_CONFIRM\s*!==\s*"I_UNDERSTAND_STAGING_ONLY"/);
  assert.match(cli, /connectionString: migrationDatabaseUrl|connectionString,/);
});

test("proof inventory, reconciliation, and migration dry-run CLIs enforce read-only PostgreSQL sessions", () => {
  const inventory = fs.readFileSync(path.join(__dirname, "..", "scripts", "proof-storage-inventory.js"), "utf8");
  const reconcile = fs.readFileSync(path.join(__dirname, "..", "scripts", "proof-storage-reconcile.js"), "utf8");
  const migrate = fs.readFileSync(path.join(__dirname, "..", "scripts", "proof-storage-migrate.js"), "utf8");
  assert.match(inventory, /options: "-c default_transaction_read_only=on"/);
  assert.match(reconcile, /options: "-c default_transaction_read_only=on"/);
  assert.match(migrate, /options: "-c default_transaction_read_only=on"/);
  assert.ok(migrate.includes("...(options.apply ? {} : { options:"));
});


test("staging can disable the proof cleanup scheduler without changing the production default", () => {
  assert.match(server, /const proofRetentionCleanupEnabled = process\.env\.PROOF_RETENTION_CLEANUP_ENABLED !== "false";/);
  assert.match(server, /proofRetentionCleanupEnabled\s*\?\s*scheduleDepositProofCleanup\(pool,\s*uploadDir,\s*\{\s*storage:\s*proofStorage\s*\}\)\s*:\s*\(\)\s*=>\s*\{\}/);
  assert.match(server, /if \(!proofRetentionCleanupEnabled\)\s*\{\s*console\.log\("Proof retention cleanup is disabled by configuration"\);\s*\}/);
});

test("the documented cleanup default remains enabled", () => {
  const envExample = fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8");
  assert.match(envExample, /^PROOF_RETENTION_CLEANUP_ENABLED=true$/m);
});
