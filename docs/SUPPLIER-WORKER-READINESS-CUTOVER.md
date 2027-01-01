# Supplier worker readiness cutover

Date: 2026-12-10

Status: static source audit and cutover contract only. No runtime code, database, credentials, supplier API, staging service, or production service was changed or invoked.

## Current worker entrypoint audit

Reviewed `supplier-worker.pg.js` at source blob `8e57b6c4f926c873b54a06b3163fe3f14c1dbacc`.

The current entrypoint:

1. Loads dotenv and checks `ENABLE_SUPPLIER_WORKER === "true"`.
2. Requires `DATABASE_URL` and PacketUP API credentials before constructing the pool.
3. Creates a PostgreSQL pool with a maximum of three connections.
4. Constructs the PacketUP adapter and supplier outbox worker.
5. Installs SIGTERM/SIGINT handlers that set a stop flag.
6. In `main()`, calls `runOrderRefundLedgerMigration(pool)` before entering the worker loop.
7. Repeatedly processes one PacketUP webhook event and one supplier outbox item.
8. Waits two seconds when both queues are idle; catches cycle errors and waits five seconds.
9. Closes the pool in the loop's `finally` block. A startup rejection is caught by the outer `main().catch`, which also attempts to close the pool and sets a non-zero exit code.

The implicit migration call is a confirmed bypass of the proposed standalone migration command. It must be removed before the worker can be considered migration-gated.

## Required cutover sequence

Do not simply delete the migration call until a real read-only verifier exists. Otherwise the worker could start against a database whose refund ledger or supplier outbox schema is missing.

The safe sequence is:

1. Implement the immutable migration manifest and the standalone explicit migration runner.
2. Implement a shared read-only readiness verifier that checks the ledger, required versions, checksums, and critical schema probes without DDL/DML.
3. Add worker-specific startup tests proving the verifier runs before any webhook processor or outbox worker cycle.
4. Replace `runOrderRefundLedgerMigration(pool)` with the shared verifier. The worker must fail closed and close its pool if readiness is false or the verifier throws.
5. Only after readiness succeeds, enter the existing processing loop. Preserve the explicit `ENABLE_SUPPLIER_WORKER=true` guard and the existing credential requirements.
6. Re-run the repository-wide source scan to prove no normal application or worker entrypoint invokes migration helpers.

## Required regression tests

- Worker disabled: startup rejects before creating a pool or contacting a supplier.
- Missing database URL or PacketUP credentials: startup rejects without starting the loop.
- Readiness false: no webhook processor call, no outbox worker call, and pool is closed.
- Readiness throws: same fail-closed behavior; no worker cycle starts.
- Readiness true: the first worker cycle starts only after the verifier resolves successfully.
- SIGTERM/SIGINT: stop flag prevents another cycle after the current cycle settles; pool closes exactly once.
- Worker entrypoint has no import or call to any migration helper.
- Worker startup performs no DDL/DML and never creates or repairs schema.

## Boundaries

- Do not run the worker as part of migration execution.
- Do not call PacketUp, claim outbox work, process webhooks, issue refunds, or change supplier state in migration tests.
- Do not use production or live staging data for these tests.
- Do not remove the migration call ahead of the readiness implementation and tests.
- No migration lock key, migration version, or staging database identity is assigned by this audit.

This cutover contract is a prerequisite checklist, not evidence that the worker has already been refactored.