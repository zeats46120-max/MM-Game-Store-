# Versioned Migration Reconciliation Audit

Date: 2026-12-30
Branch under review: `automation/website-auditor-v1`
Scope: source-code, CI evidence, and read-only Neon Staging metadata review. No database schema was changed.

## Latest verified CI evidence

- MR !28 exact head `0a2a1c37a5276fcd950fdac3436f580b6a61772b` completed pipeline `3262241448` with status **SUCCESS**. Both Termux ARM64 jobs passed: heavyweight customer/API/browser job `19401812188` and migration-runner unit job `19401812189`.
- The JUnit report contains **96/96 PASS**, zero failures, zero skipped tests. The heavyweight job passed SSL normalization **5/5**, private proof/storage and route regression **45/45**, fresh PostgreSQL migration integration, synthetic legacy-schema migration integration, fail-closed supplier/withdrawal preflight **5/5**, proof-deletion outbox PostgreSQL tests **9/9**, staging-shaped synthetic app compatibility, fresh-database bootstrap, session persistence across app restart, wallet HTTP E2E, supplier CRUD/pricing HTTP E2E, server-level storage configuration **1/1**, and automated customer/admin browser QA.
- The migration-runner unit job passed **12/12** and `npm run migrate:dry-run` reported **zero executable SQL files** in `migrations/versioned/`; the database remained unchanged.
- Browser QA now passes the customer storefront at **320px**, and the admin dashboard, games, suppliers, supplier cost changes, and wallet pages at **320px**. The customer storefront's explicit horizontal-overflow assertion at **360px** also passes. Responsive checks cover 360, 390, 768, 1280, and 1440px. The previous 320px document-width overflow is no longer reproduced; no CSS/design change was made.
- MR !47, !48, and !50 retain successful exact-head pipelines. MR !49 has been updated with disposable-test-database guards and a full `npm test` CI step; its new exact-head pipeline `3262249500` is running. MRs !28 and !47–!50 remain Draft and unmerged. No merge was performed.
- Read-only Staging inspection found `public.mmgs_schema_migrations` with versions `0002_proof_deletion_outbox`, `0003_proof_retention`, and `0005_legacy_approved_deposit_proof_retention`; `public.schema_migrations` is absent. The two-ledger reconciliation issue remains.
- Staging catalog tables `games`, `packages`, `supplier_catalog_games`, `supplier_catalog_packages`, `supplier_game_mappings`, and `supplier_package_mappings` all remain at zero rows. Three `supplier_providers` rows are configuration records, not catalog entries.
- Staging session table retains the expected three columns and expiry index. A read-only count found **5 session rows, 1 expired** at query time. The table owner is `neondb_owner`; the owner metadata does not establish which database role Render uses at runtime. Exact cleanup timing, runtime-role separation, and precreated-table parity remain unverified; keep `createTableIfMissing: true`.
- Render Staging remains on commit `073fa506957fd293f045e2abefaa723d47fa2d7a`, with auto-deploy off. The service's configured health path is `/health`, but a live HTTP health response was not independently verified. The S3 proof-storage environment-variable names are present, but secret values and the external bucket's actual privacy/access policy were not inspected. Neon Object Storage has no buckets on this staging branch; this does not establish the state of the separately configured S3 bucket.
- No Staging or Production schema, customer data, payment flow, supplier operation, or deployment was modified.

## Reconciliation blockers

### 1. Two independent migration ledgers exist

The new runner creates and reads `public.schema_migrations`, with SHA-256 checksums and session advisory lock `(74125, 9001)`.

The existing proof helper uses a separate `public.mmgs_schema_migrations` ledger with version strings and transaction advisory locks `(74125, 2)`, `(74125, 3)`, and `(74125, 5)` for proof migrations 0002, 0003, and 0005. It creates the ledger lazily and records those three helper migrations.

