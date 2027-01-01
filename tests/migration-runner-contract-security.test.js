"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
const contract = read("docs/MIGRATION-RUNNER-CONTRACT.md");
const review = read("docs/MIGRATION-INDEPENDENT-REVIEW-CHECKLIST.md");
const privilegeBoundary = read("docs/MIGRATION-POSTCONDITION-PRIVILEGE-BOUNDARY.md");
const connectedTargetIdentity = read("docs/MIGRATION-CONNECTED-TARGET-IDENTITY.md");
const targetGuardTests = read("tests/migration-target-guard.test.js");
const postconditionsSource = read("src/db/migrations/postconditions.js");
const startupProbeRegistry = read("src/db/migrations/startup-probe-registry.js");
const startupProbeRegistryTests = read("tests/migration-startup-probe-registry.test.js");
const registeredPostconditions = read("src/db/migrations/registered-postconditions.js");
const probeRoleGuardSource = read("src/db/migrations/probe-role-guard.js");
const registeredPostconditionsTests = read("tests/registered-postconditions.test.js");
const registeredManifestTests = read("tests/registered-manifest-utils.test.js");
const manifestSource = read("src/db/migrations/manifest-utils.js");
const runnerSource = read("src/db/migrations/runner.js");
const registeredRunnerTests = read("tests/registered-migration-runner.test.js");
const readinessSource = read("src/db/migrations/readiness.js");
const postconditionsTests = read("tests/migration-postconditions.test.js");
const privilegeBoundaryIntegration = read("tests/migration-privilege-boundary.postgres.integration.test.js");
const registeredCatalogIntegration = read("tests/migration-runner.postgres.integration.test.js");

