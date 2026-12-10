# Advisory-lock wrapper trace — supplemental review

Date: 2026-12-10
Reviewed ref: `feat/explicit-startup-migration-gate`
Status: partial supplemental review; migration lock key remains unassigned.

No database connection or SQL execution was performed.

## Scope and verified additions

The existing `ADVISORY-LOCK-INVENTORY.md` records a direct source-text scan of the then-reviewed 71-file source/test tree and explicitly says it does not prove the absence of indirect or dynamically assembled lock acquisition.

At the earlier supplemental snapshot, the branch tree contained 116 tracked files. The exact-commit scan below later corrected its source/test count to 77 at commit `8d554606e61acd5bc37018c13f4fc9f7d859d419`. The current branch now contains 150 tracked files, including 90 JavaScript/TypeScript/SQL/shell source and test files (39 production files). This supplemental pass fetched and inspected the following startup, worker, and proof-storage boundary modules:

| File | Finding |
|---|---|
| `pool-close-once.js` | Pool shutdown helper only; no query execution or advisory-lock expression. |
| `server.js` | Entrypoint/coordination module; no direct query call or advisory-lock expression. |
| `supplier-worker.pg.js` | Worker entrypoint; no direct query call or advisory-lock expression. |
| `supplier-outbox-worker.js` | Uses the supplied transaction client directly for transaction and business queries; no advisory-lock expression or generic query-wrapper abstraction observed. |
| `proof-storage/database-target.js` | Database target validation; no query execution or advisory-lock expression. |
| `proof-storage/runtime.js` | Runtime resource wiring; no query execution or advisory-lock expression. |
| `proof-storage/migrate.js` | Uses explicit pool/client query calls for proof-storage schema/data work; no advisory-lock expression or generic query-wrapper abstraction observed. |
| `scripts/proof-storage-migrate.js` | CLI orchestration; no query execution or advisory-lock expression. |

This pass did not inspect every source file in the 116-file tree and is not an independent second review. It therefore does not upgrade the earlier partial inventory into a complete indirect-lock audit.

## Wrapper-tracing conclusion

Within the eight inspected modules above, no generic database query wrapper was found that accepts arbitrary SQL and could conceal advisory-lock statements. The worker and proof-storage migration paths use explicit `.query(...)` calls on their supplied pool/client objects.

This is a bounded finding, not proof that no such wrapper exists elsewhere. Before key reservation, the final audit must inspect all current source files and follow:
- imported database adapters and pool/client factories;
- functions that accept SQL strings or construct query text;
- template-string or concatenated SQL passed to `.query()`;
- dynamically selected function names or indirect calls;
- generated code and migration callbacks;
- any third-party module that owns database connections.

Search both SQL function spellings and call sites, then manually trace every candidate to its implementation. Re-run this against the exact commit that introduces the runner, not merely an earlier branch snapshot.

## Existing lock behavior that extraction must preserve

1. `wallet-migrations.js` takes transaction-level two-integer lock `(74125, 1)`. When converted from a pool-owning helper to `up(client)`, the lock must execute on the runner's transaction client and remain transaction-scoped. Do not convert it to a session lock.
2. `server.pg.js` also uses `(74125, hashtext($1))` for customer order idempotency coordination (`customerId:idempotencyKey`). The possible collision at derived value `1` is an existing behavior to document and assess separately; do not change it as part of migration extraction.
3. `proof-storage/reference-lock.js` uses the one-bigint `hashtextextended($1, 0)` transaction-lock form. PostgreSQL treats the one-bigint and two-integer key forms as distinct lock-tag forms.
4. The migration runner needs a session-level lock held across multiple migration transactions on one dedicated connection. Its key is still deliberately unassigned. The runner must not reuse `(74125, 1)`, `(74124, 1)`, or a package-scoped key.

## Historical exact-commit tracked-source scan

A supplemental automated text scan was run against commit `8d554606e61acd5bc37018c13f4fc9f7d859d419`. The recursive Git tree was not truncated and contained **77 tracked JavaScript/TypeScript/SQL/shell source and test files** (not 75). All 77 files were fetched and scanned for direct advisory-lock spellings and database query call sites. Production source files were also scanned for common generic SQL-wrapper signatures (functions/arrow functions accepting SQL/query text, query method call/apply indirection, and query destructuring).

