# Startup and shutdown lifecycle hardening

Date: 2026-12-10

Status: bounded code hardening and source audit. No database, staging, production, supplier API, wallet, refund, or object-storage operation was performed.

## Verified lifecycle hazards

### Web startup

The current `server.pg.js` startup sequence runs schema/data changes, then calls `scheduleDepositProofCleanup(...)`, and only afterward creates/alters/seeds `game_topup_settings`. The cleanup scheduler immediately starts a run before installing its recurring timer. Therefore cleanup can issue DML and delete local or R2 proof objects while startup is still performing later DDL/DML. A failure in those later statements occurs after cleanup has already started.

Required future refactor:

1. Complete all schema/data migrations only in the explicit migration command.
2. Start web process and perform read-only readiness verification.
3. Only after readiness succeeds, finish all required runtime initialization.
4. Activate cleanup and other workers only after the complete startup gate has passed.
5. If startup fails, close the pool and proof-storage runtime; no cleanup task may have started.

### Proof cleanup stop contract

The existing proof cleanup scheduler starts one immediate run and returns a stop callback. Previously that callback only cleared the interval; it did not wait for an in-flight cleanup run. This allowed graceful shutdown to close the PostgreSQL pool or proof-storage runtime while cleanup could still be using them.

The scheduler now returns an async stop callback that:
- clears the recurring timer first;
- prevents later timer ticks from starting new work;
- awaits the currently active cleanup run before resolving.

A focused test holds the first cleanup SELECT open, requests stop, proves stop remains pending, then releases the query and verifies stop settles only after the cleanup cycle completes.

### Graceful shutdown task contract

Previously `installGracefulShutdown` invoked stop callbacks without awaiting returned promises. It now awaits each stop callback sequentially before closing the HTTP server and PostgreSQL pool. A rejected stop callback is logged, shutdown continues to close the server and pool, and the final exit code becomes non-zero.

Focused tests cover:
- asynchronous stop callback completion before HTTP/pool close;
- stop callback rejection still closes HTTP and pool and produces a failure exit code;
- existing idempotent signal, HTTP timeout, and pool error behavior.

### Supplier-worker pool close ownership

The supplier worker has two legitimate failure/shutdown paths: the polling loop's `finally` block and the top-level startup failure handler. Both now use `createPoolCloseOnce(pool)`, which memoizes the first close promise. Concurrent or subsequent calls share the same promise, including a rejected close result, so the failure handler cannot accidentally invoke `pool.end()` a second time if the first close itself rejects. Focused tests cover concurrent callers, rejection memoization, and invalid pool input.


### Session-store schema and maintenance boundary

The session middleware currently enables `connect-pg-simple`'s `createTableIfMissing` option. This creates a hidden schema-bootstrap path outside the 70 captured startup SQL fixtures. The explicit migration/readiness scope must include the session table and expiry index, and the middleware must use `createTableIfMissing: false` once provisioned. A missing session table must fail readiness before HTTP listen rather than being silently created by the first session lookup.

The adapter also schedules expired-session pruning from its session lookup path. Treat that DELETE as runtime maintenance: it may only become active after the readiness gate and listener activation. It is not a migration callback and must never run during migration apply or readiness verification.

## Remaining limitation

The general stop-task await currently has no separate per-task deadline. A future implementation must choose a bounded shutdown policy carefully: timing out a cleanup task and closing its dependencies while that task is still running can create new races. Do not add a blind timeout that closes the pool underneath active work. The process-level shutdown deadline and forced-exit policy must be designed with explicit handling of unfinished tasks.

## Validation status

The focused tests were added to the repository's existing `node --test` suite. CI is the authoritative execution environment for these changes. The helper SQL fixture test also pins the complete source Git blob SHA; because the proof-retention source changed outside the captured migration function, its source pin and the five corresponding fixture source references were refreshed. The SQL payload bytes and their SHA-256 digests were not changed by that source-pin refresh.

## Safety boundaries

- Do not start cleanup during migrations or before readiness.
- Do not use live staging or production proof objects for lifecycle tests.
- Do not run supplier, wallet, refund, or payment work from migration/readiness paths.
- Keep PR #56 draft and unmerged until the migration runner, readiness verifier, entrypoint refactor, disposable PostgreSQL rollback/retry tests, and independent review are complete.
