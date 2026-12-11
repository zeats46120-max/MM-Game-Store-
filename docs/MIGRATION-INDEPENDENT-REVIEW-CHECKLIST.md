# Independent review gate — startup migration candidate

Date: 2026-12-11

Status: review protocol only. This document does not approve a manifest freeze, migration apply, startup cutover, merge, or deployment.

## Postcondition privilege boundary

The legacy v2 `runMigrations` / `verifyReadiness` APIs still accept manifest-provided SQL and do not use the probe-role guard. A separate registered v4 path now exists: `runRegisteredMigrations` and `verifyRegisteredReadiness` resolve only module-owned fixed query IDs, preflight a NOLOGIN/non-owner/non-superuser role and its effective privileges, reject reachable SECURITY DEFINER functions, switch role on the same checked-out session, verify backend/schema/role identity, and restore the executor role before ledger insertion. Unit and disposable PostgreSQL 16 tests cover the role boundary, including a PUBLIC-executable SECURITY DEFINER rejection. This registered path remains candidate-only: no approved manifest artifact or production startup/CLI callsite exists, and the role/object ACL provisioning is an out-of-band prerequisite. Do not mark the overall privilege boundary or startup cutover complete until independent review and production-callsite integration are complete. Detailed contract and tests: [MIGRATION-POSTCONDITION-PRIVILEGE-BOUNDARY.md](./MIGRATION-POSTCONDITION-PRIVILEGE-BOUNDARY.md).

## Fixed query registry — partial implementation only

Two separate fixed-query registries now exist and must be reviewed independently. The startup baseline/catalog/data-invariant helper queries remain in `src/db/migrations/startup-probe-registry.js`. The registered migration v4 path in `src/db/migrations/registered-postconditions.js` owns seven fixed query IDs (relation presence/shape, column, constraint, index, owned sequence, and startup-data invariants); manifest entries carry only `id`, `queryId`, and frozen typed `params`, with the registry format bound into the registered checksum. `runRegisteredMigrations` and `verifyRegisteredReadiness` use that path. The legacy v2 `postconditions.js`, `manifest-utils.js`, and `runMigrations` / `verifyReadiness` still accept/execute arbitrary manifest `query` text. There is still no approved checked-in registered manifest or production startup/CLI callsite. Review exact SQL bytes, every parameter validator, checksum format, role preflight, and disposable PostgreSQL behavior; the registered path is not yet permission to cut over.

## Review objective

A reviewer who did not author the candidate implementation must be able to reproduce the evidence from the exact PR head, challenge the assumptions, and record explicit PASS / FAIL / NOT REVIEWED outcomes. A green CI run is necessary but is not an independent review.

## Exact-head evidence to pin

For every review session, record:

- PR number, head SHA, base SHA, and branch names.
- Node and PostgreSQL major/minor versions.
- Exact commands and complete test output or immutable CI run links.
- Fixture SHA-256 values and source blob identities.
- Whether each test actually ran or was skipped because TEST_DATABASE_URL was absent.
- Reviewer identity, date, findings, and disposition.

Never describe a skipped disposable-PostgreSQL test as passed.

## Required independent review tracks

### A. Historical payload and execution order

- Independently extract all 42 inline and 28 helper SQL payloads from the pinned source revision.
- Recompute UTF-8 byte lengths and SHA-256 digests without importing the candidate payload catalog as the source of truth.
- Compare all 70 statements byte-for-byte and verify the original global interleaving.
- Review every statement with a PostgreSQL-aware parser or manual statement-by-statement analysis, including procedural bodies and nested comments.
- Confirm no hidden operational behavior, data rewrite, destructive DDL, or non-transactional operation is omitted from the inventory.

### B. Transaction callbacks and connection ownership

- Trace every callback caller and prove it receives one checked-out pg PoolClient for the complete transaction.
- Verify callbacks never acquire/release connections, issue BEGIN/COMMIT/ROLLBACK, schedule work, or call supplier, webhook, refund, filesystem, network, process, or object-storage operations.
- Challenge the query()+release() shape check: it rejects pg.Pool but is not nominal type proof; wrappers can imitate it.
- Re-run injected failure at every SQL statement position and verify no later statement runs.
- Confirm caller-owned rollback and connection cleanup for every thrown error.

