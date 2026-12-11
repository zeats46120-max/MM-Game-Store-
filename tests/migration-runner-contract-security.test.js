"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const contract = fs.readFileSync(path.join(root, "docs", "MIGRATION-RUNNER-CONTRACT.md"), "utf8");
const review = fs.readFileSync(path.join(root, "docs", "MIGRATION-INDEPENDENT-REVIEW-CHECKLIST.md"), "utf8");
const targetGuardTests = fs.readFileSync(path.join(root, "tests", "migration-target-guard.test.js"), "utf8");
const postconditionsSource = fs.readFileSync(path.join(root, "src", "db", "migrations", "postconditions.js"), "utf8");
const postconditionsTests = fs.readFileSync(path.join(root, "tests", "migration-postconditions.test.js"), "utf8");

test("manifest freeze is blocked until verifier implementation identity is covered", () => {
  assert.ok(contract.includes("does **not** cover the executable `verify(client)` callback"));
  assert.ok(contract.includes("`Object.freeze(function)` does not make the function's behavior or its imported dependencies immutable"));
  assert.ok(contract.includes("**Preferred resolution: remove executable per-migration verifier callbacks from the released manifest.**"));
  assert.ok(contract.includes("exact static SELECT query text"));
  assert.ok(contract.includes("executed from the same already-verified byte buffer"));
  assert.ok(contract.includes('"query": "SELECT EXISTS (...) AS ok"'));
  assert.ok(contract.includes("exactly one result column named `ok`"));
  assert.ok(contract.includes("postconditions.map(p => [p.id, p.query, p.params])"));
  assert.ok(contract.includes("postcondition-engine-v1"));
  assert.ok(contract.includes("Prefer loading the released manifest from checked-in JSON bytes"));
  assert.ok(contract.includes("Current candidate module shape (not approved release format)"));
  assert.ok(contract.includes("This is temporary candidate behavior only"));
  assert.ok(contract.includes("explicitly excluded from the proposed released descriptor contract"));
  assert.ok(review.includes("data-only, checksummed static SELECT postconditions"));
  assert.ok(review.includes("Verify-code identity"));
  assert.ok(review.includes("Test that every verifier-behavior change changes the released identity"));
});

test("target allowlisting is not treated as connected-server authentication", () => {
  assert.ok(contract.includes("does not resolve DNS, pin the resulting address, or authenticate the connected server's database identity"));
  assert.ok(contract.includes("connected database identity must be checked before acquiring the migration lock or issuing DDL"));
  assert.ok(contract.includes("require the exact `sslmode=verify-full` query value"));
  assert.ok(contract.includes("actual `pg.Pool` was constructed from that exact URL without a conflicting `ssl` override"));
  assert.ok(contract.includes("before advisory-lock acquisition and before any DDL"));
  assert.ok(review.includes("The pure parser now requires exact `sslmode=verify-full`"));
  assert.ok(review.includes("rejects URL-level TLS/GSS overrides"));
  assert.ok(review.includes("Connected target identity"));
  assert.ok(contract.includes("requires an explicit `sslmode=verify-full` URL parameter"));
  assert.ok(contract.includes("does not prove the actual pool/socket used that URL unchanged"));
  assert.ok(contract.includes("rejects URL-level TLS/GSS overrides"));
  assert.ok(targetGuardTests.includes('"sslrootcert=%2Ftmp%2Funtrusted-ca.pem"'));
  assert.ok(targetGuardTests.includes('"gssencmode=prefer"'));
  assert.ok(contract.includes("Isolated prototype status (not runner-integrated)"));
  assert.ok(contract.includes("It provides `freezePostconditions()` to copy parsed JSON into a newly frozen data-only structure"));
  assert.ok(contract.includes("The current runner still requires executable `verify(client)` callbacks"));
  assert.ok(postconditionsSource.includes("mmgs-postcondition-engine-v1"));
  assert.ok(postconditionsSource.includes("createReadOnlyClient(client)"));
  assert.ok(postconditionsTests.includes("exactly one PostgreSQL boolean true result"));
});
