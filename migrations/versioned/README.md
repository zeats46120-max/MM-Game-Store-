# Versioned database migrations

This directory is the only directory scanned by `scripts/migrate.js`.
Files must be named `NNNN_description.sql` and are applied in version order.

The runner:
- takes a PostgreSQL advisory lock before reading the migration ledger;
- records SHA-256 checksums and refuses edits to already-applied migrations;
- applies each migration and its ledger row in one transaction;
- uses bounded lock and statement timeouts;
- prefers `MIGRATION_DATABASE_URL`, with `DATABASE_URL` as a backwards-compatible fallback;
- supports `npm run migrate:dry-run` without connecting to a database.

## Important rollout boundary

No application schema migration has been moved into this directory yet. The existing
`migrations/0001_base_schema.sql` is a manual baseline and the root-level helper
migration files are still owned by the current application startup/helper flow.
Do not run this runner against Staging or Production until the complete startup DDL,
legacy ALTERs, helper migrations, session table, and seed/backfill behavior have been
reconciled into ordered, tested versioned migrations.

The first real migration must be validated on a fresh disposable Neon branch and an
existing-schema disposable branch before any Staging rollout. Runtime role separation
is a later phase, after startup no longer performs schema DDL.

## Legacy schema reconciliation inventory (2026-12-30)

The following is an inventory only. It is not an executable migration and does
not authorize running schema changes against Staging or Production.

### Existing migration ownership

| Legacy file | Current responsibility | Reconciliation requirement |
|---|---|---|
| `migrations/0001_base_schema.sql` | Manual baseline for `customers`, `games`, `packages`, and `orders` | Incomplete as a full application bootstrap; do not treat it as the complete schema |
| `migrations/0002_proof_deletion_outbox.sql` | Creates/upgrades the proof deletion outbox and retry scheduling fields | Preserve legacy schedule conversion and constraint normalization |
| `migrations/0003_proof_retention.sql` | Adds proof-retention timestamps, backfills historical records, and installs retention triggers/indexes | Preserve the exact retention eligibility and legacy backfill behavior |
| `migrations/0004_wallet_transaction_reference_unique.sql` | Replaces broad transaction-reference uniqueness with referral-only uniqueness | Preserve referral idempotency without blocking unrelated transaction references |
| `migrations/0005_legacy_approved_deposit_proof_retention.sql` | Backfills retention for legacy approved deposits and rebuilds the relevant index | Preserve historical Approved-deposit retention semantics |
| `migrations/0006_wallet_order_idempotency.sql` | Creates the durable per-customer wallet-order idempotency table and order lookup index | Preserve request-key/hash uniqueness, completion-state constraint, customer FK behavior, and existing receipts |

The current helper lock IDs are not all unique: `ensureWalletTransactionTypeSchema` and `ensureLegacyApprovedProofRetentionSchema` both use transaction lock `(74125, 5)`. This currently serializes unrelated startup DDL. Assign distinct documented IDs during consolidation; do not assume the current lock set is non-overlapping. The versioned runner's session lock `(74125, 9001)` is separate.

The root-level files remain owned by the existing helper/startup flow until a
versioned replacement has been tested. In particular, `0006` is currently read
directly by `ensureWalletOrderIdempotencySchema`; it is not discovered by
`scripts/migrate.js` and does not write to either migration ledger. Do not copy
these files blindly or apply both paths as if they were independent migrations.

### Application startup schema inventory

The current `server.pg.js` startup path contains 22 `CREATE TABLE IF NOT EXISTS`
operations, 17 `ALTER TABLE` operations, 17 `CREATE INDEX IF NOT EXISTS`
operations, one conditional constraint drop, four seed/configuration inserts,
and one price backfill update. It invokes seven schema-preparation helpers:

- `ensureWalletDepositStatusSchema`
- `ensureWalletTransactionTypeSchema`
- `ensureWalletTransactionReferenceSchema`
- `ensureWalletOrderIdempotencySchema`
- `ensureProofDeletionOutboxSchema`
- `ensureProofRetentionSchema`
- `ensureLegacyApprovedProofRetentionSchema`

The 22 tables created directly by `server.pg.js` are:

- Core/storefront: `customers`, `games`, `packages`, `orders`,
  `customer_daily_visits`, `store_settings`
