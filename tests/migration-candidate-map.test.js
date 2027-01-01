"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const inlineFixture = require("./fixtures/startup-inline-sql.json");
const helperFixture = require("./fixtures/startup-helper-sql.json");
const replayCandidate = require("./fixtures/readiness-schema-catalog-candidate.json");
const candidateMap = fs.readFileSync(
  path.join(ROOT, "docs/MIGRATION-MANIFEST-CANDIDATE-MAP.md"),
  "utf8"
);

function expandFixtureRange(cell) {
  const ids = [];
  const pattern = /\b((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3})(?:[–-]((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3}))?\b/g;
  let match;

  while ((match = pattern.exec(cell)) !== null) {
    const first = match[1];
    const last = match[2];
    if (!last) {
      ids.push(first);
      continue;
    }

    const firstParts = /^(WEB|OUT|PWI|WAL|PRT|ORF)-(\d{3})$/.exec(first);
    const lastParts = /^(WEB|OUT|PWI|WAL|PRT|ORF)-(\d{3})$/.exec(last);
    assert.ok(firstParts && lastParts, "fixture range endpoints must be valid IDs");
    assert.equal(firstParts[1], lastParts[1], "fixture ranges must not cross prefixes");
    const start = Number(firstParts[2]);
    const end = Number(lastParts[2]);
    assert.ok(end >= start, "fixture ranges must be ascending");
    for (let value = start; value <= end; value += 1) {
      ids.push(firstParts[1] + "-" + String(value).padStart(3, "0"));
    }
  }

  return ids;
}

function extractCandidateMapOrder(markdown) {
  const start = markdown.indexOf("## Candidate ordered migration map");
  const end = markdown.indexOf("## Why this is not frozen", start);
  assert.ok(start >= 0 && end > start, "candidate map table boundaries must exist");

  return markdown.slice(start, end)
    .split("\n")
    .filter(line => /^\|\s*\d+\s*\|/.test(line))
    .flatMap(line => {
      const cells = line.split("|");
      assert.ok(cells.length >= 5, "candidate map row must have all columns");
      return expandFixtureRange(cells[3]);
    });
}

test("candidate migration map covers every captured startup SQL fixture exactly once", () => {
  const inlineIds = inlineFixture.fixtures.map(item => item.id);
  const helperIds = helperFixture.fixtures.map(item => item.id);
  const allFixtureIds = [...inlineIds, ...helperIds];
  const candidateOrder = replayCandidate.executionOrder;
  const mapOrder = extractCandidateMapOrder(candidateMap);

  assert.equal(inlineFixture.fixtureCount, 42);
  assert.equal(helperFixture.fixtureCount, 28);
  assert.equal(allFixtureIds.length, 70);
  assert.equal(new Set(allFixtureIds).size, 70, "captured fixture IDs must be unique");
  assert.equal(candidateOrder.length, 70);
  assert.equal(new Set(candidateOrder).size, 70, "candidate execution order must not repeat IDs");
  assert.deepEqual([...candidateOrder].sort(), [...allFixtureIds].sort(),
    "candidate execution order must contain every captured fixture and no unknown ID");
  assert.deepEqual(mapOrder, candidateOrder,
    "the 21-unit manifest map must expand to the exact audited startup execution order");
});

test("candidate execution order preserves inline ordinals and helper source order", () => {
  const inlineIdsByOrdinal = [...inlineFixture.fixtures]
    .sort((left, right) => left.globalOrdinal - right.globalOrdinal)
    .map(item => item.id);
  const helperIdsInSourceOrder = helperFixture.fixtures.map(item => item.id);

  assert.deepEqual(
    replayCandidate.executionOrder.filter(id => id.startsWith("WEB-")),
    inlineIdsByOrdinal,
    "WEB fixtures must retain their original globalOrdinal order"
  );
  assert.deepEqual(
    replayCandidate.executionOrder.filter(id => !id.startsWith("WEB-")),
    helperIdsInSourceOrder,
    "helper fixture groups must retain their original source order"
  );
});


test("candidate fixture interleaving matches the live startup source call order", () => {
  const startupSource = fs.readFileSync(path.join(ROOT, "server.pg.js"), "utf8");
  const sourceAnchors = [
    "await runSupplierOutboxMigration(pool);",
    "CREATE TABLE IF NOT EXISTS customer_order_idempotency",
    "await runPacketUpWebhookInboxMigration(pool);",
    "CREATE INDEX IF NOT EXISTS supplier_package_mappings_package_idx",
    "INSERT INTO supplier_providers (code, name, base_url, enabled)",
    "await runWalletMigrations(pool);",
    "await runProofRetentionMigration(pool);",
    "await runOrderRefundLedgerMigration(pool);",
    "CREATE TABLE IF NOT EXISTS game_topup_settings"
  ];
  const offsets = sourceAnchors.map(anchor => startupSource.indexOf(anchor));

  assert.ok(offsets.every(offset => offset >= 0), "all source-order anchors must exist");
  for (let index = 1; index < offsets.length; index += 1) {
    assert.ok(
      offsets[index - 1] < offsets[index],
      "startup source order changed between: " + sourceAnchors[index - 1] +
        " and " + sourceAnchors[index]
    );
  }
});
