# Versioned Migration Reconciliation Audit

Date: 2026-12-29
Branch: `feat/mmgs-versioned-migration-runner-v1`
Scope: source-code and disposable-CI evidence review only. No database schema was changed.

## Verified status

- The migration runner mechanics are covered by unit tests and a disposable PostgreSQL integration test.
- The exact MR !43 head `7f7e0ac4dc3fdf8cf9b7e2e72062a9fd9fdf5d85` passed pipeline `3260143155`.
- The pipeline's customer/order suite reported 96/96 passed, 0 failed, 0 skipped; the migration unit-test job and PostgreSQL integration job both succeeded.
- The integration database is explicitly restricted by the test script to loopback and database name `customer_order_migration_test`.
- No executable SQL files currently exist in `migrations/versioned/`; the passing pipeline proves runner mechanics, not application-schema migration completeness.
- Staging was not modified by this audit. Its public schema currently has 30 base tables and its store catalog remains empty.

## Reconciliation blockers

### 1. Two independent migration ledgers exist

The new runner creates and reads `public.schema_migrations`, with SHA-256 checksums and session advisory lock `(74125, 9001)`.

The existing proof helper uses a separate `public.mmgs_schema_migrations` ledger with version strings and transaction advisory locks. The helper currently owns proof migrations 0002, 0003, and 0005. The wallet helper applies migration 0004 under transaction advisory lock `(74125, 4)`; wallet schema helpers also use lock ID 5.

These systems must not be copied into each other blindly or run independently against the same DDL. Before extraction, choose one authoritative ledger and define a one-time adoption/compatibility rule for already-applied helper migrations. Preserve the current advisory-lock namespace and ensure the new session lock cannot overlap existing transaction lock IDs.

### 2. Root-level SQL files have live startup/helper ownership

- `migrations/0001_base_schema.sql` is only a manual baseline for four core tables; it is not a complete application bootstrap.
- `migrations/0002_proof_deletion_outbox.sql`, `0003_proof_retention.sql`, and `0005_legacy_approved_deposit_proof_retention.sql` are executed by proof helper functions.
- `migrations/0004_wallet_transaction_reference_unique.sql` is executed by the wallet-finance schema helper.

Do not move or duplicate these files until their current ledger rows, legacy-schema branches, backfills, constraints, indexes, triggers, and rollback behavior have been reconciled. Preserve the historical Approved-deposit retention behavior and referral-only transaction-reference uniqueness.

### 3. Application startup still owns schema creation and data changes

The current startup path creates feature tables, adds columns, creates indexes, conditionally drops a legacy supplier constraint, seeds non-catalog settings/provider defaults, and backfills package USD prices. It also calls six schema helpers.

Split the future migration inventory into distinct groups:
1. Structural DDL and constraints/indexes.
2. One-time legacy transformations and backfills.
3. Idempotent non-catalog configuration defaults.
4. Runtime behavior that must remain in application code.

Do not seed games or packages. Keep the Staging catalog empty. Do not treat the startup package-price backfill as harmless schema DDL; document its exact eligibility and prove it is idempotent before migration.

### 4. Session storage is a bootstrap dependency

Express session middleware currently configures `connect-pg-simple` with `createTableIfMissing: true`. The session table must be created and validated before the application starts accepting requests if runtime schema creation is later disabled.

The migration plan must capture the exact compatible session-table definition, indexes, expiry cleanup behavior, and permissions. Add a persistence test that creates a session, restarts the app, and confirms the same session remains valid before changing the current setting.

### 5. Existing-schema CI does not yet exercise the new runner

The current existing-schema compatibility job reconstructs a synthetic staging-shaped schema and starts the application to test legacy withdrawal compatibility and API behavior. It does not run the new versioned migration runner against that fixture or compare before/after schema fingerprints.

The current migration PostgreSQL integration test covers an empty database, apply/re-run, checksum drift, transactional rollback, advisory-lock contention, and ordered ledger entries. Add a separate synthetic existing-schema migration fixture and schema comparison before claiming both migration paths are validated.

## Required next implementation sequence

1. Define the single-ledger adoption strategy and stable migration version namespace.
2. Generate a sanitized schema fingerprint from a disposable fresh bootstrap and a synthetic legacy fixture; compare tables, columns, types, nullability, defaults, identity behavior, constraints, indexes, triggers, and foreign keys.
3. Reconcile the full startup DDL and all five root migration files into an ordered migration plan without executing it against Staging.
4. Separate one-time data backfills from structural DDL and write explicit preconditions, row-count assertions, and rollback/repair notes for each.
5. Include the session table in bootstrap and prove session persistence across restart.
6. Run the complete sequence twice on an empty disposable database and once on a staging-shaped disposable database with synthetic rows; verify data preservation, empty catalog, and application workflows.
7. Only after all evidence is reviewed, prepare a separate owner approval request for any Staging rollout. Production remains out of scope.

## Explicit stop conditions

- Do not run `npm run migrate` against Neon Staging or Production.
- Do not move startup DDL or helper SQL yet.
- Do not change session auto-creation yet.
- Do not alter roles, enable RLS, or change grants as part of this migration extraction.
- Do not modify Production, real customer/payment data, catalog entries, pricing, supplier integrations, proof storage, or retention.
- Keep MR !43 Draft and unmerged; no deployment is authorized.