The wallet transaction-reference helper executes migration 0004 under transaction advisory lock `(74125, 4)` on every startup; it does not record that migration in either ledger. The wallet transaction-type and deposit-status constraint helpers use transaction advisory locks `(74125, 5)` and `(74125, 6)` respectively and also have no migration-ledger records. The wallet-order idempotency helper reads root-level migration 0006 under lock `(74125, 7)`, but does not record it in either ledger. The new runner's session-level lock `(74125, 9001)` is distinct from these transaction locks.

**Lock-ID collision found:** `ensureWalletTransactionTypeSchema` and `ensureLegacyApprovedProofRetentionSchema` both use transaction lock `(74125, 5)`. This serializes two unrelated startup DDL operations; it is not evidence of data corruption, but lock IDs are not currently non-overlapping. Assign distinct documented IDs during consolidation and verify that no migration holds multiple locks in conflicting order.

These paths must not be copied into each other blindly or run independently against the same DDL. Before extraction, define a one-time adoption/compatibility rule for the three proof-ledger rows, the untracked wallet index migration, the two untracked wallet constraint helpers, and wallet-order idempotency migration 0006. Verify exact schema postconditions before recording any adopted migration; never infer that a DDL operation ran merely because a helper was called.

### 2. Root-level SQL files have live startup/helper ownership

- `migrations/0001_base_schema.sql` is only a manual baseline for four core tables; it is not a complete application bootstrap.
- `migrations/0002_proof_deletion_outbox.sql`, `0003_proof_retention.sql`, and `0005_legacy_approved_deposit_proof_retention.sql` are executed by proof helper functions.
- `migrations/0004_wallet_transaction_reference_unique.sql` is executed by the wallet-finance schema helper.
- `migrations/0006_wallet_order_idempotency.sql` is read directly by `ensureWalletOrderIdempotencySchema`; it is not discovered by `scripts/migrate.js` and is not written to either migration ledger.

Do not move or duplicate these files until their current ledger rows, legacy-schema branches, backfills, constraints, indexes, triggers, and rollback behavior have been reconciled. Preserve the historical Approved-deposit retention behavior and referral-only transaction-reference uniqueness.

### 3. Application startup still owns schema creation and data changes

The current startup path creates feature tables, adds columns, creates indexes, conditionally drops a legacy supplier constraint, seeds non-catalog settings/provider defaults, and backfills package USD prices. It also calls seven schema helpers.

Split the future migration inventory into distinct groups:
1. Structural DDL and constraints/indexes.
2. One-time legacy transformations and backfills.
3. Idempotent non-catalog configuration defaults.
4. Runtime behavior that must remain in application code.

Do not seed games or packages. Keep the Staging catalog empty. Do not treat the startup package-price backfill as harmless schema DDL; document its exact eligibility and prove it is idempotent before migration.

### 4. Session storage is a bootstrap dependency

Express session middleware currently configures `connect-pg-simple@10.0.0` with `createTableIfMissing: true`. A separate application restart test has passed: a synthetic customer session created and authenticated before restart remained valid after the app restarted against the same disposable database.

This does not yet prove exact schema/permissions/expiry equivalence for an independently precreated session table. See `docs/SESSION-STORE-BOOTSTRAP-AUDIT.md` for the upstream table contract and required disposable checks of types, nullability, primary key, expiry index, ownership/grants, cleanup timing, and `createTableIfMissing: false` behavior.

Keep `createTableIfMissing: true` until those parity tests pass. Do not extract session DDL or change runtime configuration now.

### 5. Existing-schema migration coverage is partial, not application-wide

The disposable legacy-schema migration job exercises the runner against a synthetic non-empty database and compares schema fingerprints before/after ledger bootstrap. It also applies and reruns one additive test migration while checking existing rows, constraints, indexes, triggers, foreign keys, and a synthetic session row. A separate staging-shaped synthetic application compatibility job verifies app startup, catalog remains empty initially, registration, admin operations, legacy withdrawal behavior/refund, wallet order, and guest-order insert.

