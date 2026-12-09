"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const runner = fs.readFileSync(path.join(__dirname, "..", "supplier-worker.pg.js"), "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));

test("supplier worker requires an explicit enable flag and credentials", () => {
  assert.match(runner, /ENABLE_SUPPLIER_WORKER !== "true"/);
  assert.match(runner, /PACKETUP_API_KEY/);
  assert.match(runner, /PACKETUP_API_SECRET/);
  assert.match(runner, /DATABASE_URL/);
});

test("supplier worker runs as a separate process, not the public web server", () => {
  assert.equal(pkg.scripts["start:supplier-worker"], "node supplier-worker.pg.js");
  assert.equal(pkg.scripts.start, "node server.pg.js");
});
