"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const manifestPath = path.join(root, "docs", "MIGRATION-MANIFEST-CANDIDATE-MAP.md");
const inlinePath = path.join(root, "tests", "fixtures", "startup-inline-sql.json");
const helperPath = path.join(root, "tests", "fixtures", "startup-helper-sql.json");

function expandFixtureCell(cell) {
  const ids = [];
  const pattern = /\b((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3})(?:\s*[–-]\s*((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3}))?/g;
  let match;
  while ((match = pattern.exec(cell)) !== null) {
    const startId = match[1];
    const endId = match[2];
    if (!endId) {
      ids.push(startId);
      continue;
    }
    const startPrefix = startId.split("-")[0];
    const endPrefix = endId.split("-")[0];
    const start = Number(startId.split("-")[1]);
    const end = Number(endId.split("-")[1]);
    assert.equal(startPrefix, endPrefix, "fixture range cannot cross prefixes");
    assert.ok(end >= start, "fixture range must be ascending");
    for (let value = start; value <= end; value += 1) {
      ids.push(startPrefix + "-" + String(value).padStart(3, "0"));
    }
  }
  return ids;
}

function tableIds(section, rowPattern, fixtureCellIndex) {
  const ids = [];
  for (const line of section.split("\n")) {
    if (!line.startsWith("|") || !rowPattern.test(line)) continue;
    const cells = line.split("|").map(cell => cell.trim());
    ids.push(...expandFixtureCell(cells[fixtureCellIndex] || ""));
  }
  return ids;
}

test("candidate migration map accounts for each frozen SQL fixture exactly once", () => {
  const manifest = fs.readFileSync(manifestPath, "utf8");
  const inline = JSON.parse(fs.readFileSync(inlinePath, "utf8"));
  const helper = JSON.parse(fs.readFileSync(helperPath, "utf8"));
  const fixtureIds = [...inline.fixtures, ...helper.fixtures].map(item => item.id);
  const candidateSection = manifest.split("## Candidate ordered migration map")[1]
    .split("## Why this is not frozen")[0];
  assert.ok(candidateSection, "candidate migration table exists");
  const mappedIds = tableIds(candidateSection, /^\|\s*\d+\s*\|/, 3);
  assert.equal(mappedIds.length, 70, "candidate map payload count");
  assert.equal(new Set(mappedIds).size, 70, "candidate map has no duplicate payload IDs");
  assert.deepEqual([...mappedIds].sort(), [...fixtureIds].sort(),
    "candidate map covers exactly the frozen fixture IDs");
});

test("candidate map preserves the original interleaved global startup payload order", () => {
  const manifest = fs.readFileSync(manifestPath, "utf8");
  const inline = JSON.parse(fs.readFileSync(inlinePath, "utf8"));
  const helper = JSON.parse(fs.readFileSync(helperPath, "utf8"));
  const section = manifest.split("## Original global startup order — verified cross-check")[1];
  assert.ok(section, "global startup order section exists");
  const globalIds = tableIds(section, /^\|\s*[\d–-]+\s*\|/, 2);
  const expected = [
    ...inline.fixtures.filter(item => item.id <= "WEB-034").map(item => item.id),
    ...helper.fixtures.filter(item => item.id.startsWith("OUT-")).map(item => item.id),
    ...inline.fixtures.filter(item => /^WEB-(035|036|037)$/.test(item.id)).map(item => item.id),
    ...helper.fixtures.filter(item => item.id.startsWith("PWI-")).map(item => item.id),
    ...inline.fixtures.filter(item => /^WEB-(038|039)$/.test(item.id)).map(item => item.id),
    ...helper.fixtures.filter(item => item.id.startsWith("WAL-")).map(item => item.id),
    ...helper.fixtures.filter(item => item.id.startsWith("PRT-")).map(item => item.id),
    ...helper.fixtures.filter(item => item.id.startsWith("ORF-")).map(item => item.id),
    ...inline.fixtures.filter(item => /^WEB-(040|041|042)$/.test(item.id)).map(item => item.id)
  ];
  assert.equal(globalIds.length, 70, "global order payload count");
  assert.deepEqual(globalIds, expected, "global order matches startup helper interleaving");
});

