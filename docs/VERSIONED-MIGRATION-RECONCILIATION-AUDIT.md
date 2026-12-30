# Versioned Migration Reconciliation Audit

Date: 2026-12-30
Branch under review: `automation/website-auditor-v1`
Scope: source-code, CI evidence, and read-only Neon Staging metadata review. No database schema was changed.

## Latest verified CI evidence

- MR !28 exact head `7e66e24c9dfa42c2d1b982389956830736b1fac0` completed pipeline `3262190447` with status **SUCCESS**. Both jobs ran on the Termux ARM64 runner: `customer-order-privacy-termux` (job `19401483072`) and `migration-runner-unit-tests` (job `19401483073`).
- The heavyweight job passed private proof/storage and route regression tests **45/45**, fresh PostgreSQL migration integration, synthetic legacy-schema migration integration, fail-closed supplier/withdrawal preflight **5/5**, proof-deletion outbox PostgreSQL tests **9/9**, staging-shaped synthetic app compatibility, fresh-database bootstrap, session persistence across app restart, supplier CRUD/pricing HTTP E2E, server-level storage configuration **1/1**, and the customer/admin browser audit.
- The migration-runner PostgreSQL integration reported PASS for fresh DB, apply/idempotency, checksum drift, transaction rollback, advisory-lock contention, ordered ledger, missing-file rejection, and out-of-order rejection.
- MR !47, !48, !49, and !50 also have exact-head pipelines in SUCCESS state. All four remain Draft, have no conflicts, and have no unresolved non-system discussion threads. No merge was performed.
- The migration runner's dry-run still finds **zero executable SQL files** in `migrations/versioned/`. Passing runner mechanics do not establish application-schema migration completeness.
- Read-only Staging inspection found `public.mmgs_schema_migrations` with versions `0002_proof_deletion_outbox`, `0003_proof_retention`, and `0005_legacy_approved_deposit_proof_retention`; `public.schema_migrations` is absent. This confirms the two-ledger reconciliation issue remains.
- Staging catalog tables `games`, `packages`, `supplier_catalog_games`, `supplier_catalog_packages`, `supplier_game_mappings`, and `supplier_package_mappings` all remain at zero rows. Three `supplier_providers` rows are configuration records, not catalog entries.
- Staging session table currently matches the expected three columns and expiry index. The read-only audit found the table owned by `neondb_owner`, no explicit table ACL, and 30 expired rows out of 36 at query time. Exact cleanup timing, app-role separation, and precreated-table parity are not yet established; keep `createTableIfMissing: true`.
- Render Staging remains on commit `073fa506957fd293f045e2abefaa723d47fa2d7a`, with auto-deploy off. The Render service exposes the S3 proof-storage environment-variable names, but secret values and the external bucket's actual privacy/access policy were not inspected. Neon Object Storage is enabled on the staging branch but has no buckets; this does not establish the state of the separately configured S3 bucket.
- No Staging or Production schema, customer data, payment flow, supplier operation, or deployment was modified.

## Reconciliation blockers

### 1. Two independent migration ledgers exist

The new runner creates and reads `public.schema_migrations`, with SHA-256 checksums and session advisory lock `(74125, 9001)`.

The existing proof helper uses a separate `public.mmgs_schema_migrations` ledger with version strings and transaction advisory locks `(74125, 2)`, `(74125, 3)`, and `(74125, 5)` for proof migrations 0002, 0003, and 0005. It creates the ledger lazily and records those three helper migrations.

The wallet transaction-reference helper executes migration 0004 under transaction advisory lock `(74125, 4)` on every startup; it does not record that migration in either ledger. The wallet transaction-type and deposit-status constraint helpers use transaction advisory locks `(74125, 5)` and `(74125, 6)` respectively and also have no migration-ledger records. The new runner uses a session-level lock `(74125, 9001)`, which is currently distinct from these transaction locks.

These paths must not be copied into each other blindly or run independently against the same DDL. Before extraction, define a one-time adoption/compatibility rule for the three proof-ledger rows, the untracked wallet index migration, and both untracked wallet constraint helpers. Verify exact schema postconditions before recording any adopted migration; never infer that a DDL operation ran merely because a helper was called. Preserve the current advisory-lock namespace and confirm lock scopes/IDs remain non-overlapping.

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

Express session middleware currently configures `connect-pg-simple@10.0.0` with `createTableIfMissing: true`. A separate application restart test has passed: a synthetic customer session created and authenticated before restart remained valid after the app restarted against the same disposable database.

This does not yet prove exact schema/permissions/expiry equivalence for an independently precreated session table. See `docs/SESSION-STORE-BOOTSTRAP-AUDIT.md` for the upstream table contract and required disposable checks of types, nullability, primary key, expiry index, ownership/grants, cleanup timing, and `createTableIfMissing: false` behavior.

Keep `createTableIfMissing: true` until those parity tests pass. Do not extract session DDL or change runtime configuration now.

### 5. Existing-schema migration coverage is partial, not application-wide

The disposable legacy-schema migration job exercises the runner against a synthetic non-empty database and compares schema fingerprints before/after ledger bootstrap. It also applies and reruns one additive test migration while checking existing rows, constraints, indexes, triggers, foreign keys, and a synthetic session row. A separate staging-shaped synthetic application compatibility job verifies app startup, catalog remains empty initially, registration, admin operations, legacy withdrawal behavior/refund, wallet order, and guest-order insert.

These are distinct fixtures. The legacy migration-engine fixture is not a full fingerprint of the application's startup schema, does not migrate the startup-created application tables or the five root-level helper migrations, and does not prove the session table can be independently precreated with equivalent grants/expiry behavior. The app restart test proves session persistence only for the tested auto-created table configuration. Keep the broader app compatibility job separate and build complete schema migration coverage only after the authoritative ledger and extraction plan are designed.


## Follow-up source findings and current CI checkpoint (2026-12-29)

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

- Commit `adfbdcc14d182b2ed2e2a910467f3c0c6f6856c6` corrected the contradictory malformed-filename fixture. Its exact-head migration unit job passed **12/12**, and dry-run reported **0 SQL migration files; database unchanged**.
- Fresh PostgreSQL integration then failed at `scripts/ci-migration-runner-postgres.js:151`: ledger row count was 1 where the test expected 2 after missing-file refusal. The assertion is not being weakened. Commit `e049add9ac8b776198b4c62e4454296f430463d6` adds diagnostic output of the exact ledger rows so the discrepancy can be explained before changing behavior.
- At this checkpoint, exact-head pipeline `3260335676` is running; its migration unit job passed, while its customer/API job is waiting for the shared Termux resource group. No result is claimed yet for that job.
- The earlier 320px browser overflow (341px document width at a 320px viewport) remains a separate unresolved responsive blocker. The latest customer job failed earlier in migration integration and therefore did not reach the responsive browser audit. No CSS or UI change was made.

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
- Keep MR !43 Draft and unmerged; no deployment is authorized.
