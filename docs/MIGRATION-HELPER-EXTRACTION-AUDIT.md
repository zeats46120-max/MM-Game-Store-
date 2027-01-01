# Startup migration extraction — helper and entrypoint audit

Date: 2026-12-10
Reviewed branch: `feat/explicit-startup-migration-gate`
Reviewed baseline commit: `41c8d3c2a35e69f7bf7c83247376335f3f16fbca`
Status: source audit plus isolated caller-owned helper callbacks; the migration runner/readiness gate and entrypoint cutover are not implemented. No database operation.

## Scope

The recursive Git tree for the reviewed branch was not truncated. It contained 116 tracked files and 78 tracked JavaScript/TypeScript/SQL/shell source and test files, including 34 production source files. All 34 production source files were fetched and checked for direct PostgreSQL advisory-lock expressions, query execution sites, and common generic SQL-wrapper patterns. Relevant startup, worker, migration-helper, and proof-storage modules were also read in context.

This is not an independent review, a SQL parser, or a runtime database trace. Text scans cannot prove the absence of arbitrarily constructed SQL, generated code, or behavior inside third-party dependencies. Re-run the scan on the exact implementation commit and obtain independent reproduction before selecting a migration session-lock key.

## Advisory-lock and query-boundary findings

Direct production advisory-lock expressions are confined to these four source files after adding the caller-owned wallet migration callback:

| File | Lock expression | Purpose / required preservation |
|---|---|---|
| `server.pg.js` | `pg_advisory_xact_lock(74124,1)` | Existing supplier/pricing coordination; keep unchanged. |
| `server.pg.js` | `pg_advisory_xact_lock(74123,$1::int)` | Package-scoped coordination; keep unchanged. |
| `server.pg.js` | `pg_advisory_xact_lock(74125,hashtext($1))` | Customer order idempotency coordination; keep unchanged. |
| `wallet-migrations.js` | `pg_advisory_xact_lock(74125,1)` | Wallet schema migration lock; preserve transaction scope and execute on the runner-owned transaction client after extraction. |
| `src/db/migrations/legacy-helper-callbacks.js` | `pg_advisory_xact_lock(74125,1)` | Same existing wallet transaction lock preserved by the extracted callback; this is not a new lock-key reservation. |
| `proof-storage/reference-lock.js` | `pg_advisory_xact_lock(hashtextextended($1, 0))` | S3 proof-reference transaction lock; unrelated to startup migration locking. |

No production generic SQL adapter/wrapper that accepts arbitrary SQL and hides query execution was identified in the reviewed source. Production database access is through explicit `.query(...)` calls on pool/client objects. This is a bounded source finding, not proof about future dynamic code or dependency internals.

The runner's session-level lock key remains unassigned. Do not reuse any existing lock key above. The possible collision between wallet migration's two-int key `(74125,1)` and the order-idempotency two-int key derived from `hashtext(...)` is existing behavior and must be assessed separately, not silently changed during extraction.

## Migration-helper transaction ownership

| Existing helper | Current behavior | Required extraction |
|---|---|---|
| `runSupplierOutboxMigration(pool)` in `supplier-outbox.js` | Acquires its own client, begins/commits/rolls back, and releases it. | Replace with a caller-owned `up(client)` callback. It must not call `pool.connect()`, release a client, or control transactions. Preserve the captured SQL and the effective `DEFAULT_MAX_ATTEMPTS = 5`. |
| `runPacketUpWebhookInboxMigration(pool)` in `suppliers/packetup-webhook-inbox.js` | Acquires its own client and owns its transaction lifecycle. | Replace with a caller-owned `up(client)` callback; schema only. No event acceptance, processing, or supplier API work. |
| `runWalletMigrations(pool)` in `wallet-migrations.js` | Acquires its own client and owns BEGIN/COMMIT/ROLLBACK; takes transaction advisory lock `(74125,1)`. | Move only transaction ownership to the runner. Keep the transaction-scoped wallet lock on the exact client supplied to `up(client)`; preserve all seed/data semantics. |
| `runProofRetentionMigration(pool)` in `wallet-proof-retention.js` | Issues five pool-level DDL statements independently; no encompassing transaction. | Extract only its five schema statements into one runner-owned transactional callback. Do not include any cleanup, outbox drain, local unlink, S3 deletion, or scheduler behavior. |
| `runOrderRefundLedgerMigration(pool)` in `order-refunds.js` | Issues table creation and legacy refund-ledger backfill as separate pool queries; no encompassing transaction. | Convert to a caller-owned callback so table creation, backfill, and migration-ledger insert commit or roll back atomically. Prove wallet balances and wallet_transactions remain unchanged. |