test("migration verifier identity is data-only, checksummed, and shared by apply/readiness", () => {
  assert.ok(contract.includes("Verifier identity — candidate implementation updated; release freeze still blocked"));
  assert.ok(contract.includes("mmgs-migration-checksum-v2"));
  assert.ok(contract.includes("mmgs-postcondition-engine-v1"));
  assert.ok(contract.includes("no approved checked-in released manifest JSON artifact"));
  assert.ok(contract.includes("semantic/version identifier, not a cryptographic hash of the engine source bytes"));
  assert.ok(review.includes("Verify-code identity"));
  assert.ok(review.includes("engine identifier is a semantic version label, not a hash of engine source bytes"));
  assert.ok(postconditionsSource.includes("function freezePostconditions(input)"));
  assert.ok(postconditionsSource.includes("createReadOnlyClient(client)"));
  assert.ok(manifestSource.includes("validatePostconditions(migration.postconditions)"));
  assert.ok(manifestSource.includes("mmgs-migration-checksum-v2"));
  assert.ok(manifestSource.includes("function parseMigrationManifestJson(bytes)"));
  assert.ok(manifestSource.includes("const sourceBytes = Buffer.from(bytes)"));
  assert.ok(manifestSource.includes("MIGRATION_MANIFEST_JSON_NOT_CANONICAL"));
  assert.ok(manifestSource.includes("deepFreezeJson(parsed)"));
  assert.ok(contract.includes("no production startup/CLI callsite uses this parser"));
  assert.ok(contract.includes("it does not switch to or verify a restricted SELECT-only role"));
  assert.ok(contract.includes("not a database privilege boundary"));
  assert.ok(review.includes("The legacy v2 `runMigrations` / `verifyReadiness` APIs still accept manifest-provided SQL and do not use the probe-role guard."));
  assert.ok(contract.includes("MIGRATION-POSTCONDITION-PRIVILEGE-BOUNDARY.md"));
  assert.ok(privilegeBoundary.includes("NOT IMPLEMENTED — release blocker"));
  assert.ok(privilegeBoundary.includes("Additional prerequisite: code-owned postcondition query registry"));
  assert.ok(privilegeBoundary.includes("baseline-relations-v1"));
  assert.ok(privilegeBoundary.includes("catalog-relations-v1"));
  assert.ok(privilegeBoundary.includes("catalog-columns-v1"));
  assert.ok(privilegeBoundary.includes("catalog-sequences-v1"));
  assert.ok(privilegeBoundary.includes("catalog-constraints-v1"));
  assert.ok(privilegeBoundary.includes("catalog-indexes-v1"));
  assert.ok(privilegeBoundary.includes("startup-data-invariants-v1"));
  assert.ok(privilegeBoundary.includes("manifest probe's query field with a stable queryId"));
  assert.ok(privilegeBoundary.includes("RLS state and policies"));
  assert.ok(privilegeBoundary.includes("Current status:** NOT IMPLEMENTED"));
  assert.ok(privilegeBoundary.includes("Additional PostgreSQL 16 evidence: SET LOCAL ROLE is not a sufficient sandbox"));
  assert.ok(privilegeBoundary.includes("Partial fixed-query registry implementation"));
  assert.ok(review.includes("Fixed query registry — partial implementation only"));
  assert.ok(review.includes("apply-time registry/DSL remains NOT IMPLEMENTED"));
  assert.ok(registeredPostconditions.includes("POSTCONDITION_QUERY_ID_UNKNOWN"));
  assert.ok(registeredPostconditions.includes("POSTCONDITION_PARAMS_INVALID"));
  assert.ok(registeredPostconditionsTests.includes("module exports no registry-construction or registry-replacement API"));
  assert.ok(registeredPostconditions.includes("const POSTCONDITION_QUERY_REGISTRY = createPostconditionQueryRegistry"));
  assert.ok(registeredPostconditions.includes('Object.getOwnPropertyDescriptor(probe, "queryId").value'));
  for (const id of [
    "relation-shape-v1",
    "column-definition-v1",
    "constraint-definition-v1",
    "index-definition-v1",
    "owned-sequence-definition-v1",
    "startup-data-invariants-v1"
  ]) assert.ok(registeredPostconditions.includes('"' + id + '"'));
  assert.ok(registeredPostconditions.includes("function validateQueryParams(queryId, params)"));
  assert.ok(registeredPostconditions.includes("function snapshotParams(value)"));
  assert.ok(registeredPostconditionsTests.includes("manifest probes cannot smuggle SQL alongside a query ID"));
  assert.ok(probeRoleGuardSource.includes("function executeRegisteredPostconditionsAsRole(client, probes, options)"));
  assert.ok(probeRoleGuardSource.includes("PROBE_ROLE_AUDIT_SQL"));
  assert.ok(probeRoleGuardSource.includes("PROBE_RELATION_PRIVILEGE_SQL"));
  assert.ok(probeRoleGuardSource.includes("WITH RECURSIVE target_relations AS"));
  assert.ok(probeRoleGuardSource.includes("relation_schema !== schema"));
  assert.ok(registeredRunnerTests.includes("registered runner rejects unsafe inherited partition relations before switching roles"));
  assert.ok(probeRoleGuardSource.includes("executable_security_definer"));
  assert.ok(probeRoleGuardSource.includes("has_table_privilege"));
  assert.ok(probeRoleGuardSource.includes("SET LOCAL ROLE"));
  assert.ok(probeRoleGuardSource.includes("RESET ROLE"));
  assert.ok(probeRoleGuardSource.includes("SET LOCAL search_path TO"));
  const roleResetSourceIndex = probeRoleGuardSource.indexOf('await client.query("RESET ROLE")');
  const postResetSearchPathIndex = probeRoleGuardSource.indexOf("SET LOCAL search_path TO", roleResetSourceIndex);
  assert.ok(roleResetSourceIndex >= 0 && postResetSearchPathIndex > roleResetSourceIndex);
  assert.ok(probeRoleGuardSource.includes("pg_catalog.pg_backend_pid() AS backend_pid"));
  assert.ok(probeRoleGuardSource.includes("row.current_schema === schema"));
  assert.ok(probeRoleGuardSource.includes("switchedIdentity.rows[0].current_schema !== schema"));
  assert.ok(probeRoleGuardSource.includes("restoredIdentity.rows[0].current_schema !== schema"));
  assert.ok(readinessSource.includes("SET LOCAL search_path TO"));
  assert.ok(registeredRunnerTests.includes("SELECT pg_catalog.current_schema()::text AS schema"));
  assert.ok(probeRoleGuardSource.includes("restoredIdentity.rows[0].backend_pid !== executor.backendPid"));
  assert.ok(registeredRunnerTests.includes("POSTCONDITION_PROBE_ROLE_PRIVILEGE_BOUNDARY_FAILED"));
  assert.ok(registeredRunnerTests.includes("registered runner rolls back before probing when the probe role can reach a SECURITY DEFINER function"));
  assert.ok(registeredRunnerTests.includes("registered runner rolls back when probe role has a mutating table privilege"));
  assert.ok(privilegeBoundaryIntegration.includes("registered postcondition probes switch to a restricted role and reject PUBLIC SECURITY DEFINER access"));
  assert.ok(registeredCatalogIntegration.includes("executeRegisteredPostconditionsAsRole(client, probes, { schema, probeRole })"));

  assert.ok(registeredPostconditionsTests.includes("fixed catalog and startup data query IDs resolve only to module-owned SELECT templates"));
  assert.ok(manifestSource.includes("mmgs-migration-checksum-v3"));
  assert.ok(manifestSource.includes("function canonicalRegisteredMigrationBytes(migration)"));
  assert.ok(manifestSource.includes("function validateRegisteredMigrationManifest(manifest)"));
  assert.ok(manifestSource.includes("function parseRegisteredMigrationManifestJson(bytes)"));
  assert.ok(registeredManifestTests.includes("registered checksum v3 binds registry format, query IDs, params, and exact payload bytes"));
  assert.ok(registeredManifestTests.includes("registered manifest parser requires canonical JSON bytes and deep-freezes the result"));

  assert.ok(review.includes("Registered postcondition resolver prototype — review required"));

  assert.ok(privilegeBoundary.includes("Scope limitation — the apply-time manifest path is still NOT IMPLEMENTED"));
  assert.ok(startupProbeRegistry.includes("const STARTUP_PROBE_QUERY_REGISTRY = Object.freeze"));
  for (const id of [
    "baseline-relations-v1", "catalog-relations-v1", "catalog-columns-v1",
    "catalog-sequences-v1", "catalog-constraints-v1", "catalog-indexes-v1",
    "startup-data-invariants-v1"
  ]) assert.ok(startupProbeRegistry.includes(id));
  assert.ok(startupProbeRegistryTests.includes("startup query registry exposes only the reviewed fixed query IDs"));
  assert.ok(read("src/db/migrations/baseline-probes.js").includes('getStartupProbeDefinition("baseline-relations-v1")'));
  assert.ok(read("src/db/migrations/catalog-probes.js").includes('getStartupProbeDefinition("catalog-indexes-v1")'));
  assert.ok(read("src/db/migrations/data-invariants.js").includes('getStartupProbeDefinition("startup-data-invariants-v1")'));
  assert.ok(postconditionsSource.includes("probe.query"));
  assert.ok(privilegeBoundaryIntegration.includes('await runner.query("SET LOCAL ROLE " + probeId)'));
  assert.ok(privilegeBoundaryIntegration.includes("ROLLBACK TO SAVEPOINT direct_write_denied"));
  assert.ok(privilegeBoundaryIntegration.includes("security_definer_touch() AS ok"));
  assert.ok(privilegeBoundaryIntegration.includes('await runner.query("RESET ROLE")'));
  assert.ok(privilegeBoundaryIntegration.includes("effective_role: executor"));
  assert.ok(privilegeBoundaryIntegration.includes("touched: true"));
  assert.ok(privilegeBoundary.includes("SET LOCAL ROLE"));
  assert.ok(privilegeBoundary.includes("RESET ROLE"));
  assert.ok(privilegeBoundary.includes("SECURITY DEFINER"));
  assert.ok(privilegeBoundary.includes("same backend PID"));
  assert.ok(privilegeBoundary.includes("never use staging or production"));
  assert.ok(privilegeBoundary.includes("direct `REVOKE TEMP FROM probe_role` cannot cancel a grant inherited through `PUBLIC`"));
  assert.ok(privilegeBoundaryIntegration.includes("has_database_privilege"));
  assert.ok(privilegeBoundaryIntegration.includes("has_function_privilege"));
  assert.ok(privilegeBoundaryIntegration.includes("SECURITY DEFINER"));
  assert.ok(privilegeBoundaryIntegration.includes("SET LOCAL ROLE"));
  assert.ok(privilegeBoundaryIntegration.includes("revoking TEMP directly from the role must not hide the inherited PUBLIC grant"));
  assert.ok(privilegeBoundaryIntegration.includes("a PUBLIC-executable SECURITY DEFINER function changed a table despite the probe role having only SELECT"));
  assert.ok(privilegeBoundaryIntegration.includes("runMigrations"));
  assert.ok(privilegeBoundaryIntegration.includes("same executor role that performed DDL"));
  assert.ok(privilegeBoundaryIntegration.includes("ledger_count: 1"));
  assert.ok(runnerSource.includes("executeProbes(client, migration.postconditions)"));
  assert.ok(runnerSource.includes("function runRegisteredMigrations(options)"));
  assert.ok(readinessSource.includes("function verifyRegisteredReadiness(options)"));
  assert.ok(readinessSource.includes("validateRegisteredMigrationManifest"));
  assert.ok(registeredRunnerTests.includes("registered readiness uses the v3 manifest and the same checked-out read-only client"));
  assert.ok(registeredRunnerTests.includes("registered readiness fails closed when the session is not read-only or a fixed probe fails"));
  assert.ok(runnerSource.includes("validateRegisteredMigrationManifest"));
  assert.ok(registeredRunnerTests.includes("registered runner validates v3 manifest before connect and executes only fixed registry SQL"));
  assert.ok(registeredRunnerTests.includes("registered runner rolls back and withholds the ledger row when a fixed probe is false"));
  assert.ok(readinessSource.includes("executeProbes(client, readonlyClient, migration.postconditions)"));
  assert.ok(readinessSource.includes("executeRegisteredPostconditionsAsRole(client, probes, options)"));
  assert.ok(readinessSource.includes("READINESS_DEDICATED_CLIENT_REQUIRED"));
  assert.ok(read("tests/migration-readiness.test.js").includes("readiness rejects a Pool-shaped query object before its first query"));
  assert.equal(runnerSource.includes("migration.verify"), false);
  assert.equal(readinessSource.includes("migration.verify"), false);
  assert.ok(postconditionsTests.includes("exactly one PostgreSQL boolean true result"));
  assert.ok(postconditionsTests.includes("JSON-parsed postconditions are copied into immutable data"));
  assert.ok(read("tests/migration-manifest-utils.test.js").includes("manifest JSON loader rejects non-canonical bytes, duplicate keys, invalid UTF-8, and oversized input"));
});

