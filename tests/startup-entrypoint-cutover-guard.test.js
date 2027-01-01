"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const web = fs.readFileSync(path.join(root, "server.pg.js"), "utf8");
const worker = fs.readFileSync(path.join(root, "supplier-worker.pg.js"), "utf8");

function position(source, pattern, label) {
  const match = pattern.exec(source);
  assert.ok(match, label + " must remain present until the reviewed cutover is implemented");
  return match.index;
}

test("web startup keeps every legacy migration callback before listening until readiness cutover", () => {
  const start = position(web, /async function start\s*\(\)\s*\{/, "web start()");
  const listen = position(web, /\bapp\.listen\s*\(/, "web app.listen()");
  const callbacks = [
    [/\bawait runSupplierOutboxMigration\s*\(pool\)/, "supplier outbox migration"],
    [/\bawait runPacketUpWebhookInboxMigration\s*\(pool\)/, "PacketUP webhook inbox migration"],
    [/\bawait runWalletMigrations\s*\(pool\)/, "wallet migration"],
    [/\bawait runProofRetentionMigration\s*\(pool\)/, "proof retention migration"],
    [/\bawait runOrderRefundLedgerMigration\s*\(pool\)/, "order refund ledger migration"]
  ];
  let previous = start;
  for (const [pattern, label] of callbacks) {
    const current = position(web, pattern, label);
    assert.ok(current > previous, label + " must preserve the audited startup order");
    assert.ok(current < listen, label + " must complete before the web server accepts traffic");
    previous = current;
  }
  assert.ok(listen > previous, "web listener must remain after all legacy schema callbacks");

  // This guard intentionally documents the pre-cutover state. Replace it with
  // positive readiness-gate assertions in the same change that removes callbacks.
  assert.doesNotMatch(web, /require\(["'][^"']*db\/migrations\/readiness["']\)/,
    "do not partially wire readiness without the complete frozen manifest and probes");
});

test("supplier worker retains its schema migration barrier before either processing loop", () => {
  const migrationImport = position(
    worker,
    /require\(["']\.\/order-refunds["']\)/,
    "order refund migration import"
  );
  const migrationCall = position(
    worker,
    /\bawait runOrderRefundLedgerMigration\s*\(pool\)/,
    "order refund migration call"
  );
  const webhook = position(
    worker,
    /\bawait processNextPacketUpWebhookEvent\s*\(pool\)/,
    "PacketUP webhook processing"
  );
  const outbox = position(
    worker,
    /\bawait worker\.runOnce\s*\(\)/,
    "supplier outbox processing"
  );
  assert.ok(migrationCall > migrationImport, "worker migration call follows its import");
  assert.ok(webhook > migrationCall, "webhook processing must not start before schema migration");
  assert.ok(outbox > migrationCall, "outbox processing must not start before schema migration");
  assert.match(worker, /await closePoolOnce\(\)\.catch\(\(\)\s*=>\s*\{\}\)/,
    "worker startup failure must attempt to close the pool");
});

test("cutover guard documents the prerequisite instead of treating current startup as ready", () => {
  const contract = fs.readFileSync(
    path.join(root, "docs", "STARTUP-ENTRYPOINT-CUTOVER.md"),
    "utf8"
  );
  assert.match(contract, /NOT READY FOR CUTOVER/);
  assert.match(contract, /implicitly searches `pg_catalog` before the configured path/);
  assert.match(contract, /shadow function/i);
  assert.match(contract, /immutable 21-unit manifest/i);
  assert.match(contract, /independent review/i);
  assert.match(contract, /No staging or production database/);
});
