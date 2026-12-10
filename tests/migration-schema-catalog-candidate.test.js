"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const inline = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/startup-inline-sql.json"), "utf8"));
const helpers = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/startup-helper-sql.json"), "utf8"));
const candidate = JSON.parse(fs.readFileSync(
  path.join(root, "tests/fixtures/readiness-schema-catalog-candidate.json"), "utf8"
));
const fixtures = [...inline.fixtures, ...helpers.fixtures];

function splitTopLevelComma(source) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote && source[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts;
}

test("machine-readable schema candidate covers every frozen fixture exactly once", () => {
  assert.equal(candidate.status, "source-derived review candidate; not runtime authority");
  assert.equal(candidate.counts.fixtures, 70);
  assert.equal(candidate.counts.relations, 24);
  assert.equal(candidate.counts.columns, 180);
  assert.equal(candidate.counts.constraintFragments, 91);
  assert.equal(candidate.counts.explicitIndexes, 23);
  assert.equal(candidate.counts.alterStatements, 17);
  const allIds = [
    ...candidate.relations.map(item => item.fixtureId),
    ...candidate.indexes.map(item => item.fixtureId),
    ...candidate.alterStatements.map(item => item.fixtureId),
    ...candidate.otherStatements.map(item => item.fixtureId)
  ];
  assert.equal(allIds.length, 70);
  assert.equal(new Set(allIds).size, 70);
  assert.deepEqual([...allIds].sort(), fixtures.map(item => item.id).sort());
  assert.equal(candidate.executionOrder.length, 70);
  assert.equal(new Set(candidate.executionOrder).size, 70);
  assert.deepEqual([...candidate.executionOrder].sort(), fixtures.map(item => item.id).sort());
  const position = id => candidate.executionOrder.indexOf(id);
  assert.ok(position("OUT-001") < position("WEB-035"));
  assert.ok(position("WEB-038") < position("PWI-001"));
  assert.ok(position("PWI-002") < position("WEB-039"));
  assert.ok(position("WEB-039") < position("WAL-001"));
  assert.ok(position("WAL-016") < position("PRT-001"));
  assert.ok(position("PRT-005") < position("ORF-001"));
  assert.ok(position("ORF-002") < position("WEB-040"));
  assert.match(candidate.executionOrderStatus, /verified against server\.pg\.js/);
  assert.deepEqual(candidate.baselineRelations.map(item => item.name),
    ["customers", "games", "packages", "orders"]);
  assert.ok(candidate.baselineRelations.every(item =>
    item.requiredColumns.length > 0 && item.requiredColumns.includes("id")
  ));
  assert.match(candidate.baselineRelationStatus, /complete baseline table definitions.*not established/);
});

test("candidate relation columns and constraint fragments match exact CREATE TABLE fixtures", () => {
  for (const relation of candidate.relations) {
    const fixture = fixtures.find(item => item.id === relation.fixtureId);
    assert.ok(fixture, relation.fixtureId);
    const match = fixture.payload.sql.match(
      /CREATE TABLE IF NOT EXISTS\s+([a-z_][a-z0-9_]*)\s*\(([\s\S]*)\)\s*$/
    );
    assert.ok(match);
    assert.equal(match[1], relation.name);
    const entries = splitTopLevelComma(match[2]);
    const columns = entries.filter(entry =>
      !/^(CONSTRAINT|PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY)\b/i.test(entry)
    );
    const constraints = entries.filter(entry =>
      /\b(?:PRIMARY KEY|UNIQUE|REFERENCES|CHECK)\b/i.test(entry)
    );
    assert.deepEqual(relation.columns.map(item => item.definition), columns, relation.fixtureId);
    assert.deepEqual(relation.constraintFragments, constraints, relation.fixtureId);
  }
});