Direct advisory-lock findings in the tracked tree:

| File | Direct expression | Occurrences / context |
|---|---|---|
| `server.pg.js` | `pg_advisory_xact_lock(74124,1)` | 11 occurrences; pricing/supplier mapping transaction coordination. |
| `server.pg.js` | `pg_advisory_xact_lock(74123,$1::int)` | 1 occurrence; package-scoped coordination. |
| `server.pg.js` | `pg_advisory_xact_lock(74125,hashtext($1))` | 1 occurrence; customer order idempotency coordination. |
| `wallet-migrations.js` | `pg_advisory_xact_lock(74125,1)` | 1 occurrence; wallet schema migration. |
| `proof-storage/reference-lock.js` | `pg_advisory_xact_lock(hashtextextended($1,0))` | 1 occurrence; one-bigint proof-reference transaction lock. |
| `tests/customer-order-idempotency.integration.test.js` | `pg_advisory_xact_lock(74125,hashtext($1))` | Test fixture exercising the order-idempotency lock. |

No existing `pg_advisory_lock(...)` session-level call was found in the 77 tracked files. No production generic SQL/query wrapper matching the scanned signatures was found; production query execution is through explicit `.query(...)` calls on `pg.Pool`/client objects. The tests include local query helpers, but those are test harnesses rather than production database adapters.

The new `tests/advisory-lock-inventory.test.js` also scans production source on every unit-test run against the reviewed fixed lock inventory. It rejects unreviewed PostgreSQL advisory lock API variants, including try-lock, shared-lock, unlock, and session-level forms; a focused regression test verifies that those spellings are recognized. The test is a source guard, not a parser for arbitrary dynamically assembled SQL.

This updates the file-count observation from the earlier eight-file supplemental pass. It is still a static text scan, not a PostgreSQL runtime trace or independent reviewer sign-off. It cannot prove that arbitrary future/dynamically generated code or dependencies will never acquire locks. Re-run the scan on the exact commit that adds the migration runner and have an independent reviewer reproduce it. The migration session-lock key remains unassigned.


## Current helper-callback lock addition

The new `src/db/migrations/legacy-helper-callbacks.js` contains one occurrence of the already-reviewed wallet transaction lock `pg_advisory_xact_lock(74125,1)`. It executes before the 16 wallet fixture statements, on the caller-supplied transaction client. This is a preserved use of the existing wallet key, not a new reservation or a session-level lock.

The production lock inventory test now explicitly allows exactly one occurrence in this new file and continues to reject every unreviewed advisory-lock API variant elsewhere. The current branch has 35 production source files; the earlier 34-file source audit was supplemented by direct inspection of the new callback module. The new helper callback tests compare all 28 SQL statements against the frozen fixture bytes and assert that the callbacks do not issue transaction-control statements.

The complete migration-runner lock-key audit is still open. The runner key remains unassigned until the exact implementation commit is scanned and an independent reviewer reproduces the lock and wrapper trace.

## Gate before assigning the runner lock key

- Complete a fresh, exact-commit scan across every tracked source/test file.
- Trace every query adapter, SQL-string wrapper, and dynamic SQL construction path.
- Have an independent reviewer reproduce the scan and wrapper trace.
- Reserve a distinct two-integer key pair and add a regression test for fixed-key uniqueness.
- Keep the session-level lock on the exact client that performs all ledger and migration transactions.

Until these gates are satisfied, no migration lock key should be selected and no migration apply implementation should be enabled.


## Candidate runner session-lock call-site review

The isolated `src/db/migrations/runner.js` adds one parameterized session-level acquisition and one matching release on the dedicated client:

- `pg_advisory_lock($1::integer, $2::integer)`
- `pg_advisory_unlock($1::integer, $2::integer)`

The key is caller-injected and validated as two signed 32-bit integers. No numeric pair is defined in the module, and the runner does not choose a default. The advisory-lock source regression test now pins exactly one occurrence of each parameterized call in this file and rejects any other advisory API or literal numeric pair.

This documents the new API call site only. It does not reserve a key or close the audit: the current full-tree source/wrapper scan and independent second review are still required before any caller is allowed to supply a staging migration lock key. The runner is not connected to a CLI or either application startup path.
