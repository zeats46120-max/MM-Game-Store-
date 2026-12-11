"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const map = fs.readFileSync(path.join(ROOT, "docs/MIGRATION-MANIFEST-CANDIDATE-MAP.md"), "utf8");
const matrix = fs.readFileSync(path.join(ROOT, "docs/MIGRATION-POSTCONDITION-CANDIDATE-MATRIX.md"), "utf8");
const inline = require("./fixtures/startup-inline-sql.json");
const helper = require("./fixtures/startup-helper-sql.json");

function expandIds(value) {
  const result = [];
  const pattern = /\b((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3})(?:[–-]((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3}))?\b/g;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    if (!match[2]) {
      result.push(match[1]);
      continue;
    }
    const first = /^(WEB|OUT|PWI|WAL|PRT|ORF)-(\d{3})$/.exec(match[1]);
    const last = /^(WEB|OUT|PWI|WAL|PRT|ORF)-(\d{3})$/.exec(match[2]);
    assert.ok(first && last);
    assert.equal(first[1], last[1]);
    for (let n = Number(first[2]); n <= Number(last[2]); n += 1) {
      result.push(first[1] + "-" + String(n).padStart(3, "0"));
    }
  }
  return result;
}

function tableRows(document, heading, nextHeading) {
  const start = document.indexOf(heading);
  const end = nextHeading ? document.indexOf(nextHeading, start) : document.length;
  assert.ok(start >= 0 && end > start, "required matrix section must exist");
  return document.slice(start, end).split("\n")
    .filter(line => /^\|\s*\d+\s*\|/.test(line));
}

test("postcondition matrix defines one non-empty review row for each of 21 candidate units", () => {
  const rows = tableRows(matrix, "## Candidate per-unit postconditions", "## Cross-unit and global postconditions");
  assert.equal(rows.length, 21);
  rows.forEach((line, index) => {
    const cells = line.split("|").map(cell => cell.trim());
    assert.equal(Number(cells[1]), index + 1);
    assert.ok(cells[2].length > 0, "each unit must name fixture IDs");
    assert.ok(cells[3].length > 30, "each unit must state a concrete postcondition");
    assert.ok(cells[4].length > 20, "each unit must state a preservation/failure condition");
  });
});

test("postcondition matrix covers the same 70 fixture IDs exactly once as the candidate map", () => {
  const mapRows = tableRows(map, "## Candidate ordered migration map", "## Why this is not frozen");
  const matrixRows = tableRows(matrix, "## Candidate per-unit postconditions", "## Cross-unit and global postconditions");
  const mapIds = mapRows.flatMap(line => expandIds(line.split("|")[3]));
  const matrixIds = matrixRows.flatMap(line => expandIds(line.split("|")[2]));
  const captured = [...inline.fixtures, ...helper.fixtures].map(item => item.id);

  assert.equal(mapIds.length, 70);
  assert.equal(matrixIds.length, 70);
  assert.equal(new Set(matrixIds).size, 70, "matrix must not repeat fixture IDs");
  assert.deepEqual(matrixIds, mapIds, "matrix must preserve exact candidate unit and fixture order");
  assert.deepEqual([...matrixIds].sort(), [...captured].sort(), "matrix must cover all captured fixture IDs");
});

test("postcondition matrix remains explicitly provisional and forbids deriving runtime authority from documentation", () => {
  assert.match(matrix, /NOT a frozen manifest, executable probe set, or authorization/i);
  assert.match(matrix, /boundary smoke assertions, not complete intermediate catalog snapshots/i);
  assert.match(matrix, /Do not generate checksums, assign released migration IDs, connect to staging\/production/i);
});


test("PostgreSQL replay boundary assertions terminate exactly at each of the 21 candidate-unit fixture boundaries", () => {
  const fs = require("node:fs");
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  const matrixRows = tableRows(matrix, "## Candidate per-unit postconditions", "## Cross-unit and global postconditions");
  const expectedBoundaries = matrixRows.map(line => {
    const cells = line.split("|").map(cell => cell.trim());
    const ids = expandIds(cells[2]);
    assert.ok(ids.length > 0, "each candidate unit must contain fixture IDs");
    return ids[ids.length - 1];
  });
  const actualBoundaries = [...integration.matchAll(/after:\s*"((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3})"/g)]
    .map(match => match[1]);

  assert.equal(expectedBoundaries.length, 21);
  assert.equal(actualBoundaries.length, 21);
  assert.equal(new Set(actualBoundaries).size, 21, "replay boundary IDs must be unique");
  assert.deepEqual(actualBoundaries, expectedBoundaries,
    "every disposable-PostgreSQL smoke assertion must run after the final fixture in its exact candidate unit");
});