These are distinct fixtures. The legacy migration-engine fixture is not a full fingerprint of the application's startup schema, does not migrate the startup-created application tables or the six root-level SQL/helper migrations, and does not prove the session table can be independently precreated with equivalent grants/expiry behavior. The app restart test proves session persistence only for the tested auto-created table configuration. Keep the broader app compatibility job separate and build complete schema migration coverage only after the authoritative ledger and extraction plan are designed.


## Follow-up source findings and current CI checkpoint (2026-12-30)

### 6. Supplier attempt history needs a collision-safe legacy backfill

The startup path conditionally drops the legacy unique constraint `supplier_orders_order_id_key`, adds `attempt_number INTEGER NOT NULL DEFAULT 1`, then creates a unique index on `(order_id, attempt_number)`. If a legacy database already contains multiple supplier-order rows for one order, adding the column gives every historical row the same value (`1`), so the unique-index creation can fail. The existing startup sequence does not first assign distinct attempt numbers.

Before any migration extraction, build a disposable fixture with:
- one order with one supplier attempt;
- one order with multiple historical attempts and different statuses/providers;
- tied and null historical timestamps if the schema permits them;
- representative supplier order IDs, idempotency keys, retry counters, error text, and completion timestamps.

Define a deterministic historical ordering based on persisted row identity (currently `supplier_orders.id`), not provider response order. Backfill unique attempt numbers per order, preserve every existing field and row, and assert row count, per-order attempt uniqueness, and stable ordering before creating the unique index. Do not change startup behavior until the fixture and rollback/repair strategy pass.

### 7. Wallet withdrawal legacy/new column coexistence must fail closed

Startup renames legacy columns only when the destination column does not exist:
- `amount` → `payout_amount`
- `held_amount` → `total_debit`
- `phone_number` → `account_number`

When both source and destination columns exist, the current conditional rename leaves both untouched, while application queries read the destination columns. Legacy values may therefore remain present but be invisible to the current application. This is financial/account-routing data, so do not automatically coalesce, overwrite, or drop either column.

Add disposable PostgreSQL cases for old-only, new-only, both-identical, both-divergent, old NULL/new value, and old value/new NULL for each pair. Assert that ambiguous/divergent states fail closed and preserve both values until an explicit owner-approved reconciliation rule exists. Verify payout, held/debit, and destination-account values independently; do not infer one from another.

### Current exact-head CI checkpoint

- Exact head `0a2a1c37a5276fcd950fdac3436f580b6a61772b`, pipeline `3262241448`, is **SUCCESS**. Both jobs passed on the Termux ARM64 runner.
- The heavyweight customer/API/browser job passed **96/96 JUnit tests**. It completed the fresh and synthetic legacy migration integrations, supplier/withdrawal preflight **5/5**, proof deletion outbox **9/9**, fresh database bootstrap and session restart persistence, wallet API E2E, supplier CRUD/pricing E2E, private storage configuration, and customer/admin browser QA.
- The browser suite explicitly passed customer storefront responsive layout at **320px**, admin dashboard/games/suppliers/supplier-cost-changes/wallet at **320px**, and customer storefront horizontal overflow at **360px**. The earlier 341px document width at 320px is no longer reproduced; no UI/CSS change was made.
- The separate migration-runner job passed **12/12** and dry-run confirmed **0 executable versioned migration files; database unchanged**.
- MRs !47, !48, and !50 remain Draft with successful exact-head pipelines. MR !49's new head `3608b95523007a0c12ae593ca79c049aa305c131` adds disposable-database test guards and makes CI run the full default `npm test` suite; pipeline `3262249500` is still running. No MR was merged.
- Staging remains read-only and unchanged. Its catalog is empty; the proof-deletion outbox has no queued work; proof cleanup remains disabled. Render auto-deploy remains off.

No application startup DDL, migration SQL, wallet data, supplier data, Neon branch, Render service, catalog, or production resource was changed by these follow-up source reviews.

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
- Keep MR !28 and MRs !47–!50 Draft and unmerged unless separately approved; no deployment is authorized.
