# Versioned Migration Reconciliation Audit

Date: 2026-12-29
Branch: `feat/mmgs-versioned-migration-runner-v1`
Scope: source-code and disposable-CI evidence review only. No database schema was changed.

## Verified status

- The latest MR !43 head at the time of this audit is `befbf0b6638b2530021a764bd16b5e4f3c9ecdc1`; its exact-head pipeline `3260311706` is waiting for a Termux runner slot.
- Earlier exact-head pipeline `3260276023` at `9a3fe12d888681abf934c87d4c87a9ec27c0d141` completed SUCCESS: Customer/Privacy JUnit 96/96 PASS; migration runner unit suite 9/9 PASS; fresh PostgreSQL migration integration PASS; synthetic legacy-schema migration integration PASS; and a separate full app restart test confirmed the same synthetic customer session remained valid after restart.
- Pipeline `3260292338` at `30bca7416e9d477e86698f6350bb052a0f4cb6aa` passed the migration unit job 9/9 but failed the independent customer browser audit at the 320px viewport: document width 341px. JUnit still reported 96/96 PASS. This responsive CSS blocker is recorded separately; UI/design changes are deferred and the browser assertion must not be weakened.
- Pipeline `3260306642` at `5c169cf1f120a31a0a6a3c1b1f7807ab68a6ba05` was still running at the latest poll. Its fresh PostgreSQL and synthetic legacy-schema migration integrations both passed; existing-schema compatibility also passed. Its final browser and unit results were not yet available.
- New runner unit coverage has since been extended for missing migration directories, zero/overlong versions, and malformed SQL filenames. Expected total is 12 tests; the exact-head result is pending.
- Fresh PostgreSQL integration was extended to exercise missing-applied-file and out-of-order rejection against a real disposable PostgreSQL ledger. That updated integration is also pending in latest-head CI.
- No executable SQL migration files currently exist in `migrations/versioned/`; runner dry-run confirms zero migration files and no database changes. Passing runner mechanics do not establish application-schema migration completeness.
- Staging was not modified by this audit. Its public schema/catalog observations are not a substitute for a full disposable schema migration fixture.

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
