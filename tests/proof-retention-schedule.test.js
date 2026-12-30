const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("proof retention sweep runs at startup and every five minutes; worker checks every minute", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");
  assert.ok(source.includes("setInterval(runProofRetentionSweep,5*60*1000)"));
  assert.ok(source.includes("setInterval(runProofDeletionWorker,60000)"));
  assert.ok(source.includes("await runProofRetentionSweep()"));
});
