# Startup entrypoint migration-gate cutover audit

Date: 2026-12-11
Branch: `feat/explicit-startup-migration-gate`
Status: **NOT READY FOR CUTOVER**. This is a source-derived safety audit and regression guard, not a production-readiness approval.

No web or worker runtime code was changed in this audit. No staging or production database was contacted. No deployment, supplier API call, queue processing, payment, wallet, refund, cleanup, or storage operation was performed.

## Exact current entrypoint behavior

### Public web process — `server.pg.js`

The `start()` function currently performs a large body of inline schema SQL and calls five legacy migration callbacks before `app.listen()`. The callback order is:

1. `runSupplierOutboxMigration(pool)`
2. `runPacketUpWebhookInboxMigration(pool)`
3. `runWalletMigrations(pool)`
4. `runProofRetentionMigration(pool)`
5. `runOrderRefundLedgerMigration(pool)`

The web process also performs ordinary inline DDL/DML directly through `pool.query()`, including the startup schema/seed work represented by the 42 WEB payload fixtures. Removing only the five callback calls would therefore not make startup migration-free. The inline SQL must also be extracted and the historical interleaving preserved.

### Supplier worker — `supplier-worker.pg.js`

The worker retains its explicit `ENABLE_SUPPLIER_WORKER=true` guard, DATABASE_URL requirement, and PacketUP credential requirements. It constructs a pool and adapter, then calls `runOrderRefundLedgerMigration(pool)` before entering its processing loop. Only after that callback succeeds does it process PacketUP webhook events and supplier outbox work.

The migration callback is currently a schema barrier. Removing it before a complete read-only verifier exists could start processing against an incomplete schema. The worker must not be enabled against an unverified schema.

## Additional readiness fail-closed check

The shared readiness verifier now checks PostgreSQL's `current_setting('transaction_read_only')` before touching the migration ledger. It returns `READINESS_TRANSACTION_NOT_READ_ONLY` unless the active transaction mode is explicitly read-only. The check is covered by a unit regression test and a PostgreSQL integration test that exercises both writable and read-only session defaults using a disposable schema and SELECT-only role. This is an additional defense-in-depth check; it does not replace the mandatory least-privilege database role, nor does it prove live-database readiness.

## Migration search-path built-in precedence

The isolated runner sets each migration transaction's local search path to the explicitly validated target schema followed by `pg_temp`, without explicitly listing `pg_catalog`. PostgreSQL implicitly searches `pg_catalog` before the configured path when it is omitted, so built-in functions and operators take precedence over same-named objects in the target schema. Keeping the target schema first also preserves it as the current schema for unqualified `CREATE` statements. A disposable-PostgreSQL integration test creates a target-schema `lower(text)` shadow function and verifies the migration still resolves PostgreSQL's built-in `lower()`.

This is defense in depth, not a substitute for exclusive control of the target schema, reviewed migration SQL, or a least-privilege migration role. The runner remains isolated and is not wired into either application entrypoint.

## PostgreSQL server-file inspection denylist

The read-only SQL guard now explicitly rejects PostgreSQL server-file metadata and directory-listing functions, including `pg_stat_file`, `pg_ls_logdir`, `pg_ls_waldir`, `pg_ls_logicalmapdir`, `pg_ls_logicalsnapdir`, `pg_ls_replslotdir`, `pg_ls_archive_statusdir`, `pg_ls_tmpdir`, plus the legacy `pg_logdir_ls` name. Regression cases include schema-qualified and quoted function identifiers. This is a conservative SQL-text guard, not a SQL parser or a substitute for a tightly scoped non-superuser SELECT-only role. The function list is defense in depth and must be reviewed against the exact PostgreSQL major version and installed extensions before cutover.

## Why readiness wiring is blocked

The repository currently contains reusable migration primitives:

- `src/db/migrations/runner.js`: explicit report/status/apply modes, caller-supplied frozen two-integer advisory key for apply, checksummed transactional payloads, ledger integrity checks, transaction rollback, and per-unit verification.
- `src/db/migrations/readiness.js`: SELECT-only read-only ledger and schema-probe verification.
- `src/db/migrations/legacy-sql-payloads.js`: immutable runtime copy of historical SQL payloads.
- `src/db/migrations/startup-schema-catalog-candidate.js`: candidate catalog, baseline-relation and data-invariant verifier.

However, there is **no executable frozen migration manifest** in `src/db/migrations/`. The 21-unit ordering remains documented as a provisional candidate, not a reviewed migration-version contract. The catalog is a PostgreSQL 16 disposable-replay candidate, not an approved live-schema baseline. Its verifier cannot be promoted to a production startup gate merely because the synthetic CI replay passes.

Additional prerequisites:

1. Freeze the immutable 21-unit manifest only after exact source/payload identity, transaction grouping, dependencies, and all schema/data probes have been reviewed.
2. Have an independent reviewer reproduce the fixture map, transaction boundaries, checksums, catalog probes, and rollback behavior. The current work is not an independent review.
3. Validate the proposed migration advisory-lock key against a complete fresh source scan and concurrency review. The candidate key remains unwired.
4. Build the explicit migration command/operational runbook with target database identity checks and safe report/status modes. Do not make the web or worker process implicitly apply migrations.
5. Add web and worker startup tests proving read-only readiness runs before listeners, cleanup schedulers, webhook processing, and outbox work; readiness failure must close resources and fail closed.
6. Re-run the full source scan to prove no normal entrypoint or helper bypasses the gate.
7. Only after independent review and separately approved operational planning may any live database preflight be considered. This audit does not authorize connecting to staging or production.

## Regression guard added

`tests/startup-entrypoint-cutover-guard.test.js` records the current safe barrier behavior:

- all five web migration callbacks remain in their audited order before `app.listen()`;
- the supplier worker's refund-ledger migration call remains before webhook and outbox processing;
- worker startup failure continues to attempt pool closure;
- the test explicitly labels the cutover as blocked until the complete manifest and readiness gate exist.

This is intentionally a temporary guard for the pre-cutover architecture. When a real cutover is approved, replace these legacy-barrier assertions with positive tests proving that the shared read-only verifier gates every entrypoint and that no startup path executes DDL/DML.

## Current decision

**Do not remove legacy migration callbacks. Do not wire the candidate catalog as production readiness. Do not assign the candidate lock key. Do not merge or deploy.**

Keep PR #56 Draft/Open while completing manifest review, independent reproduction, entrypoint test design, and a separately approved live-schema validation plan.