The existing `wallet-proof-retention.js` module mixes schema setup with operational cleanup functions. The schema function is separable, but the cleanup/outbox functions are not migration callbacks and must remain outside the runner.

The refund helper's legacy backfill writes only to `order_refund_ledger`; the operational `refundOrderOnce` path separately credits wallets and writes wallet transactions. Keep that boundary explicit in code and callback-level tests.

## Entrypoint ordering findings

### Web server — `server.pg.js`

The current `start()` sequence runs the 42 inline SQL payloads and helper migrations in the captured order. It then starts proof-retention cleanup **before** the final `game_topup_settings` table/column/seed statements and before binding the HTTP listener.

The target sequence after extraction must be:

1. Run only the explicit migration command to apply migrations.
2. Web startup connects and performs the read-only readiness verification.
3. If verification fails, close the pool and any initialized storage runtime; do not schedule cleanup or bind the listener.
4. Only after readiness succeeds, schedule proof cleanup and bind the HTTP listener.
5. Register graceful shutdown only after the listener exists.

The current `/health` route is a lightweight `SELECT 1` database check. It is not the proposed schema/ledger readiness verifier and must not be represented as one.

### Supplier worker — `supplier-worker.pg.js`

The worker entrypoint independently calls `runOrderRefundLedgerMigration(pool)` before entering its processing loop. This is a second migration path and must be removed only in the same change that installs the shared read-only readiness gate and proves fail-closed behavior.

The current module constructs its PacketUP client and worker object before `main()`; processing begins only inside the loop after the helper returns. Prefer to defer adapter/worker activation until readiness passes. On readiness failure, close the pool exactly once and perform zero webhook processing, outbox claims, supplier calls, or refund operations.

## Required tests before wiring either entrypoint

- Each extracted helper accepts a transaction client and never acquires/releases a pool client or issues BEGIN/COMMIT/ROLLBACK.
- Inject failure after each SQL statement and prove that both schema/data changes and the migration-ledger row roll back together.
- Retry after failure and apply a second time; prove retry succeeds and the second apply is a no-op.
- Wallet migration preserves the existing transaction advisory lock on the same client.
- Refund-ledger backfill does not mutate wallets or wallet_transactions.
- Proof-retention migration makes zero cleanup scheduler, filesystem, or object-storage calls.
- Web readiness failure prevents cleanup scheduling and HTTP listen; worker readiness failure prevents webhook processing and `worker.runOnce()`.
- Both entrypoints close their pools exactly once on every readiness failure path.
- Readiness uses SELECT/catalog reads only and passes with a role that cannot perform DDL/DML.
- Re-run the full direct/indirect lock and query-wrapper audit on the exact implementation commit; independent reviewer reproduces it before the runner key is assigned.


## Caller-owned helper callback building blocks

After the source review, `src/db/migrations/legacy-sql-payloads.js`, `src/db/migrations/legacy-inline-callbacks.js`, and `src/db/migrations/legacy-helper-callbacks.js` were added as isolated, not-yet-wired implementation building blocks. The payload catalog contains all 70 frozen startup SQL strings without assigning versions or transaction groups. The inline callback executes one WEB statement at a time; the helper callback module exports five client-only migration callbacks for supplier outbox, PacketUP webhook inbox, wallet schema, proof-retention schema, and refund-ledger schema.

- The 70 runtime SQL strings are checked against fixture IDs, exact text, UTF-8 byte lengths, and SHA-256 digests.
- The 42 inline statements are executed individually by a caller-owned-client function; tests prove helper fixture IDs cannot be passed to that WEB-only function.
- The 28 helper statements emitted by the callbacks are compared byte-for-byte with their frozen fixture payloads. A PostgreSQL 16 integration test runs the helper callbacks against an isolated schema, applies each group twice, injects failures into proof-retention and refund-ledger callbacks, and verifies rollback removes both table/backfill effects. It also proves the refund backfill does not credit wallets or create wallet transactions. A source-boundary unit test also requires the callback module to import only the immutable SQL payload catalog and rejects references to cleanup, supplier processing, and operational refund executors.
- The wallet callback first takes the existing transaction-scoped `(74125,1)` lock on the supplied client.
- The callbacks do not acquire/release connections or issue BEGIN/COMMIT/ROLLBACK. Transaction and ledger ownership remain reserved for the future runner.
- A callback stops immediately if a supplied-client statement rejects.
- `tests/migration-helper-callbacks.test.js` covers these properties.