test("candidate map source pins match every fixture source identity", () => {
  const manifest = fs.readFileSync(manifestPath, "utf8");
  const inline = JSON.parse(fs.readFileSync(inlinePath, "utf8"));
  const helper = JSON.parse(fs.readFileSync(helperPath, "utf8"));
  const fixtures = [...inline.fixtures, ...helper.fixtures];
  const identities = new Map();
  for (const fixture of fixtures) {
    identities.set(fixture.source.path, fixture.source.blobSha);
  }
  for (const [sourcePath, blobSha] of identities) {
    assert.ok(manifest.includes("`" + sourcePath + "`"), sourcePath + " source path is documented");
    assert.ok(manifest.includes("`" + blobSha + "`"), sourcePath + " source blob pin is documented");
  }
});


test("runner contract distinguishes its historical 17 logical groups from 21 provisional fixture units", () => {
  const candidate = fs.readFileSync(manifestPath, "utf8");
  const runnerContract = fs.readFileSync(
    path.join(root, "docs", "MIGRATION-RUNNER-CONTRACT.md"),
    "utf8"
  );
  const candidateSection = candidate.split("## Candidate ordered migration map")[1]
    .split("## Why this is not frozen")[0];
  const candidateRows = candidateSection.split("\n")
    .filter(line => /^\|\s*\d+\s*\|/.test(line));
  assert.equal(candidateRows.length, 21, "fixture-backed candidate map has 21 provisional units");
  assert.match(runnerContract, /17 rows in the earlier table below are logical groupings only/);
  assert.match(runnerContract, /their row numbers are \*\*not\*\* migration version IDs/);
  assert.match(runnerContract, /21-unit map in `docs\/MIGRATION-MANIFEST-CANDIDATE-MAP\.md`/);
});


test("candidate versions and names are unique, ordered, and stable-format", () => {
  const manifest = fs.readFileSync(manifestPath, "utf8");
  const section = manifest.split("## Candidate ordered migration map")[1]
    .split("## Why this is not frozen")[0];
  const rows = section.split("\n")
    .filter(line => /^\|\s*\d+\s*\|/.test(line))
    .map(line => line.split("|").map(cell => cell.trim()));
  const versions = rows.map(cells => Number(cells[1]));
  const names = rows.map(cells => cells[2]);
  assert.deepEqual(versions, Array.from({ length: 21 }, (_, index) => index + 1));
  assert.equal(new Set(names).size, 21, "candidate names must be unique");
  for (const name of names) {
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "candidate name must use stable kebab-case: " + name);
  }
});


test("captured migration SQL excludes non-transactional and operational side effects", () => {
  const inline = JSON.parse(fs.readFileSync(inlinePath, "utf8"));
  const helper = JSON.parse(fs.readFileSync(helperPath, "utf8"));
  const fixtures = [...inline.fixtures, ...helper.fixtures];
  const forbidden = [
    ["concurrent index DDL", /\b(?:CREATE|DROP)\s+INDEX\s+CONCURRENTLY\b/i],
    ["database or system DDL", /\b(?:CREATE|DROP)\s+DATABASE\b|\bALTER\s+SYSTEM\b/i],
    ["advisory lock call", /\bpg_(?:try_)?advisory_/i],
    ["wallet balance mutation", /\bUPDATE\s+wallets\b/i],
    ["wallet transaction insertion", /\bINSERT\s+INTO\s+wallet_transactions\b/i],
    ["row deletion", /\bDELETE\s+FROM\b/i],
    ["truncate", /\bTRUNCATE\b/i],
    ["sequence mutation", /\b(?:nextval|setval)\s*\(/i]
  ];
  for (const fixture of fixtures) {
    for (const [label, pattern] of forbidden) {
      assert.doesNotMatch(fixture.payload.sql, pattern,
        fixture.id + " must not contain " + label);
    }
  }
});


test("supplier provider seed fixture inserts only disabled placeholders without overwriting existing rows", () => {
  const inline = JSON.parse(fs.readFileSync(inlinePath, "utf8"));
  const fixture = inline.fixtures.find(item => item.id === "WEB-039");
  assert.ok(fixture, "WEB-039 provider seed fixture exists");
  const sql = fixture.payload.sql;
  const rows = [...sql.matchAll(/\('([A-Z0-9]+)'\s*,\s*'[^']*'\s*,\s*NULL\s*,\s*FALSE\s*\)/g)]
    .map(match => match[1]);
  assert.deepEqual(rows, ["HEXZ", "PACKETUP", "IMOTOP"]);
  assert.match(sql, /ON\s+CONFLICT\s*\(\s*code\s*\)\s+DO\s+NOTHING/i);
  assert.doesNotMatch(sql, /DO\s+UPDATE|,\s*TRUE\s*\)/i);
});
