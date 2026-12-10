"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const fixturePath = path.join(__dirname, "fixtures", "startup-helper-sql.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const root = path.join(__dirname, "..");

const groups = [
  { prefix: "OUT", file: "supplier-outbox.js", blob: "4c43d551e21a1ef949f44876f2f40ae0d5bdf60d", start: "async function runSupplierOutboxMigration", end: "/**", count: 3 },
  { prefix: "PWI", file: "suppliers/packetup-webhook-inbox.js", blob: "3df0318a69ded928ac1afe514aeb350e8a4b183a", start: "async function runPacketUpWebhookInboxMigration", end: "async function acceptPacketUpWebhookEvent", count: 2 },
  { prefix: "WAL", file: "wallet-migrations.js", blob: "39c53fbe5855ed537b4f4a62c4c2e634d90a47b1", start: "async function runWalletMigrations", end: "module.exports", count: 16 },
  { prefix: "PRT", file: "wallet-proof-retention.js", blob: "5d12fe5ee27693e7ff66fe1e7c3956871229d4bb", start: "async function runProofRetentionMigration", end: "/**", count: 5 },
  { prefix: "ORF", file: "order-refunds.js", blob: "19174c01b560a09fa39f67c19c83c4e3fe644122", start: "async function runOrderRefundLedgerMigration", end: "async function refundOrderOnce", count: 2 }
];

test("helper migration SQL fixtures preserve exact source payload bytes and order", () => {
  assert.equal(fixture.formatVersion, 1);
  assert.equal(fixture.fixtureCount, 28);
  assert.equal(fixture.fixtures.length, 28);

  for (const group of groups) {
    const sourcePath = path.join(root, group.file);
    const sourceBytes = fs.readFileSync(sourcePath);
    const source = sourceBytes.toString("utf8");
    const gitBlobSha = crypto.createHash("sha1")
      .update(Buffer.concat([Buffer.from("blob " + sourceBytes.length + "\0"), sourceBytes]))
      .digest("hex");
    assert.equal(gitBlobSha, group.blob, group.file + " pinned Git blob SHA");
    const begin = source.indexOf(group.start);
    const finish = source.indexOf(group.end, begin);
    assert.notEqual(begin, -1, group.file + " migration function start");
    assert.notEqual(finish, -1, group.file + " migration function end");
    const body = source.slice(begin, finish);
    const pattern = /await (?:client|pool)\.query\(`([\s\S]*?)`\);/g;
    const extracted = [];
    let match;
    while ((match = pattern.exec(body)) !== null) {
      let sql = match[1];
      if (group.prefix === "OUT") sql = sql.replaceAll("${DEFAULT_MAX_ATTEMPTS}", "5");
      extracted.push(sql);
    }

    assert.equal(extracted.length, group.count, group.prefix + " source statement count");
    const records = fixture.fixtures.filter(item => item.id.startsWith(group.prefix + "-"));
    assert.equal(records.length, group.count, group.prefix + " fixture count");
    if (group.prefix === "OUT") {
      assert.deepEqual(records[0].interpolation, [
        { expression: "${DEFAULT_MAX_ATTEMPTS}", resolvedValue: 5 }
      ], "OUT-001 default interpolation metadata");
      assert.deepEqual(records[1].interpolation, [], "OUT-002 has no interpolation");
      assert.deepEqual(records[2].interpolation, [], "OUT-003 has no interpolation");
    }

    for (let index = 0; index < extracted.length; index += 1) {
      const record = records[index];
      const expected = Buffer.from(extracted[index], "utf8");
      const actual = Buffer.from(record.payload.sql, "utf8");
      assert.equal(record.id, group.prefix + "-" + String(index + 1).padStart(3, "0"));
      assert.equal(record.source.path, group.file);
      assert.equal(record.source.blobSha, group.blob);
      assert.deepEqual(actual, expected, record.id + " byte parity");
      assert.equal(record.payload.byteLength, expected.length, record.id + " byte length");
      assert.match(record.payload.sha256, /^[a-f0-9]{64}$/, record.id + " SHA-256 must be populated");
      assert.equal(record.payload.sha256, crypto.createHash("sha256").update(expected).digest("hex"));
    }
  }
});
