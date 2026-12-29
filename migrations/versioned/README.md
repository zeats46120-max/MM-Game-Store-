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