test("all 21 candidate rollback probes are unique, single-statement read-only absence checks", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  const start = integration.indexOf("const CANDIDATE_UNIT_ROLLBACK_PROBES = Object.freeze([");
  const endMarker = "].map(probes => Object.freeze(probes)));";
  const end = integration.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "candidate rollback probe inventory must exist");

  const declaration = integration.slice(start, end + endMarker.length);
  const probes = [...declaration.matchAll(/\["(SELECT[^"]*)"\]/g)]
    .map(match => match[1]);

  assert.equal(probes.length, 21, "every candidate unit needs one rollback probe");
  assert.equal(new Set(probes).size, 21, "rollback probes must not be duplicated");
  for (const probe of probes) {
    assert.match(probe, /^SELECT\b/i);
    assert.match(probe, /\sAS absent$/i);
    assert.doesNotMatch(
      probe,
      /;|--|\/\*|\*\/|\b(?:INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|COPY|LOCK|SET)\b/i,
      "rollback probes must remain one read-only statement"
    );
  }

  assert.match(integration, /assert\.rejects\(client\.query\("SELECT 1 \/ 0"\)/,
    "each candidate transaction must encounter an injected failure");
  assert.match(integration, /await client\.query\("ROLLBACK"\)/,
    "the injected failure path must roll back");
  assert.match(integration, /await client\.query\("COMMIT"\)/,
    "the same candidate group must be retried and committed");
  assert.match(integration, /await assertCandidateUnitBoundary\(client, schema, boundary\)/,
    "the successful retry must satisfy its candidate boundary assertion");
});

test("candidate rollback integration injects failure after every SQL statement before exact-unit retry", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  assert.ok(integration.includes("function splitSqlStatements(sql)"),
    "fixture payloads must be split without breaking quoted or dollar-quoted bodies");
  assert.ok(integration.includes("for (let statementIndex = 0; statementIndex < statements.length; statementIndex += 1)"),
    "every SQL statement in every fixture payload must be a failure-injection boundary");
  assert.ok(integration.includes("await applyGroup(fixtureIndex, statementIndex)"),
    "the test must execute each candidate-unit statement prefix before injecting failure");
  assert.ok(integration.includes('SQL statement " + (statementIndex + 1)'),
    "failure diagnostics must identify the exact statement position");
  assert.ok(integration.includes('await applyGroup();\n      await client.query("COMMIT")'),
    "the complete candidate unit must be replayed and committed after all injected rollbacks");
  assert.ok(integration.includes("injectedStatementFailures += 1"));
  assert.ok(integration.includes("assert.equal(injectedStatementFailures, expectedStatementFailures"),
    "the PostgreSQL test must prove every individual SQL statement was injected");
});e strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const map = fs.readFileSync(path.join(ROOT, "docs/MIGRATION-MANIFEST-CANDIDATE-MAP.md"), "utf8");
const matrix = fs.readFileSync(path.join(ROOT, "docs/MIGRATION-POSTCONDITION-CANDIDATE-MATRIX.md"), "utf8");
const inline = require("./fixtures/startup-inline-sql.json");
const helper = require("./fixtures/startup-helper-sql.json");

function expandIds(value) {
  const result = [];
  const pattern = /\b((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3})(?:[–-]((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3}))?\b/g;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    if (!match[2]) {
      result.push(match[1]);
      continue;
    }
    const first = /^(WEB|OUT|PWI|WAL|PRT|ORF)-(\d{3})$/.exec(match[1]);
    const last = /^(WEB|OUT|PWI|WAL|PRT|ORF)-(\d{3})$/.exec(match[2]);
    assert.ok(first && last);
    assert.equal(first[1], last[1]);
    for (let n = Number(first[2]); n <= Number(last[2]); n += 1) {
      result.push(first[1] + "-" + String(n).padStart(3, "0"));
    }
  }
  return result;
}

function tableRows(document, heading, nextHeading) {
  const start = document.indexOf(heading);
  const end = nextHeading ? document.indexOf(nextHeading, start) : document.length;
  assert.ok(start >= 0 && end > start, "required matrix section must exist");
  return document.slice(start, end).split("\n")
    .filter(line => /^\|\s*\d+\s*\|/.test(line));
}

test("postcondition matrix defines one non-empty review row for each of 21 candidate units", () => {
  const rows = tableRows(matrix, "## Candidate per-unit postconditions", "## Cross-unit and global postconditions");
  assert.equal(rows.length, 21);
  rows.forEach((line, index) => {
    const cells = line.split("|").map(cell => cell.trim());
    assert.equal(Number(cells[1]), index + 1);
    assert.ok(cells[2].length > 0, "each unit must name fixture IDs");
    assert.ok(cells[3].length > 30, "each unit must state a concrete postcondition");
    assert.ok(cells[4].length > 20, "each unit must state a preservation/failure condition");
  });
});

