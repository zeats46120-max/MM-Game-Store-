# Explicit startup migration gate — implementation plan

Date: 2026-12-10

Status: design only. No runtime code, database, Render service, or deployment changed by this document.

## Why this work is required

The current `server.pg.js` startup path executes schema and data mutations before listening. A new staging database therefore cannot be treated as ready merely because PostgreSQL accepts `SELECT 1`. The current `/health` route is a dependency/liveness check only; it does not prove that application tables, columns, constraints, or migration versions are present.

The existing startup migration inventory is recorded in `STAGING-MIGRATION-SAFETY-AUDIT.md`. Do not bypass it with a `SKIP_STARTUP_MIGRATIONS` environment flag while allowing the HTTP server to listen.

## Target architecture

### 1. Separate liveness from readiness

- Keep `GET /health` as a lightweight process/dependency liveness check.
- Add `GET /ready` only after a read-only schema verifier exists.
- `/ready` must return 200 only when PostgreSQL is reachable, every required migration version is applied, every stored checksum matches the application migration manifest, and critical schema probes pass.
- Missing ledger, missing version, checksum drift, missing required relation/column/constraint, or query error must fail closed with 503 and a generic response. Never expose SQL, connection strings, or internal exception details.
- Configure the Render health check to use `/ready` only after the staging migration runner has safely established the baseline. Until then, do not deploy.

### 2. Make migrations explicit and immutable

- Move startup DDL/data statements into ordered migration modules. Each module has a stable version, stable name, and a checksum derived from its exact source payload.
- Do not silently edit an already released migration. A correction is a new forward migration.
- Use a dedicated migration ledger with a unique version key, name, checksum, applied timestamp, and execution metadata that contains no secrets.
- Acquire a single PostgreSQL advisory lock before inspecting or applying the ledger, preventing two migration processes from racing.
- Apply each migration and its ledger insert in the same transaction where PostgreSQL supports transactional execution. If a migration cannot be transactional, isolate it, document the reason, and require an explicit recovery procedure.
- Stop on checksum mismatch or an unknown newer ledger version. Never auto-rewrite ledger history.
- Preserve existing SQL semantics during extraction; do not combine schema refactors or business-logic changes with the migration-gate change.

### 3. Use a separate command with strict target controls

- Add an explicit `npm run db:migrate` command; normal `npm start` must never apply migrations.
- Default command mode is report/dry-run. It lists pending versions and checks the target without applying SQL.
- Apply mode requires an explicit staging environment marker, an explicit confirmation phrase, and a dedicated migration database URL. Reject missing values, malformed URLs, URLs matching the production database target, and non-PostgreSQL protocols.
- Do not log the full database URL or credentials.
- The command must refuse to run when the migration ledger is inconsistent or when a migration checksum differs from the manifest.
- A migration process must not start the web listener or background workers.

### 4. Startup behavior

- Application startup performs only connection validation and read-only readiness verification.
- If readiness fails, close the pool and exit non-zero before binding the HTTP port.
- Start scheduled proof cleanup only after readiness passes and only when `PROOF_RETENTION_CLEANUP_ENABLED` is explicitly enabled. The staging default remains disabled.
- Start supplier workers separately; migration execution must never start supplier integrations or payment/refund actions.

## Required automated tests

1. Normal application startup issues no DDL, DML, seed, or migration-ledger writes.
2. The migration command defaults to dry-run and performs no writes.
3. Apply mode rejects absent confirmation, absent staging marker, absent dedicated URL, malformed URL, production URL, and unsupported protocol.
4. A valid staging target applies pending migrations in version order under one advisory lock.
5. Two concurrent migration invocations cannot apply the same version twice.
6. Each migration's DDL/data and ledger record commit atomically where supported; a forced failure leaves neither partial changes nor a false ledger entry.
7. Re-running the migration command is a no-op for already-applied versions.
8. A checksum mismatch, missing ledger, missing version, unknown newer version, or missing schema probe makes readiness fail closed.
9. Readiness uses read-only SQL and never leaks database errors or secrets in HTTP responses/logs.
10. Startup does not schedule proof deletion or start supplier work when readiness fails.
11. Existing wallet migration and order-refund backfill integration tests continue to prove preservation of legacy balances, transactions, proofs, and idempotency.
12. CI runs on the feature PR base branch and reports both syntax/unit and PostgreSQL integration workflows.

## Safe implementation sequence

1. Build a complete inventory of every startup SQL statement and identify transaction boundaries, data writes, external side effects, and dependencies between migrations.
2. Extract one migration at a time without changing SQL text or ordering; add parity tests for the extracted manifest.
3. Implement ledger, advisory locking, dry-run report, and strict staging target guard.
4. Add read-only readiness probes and make normal startup fail closed without applying migrations.
5. Add unit tests and isolated PostgreSQL integration tests using disposable schemas only.
6. Run CI and review the complete diff for SQL parity and production-target rejection.
7. Present a staging-only migration plan for separate user approval. Do not deploy or execute migrations before that approval.

## Non-goals and hard boundaries

- No production service, database, credentials, schema, or data changes.
- No staging deployment or database migration without separate explicit approval.
- No R2 object migration, deletion, retention cleanup, supplier activation, payment, wallet, or refund operation.
- No PR merge or production release as part of this work.
