# Staging startup migration safety audit

Date: 2026-12-10

Scope: static review of `server.pg.js` startup and the migration helpers it invokes on branch `fix/staging-proof-cleanup-guard`. No database was queried or changed. No deployment was triggered.

## Decision

Do not deploy this branch to the staging service yet. The application currently performs schema and data mutations automatically before it calls `app.listen()`. The staging database is a separate, newly created database, so its first startup would execute those mutations. The current cleanup flag only disables the scheduled proof-retention deletion job; it does not disable migrations.

A naive `SKIP_STARTUP_MIGRATIONS` flag is not safe by itself: the server's routes expect the tables and columns created by this startup sequence. Skipping setup and still opening the HTTP listener could produce a misleadingly healthy but unusable staging service. A safe migration gate needs a verifiable schema baseline/readiness check and a separately controlled migration execution path.

## Startup mutation inventory

The `start()` function in `server.pg.js` performs the following before listening:

1. Creates `customer_daily_visits` and an index.
2. Creates `store_settings`, inserts default USD/MMK and margin settings, adds/normalizes `packages.price_usd`, and backfills null values from `packages.price`.
3. Creates supplier provider/catalog/mapping/history tables and indexes.
4. Alters supplier mapping columns, adds catalog foreign keys/indexes, creates supplier order tables/indexes, drops the old one-order unique constraint, and adds attempt numbering/indexes.
5. Creates supplier outbox and reconciliation tables/indexes.
6. Creates the PacketUP webhook inbox table/index.
7. Inserts disabled supplier provider records with `ON CONFLICT DO NOTHING`.
8. Runs wallet schema migration.
9. Creates/alters proof deletion and orphan outbox tables/indexes.
10. Runs the order-refund ledger backfill.
11. Creates/alters `game_topup_settings`, then inserts missing rows for every game.

This is not a read-only startup sequence. Even idempotent DDL can lock tables or fail due to existing schema drift; the package price backfill and seed inserts are data writes.

## Higher-risk migration details

### Wallet migration

`wallet-migrations.js` uses a transaction and advisory lock `74125,1`. It creates wallet/payment/deposit/transaction/withdrawal tables, inserts default payment settings, changes the allowed deposit status constraint, changes the allowed wallet transaction types, and adds indexes. The transaction boundary is good, but it remains a real schema mutation and needs an explicitly authorized staging migration.

### Order refund ledger backfill

`order-refunds.js` creates `order_refund_ledger` and imports the earliest legacy `REFUND` transaction for each valid existing order reference. This backfill does not credit wallets; it records existing refund transactions in the ledger. Its conflict handling makes repeat runs idempotent per order. Nevertheless, the ledger's foreign keys and source-data assumptions must be checked against the staging schema before execution.

### Proof retention

`wallet-proof-retention.js` creates/updates the deletion outboxes. Its scheduled cleanup immediately starts a run and then repeats every six hours. That job can clear expired proof references and delete local or R2 objects. The new `PROOF_RETENTION_CLEANUP_ENABLED=false` guard prevents scheduling this destructive job in staging, but the outbox DDL still runs.

### Other supplier migrations

The supplier outbox and webhook inbox helpers create tables and indexes. Supplier provider seeding only inserts disabled rows and does not enable suppliers or call supplier APIs. These are still database writes.

## Safe next implementation design

Before any staging deployment:

1. Extract startup DDL/data setup into an explicit migration runner without changing SQL semantics.
2. Add a migration ledger with immutable version/checksum records and transaction-safe application where PostgreSQL supports it.
3. Add a read-only schema readiness check that refuses to listen when required migration versions are absent or checksums drift.
4. Make normal application startup verify readiness only; it must not silently apply migrations.
5. Provide a separately invoked migration command with an explicit staging-only target guard and a dry-run/report mode.
6. Add tests proving normal startup performs no DDL/DML, readiness fails closed on missing/drifted schema, migration replay is idempotent, and the staging-only guard rejects production URLs.
7. Only after code review and CI pass should the staging migration plan be presented for separate approval.

Do not use the cleanup flag as a substitute for this migration gate.

## Authorization and environment boundaries

- Production service/database/configuration: untouched.
- Staging service: no new deploy triggered.
- Staging database: no migration or SQL write executed.
- R2 bucket: private; no public access enabled; no proof objects migrated.
- PRs remain draft and unmerged.


## CI trigger correction

The two existing validation workflows originally targeted pull requests whose base was `main` (and, for PostgreSQL integration, `supplier/packetup-client-current-main`). PR #55 targets `feat/r2-proof-storage-implementation`, so neither workflow was eligible to run for it. The base feature branch now includes that branch in both pull-request trigger filters. This is CI configuration only; it does not change application runtime or deploy any service.