test("postcondition matrix covers the same 70 fixture IDs exactly once as the candidate map", () => {
  const mapRows = tableRows(map, "## Candidate ordered migration map", "## Why this is not frozen");
  const matrixRows = tableRows(matrix, "## Candidate per-unit postconditions", "## Cross-unit and global postconditions");
  const mapIds = mapRows.flatMap(line => expandIds(line.split("|")[3]));
  const matrixIds = matrixRows.flatMap(line => expandIds(line.split("|")[2]));
  const captured = [...inline.fixtures, ...helper.fixtures].map(item => item.id);

  assert.equal(mapIds.length, 70);
  assert.equal(matrixIds.length, 70);
  assert.equal(new Set(matrixIds).size, 70, "matrix must not repeat fixture IDs");
  assert.deepEqual(matrixIds, mapIds, "matrix must preserve exact candidate unit and fixture order");
  assert.deepEqual([...matrixIds].sort(), [...captured].sort(), "matrix must cover all captured fixture IDs");
});

test("postcondition matrix remains explicitly provisional and forbids deriving runtime authority from documentation", () => {
  assert.match(matrix, /NOT a frozen manifest, executable probe set, or authorization/i);
  assert.match(matrix, /boundary smoke assertions, not complete intermediate catalog snapshots/i);
  assert.match(matrix, /Do not generate checksums, assign released migration IDs, connect to staging\/production/i);
});


test("PostgreSQL replay boundary assertions terminate exactly at each of the 21 candidate-unit fixture boundaries", () => {
  const fs = require("node:fs");
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  const matrixRows = tableRows(matrix, "## Candidate per-unit postconditions", "## Cross-unit and global postconditions");
  const expectedBoundaries = matrixRows.map(line => {
    const cells = line.split("|").map(cell => cell.trim());
    const ids = expandIds(cells[2]);
    assert.ok(ids.length > 0, "each candidate unit must contain fixture IDs");
    return ids[ids.length - 1];
  });
  const actualBoundaries = [...integration.matchAll(/after:\s*"((?:WEB|OUT|PWI|WAL|PRT|ORF)-\d{3})"/g)]
    .map(match => match[1]);

  assert.equal(expectedBoundaries.length, 21);
  assert.equal(actualBoundaries.length, 21);
  assert.equal(new Set(actualBoundaries).size, 21, "replay boundary IDs must be unique");
  assert.deepEqual(actualBoundaries, expectedBoundaries,
    "every disposable-PostgreSQL smoke assertion must run after the final fixture in its exact candidate unit");
});

test("all 21 candidate rollback probes are unique, single-statement read-only absence checks", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  const start = integration.indexOf("const CANDIDATE_UNIT_ROLLBACK_PROBES = Object.freeze([");
  const endMarker = "].map(probes => Object.freeze(probes)));";
  const end = integration.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "candidate rollback probe inventory must exist");

  const declaration = integration.slice(start, end + endMarker.length);
  const probes = [...declaration.matchAll(/\["(SELECT[^"]*)"\]/g)]
    .map(match => match[1]);

  assert.equal(probes.length, 21, "every candidate unit needs one rollback probe");
  assert.equal(new Set(probes).size, 21, "rollback probes must not be duplicated");
  for (const probe of probes) {
    assert.match(probe, /^SELECT\b/i);
    assert.match(probe, /\sAS absent$/i);
    assert.doesNotMatch(
      probe,
      /;|--|\/\*|\*\/|\b(?:INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|COPY|LOCK|SET)\b/i,
      "rollback probes must remain one read-only statement"
    );
  }

  assert.match(integration, /assert\.rejects\(client\.query\("SELECT 1 \/ 0"\)/,
    "each candidate transaction must encounter an injected failure");
  assert.match(integration, /await client\.query\("ROLLBACK"\)/,
    "the injected failure path must roll back");
  assert.match(integration, /await client\.query\("COMMIT"\)/,
    "the same candidate group must be retried and committed");
  assert.match(integration, /await assertCandidateUnitBoundary\(client, schema, boundary\)/,
    "the successful retry must satisfy its candidate boundary assertion");
});

test("candidate rollback integration injects failure after every SQL statement before exact-unit retry", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  assert.match(integration, /function splitSqlStatements\\(sql\\)/,
    "fixture payloads must be split without breaking quoted or dollar-quoted bodies");
  assert.match(integration,
    /for \\(let statementIndex = 0; statementIndex < statements\\.length; statementIndex \\+= 1\\)/,
    "every SQL statement in every fixture payload must be a failure-injection boundary");
  assert.match(integration, /await applyGroup\\(fixtureIndex, statementIndex\\)/,
    "the test must execute each candidate-unit statement prefix before injecting failure");
  assert.match(integration, /SQL statement " \\+ \\(statementIndex \\+ 1\\)/,
    "failure diagnostics must identify the exact statement position");
  assert.match(integration, /await applyGroup\\(\\);\\s*await client\\.query\\("COMMIT"\\)/,
    "the complete candidate unit must be replayed and committed after all injected rollbacks");
  assert.match(integration, /injectedStatementFailures \\+= 1/);
  assert.match(integration, /assert\\.equal\\(injectedStatementFailures, expectedStatementFailures/,
    "the PostgreSQL test must prove every individual SQL statement was injected");
});