### C. Advisory lock and concurrency

- Enumerate every advisory lock call in the complete web, worker, migration, session-store, and helper call graph, including both PostgreSQL overload families.
- Verify the proposed runner key is unused by every reachable path; source grep alone is insufficient.
- Independently test same-key serialization, different-key non-blocking behavior, lock release on every failure path, and transaction/session lock scope.
- Review the existing wallet lock and order-idempotency hash namespace overlap.

### D. Schema catalog correctness

- Independently derive the expected PostgreSQL catalog from source payloads, not from the candidate terminal snapshot.
- Compare relation kind/persistence, every column attribute, collation, owned sequence definition/ownership, full constraints and validation flags, and index definitions/state.
- Challenge each reverse-projection rule for the 21 candidate boundaries.
- Include the pre-existing baseline relations and connect-pg-simple session relation.
- Verify catalog queries remain SELECT-only under the restricted readiness role.

### E. Existing-row preservation and data conversion

- Build a table-by-table inventory of every existing relation touched by ALTER, constraint replacement, type conversion, seed conflict handling, or backfill.
- For each affected table, capture a complete before/after row representation in disposable PostgreSQL, not only selected columns or representative rows.
- Include duplicate, NULL, malformed, out-of-range, maximum-precision, and conflicting legacy values where applicable.
- Specifically challenge package price conversion; supplier order attempt conversion; wallet deposit/transaction/withdrawal constraint changes; settings/provider/top-up seed conflicts; supplier mapping alterations; and refund-ledger backfill.
- Prove both rollback and corrected retry preserve all pre-existing rows and values.
- Keep synthetic evidence distinct from any future separately authorized live read-only preflight.

### F. Readiness and startup cutover

- Verify every manifest entry has exact checksum, immutable descriptor, transaction boundary, and literal-true postcondition.
- Verify unknown versions, gaps, duplicates, checksum drift, non-prefix history, missing probes, and ambiguous verifier returns fail closed.
- Verify the readiness verifier uses only reviewed static SELECT probes through the restricted SELECT-only role.
- Verify web and worker startup cannot start serving or schedule cleanup/supplier work before readiness succeeds.
- Verify shutdown waits for active work and releases resources on startup failure.
- Test rollback/retry, concurrent startup, stale lock, process interruption, and database restart behavior.

## Additional security review blockers

- Verify-code identity: the candidate implementation now rejects executable per-migration callbacks, requires frozen data-only probes, and uses migration checksum v2 covering the ordered probe IDs, exact SQL bytes, parameters, and `mmgs-postcondition-engine-v1`. The shared engine is used by both apply and read-only readiness. Independently verify the canonical byte format, all malformed-input fail-closed cases, SQL guard boundaries, PostgreSQL result metadata checks, and that no callback path remains. The engine identifier is a semantic version label, not a hash of engine source bytes; review the version-bump/release discipline and require an explicit engine-version change for semantic changes. The bounded canonical JSON parser/deep-freezer with fixed descriptor/probe key ordering exists, but there is no approved checked-in manifest JSON artifact or production loading callsite. The artifact and its use must be independently reviewed before freeze/apply.
- Connected target identity: URL fingerprint comparison is pre-connect hostname/port/database text only. The detailed two-stage pre-connect/connected-peer contract is in [MIGRATION-CONNECTED-TARGET-IDENTITY.md](./MIGRATION-CONNECTED-TARGET-IDENTITY.md). The pure parser now requires exact `sslmode=verify-full` and rejects URL-level TLS/GSS overrides (custom root/client cert/key, SNI, protocol-version, and GSS settings), but this does not prove the actual `pg.Pool`/socket used verified TLS or lacked a conflicting `ssl` override. Require observed peer/hostname verification, provider-specific cluster/branch identity where available, connected database/role/version checks on the same connection, and a documented DNS/load-balancing policy before lock or DDL. Test every mismatch and missing-evidence path fail closed.

## Mandatory no-go conditions

Any unresolved FAIL, NOT REVIEWED, skipped required integration test, unexplained catalog difference, incomplete affected-row inventory, unreviewed advisory-lock key, or unproven startup ordering keeps the candidate in Draft and unwired.