A separate `src/db/migrations/session-store-callback.js` provisions the package-managed `session` table and expiry index using PostgreSQL-compatible DDL without the upstream legacy `WITH (OIDS=FALSE)` clause. It is also caller-owned and not wired into startup. Its test verifies the expected table shape, index, fail-fast behavior, and absence of transaction control. A disposable PostgreSQL 16 integration test verifies the actual catalog column types/nullability, primary key, expiry index, and empty initial table; the PostgreSQL workflow now runs it.

These callbacks are not imported by `server.pg.js` or `supplier-worker.pg.js`, and they do not change current startup behavior. They are not a complete runner, immutable versioned manifest, or readiness verifier. Disposable-PostgreSQL rollback/retry tests and independent review are still required before wiring them into a runner.

## Safety boundary

No database was connected, no SQL was executed, and no staging/production service, supplier API, wallet, refund, proof cleanup, R2 object, deployment, or environment setting was changed during this audit. PR #56 remains draft and unmerged. This document records source findings; it does not authorize migration apply or staging/production changes.


## Additional runtime schema dependency: PostgreSQL session store

A source review of `session-security.js` found:

```js
store: new PgSession({ pool, createTableIfMissing: true })
```

The repository's `package.json` allows `connect-pg-simple@^10.0.0`. The upstream v10.0.0 implementation documents that `createTableIfMissing` creates the session table when it is absent. Its shipped `table.sql` defines a `session` relation with `sid varchar NOT NULL` as the primary key, `sess json NOT NULL`, `expire timestamp(6) NOT NULL`, and an `IDX_session_expire` index. The package's stock SQL also contains `WITH (OIDS=FALSE)`; do not copy that legacy clause into a new migration without checking the target PostgreSQL version and compatibility.

This session-store schema is **not** among the 70 frozen startup SQL fixtures or the 24 fixture-derived CREATE TABLE relations. It is a separate runtime dependency that the readiness design must account for. Before enabling read-only startup:

- include the session table and exact expected primary-key/index/column semantics in the reviewed migration/readiness scope, or document and verify a separately managed provisioning contract;
- set `createTableIfMissing: false` after the table is provisioned through the explicit, reviewed path, so normal application requests cannot silently bootstrap schema;
- ensure the session store's automatic expired-session pruning is treated as runtime maintenance, not a migration, and cannot begin before readiness and listener activation;
- add tests proving a missing session table causes readiness failure and is not auto-created by the application.

The adapter's automatic prune timer is initialized when the store handles a session lookup; its `pruneSessions` path issues DELETE. This is another reason readiness must pass before the HTTP listener is exposed. No session table was inspected in any live database.


## Exact-head bounded source rescan — 2026-12-11

Reviewed implementation head: `daa18daeac8afc4f2b29d5a31a1df4cfcf8a7c18`.

The recursive Git tree was fetched without truncation. It contained 162 tracked files and 44 production JavaScript files (excluding tests, scripts, and docs). All 44 production JavaScript files were fetched at this exact head and scanned for direct PostgreSQL advisory-lock spellings (`pg_advisory_*`, `pg_try_advisory_*`) and common dynamic `.query(...)` call patterns.

The direct lock findings were confined to these five files:

| File | Exact lock family / expression | Interpretation |
|---|---|---|
| `server.pg.js` | `pg_advisory_xact_lock(74124,1)` | Existing supplier/pricing coordination; multiple call sites, unchanged. |
| `server.pg.js` | `pg_advisory_xact_lock(74123,$1::int)` | Existing package-scoped coordination. |
| `server.pg.js` | `pg_advisory_xact_lock(74125,hashtext($1))` | Existing customer order-idempotency coordination. |
| `wallet-migrations.js` | `pg_advisory_xact_lock(74125,1)` | Existing wallet migration transaction lock. |
| `src/db/migrations/legacy-helper-callbacks.js` | `pg_advisory_xact_lock(74125,1)` | Extracted callback preserves the same wallet lock on its caller-owned client. |
| `proof-storage/reference-lock.js` | `pg_advisory_xact_lock(hashtextextended($1, 0))` | Existing proof-reference lock; unrelated to startup migration coordination. |
| `src/db/migrations/runner.js` | Parameterized `pg_advisory_lock($1::integer, $2::integer)` and matching unlock | Generic runner mechanism; caller must provide a separately reviewed, frozen key. No key is assigned in this branch. |

