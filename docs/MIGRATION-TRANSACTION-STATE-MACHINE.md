# Migration transaction state machine and recovery rules

Date: 2026-12-10

Status: implementation specification only. No runtime migration code was changed and no database was contacted.

## Connection and lock ownership

The runner owns exactly one dedicated PostgreSQL client for the entire apply attempt:

1. Validate CLI flags, explicit target configuration, staging identity allowlist, production denylist, and the immutable manifest **before connecting**.
2. Connect once using the explicitly supplied migration URL. Never fall back to `DATABASE_URL`.
3. Acquire the reserved session-level advisory lock on this same client. The lock key remains unassigned until the advisory-lock audit and independent review are complete.
4. Keep this client and session lock for ledger inspection, every migration transaction, and final status calculation.
5. Release the session lock in `finally`, then close the client in `finally`. A release error must not prevent the close attempt. Preserve a nonzero exit result if either cleanup step fails.

Do not acquire the lock through `pool.query`: a pool may route later statements to a different session. The migration runner should not need a pool at all.

## Apply state machine

```text
VALIDATE_LOCAL
  -> CONNECTED
  -> LOCKED
  -> LEDGER_READY
  -> LEDGER_VALID
  -> MIGRATIONS_PENDING
  -> MIGRATION_TRANSACTION
       -> APPLY_UP
       -> VERIFY_POSTCONDITIONS
       -> INSERT_LEDGER_ROW
       -> COMMIT
       -> MIGRATION_COMMITTED
       -> next migration or COMPLETE
  -> RELEASE_LOCK
  -> CLOSED
```

Any error before a migration transaction begins moves to `ABORT`. Any error after `BEGIN` and before a confirmed commit requires a best-effort `ROLLBACK`, then `ABORT`. No subsequent migration may start after an error.

### Ledger bootstrap

- Bootstrap is allowed only in explicit `--apply` mode and only after the session lock is held.
- Create the ledger table in a short transaction.
- Verify the exact ledger columns, primary key, unique name, checksum format, timestamp, and nonnegative execution duration before reading migration rows.
- Report/status and readiness modes must never bootstrap the ledger.
- If bootstrap fails, roll back and stop; do not attempt an alternate table name or schema.

### Per-migration transaction

For each pending descriptor, in ascending version order:

1. Start `BEGIN`.
2. Execute only the descriptor's client-only `up(client)` function.
3. Run its bounded postcondition checks on the same client and transaction.
4. Insert exactly one ledger row containing version, immutable name, canonical checksum, and measured execution duration.
5. Commit.
6. Only after commit resolves successfully may the runner report that version as applied.

The migration's schema/data effects and its ledger row must be in the same transaction. A helper that opens another connection or issues transaction-control SQL violates the contract and must fail tests.

## Retry and crash semantics

| Failure point | Expected database state | Next invocation |
|---|---|---|
| Before lock acquisition | No migration writes | Revalidate and retry normally |
| During ledger bootstrap | Bootstrap transaction rolls back | Retry bootstrap under lock |
| During `up(client)` | Migration transaction rolls back | Re-run that version from the beginning |
| During postcondition verification | Migration transaction rolls back | Fix the cause; then retry the same version |
| During ledger insert | Migration transaction rolls back | Retry the same version |
| Commit returns success | DDL/data and ledger row are committed together | Treat version as applied |
| Connection drops while commit outcome is unknown | Outcome is ambiguous to the client | Reconnect on a later invocation, reacquire lock, and inspect ledger before doing anything |
| Process exits after commit but before printing success | Ledger row is authoritative | Next invocation sees matching row and skips the version |

On an ambiguous commit, never blindly replay within the same process and never infer success from a partially observed schema. A later invocation must acquire the same session lock and validate the ledger:

- Matching version + name + checksum: treat as committed, then run read-only postcondition verification.
- No ledger row: because the migration and ledger insert were transactional, treat it as not committed and allow a fresh attempt.
- Existing row with different name/checksum, duplicate/corrupt rows, or unknown newer version: stop fail-closed. Do not repair or rewrite history.

This recovery rule depends on transactional migrations. A future non-transactional migration requires its own explicit interrupted-state detector and operator runbook; it must not be added to the initial manifest.

## Concurrency and isolation

- The session advisory lock serializes all runner instances, including across individual migration transactions.
- The runner must verify it owns the lock before ledger reads and retain the same connection until cleanup.
- Do not change existing wallet/pricing/proof-storage advisory lock behavior as part of this runner.
- Existing transaction-level locks inside extracted migration functions must be reviewed separately; do not silently drop them or nest incompatible lock behavior.
- No application worker, cleanup scheduler, HTTP listener, supplier request, wallet mutation, or refund action may run in this state machine.

## Required tests before implementation is accepted

1. Two independent runner processes contend for the same session lock; only one may inspect/apply at a time.
2. The lock remains held while one migration commits and the next migration begins.
3. Inject failure after every SQL statement in each migration; schema/data and ledger row are absent after rollback.
4. Retry after each injected failure succeeds and writes exactly one ledger row.
5. Run apply twice: second run is a no-op and all stored checksums remain byte-identical.
6. Simulate lost client response around commit; a fresh invocation resolves the result from the ledger without duplicate effects.
7. Corrupt, duplicate, unknown-newer, and checksum-mismatched ledger rows stop before any migration `up` executes.
8. A lock-release error still attempts client close and returns failure.
9. Read-only verify/status modes never issue DDL, DML, transaction-control, advisory-lock, or sequence-mutating statements.

All integration tests must use disposable PostgreSQL instances. No staging or production database is an acceptable test target.