Do not:
- connect to staging or production;
- apply migrations or mutate live data;
- generate a released/frozen manifest from provisional groupings;
- wire the candidate runner or readiness verifier into web/worker startup;
- run wallet, refund, supplier, payment, cleanup, or object-storage operations;
- merge or deploy.

## Current known limitations at this review protocol's creation

- The 70-fixture payloads and provisional 21-unit map are candidate artifacts, not a released migration manifest.
- Full catalog comparisons at 21 boundaries are projected backward from one terminal PostgreSQL 16 replay snapshot; they are not 21 independent catalog captures.
- Existing-row preservation tests are focused synthetic cases, not complete before/after snapshots of every affected table.
- The callback PoolClient guard is a shape check, not proof of an authentic pg PoolClient.
- Advisory-lock namespace review and independent source review remain outstanding.
- The readiness/catalog helpers and callbacks remain isolated and are not wired into application startup.


## Registered postcondition resolver prototype — review required

`src/db/migrations/registered-postconditions.js` is a separate candidate resolver for exact `{id, queryId, params}` probes. It rejects unknown IDs and any extra SQL property, resolves only static SQL from a code-owned registry, and constrains relation-probe parameters to safe non-system PostgreSQL identifiers. The separate `probe-role-guard.js` enforces checked-out-client shape and the restricted-role preflight before actual execution. Its unit tests do not prove the migration runner uses it. Confirm the API, source-owned registry authority, canonical checksum transition, and full per-unit probe coverage before replacing the legacy manifest SQL path. Until the runner is wired and PostgreSQL privilege/target-identity tests pass, this is not a release gate closure.


## Expanded query registry — candidate coverage only

The separate registered resolver now has fixed query IDs for relation kind/persistence, full column metadata, constraint definition/flags, index definition/flags, owned sequence metadata, and startup data invariants. Unit tests cover ID inventory, static SQL resolution, parameter arity/types/identifier restrictions, and accessor rejection. A disposable PostgreSQL 16 test executes all seven IDs against a synthetic schema.

This is still not the runner's active path: the manifest/checksum schema remains query-string based, and runner/readiness do not call the resolver. The per-migration expected-state matrix must be translated into a reviewed checked-in artifact, then checksum semantics and apply/readiness integration must be separately reviewed. Role privilege and connected-target identity gates remain mandatory blockers.


- Registered manifest checksum v3 is now prototyped alongside the legacy v2 API. Review that its checksum binds the registry format, migration metadata, SQL payload bytes, and ordered query IDs/typed params; review canonical JSON parsing and malformed-input rejection. The v3 API is not wired into runner/readiness and has no approved checked-in manifest artifact, so the legacy query-string execution path remains active and unsafe for cutover.


- A separate `runRegisteredMigrations` candidate now consumes the v3 query-ID manifest and invokes only the module-owned registry executor. Verify pre-connect validation, checksum v3 binding, rollback/no-ledger on false results, and that no manifest SQL string reaches the database. The legacy v2 runner and readiness verifier remain query-string based; no startup callsite uses the registered runner.


- Review `verifyRegisteredReadiness` for v3 manifest validation, same-session transaction-read-only enforcement, ledger integrity, and fixed registry probe execution. The legacy verifier remains v2/query-string based, and no production readiness route invokes the new candidate.


- Restricted role guard candidate: independently review role attributes/membership (including PostgreSQL 16 SET option), effective schema/table grants, object ownership, RLS, temporary relation shadowing, and all executable SECURITY DEFINER functions. Confirm `SET LOCAL ROLE`/`RESET ROLE` use the same backend PID and transaction and that reset is verified before ledger insertion. PostgreSQL 16 disposable integration covers a successful restricted role plus rejection when a PUBLIC SECURITY DEFINER function becomes executable. This applies only to the registered v3 candidate; legacy v2 remains unguarded.


- Verify the role preflight recursively audits every `pg_inherits` descendant, including foreign partitions, cross-schema partitions, RLS, ownership and effective privileges; a root-table-only audit is insufficient.


- Verify registered readiness requires an explicit read-only transaction, sets `SET LOCAL search_path` to the requested schema, checks `current_schema()` and backend PID, then performs role switching/probes on the same session.