No direct try/shared advisory-lock variant or additional direct lock call was found in the other production JavaScript files in this bounded scan.

The common dynamic-query scan found two template-query call sites in `server.pg.js` (the referral/purchase report queries around lines 665 and 685). Both interpolate the same local, fixed SQL CTE fragment named `bounds`; the user-selected period is passed as a PostgreSQL bind parameter, not interpolated as SQL. The other identified dynamic query boundaries are the runner's immutable fixture-payload loop, the helper callback's immutable payload loop, the read-only client's guarded forwarding call, and the data-invariant query generated from a validated schema identifier. These findings are source-pattern observations, not a proof of all possible runtime SQL construction.

This rescan updates the earlier baseline-only scan to the exact implementation head. It is still **not an independent review**, SQL parser, dependency audit, or runtime trace. It does not prove the absence of dynamic behavior hidden in dependencies or generated code, and it does not resolve the existing possible two-int lock-key overlap between wallet migration `(74125,1)` and the order-idempotency `hashtext(...)` namespace. Therefore the runner session-lock key remains unassigned; independent reproduction and collision analysis are still mandatory before apply-mode can be enabled.

No database connection, migration execution, staging/production access, merge, deployment, supplier, wallet, refund, cleanup, or object-storage operation was performed during this source rescan.


## Exact-head callback and SQL-payload capability rescan — 2026-12-11

Reviewed exact implementation head: `68269ef9a3f3a8f0c5971da1cf8a19e9cb95b002`.

### Callback module boundary

The helper callback module has one static import, `./legacy-sql-payloads`. That payload module has no imports and contains the immutable captured SQL strings. Each helper callback accepts one caller-supplied object and only reads/calls its `query` capability; it does not acquire/release connections, issue transaction-control statements, schedule work, or import the cleanup, supplier, webhook, refund, filesystem, network, or process executors named in the static test.

The unit tests compare every callback's emitted SQL strings and order with the fixture payloads. A Proxy test rejects any client property access other than `query`, and static checks reject the named operational imports/call patterns. The PostgreSQL helper integration test exercises idempotent replay, rollback of the proof-retention and refund-ledger groups, and wallet non-credit/non-transaction-insertion behavior.

### Captured SQL payload lexical rescan

The exact-head payload module was scanned for dynamic imports/requires and selected SQL/runtime capability tokens. No payload contained SQL `EXECUTE`, `COPY` command, `CALL`, function/extension creation, dblink, server-file/large-object functions, backend-control/replication-slot functions, sleep functions, or sequence mutation functions. The only `COPY` token match was the English word in the module's introductory comment. The one procedural `DO` block is WEB-006: it checks the current schema's `packages.price_usd` type metadata and conditionally performs the captured numeric type conversion; it contains no dynamic SQL execution. The SQL fixture module itself has no `require()` or dynamic `import()`.

This is a bounded lexical/source review, not a PostgreSQL SQL parser, database-role sandbox, dependency/call-graph proof, or proof against server-side triggers/extensions installed in an unknown live database. The Proxy only constrains JavaScript property access on the supplied client; it cannot by itself constrain what SQL a query might cause PostgreSQL to execute. Exact captured payload parity and disposable-PostgreSQL replay provide separate evidence for the known payloads.

### Remaining isolation and preservation gaps

- No independent reviewer has reproduced the source/call-path review.
- No restricted database role or runtime sandbox has yet been proven as the only capability available to a future apply-mode callback across every production entrypoint.
- The PostgreSQL helper integration injects failures specifically in proof-retention and refund-ledger callbacks; the broader 70-payload replay injects statement failures across captured SQL fixtures, but does not establish all possible transitive operational effects.
- Existing synthetic baseline-row assertions and focused data-sensitive tests do not constitute complete before/after row snapshots for every pre-existing application table. A live database baseline has not been inspected.
- The runner session-lock key remains unassigned pending independent two-integer advisory-lock collision analysis, including the existing wallet `(74125,1)` and customer order-idempotency `(74125,hashtext(...))` namespace.

