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
const schemaCandidate = require("./fixtures/readiness-schema-catalog-candidate.json");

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
  assert.match(matrix, /complete expected catalog snapshot for every candidate boundary/i);
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  assert.ok(integration.includes("function expectedCatalogAtBoundary(unitIndex)"));
  assert.ok(integration.includes("verifySchemaCatalog({ client, schema, expected: expectedCatalog })"));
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
  assert.ok(integration.includes("function buildCandidateUnitRollbackProbe(boundary)"),
    "every rollback probe must be generated from its candidate boundary metadata");
  assert.ok(integration.includes("CANDIDATE_UNIT_BOUNDARIES.map(boundary => buildCandidateUnitRollbackProbe(boundary))"),
    "all 21 candidate boundaries must receive a generated rollback probe");
  assert.ok(integration.includes('test("all 21 generated candidate rollback probes are unique single-statement read-only checks"'),
    "generated probes must be checked for uniqueness and read-only single-statement form");
  assert.ok(integration.includes("CANDIDATE_UNIT_ROLLBACK_COLUMNS[boundary.after]"),
    "newly introduced columns must be included in rollback absence checks");
  assert.ok(integration.includes('boundary.data === "providers"'),
    "provider placeholder rows must be checked because their table predates the seed boundary");
  assert.ok(integration.includes('to_regclass('),
    "rollback probes must verify table and index absence without querying not-yet-created relations");

  assert.match(integration, /assert\.rejects\(client\.query\("SELECT 1 \/ 0"\)/,
    "each candidate transaction must encounter an injected failure");
  assert.match(integration, /await client\.query\("ROLLBACK"\)/,
    "the injected failure path must roll back");
  assert.match(integration, /await client\.query\("COMMIT"\)/,
    "the same candidate group must be retried and committed");
  assert.ok(integration.includes("await assertCandidateUnitBoundary(client, schema, boundary, index, baselineSnapshot, preservationSnapshots)"),
    "the successful retry must satisfy its indexed candidate boundary assertion");
});

test("candidate rollback integration injects failure after every SQL statement before exact-unit retry", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  assert.ok(integration.includes("function splitSqlStatements(sql)"),
    "fixture payloads must be split without breaking quoted or dollar-quoted bodies");
  assert.ok(integration.includes('test("SQL fixture splitter preserves semicolons inside strings, comments and dollar bodies"'),
    "the statement lexer must have regression coverage for quoted strings, nested comments and dollar bodies");
  assert.ok(integration.includes("for (let statementIndex = 0; statementIndex < statements.length; statementIndex += 1)"),
    "every SQL statement in every fixture payload must be a failure-injection boundary");
  assert.ok(integration.includes("await applyGroup(fixtureIndex, statementIndex)"),
    "the test must execute each candidate-unit statement prefix before injecting failure");
  assert.ok(integration.includes('SQL statement " + (statementIndex + 1)'),
    "failure diagnostics must identify the exact statement position");
  assert.ok(integration.includes("await applyGroup();") && integration.includes('await client.query("COMMIT")'),
    "the complete candidate unit must be replayed and committed after all injected rollbacks");
  assert.ok(integration.includes("injectedStatementFailures += 1"));
  assert.ok(integration.includes("assert.equal(injectedStatementFailures, expectedStatementFailures"),
    "the PostgreSQL test must prove every individual SQL statement was injected");
  assert.ok(integration.includes("exactly the cumulative migration-owned relation inventory"),
    "each of the 21 intermediate boundaries must match the exact cumulative table set");
  assert.ok(integration.includes('tables: ["supplier_orders"]'),
    "the supplier-order table must enter the cumulative relation set at WEB-034");
  assert.ok(integration.includes("await assertCandidateUnitBoundary(client, schema, CANDIDATE_UNIT_BOUNDARIES[boundaryIndex], boundaryIndex, baselineSnapshot, preservationSnapshots)"),
    "full fixture replay must identify the exact boundary index");
});