- Supplier foundation: `supplier_providers`, `supplier_game_mappings`,
  `supplier_package_mappings`, `supplier_catalog_games`,
  `supplier_catalog_packages`, `supplier_price_history`,
  `store_package_price_history`, `pricing_settings_history`,
  `supplier_orders`, `supplier_attempt_reconciliations`
- Wallet/top-up: `wallet_payment_settings`, `wallets`, `wallet_deposits`,
  `wallet_transactions`, `wallet_withdrawals`, `game_topup_settings`

Additional schema objects are prepared outside those 22 inline table declarations:
the proof helper creates `proof_deletion_outbox`, the wallet-order helper applies
`wallet_order_idempotency`, and `connect-pg-simple` currently creates the
`session` table because `createTableIfMissing: true`. All three must be included
in bootstrap reconciliation before runtime schema auto-creation can be disabled.

### Required extraction order

1. Capture the exact fresh-install table/column definitions and identity/default
   behavior, including foreign-key dependency order.
2. Reconcile every legacy `ALTER TABLE`, conditional constraint operation,
   index, and helper migration without losing existing rows or constraints.
3. Separate schema DDL from configuration seeds and historical backfills; retain
   only the existing non-catalog defaults. Do not seed games or packages.
4. Include the session table and prove session persistence across app restarts.
5. Test the complete migration sequence twice on an empty disposable database,
   then against a staging-shaped disposable database with synthetic data.
6. Compare resulting schemas and exercise customer registration, wallet,
   deposits, withdrawals, proof retention/outbox, supplier-attempt history,
   wallet-order idempotency, and session flows before considering any Staging rollout.

Until all six steps pass, the versioned directory must remain without executable
application schema SQL. The currently passing CI validates the runner mechanics,
not the completeness of a production-ready schema migration.


### Additional Staging catalog objects requiring provenance review

A read-only Neon Staging catalog inventory on 2026-12-30 found five additional
public tables outside the 22 inline `server.pg.js` table declarations and the
three separately identified helper/session objects above:

| Staging table | Observed columns | Catalog-stat live-row estimate | Review status |
|---|---:|---:|---|
| `customer_order_idempotency` | 5 | 0 | Origin and current owner not established |
| `order_refund_ledger` | 5 | 0 | Origin and current owner not established |
| `supplier_order_outbox` | 16 | 0 | Origin and current owner not established |
| `supplier_webhook_events` | 11 | 0 | Origin and current owner not established |
| `orders_backup_20261121` | 11 | 0 | Legacy backup; retention/owner not established |

The live-row values are PostgreSQL statistics estimates, not exact row counts;
no row contents were read. These objects are not explained by the current
inline table declarations or the helper migration files inspected in this
audit. Their creation history, constraints, indexes, grants, dependencies,
and retention requirements remain unresolved.

A follow-up read-only catalog inspection captured the structural details needed
for a future synthetic legacy fixture (still no row contents):

- `customer_order_idempotency`: composite primary key
  `(customer_id,idempotency_key)`, unique `order_id`, foreign keys to
  `customers` and `orders`, and checks on key/hash fields.
- `order_refund_ledger`: primary key `order_id`, unique
  `wallet_transaction_id`, foreign keys to `orders`, `customers`, and
  `wallet_transactions`, with a positive-amount check.
- `supplier_order_outbox`: primary key `id`, unique `order_id` and
  `idempotency_key`, foreign key to `orders`, pending-work and order-history
  indexes, and attempts/status/lease checks.
- `supplier_webhook_events`: primary key `event_id`, pending-work index,
  provider/status defaults, attempts and payload-hash checks.
- `orders_backup_20261121`: 11 nullable legacy order columns; no indexes or
  constraints were returned by the catalog inspection.

These summaries describe observed Staging metadata only. They do not establish
which application version created the objects or whether an external process
still depends on them. Preserve the original definitions and verify grants,
constraint expressions, sequences, and dependencies on a disposable clone
before building any migration fixture.

Treat all five as protected legacy schema until their provenance and
dependencies are traced. Do not drop, rename, truncate, or silently omit them
from schema fingerprints or migration compatibility fixtures. Add a synthetic
shape for each to the legacy reconciliation test plan before any executable
schema migration is proposed.
