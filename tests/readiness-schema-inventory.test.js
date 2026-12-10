"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const inline = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/startup-inline-sql.json"), "utf8"));
const helpers = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/startup-helper-sql.json"), "utf8"));
const doc = fs.readFileSync(path.join(root, "docs/READINESS-SCHEMA-PROBE-INVENTORY.md"), "utf8");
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

test("readiness schema inventory covers every frozen CREATE TABLE relation", () => {
  assert.equal(inline.fixtureCount, 42);
  assert.equal(helpers.fixtureCount, 28);
  assert.equal(fixtures.length, 70);

  const tables = fixtures.flatMap(fixture => {
    const match = fixture.payload.sql.match(/CREATE TABLE IF NOT EXISTS\s+([a-z_][a-z0-9_]*)\s*\(([\s\S]*)\)\s*$/i);
    return match ? [{ name: match[1], body: match[2], fixture: fixture.id }] : [];
  });
  assert.equal(tables.length, 24);
  for (const table of tables) {
    assert.ok(doc.includes(table.name), table.fixture + " relation missing");
    const entries = splitTopLevelComma(table.body);
    const columns = entries
      .filter(entry => !/^(CONSTRAINT|PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY)\b/i.test(entry))
      .map(entry => entry.match(/^([a-z_][a-z0-9_]*)/i)?.[1])
      .filter(Boolean);
    assert.ok(columns.length > 0, table.fixture + " has no parsed columns");
    for (const column of columns) {
      assert.ok(doc.includes(column), table.name + "." + column + " missing from inventory");
    }
  }
});

test("readiness schema inventory covers every explicit index and ALTER TABLE postcondition", () => {
  const indexes = [];
  const alters = [];
  for (const fixture of fixtures) {
    const sql = fixture.payload.sql;
    const index = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF NOT EXISTS)?\s+([a-z_][a-z0-9_]*)/i);
    if (index) indexes.push({ name: index[1], fixture: fixture.id });
    const alter = sql.match(/ALTER TABLE\s+([a-z_][a-z0-9_]*)\s+([\s\S]*)/i);
    if (alter) alters.push({ table: alter[1], fixture: fixture.id });
  }
  assert.equal(indexes.length, 23);
  assert.equal(alters.length, 17);
  for (const index of indexes) assert.ok(doc.includes(index.name), index.fixture + " index missing");
  for (const alter of alters) {
    assert.ok(doc.includes(alter.fixture), alter.fixture + " ALTER TABLE postcondition missing");
    assert.ok(doc.includes(alter.table), alter.fixture + " target relation missing");
  }
});

test("readiness inventory names baseline relations and prohibits runtime side effects", () => {
  for (const relation of ["customers", "orders", "packages", "games"]) {
    assert.ok(doc.includes(relation), "baseline relation missing: " + relation);
  }
  for (const term of [
    "parameterized SELECTs only",
    "CONNECT and SELECT",
    "must not issue DDL/DML",
    "Keep PR #56 draft and unmerged"
  ]) {
    assert.ok(doc.includes(term), "safety requirement missing: " + term);
  }
});


test("readiness inventory records every exact source-derived constraint fragment", () => {
  const tables = fixtures.flatMap(fixture => {
    const match = fixture.payload.sql.match(/CREATE TABLE IF NOT EXISTS\s+([a-z_][a-z0-9_]*)\s*\(([\s\S]*)\)\s*$/i);
    return match ? [{
      fixture: fixture.id,
      relation: match[1],
      constraints: splitTopLevelComma(match[2])
        .filter(entry => /\b(?:PRIMARY KEY|UNIQUE|REFERENCES|CHECK)\b/i.test(entry))
    }] : [];
  });
  const expectedCount = tables.reduce((sum, table) => sum + table.constraints.length, 0);
  assert.equal(expectedCount, 91);
  for (const table of tables) {
    for (const fragment of table.constraints) {
      const normalized = fragment.replace(/\s+/g, " ").trim();
      if (table.fixture === "PWI-001" && normalized.startsWith("payload_sha256 TEXT NOT NULL CHECK(")) {
        assert.ok(doc.includes("PWI-001 source check") && doc.includes("exactly 64 lowercase hexadecimal characters"));
      } else {
        assert.ok(doc.includes("`" + normalized + "`") || doc.includes(normalized),
          table.fixture + " " + table.relation + " constraint missing: " + normalized);
      }
    }
  }
});

test("readiness inventory preserves all 17 exact ALTER TABLE source payloads", () => {
  const alters = fixtures.filter(fixture => /\bALTER TABLE\b/i.test(fixture.payload.sql));
  assert.equal(alters.length, 17);
  for (const fixture of alters) {
    const normalized = fixture.payload.sql.replace(/\s+/g, " ").trim();
    assert.ok(doc.includes("`" + normalized + "`") || doc.includes(normalized),
      fixture.id + " exact ALTER TABLE payload missing");
  }
});


test("readiness inventory records all exact CREATE TABLE column definitions", () => {
  let count = 0;
  for (const fixture of fixtures) {
    const match = fixture.payload.sql.match(/CREATE TABLE IF NOT EXISTS\s+([a-z_][a-z0-9_]*)\s*\(([\s\S]*)\)\s*$/i);
    if (!match) continue;
    const columns = splitTopLevelComma(match[2])
      .filter(entry => !/^(CONSTRAINT|PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY)\b/i.test(entry));
    for (const column of columns) {
      const normalized = column.replace(/\s+/g, " ").trim();
      if (fixture.id === "PWI-001" && normalized.startsWith("payload_sha256 TEXT NOT NULL CHECK(")) {
        assert.ok(doc.includes("PWI-001 source check") && doc.includes("exactly 64 lowercase hexadecimal characters"));
      } else {
        assert.ok(doc.includes("`" + normalized + "`") || doc.includes(normalized),
          fixture.id + " " + match[1] + " column definition missing: " + normalized);
      }
      count += 1;
    }
  }
  assert.equal(count, 180);
});


test("readiness inventory accounts for the package-managed session schema outside frozen fixtures", () => {
  for (const term of [
    "connect-pg-simple@10.0.0",
    "`session`",
    "`sid` VARCHAR NOT NULL",
    "`sess` JSON NOT NULL",
    "`expire` TIMESTAMP(6) NOT NULL",
    "`IDX_session_expire`",
    "createTableIfMissing: false",
    "Missing session schema must fail readiness"
  ]) {
    assert.ok(doc.includes(term), "session-store readiness dependency missing: " + term);
  }
});


test("readiness verifier contract requires session schema and disables implicit creation", () => {
  const contract = fs.readFileSync(
    path.join(root, "docs/READINESS-VERIFIER-CONTRACT.md"),
    "utf8"
  );
  for (const term of [
    "Session-store dependency outside the frozen fixture set",
    "`createTableIfMissing: false`",
    "missing session table must fail readiness",
    "automatic expiry pruning is runtime maintenance"
  ]) {
    assert.ok(contract.toLowerCase().includes(term.toLowerCase()),
      "readiness contract session-store rule missing: " + term);
  }
});