test("candidate replay compares every original row and column in altered migration-owned tables", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  assert.ok(integration.includes("async function captureExistingRows(client, table, excludedColumns = [])"));
  assert.ok(integration.includes("async function assertExistingRowsUnchanged(client, snapshots, context)"));
  for (const table of [
    "store_package_price_history",
    "supplier_game_mappings",
    "supplier_package_mappings",
    "wallet_deposits",
    "wallet_transactions",
    "wallet_withdrawals",
    "game_topup_settings"
  ]) {
    assert.ok(integration.includes('captureExistingRows(client, "' + table + '"'),
      "full original-row snapshot must cover " + table);
  }
  assert.ok(integration.includes("to_jsonb(row_data) - 'attempt_number'"),
    "supplier order attempt migration must compare all original row fields");
  assert.ok(integration.includes("const topupOriginal = await client.query"),
    "WEB-041 must snapshot a legacy top-up row before adding columns");
  assert.ok(integration.includes("to_jsonb(row_data) - ARRAY['server_input_type','server_options','server_label']::text[]"),
    "WEB-041 must compare every pre-existing top-up column after adding new defaults");
  assert.ok(integration.includes("to_jsonb(row_data) - $1::text[]"),
    "new migration-owned columns must be excluded explicitly while all prior fields are compared");
  assert.ok(integration.includes('test("proof deletion outbox column migration preserves all pre-existing legacy rows"'),
    "PRT-002 must be exercised against a pre-existing table without next_attempt_at");
  assert.ok(integration.includes('await client.query(PAYLOADS["PRT-002"]);'),
    "the proof deletion outbox column migration must be replayed more than once");
  for (const name of ["pricingBefore", "paymentBefore", "providerBefore", "topupBefore"]) {
    assert.ok(integration.includes("const " + name + " = await client.query"),
      "full seed-row snapshot must be captured for " + name);
  }
  for (const name of ["pricingReplay", "paymentReplay", "providerReplay", "topupReplay"]) {
    assert.ok(integration.includes("const " + name + " = await client.query"),
      "repeat fixture replay must compare full seed row " + name);
  }
});

test("every row-changing fixture has an exact target-table map and preservation assertion", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  const fixtures = [...inline.fixtures, ...helper.fixtures];
  const dml = fixtures.flatMap(item => {
    const matches = [...item.payload.sql.matchAll(
      /\b(INSERT\s+INTO|UPDATE)\s+([a-z_][a-z0-9_]*)/gi
    )];
    return matches.map(match => [item.id, match[2]]);
  });
  assert.deepEqual(Object.fromEntries(dml), {
    "WEB-004": "store_settings",
    "WEB-007": "packages",
    "WEB-039": "supplier_providers",
    "WEB-042": "game_topup_settings",
    "WAL-002": "wallet_payment_settings",
    "ORF-002": "order_refund_ledger"
  }, "every direct row-changing fixture must retain its source-derived target table");

  for (const marker of [
    "pricingBefore", "paymentBefore", "providerBefore", "topupBefore",
    "package USD price migration preserves operator values",
    "legacy refund-ledger backfill is idempotent and never credits or rewrites wallet transactions"
  ]) {
    assert.ok(integration.includes(marker),
      "row-changing fixture must retain an explicit preservation test: " + marker);
  }
  assert.match(integration, /wallet_transactions[\s\S]{0,1200}ORF-002/);
  assert.ok(integration.includes("backfill must not credit or otherwise change wallet balances"));
  assert.ok(integration.includes("backfill must not insert, update or delete wallet transactions"));
});

test("every existing-table ALTER fixture maps to explicit synthetic row-preservation evidence", () => {
  const integration = fs.readFileSync(
    path.join(ROOT, "tests/startup-fixture-replay.postgres.integration.test.js"),
    "utf8"
  );
  const actual = Object.fromEntries(schemaCandidate.alterStatements.map(item => {
    const match = /\bALTER\s+TABLE\s+([a-z_][a-z0-9_]*)/i.exec(item.sql);
    assert.ok(match, item.fixtureId + " must identify its ALTER TABLE target");
    return [item.fixtureId, match[1]];
  }));
  assert.deepEqual(actual, {
    "WEB-005": "packages",
    "WEB-006": "packages",
    "WEB-019": "store_package_price_history",
    "WEB-020": "store_package_price_history",
    "WEB-023": "supplier_game_mappings",
    "WEB-024": "supplier_game_mappings",
    "WEB-026": "supplier_package_mappings",
    "WEB-027": "supplier_package_mappings",
    "WEB-031": "supplier_orders",
    "WEB-032": "supplier_orders",
    "WEB-041": "game_topup_settings",
    "WAL-005": "wallet_deposits",
    "WAL-006": "wallet_deposits",
    "WAL-009": "wallet_withdrawals",
    "WAL-013": "wallet_transactions",
    "WAL-014": "wallet_transactions",
    "PRT-002": "proof_deletion_outbox"
  }, "the source-derived ALTER target inventory must remain complete and stable");

  assert.ok(integration.includes("async function captureBaselineData(client)"));
  assert.ok(integration.includes("assertBaselineDataUnchanged("),
    "package rows must be compared as complete baseline snapshots");
  for (const table of [
    "store_package_price_history",
    "supplier_game_mappings",
    "supplier_package_mappings",
    "wallet_deposits",
    "wallet_transactions",
    "wallet_withdrawals",
    "game_topup_settings"
  ]) {
    assert.ok(integration.includes('captureExistingRows(client, "' + table + '"'),
      "every altered migration-owned table must have full-row snapshot evidence: " + table);
  }
  assert.ok(integration.includes("originalLegacyRows") && integration.includes("preservedLegacyRows"),
    "supplier_orders must compare all original columns after its ALTER sequence");
  assert.ok(integration.includes('test("proof deletion outbox column migration preserves all pre-existing legacy rows"'),
    "proof_deletion_outbox must exercise its legacy no-column path");
});