test("target allowlisting is not treated as connected-server authentication", () => {
  assert.ok(contract.includes("MIGRATION-CONNECTED-TARGET-IDENTITY.md"));
  assert.ok(review.includes("MIGRATION-CONNECTED-TARGET-IDENTITY.md"));
  assert.ok(connectedTargetIdentity.includes("NOT IMPLEMENTED — release blocker"));
  assert.ok(connectedTargetIdentity.includes("actual TLS session reports authorized=true"));
  assert.ok(connectedTargetIdentity.includes("provider-issued project/branch identity"));
  assert.ok(connectedTargetIdentity.includes("before advisory-lock acquisition"));
  assert.ok(connectedTargetIdentity.includes("zero advisory-lock calls"));
  assert.ok(connectedTargetIdentity.includes("sslmode=verify-full with a conflicting Pool ssl override"));
  assert.ok(contract.includes("does not resolve DNS, pin the resulting address, or authenticate the connected server's database identity"));
  assert.ok(contract.includes("connected database identity must be checked before acquiring the migration lock or issuing DDL"));
  assert.ok(contract.includes("require the exact `sslmode=verify-full` query value"));
  assert.ok(contract.includes("actual `pg.Pool` was constructed from that exact URL without a conflicting `ssl` override"));
  assert.ok(contract.includes("before advisory-lock acquisition and before any DDL"));
  assert.ok(review.includes("The pure parser now requires exact `sslmode=verify-full`"));
  assert.ok(review.includes("rejects URL-level TLS/GSS overrides"));
  assert.ok(review.includes("Connected target identity"));
  assert.ok(contract.includes("requires an explicit `sslmode=verify-full` URL parameter"));
  assert.ok(contract.includes("does not prove the actual pool/socket used that URL unchanged"));
  assert.ok(contract.includes("rejects URL-level TLS/GSS overrides"));
  assert.ok(targetGuardTests.includes('"sslrootcert=%2Ftmp%2Funtrusted-ca.pem"'));
  assert.ok(targetGuardTests.includes('"gssencmode=prefer"'));
  assert.ok(targetGuardTests.includes("encoded aliases cannot create duplicate or ambiguous TLS mode parameters"));
  assert.ok(targetGuardTests.includes("TLS mode rejects case-variant keys and non-exact values"));
});