test("candidate indexes, ALTER payloads, and other statements retain byte-exact SQL", () => {
  for (const item of candidate.indexes) {
    const fixture = fixtures.find(entry => entry.id === item.fixtureId);
    assert.equal(item.sql, fixture.payload.sql);
    assert.match(item.sql, new RegExp("CREATE\\s+" + (item.unique ? "UNIQUE\\s+" : "") + "INDEX", "i"));
  }
  for (const item of candidate.alterStatements) {
    const fixture = fixtures.find(entry => entry.id === item.fixtureId);
    assert.equal(item.sql, fixture.payload.sql);
    assert.match(item.sql, /\bALTER TABLE\b/i);
  }
  for (const item of candidate.otherStatements) {
    const fixture = fixtures.find(entry => entry.id === item.fixtureId);
    assert.equal(item.sql, fixture.payload.sql);
    assert.equal(item.sha256, fixture.payload.sha256);
  }
});


test("serial sequence candidates cover every SERIAL declaration with exact ownership source", () => {
  const expected = [];
  for (const relation of candidate.relations) {
    for (const column of relation.columns) {
      const match = column.definition.match(/\b(BIGSERIAL|SERIAL|SMALLSERIAL)\b/i);
      if (!match) continue;
      const declaredType = match[1].toUpperCase();
      expected.push({
        relation: relation.name,
        column: column.name,
        declaredType,
        expectedSequenceName: relation.name + "_" + column.name + "_seq",
        expectedCatalogType: declaredType === "BIGSERIAL" ? "bigint" :
          declaredType === "SMALLSERIAL" ? "smallint" : "integer",
        defaultStart: "1",
        defaultIncrement: "1",
        defaultCache: "1",
        defaultCycle: false,
        ownershipKind: "a",
        sourceFixtureId: relation.fixtureId
      });
    }
  }
  assert.deepEqual(candidate.sequenceCandidates, expected);
  assert.equal(candidate.sequenceCandidates.length, 18);
  assert.ok(candidate.sequenceCandidates.every(item => item.expectedSequenceName.length <= 63));
});

test("candidate execution order is frozen to reviewed startup and helper order", () => {
  assert.deepEqual(candidate.executionOrder, [
    ...Array.from({ length: 34 }, (_, i) => "WEB-" + String(i + 1).padStart(3, "0")),
    "OUT-001", "OUT-002", "OUT-003",
    "WEB-035", "WEB-036", "WEB-037", "WEB-038",
    "PWI-001", "PWI-002",
    "WEB-039",
    ...Array.from({ length: 16 }, (_, i) => "WAL-" + String(i + 1).padStart(3, "0")),
    ...Array.from({ length: 5 }, (_, i) => "PRT-" + String(i + 1).padStart(3, "0")),
    "ORF-001", "ORF-002", "WEB-040", "WEB-041", "WEB-042"
  ]);
  assert.equal(candidate.executionOrderSource.applicationEntrypoint, "server.pg.js");
  assert.equal(candidate.executionOrderSource.reviewedRef, "fix/staging-proof-cleanup-guard");
  assert.equal(candidate.executionOrderSource.transactionLockPreserved,
    "wallet helper acquires pg_advisory_xact_lock(74125,1) before WAL-001..WAL-016");
});

test("candidate records the exact replayed PostgreSQL catalog and ALTER effects", () => {
  assert.deepEqual(candidate.finalReplayCatalog, {
    artifact: "tests/fixtures/readiness-schema-catalog-replayed.json",
    postReplayRelations: 24,
    postReplayColumns: 188,
    postReplayOwnedSequences: 18,
    postReplayConstraints: 103,
    postReplayIndexes: 63,
    sourceRef: "PostgreSQL 16 disposable schema replay of the exact 70 fixture payloads",
    status: "review-only expected catalog; generated by replay and not yet approved as runtime readiness authority"
  });
  assert.deepEqual(candidate.alterColumnEffectNotes.map(item => item.relation),
    ["store_package_price_history", "supplier_game_mappings", "supplier_package_mappings",
      "supplier_orders", "game_topup_settings", "wallet_withdrawals", "proof_deletion_outbox"]);
  assert.deepEqual(candidate.alterColumnEffectNotes.slice(-2).map(item => item.addedColumns), [[], []]);
});
