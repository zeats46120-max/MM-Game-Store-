"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
const contract = read("docs/MIGRATION-RUNNER-CONTRACT.md");
const review = read("docs/MIGRATION-INDEPENDENT-REVIEW-CHECKLIST.md");
const targetGuardTests = read("tests/migration-target-guard.test.js");
const postconditionsSource = read("src/db/migrations/postconditions.js");
const manifestSource = read("src/db/migrations/manifest-utils.js");
const runnerSource = read("src/db/migrations/runner.js");
const readinessSource = read("src/db/migrations/readiness.js");
const postconditionsTests = read("tests/migration-postconditions.test.js");

test("migration verifier identity is data-only, checksummed, and shared by apply/readiness", () => {
  assert.ok(contract.includes("Verifier identity — candidate implementation updated; release freeze still blocked"));
  assert.ok(contract.includes("mmgs-migration-checksum-v2"));
  assert.ok(contract.includes("mmgs-postcondition-engine-v1"));
  assert.ok(contract.includes("no approved checked-in released manifest JSON artifact"));
  assert.ok(contract.includes("semantic/version identifier, not a cryptographic hash of the engine source bytes"));
  assert.ok(review.includes("Verify-code identity"));
  assert.ok(review.includes("engine identifier is a semantic version label, not a hash of engine source bytes"));
  assert.ok(postconditionsSource.includes("function freezePostconditions(input)"));
  assert.ok(postconditionsSource.includes("createReadOnlyClient(client)"));
  assert.ok(manifestSource.includes("validatePostconditions(migration.postconditions)"));
  assert.ok(manifestSource.includes("mmgs-migration-checksum-v2"));
  assert.ok(manifestSource.includes("function parseMigrationManifestJson(bytes)"));
  assert.ok(manifestSource.includes("const sourceBytes = Buffer.from(bytes)"));
  assert.ok(manifestSource.includes("MIGRATION_MANIFEST_JSON_NOT_CANONICAL"));
  assert.ok(manifestSource.includes("deepFreezeJson(parsed)"));
  assert.ok(contract.includes("no production startup/CLI callsite uses this parser"));
  assert.ok(contract.includes("it does not switch to or verify a restricted SELECT-only role"));
  assert.ok(contract.includes("not a database privilege boundary"));
  assert.ok(review.includes("The candidate SQL wrapper is a conservative text filter only"));
  assert.ok(runnerSource.includes("executePostconditions(client, migration.postconditions)"));
  assert.ok(readinessSource.includes("executePostconditions(readonlyClient, migration.postconditions)"));
  assert.ok(readinessSource.includes("READINESS_DEDICATED_CLIENT_REQUIRED"));
  assert.ok(read("tests/migration-readiness.test.js").includes("readiness rejects a Pool-shaped query object before its first query"));
  assert.equal(runnerSource.includes("migration.verify"), false);
  assert.equal(readinessSource.includes("migration.verify"), false);
  assert.ok(postconditionsTests.includes("exactly one PostgreSQL boolean true result"));
  assert.ok(postconditionsTests.includes("JSON-parsed postconditions are copied into immutable data"));
  assert.ok(read("tests/migration-manifest-utils.test.js").includes("manifest JSON loader rejects non-canonical bytes, duplicate keys, invalid UTF-8, and oversized input"));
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
  assert.ok(targetGuardTests.includes("encoded aliases cannot create duplicate or ambiguous TLS mode parameters"));
  assert.ok(targetGuardTests.includes("TLS mode rejects case-variant keys and non-exact values"));
});
