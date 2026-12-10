"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const fixturePath = path.join(__dirname, "fixtures", "startup-inline-sql.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const sourcePath = path.join(__dirname, "..", "server.pg.js");
const source = fs.readFileSync(sourcePath, "utf8");

test("inline startup SQL fixtures preserve exact source payload bytes and order", () => {
  const sourceBytes = fs.readFileSync(sourcePath);
  const gitBlobSha = crypto.createHash("sha1")
    .update(Buffer.concat([Buffer.from("blob " + sourceBytes.length + "\0"), sourceBytes]))
    .digest("hex");
  assert.equal(fixture.sourceBlobSha, gitBlobSha, "pinned server.pg.js Git blob SHA");
  assert.equal(fixture.formatVersion, 1);
  assert.equal(fixture.sourceBlobSha, "d61e2744256e4cc7846bee1f9121828547819ee9");
  assert.equal(fixture.fixtureCount, 42);
  assert.equal(fixture.fixtures.length, 42);

  const start = source.indexOf("async function start()");
  const end = source.indexOf("\n}\n\nstart()", start);
  assert.notEqual(start, -1, "startup function must exist");
  assert.notEqual(end, -1, "startup function boundary must exist");

  const body = source.slice(start, end);
  const queryPattern = /await pool\.query\(`([\s\S]*?)`\);/g;
  const extracted = [];
  let match;
  while ((match = queryPattern.exec(body)) !== null) {
    if (match[1].trim() === "SELECT 1") continue;
    extracted.push(match[1]);
  }

  assert.equal(extracted.length, 42, "source statement count must match fixture inventory");
  for (let index = 0; index < extracted.length; index += 1) {
    const record = fixture.fixtures[index];
    const sourceBytes = Buffer.from(extracted[index], "utf8");
    const fixtureBytes = Buffer.from(record.payload.sql, "utf8");

    assert.equal(record.id, `WEB-${String(index + 1).padStart(3, "0")}`);
    assert.equal(record.globalOrdinal, index + 1);
    assert.deepEqual(fixtureBytes, sourceBytes, `${record.id} must be byte-identical to source`);
    assert.equal(record.payload.byteLength, sourceBytes.length, `${record.id} byte length`);

    const digest = crypto.createHash("sha256").update(sourceBytes).digest("hex");
    assert.match(record.payload.sha256, /^[a-f0-9]{64}$/, `${record.id} SHA-256 must be populated`);
    assert.equal(record.payload.sha256, digest, `${record.id} SHA-256`);
  }
});