Consequently, callback extraction and payload replay evidence are stronger, but callback isolation and full data-row preservation are **not approved complete**. Do not freeze the manifest, wire readiness into startup, enable apply mode, or deploy based on this scan. No staging/production database, merge, deployment, supplier, wallet, refund, cleanup, or object-storage operation was performed.

## Advisory-lock key-space analysis — 2026-12-11

Reviewed PostgreSQL's documented advisory-lock key representation and the exact-head production-source inventory above.

PostgreSQL defines two non-overlapping advisory-lock identifier spaces: one signed 64-bit key, or a pair of signed 32-bit keys. In pg_locks, the 64-bit form has objsubid = 1; the two-integer form has objsubid = 2. PostgreSQL's implementation builds the lock tag with this discriminator, so identical numeric high/low halves do not identify the same advisory resource across the two overloads. References: [PostgreSQL advisory-lock functions](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS) and [PostgreSQL pg_locks view](https://www.postgresql.org/docs/current/view-pg-locks.html).

The earlier apparent collision between the proof-reference call pg_advisory_xact_lock(hashtextextended(...)) and the runner's two-integer lock API is therefore not a cross-overload collision: the former uses the single-bigint key space and the latter uses the two-integer key space. The source inventory also shows that the two-integer business locks use first-key namespaces 74123 (package ID), 74124 (supplier/pricing), and 74125 (wallet key 1 and order-idempotency hash). The dynamic second key of the order-idempotency family remains inside first-key namespace 74125.

A provisional unused two-integer candidate, (74126, 1), is now recorded for independent review only. The source inventory regression test asserts that this exact pair is not used by any scanned production source. It is not wired into the runner, is not a production reservation, and must not be treated as approved until an independent reviewer confirms the complete deployed application/source inventory and operational ownership of the namespace.

A PostgreSQL integration test now acquires the single-bigint key whose numeric high/low halves equal (74125, 1) and the two-integer key (74125, 1) concurrently on separate sessions. It also checks the two pg_locks.objsubid values (1 and 2) and releases both locks. This verifies the documented key-space distinction on the disposable PostgreSQL test service; it does not prove that a proposed two-integer pair is unused by uninspected live code or external applications.

**Decision:** the specific bigint-versus-two-int collision concern is resolved by PostgreSQL's documented and implementation-level key-tag separation. The migration runner key remains unassigned. Candidate (74126, 1) is pending independent review; no startup wiring or migration apply authorization follows from this analysis.

No staging/production database was queried, no migration was applied, and no merge or deployment was performed.

## Checked-out PostgreSQL client enforcement — 2026-12-11

A follow-up contract review found that the first callback guard only required `query()`. That is insufficient to distinguish a checked-out `pg` PoolClient from a `pg.Pool`, because both expose `query()`. Passing a pool to a callback could execute each statement on a separately acquired connection and silently defeat the runner-owned transaction boundary.

The helper, inline WEB, and session-store callbacks now require both `query()` and `release()` before issuing any SQL. A checked-out `pg` PoolClient exposes `release()`; a `pg.Pool` does not. The callbacks validate but never invoke `release()`, and transaction ownership remains with the caller. Unit tests explicitly pass pool-shaped objects and verify rejection occurs before the first query. The helper Proxy test tracks the `release` capability and confirms it is never called; inline/session tests use a throwing release stub to enforce the same property.

This narrows the accidental Pool-vs-PoolClient misuse path; it is not a cryptographic or nominal type proof. A custom wrapper can still expose both methods while delegating incorrectly, so callers must continue to pass the actual checked-out client from the runner. The callbacks remain unwired to production startup.

### Failure-position regression coverage

The helper callback unit suite now injects a rejection at every statement position in all five helper callback groups, including the wallet advisory-lock statement, and verifies that no later statement is issued. The session-store callback also has a second-statement failure test. These are fail-fast callback tests; PostgreSQL rollback behavior remains separately exercised by the disposable-database integration test, which currently injects failures in proof-retention and refund-ledger groups.
