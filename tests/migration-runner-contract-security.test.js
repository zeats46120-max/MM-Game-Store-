"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const contract = fs.readFileSync(path.join(root, "docs", "MIGRATION-RUNNER-CONTRACT.md"), "utf8");
const review = fs.readFileSync(path.join(root, "docs", "MIGRATION-INDEPENDENT-REVIEW-CHECKLIST.md"), "utf8");

test("manifest freeze is blocked until verifier implementation identity is covered", () => {
  assert.match(contract, /does \*\*not\*\* cover the executable `verify\(client\)` callback/);
  assert.match(contract, /function\) does not make the function's behavior or its imported dependencies immutable/);
  assert.match(contract, /deterministic verifier-code identity design/);
  assert.match(review, /Verify-code identity/);
  assert.match(review, /changing verifier behavior changes the released migration identity/);
});

test("target allowlisting is not treated as connected-server authentication", () => {
  assert.match(contract, /does not resolve DNS, pin the resulting address, or authenticate the connected server's database identity/);
  assert.match(contract, /connected database identity must be checked before acquiring the migration lock or issuing DDL/);
  assert.match(review, /Connected target identity/);
});
