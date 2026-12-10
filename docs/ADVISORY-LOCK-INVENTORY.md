# Advisory-lock inventory — partial source audit

Date: 2026-12-10
Reviewed ref: `feat/explicit-startup-migration-gate` (commit `59bcb504cd042c4ec1c982c0408004b47a92f037`)
Status: partial static inventory; **not sufficient to reserve a migration lock key**.

No database connection or SQL execution was performed.

## Verified advisory-lock references

| Source | Lock expression | Lock form / purpose |
|---|---|---|
| `server.pg.js` | `pg_advisory_xact_lock(74124, 1)` | Two-integer transaction lock used by pricing and supplier catalog/mapping coordination. |
| `server.pg.js` | `pg_advisory_xact_lock(74123, $1::int)` | Two-integer transaction lock scoped to a package ID. |
| `server.pg.js` | `pg_advisory_xact_lock(74125, hashtext($1))` | Two-integer transaction lock scoped to the customer order idempotency key (`customerId:idempotencyKey`). |
| `wallet-migrations.js` | `pg_advisory_xact_lock(74125, 1)` | Two-integer transaction lock protecting wallet schema migration. |
| `src/db/migrations/legacy-helper-callbacks.js` | `pg_advisory_xact_lock(74125,1)` | Extracted caller-owned wallet schema callback; preserves the same transaction lock on the supplied migration client. |
| `proof-storage/reference-lock.js` | `pg_advisory_xact_lock(hashtextextended($1, 0))` | Single-bigint transaction lock derived from an opaque proof-storage reference; shared by proof-reference writers and orphan deletion. |

The pricing/package locks are also acquired in multiple route handlers in `server.pg.js`; those are repeated uses of the same lock keys, not separate key reservations.

## Important distinctions

- PostgreSQL's one-bigint and two-integer advisory-lock key forms are distinct lock-tag forms. Do not compare their numeric values as if they shared one namespace.
- `hashtext($1)` and `hashtextextended($1, 0)` are derived keys. Their runtime values are data-dependent; this source inventory does not enumerate those values.
- Transaction-level locks release at transaction end. The migration runner contract requires a **session-level** lock on one dedicated connection held across per-migration transactions. The lock form and lifecycle therefore need to be reviewed independently of existing transaction locks.
- The wallet migration's `(74125, 1)` and customer order idempotency's `(74125, hashtext($1))` share the same two-key namespace. A collision is possible if the derived hash equals `1`; preserve this existing behavior during extraction and assess it separately rather than silently changing a live key.

## Additional scan performed on the migration-gate branch

The following additional tracked application, proof-storage, supplier, script, and test files were screened for direct advisory-lock SQL/function references. No additional direct lock expressions were found in these files:

- Application and worker modules: `server.js`, `supplier-worker.pg.js`, `supplier-outbox-worker.js`, `wallet-deposits.js`, `wallet-withdrawals.js`, `referral-rewards.js`, `graceful-shutdown.js`, `session-security.js`.
- Proof-storage modules: `proof-storage/database-target.js`, `inventory.js`, `routes.js`, `runtime.js`, `s3.js`, `references.js`, `validation.js`, `reconcile.js`, `migrate.js`.
- Scripts and supplier modules: health/proof-storage scripts, `suppliers/packetup-client.js`, `packetup-webhook-processor.js`, and `packetup-webhook.js`.
- Tests: customer idempotency, order-refund safety, PacketUP webhook/client, proof-storage, referral, session, supplier-outbox/worker, wallet API/UI, health, and graceful-shutdown tests.

The tests that explicitly mention advisory locks include the customer-order-idempotency PostgreSQL integration test, proof-storage deposit-upload test, proof-storage migration test, and wallet-proof-retention concurrency test. These are test references to already identified lock behavior, not additional lock reservations.

This was a direct source-text scan, not a proof that no indirect wrapper or dynamically assembled SQL can acquire advisory locks. The direct-text inventory was complete only for that historical 71-file snapshot. The later 77-file exact-commit scan and wrapper-pattern scan are recorded in `ADVISORY-LOCK-WRAPPER-TRACE.md`; independent review remains required and this does not authorize selection of a migration lock key.

## Tracked-source coverage and migration readiness cross-check

The earlier reviewed base contained 71 tracked JavaScript/TypeScript/SQL/shell source and test files. A later exact-commit scan covered 77 tracked source and test paths; see `ADVISORY-LOCK-WRAPPER-TRACE.md` for its commit pin and wrapper-pattern results. The only direct advisory-lock SQL expressions found were the five lock-expression categories already listed above; repeated `server.pg.js` call sites and test assertions are not additional lock reservations. This closes the direct-text scan for the enumerated tracked source/test files on that tree.

This does **not** prove absence of indirect lock acquisition through dynamically assembled SQL, imported third-party code, generated code, or helper abstractions whose implementation does not contain the searched terms. A final implementation review must trace database query wrappers and dynamic SQL construction, and re-run the scan against the exact final implementation commit before reserving a key.

The migration-gate design was also cross-checked against the current `package.json`: there is no `db:migrate` or `db:verify` script yet. The wallet migration integration test is skipped when `TEST_DATABASE_URL` is absent; however, the dedicated `.github/workflows/postgres-integration.yml` job explicitly provisions PostgreSQL 16 and sets `TEST_DATABASE_URL`, then runs `tests/wallet-migrations.integration.test.js`. Therefore a successful run of that named PostgreSQL workflow does execute the wallet migration compatibility test against its disposable CI database. A green syntax/unit workflow by itself does not prove that integration behavior ran. No migration runner or runtime migration code has been implemented by this audit.

## What remains before selecting a migration lock

Direct advisory-lock SQL/function text has been scanned across all 77 tracked source/test files on the later exact-commit tree; the original 71-file scan is historical. Before choosing a migration lock key:

1. Trace indirect database-query wrappers and dynamically assembled SQL, including imported helper abstractions, on the exact target commit.
2. Record each lock's key form, namespace, scope, and lifecycle; distinguish transaction locks from session locks.
3. Obtain an independent second review of the inventory and wrapper trace.
4. Reserve a documented key pair only after that review.
5. Add a regression test that asserts the migration lock reservation does not reuse any existing fixed two-key lock pair.

Until those steps are complete, the migration lock key remains intentionally **unassigned**.

## Safety boundary

This document records source-level findings only. It does not add runtime migration code, connect to a database, run SQL, deploy, change environment variables, modify R2 objects, or authorize a migration.


## New migration-runner lock call — parameterized, key still unassigned

The isolated candidate runner now contains exactly one parameterized session-level acquisition and one matching release:

- `SELECT pg_advisory_lock($1::integer, $2::integer)`
- `SELECT pg_advisory_unlock($1::integer, $2::integer)`

The key is supplied by the caller and validated as two signed 32-bit integers. The runner defines no default or hard-coded migration key. The source regression test allows only these exact parameterized calls in `src/db/migrations/runner.js` and rejects literal numeric lock arguments or other advisory-lock API variants.

This is a new session-lock call site, not a completed key reservation. The key remains unassigned until the full exact-commit lock/wrapper audit and independent review are complete. The isolated runner is not wired to either application entrypoint or a CLI, and no database was connected.
