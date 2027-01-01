# Startup migration inventory and extraction notes

Date: 2026-12-10
Reviewed source ref: `fix/staging-proof-cleanup-guard`
Reviewed application entrypoint: `server.pg.js`, `start()` (approximately lines 3062–3426)

Status: static source audit only. No database connection, SQL execution, Render deploy, or environment change was performed.

## Startup sequence and mutation classification

The sequence below preserves the order observed in `start()`. The migration refactor must preserve dependency order unless a separately reviewed migration explicitly changes it.

| Order | Startup operation | Classification | Risk / extraction note |
|---|---|---|---|
| 0 | `SELECT 1` | Read-only | Connectivity only; not schema readiness. |
| 1 | Create `customer_daily_visits` and date index | DDL | FK depends on existing `customers`. |
| 2 | Create `store_settings`; insert default USD/MMK rate and margin | DDL + seed DML | `ON CONFLICT DO NOTHING` preserves existing settings; seed behavior must remain identical. |
| 3 | Add/normalize `packages.price_usd`; backfill null values from `packages.price` | DDL + data rewrite | Includes a conditional type conversion and a potentially large UPDATE. Requires row-count/lock/runtime planning. |
| 4 | Create supplier provider, mapping, catalog, history tables and indexes | DDL | Foreign keys depend on existing store tables. |
| 5 | Extend `store_package_price_history`; relax supplier-cost nullability | DDL | Existing rows and constraints need preflight checks. |
| 6 | Create pricing settings history | DDL | No seed rows observed. |
| 7 | Alter supplier mapping columns, add catalog foreign keys and indexes | DDL | FK validation may fail if legacy rows do not match. |
| 8 | Create supplier orders; drop legacy one-order constraint; add attempt number and indexes | DDL | Dropping the old unique constraint changes supported behavior; preserve exact ordering and uniqueness guarantees. |
| 9 | Run supplier outbox migration | DDL in a transaction | Helper creates/extends outbox schema; keep transaction boundary and advisory/locking behavior intact. |
| 10 | Create customer order idempotency and supplier attempt reconciliation tables/indexes | DDL | Depends on customers, orders, and supplier_orders. |
| 11 | Run PacketUP webhook inbox migration | DDL in a transaction | Must not activate supplier connectivity; schema setup only. |
| 12 | Add supplier package mapping index | DDL | Depends on mapping table. |
| 13 | Insert HEXZ, PACKETUP, IMOTOP provider slots with disabled status | Seed DML | Must remain disabled; no API credentials or supplier calls are part of migration. |
| 14 | Run wallet migrations | DDL + seed DML, transaction + advisory lock | Creates/extends wallet tables and constraints, seeds payment methods. Existing integration test checks legacy balances/rows and repeatability. |
| 15 | Run proof retention migration | DDL | Creates/extends deletion and orphan outboxes. Separate from the scheduled cleanup worker. |
| 16 | Run order refund ledger migration | DDL + backfill DML | Backfills ledger records from existing refund transactions. Must not credit wallets during migration. Existing refund logic is operational code and must not be conflated with this backfill. |
| 17 | Schedule proof cleanup unless explicitly disabled | External/operational side effect | Worker can clear expired proof references and delete local/R2 objects. Must start only after schema readiness and explicit retention policy. |
| 18 | Create/extend `game_topup_settings`; seed one row per existing game | DDL + seed DML | Backfill is data-writing and must be represented in migration history. |
| 19 | Bind HTTP listener | Runtime side effect | Must occur only after read-only readiness verification succeeds. |

## Helper-specific observations

### Wallet migrations

`runWalletMigrations(pool)` starts a transaction and takes advisory transaction lock `74125,1`. It creates wallet payment settings, wallets, deposits, transactions, and withdrawals; seeds KBZPay/WavePay settings; alters existing deposit/transaction constraints; adds indexes. Keep the helper's transactional behavior and verify migration ledger writes are in the same transaction after extraction.

### Supplier outbox and webhook inbox

`runSupplierOutboxMigration(pool)` and `runPacketUpWebhookInboxMigration(pool)` each use a transaction for their schema work. Their runtime enqueue/claim/process functions are not migrations and must remain outside the migration runner. No supplier API call should be reachable from migration execution.

### Proof retention

`runProofRetentionMigration(pool)` creates/extends the proof deletion and orphan outboxes. The scheduled cleanup worker is a separate operational action, not a migration. `PROOF_RETENTION_CLEANUP_ENABLED=false` prevents scheduling the cleanup loop, but does not skip any startup DDL or data migration.

### Order refund ledger

`runOrderRefundLedgerMigration(pool)` creates the refund ledger and records matching legacy refund transactions. This is a data backfill. It must not be confused with the separate refund operation that changes wallet balances and transaction rows. Migration tests should assert that the backfill is idempotent and does not create additional wallet credits.

## Extraction safeguards

1. Capture each SQL statement and its order before moving it; compare normalized SQL payloads in a source-parity test.
2. Preserve transaction boundaries and advisory lock IDs. Do not wrap all existing statements into one large transaction without proving lock duration, table rewrite impact, and PostgreSQL behavior.
3. Explicitly document statements that cannot safely be transactional or need operational batching (notably the package price backfill and constraint/index operations).
4. Before applying to staging, inspect actual schema, constraints, indexes, row counts, duplicate keys, null distributions, and estimated rewrite/lock impact using read-only queries. No such live inspection was performed in this audit.
5. Verify the actual staging database target independently before any apply. Never infer target safety from a dashboard label alone.
6. Keep the cleanup worker disabled during initial R2 validation; test retention behavior separately with disposable objects and records only after explicit approval.
7. Keep migration runner, application startup, background workers, and supplier/payment integrations as separate execution paths.

## Known limits of this audit

- This is a source-level inventory, not a database schema comparison.
- The staging database was not queried; actual schema drift and data compatibility remain unknown.
- PostgreSQL lock duration, table sizes, index build strategy, and backfill cost cannot be determined from source alone.
- No migration has been extracted or applied by this document.

## Additional extraction findings — transaction boundaries and worker timing

A second pass over the startup helpers identified transaction boundaries that must be preserved explicitly:

| Startup component | Transaction behavior observed | Extraction requirement |
|---|---|---|
| Inline statements in `server.pg.js` | Each `pool.query(...)` runs as its own statement/implicit transaction; there is no encompassing startup transaction. | Do not accidentally change the existing all-or-partial-apply behavior by wrapping the entire startup sequence in one large transaction. Group only after lock and rollback behavior is designed and tested. |
| `runSupplierOutboxMigration(pool)` | Acquires a client and wraps its table/index creation in `BEGIN` / `COMMIT`; rollback on failure. | Preserve its transaction and include the migration ledger write in the same transaction after refactoring the helper to accept a transaction client. |
| `runPacketUpWebhookInboxMigration(pool)` | Acquires a client and wraps schema creation in `BEGIN` / `COMMIT`; rollback on failure. | Same requirement: use a caller-owned transaction client or a migration callback so the ledger row commits atomically with the schema change. |
| `runWalletMigrations(pool)` | Acquires a client, begins a transaction, takes advisory transaction lock `74125,1`, and commits/rolls back the wallet schema and seed changes together. | Preserve the lock and transaction. Avoid nested transactions; make the migration runner own or explicitly delegate the transaction client. |
| `runProofRetentionMigration(pool)` | Executes table creation, column alteration, and index creation as separate `pool.query` calls without one enclosing transaction. | Refactor to a client-based migration body and define an explicit transaction/rollback policy before adding its ledger entry. |
| `runOrderRefundLedgerMigration(pool)` | Executes ledger table creation and legacy-refund backfill as separate pool queries without one enclosing transaction. | Treat table creation and backfill as a single reviewed migration unit where feasible; prove rollback and repeatability with PostgreSQL tests before recording completion. |

### Immediate proof-cleanup execution is a startup side effect

The current `scheduleDepositProofCleanup` implementation does not wait for its interval before the first run. It calls `void run()` immediately, then installs the recurring timer. In the startup sequence, the scheduler is invoked after proof-retention/refund-ledger setup but **before** the `game_topup_settings` table/columns/seeds and before `app.listen()`.

Consequences and required controls:

1. The cleanup worker can begin database writes and local/R2 object deletion during application startup; it is not merely a future six-hour timer.
2. The staging guard `PROOF_RETENTION_CLEANUP_ENABLED=false` must be verified on the staging service before any future deploy. This guard suppresses worker scheduling only; it does not suppress schema migrations.
3. The migration architecture must not start cleanup from the migration command. Normal app startup may start it only after every migration and read-only readiness probe succeeds, and only when retention is explicitly enabled.
4. Add a regression test proving a failed readiness check never invokes the scheduler and proving the staging-disabled setting results in zero cleanup calls.
5. Test deletion behavior only with disposable staging records and objects after separate explicit approval; do not use live customer proofs as test fixtures.

### Ordering and failure semantics

- Because startup is not globally transactional, a failure at a later statement can leave earlier schema/data changes committed. A migration ledger must represent each independently committed migration accurately; it must never mark a partially completed migration as applied.
- The `game_topup_settings` seed copies every existing `games.id` using `ON CONFLICT DO NOTHING`. Its row count and existing configuration preservation should be asserted in a disposable PostgreSQL fixture.
- The refund-ledger backfill selects the earliest matching legacy refund transaction per order and inserts only when the order has no ledger row. Its migration tests must assert that balances and transaction counts do not increase.
- The supplier provider seed inserts only missing provider slots and sets new slots disabled. Migration tests must assert that existing provider enablement/configuration is not overwritten and newly inserted providers remain disabled.

## Additional source-order and lifecycle findings (verified against current entrypoints)

- The current web startup calls `scheduleDepositProofCleanup(...)` after the proof-retention and refund-ledger helpers but **before** creating/altering/seeding `game_topup_settings`. The scheduler performs an immediate cleanup pass (see the scheduler implementation), so destructive background work can begin before the final startup DDL/seed succeeds. The extraction must move all task scheduling behind successful completion of every migration and read-only readiness; startup failure must leave no cleanup timer or worker active.
- The web startup failure handler currently logs and calls `process.exit(1)` without explicitly awaiting `pool.end()` or closing the proof-storage runtime. The new startup coordinator must own partial-initialization cleanup and close each initialized resource exactly once before returning/setting a nonzero exit status.
- The supplier worker imports `runOrderRefundLedgerMigration` and invokes it as the first statement in `main()`, before entering the webhook/outbox loop. This is a second independent migration entrypoint, not merely a web-startup concern. The worker must remove the migration import/call and await read-only readiness before the first `processNextPacketUpWebhookEvent` or `worker.runOnce()` call.
- The supplier worker currently does have a `finally` pool close around its polling loop and a top-level failure close; preserve idempotent close semantics when readiness is added, avoiding duplicate `pool.end()` calls across both paths.
- The web startup performs `SELECT 1` at the start, but this is only a connectivity probe; it does not prove the migration ledger, schema version, checksums, constraints, indexes, or required columns are ready. Keep this distinction explicit in tests and health/readiness design.

These are source-observed ordering/lifecycle facts, not a proposed production fix. Runtime changes remain gated on the migration inventory, lock audit, transaction extraction design, and disposable-database rollback coverage.


## Helper source-parity checkpoint (reviewed branch blobs)

The following helper implementations were fetched directly from the migration-gate branch for the transaction/source-parity review. Blob SHAs identify the exact reviewed contents; they are not migration checksums and must be refreshed against the final implementation commit.

| Source path | Reviewed blob SHA | Exact migration-body shape observed | Extraction constraint |
|---|---|---|---|
| `supplier-outbox.js` | `4c43d551e21a1ef949f44876f2f40ae0d5bdf60d` | Three ordered statements: create `supplier_order_outbox`, create pending partial index, create order-history index; helper owns BEGIN/COMMIT/ROLLBACK and pool client lifecycle. | Preserve all column definitions, defaults, checks, FK, uniqueness, and both index predicates/order. Split client-only body from legacy pool wrapper; runner alone owns transaction and client lifecycle. |
| `suppliers/packetup-webhook-inbox.js` | `3df0318a69ded928ac1afe514aeb350e8a4b183a` | Two ordered statements: create `supplier_webhook_events`, then pending partial index; helper owns transaction and connection lifecycle. | Preserve event allowlist/checks, hash validation, defaults, and partial index. Do not invoke webhook acceptance/processing during migration. |
| `wallet-migrations.js` | `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1` | Multi-statement wallet schema and seed migration; owns transaction and takes `pg_advisory_xact_lock(74125,1)`. | Full SQL statement order must be captured from the complete file, not inferred from this summary. Keep the existing transaction lock on the supplied transaction client; no nested BEGIN/COMMIT or independent pool connection. |
| `wallet-proof-retention.js` | `5d12fe5ee27693e7ff66fe1e7c3956871229d4bb` | Five ordered DDL statements across deletion and orphan outbox tables/column/indexes; each currently uses independent `pool.query`. | Move only these five schema statements into a client-only transactional body. Do not extract cleanup, draining, enqueue, storage deletion, or scheduler functions into migration execution. |
| `order-refunds.js` | `19174c01b560a09fa39f67c19c83c4e3fe644122` | Two ordered statements: create `order_refund_ledger`, then backfill from existing `wallet_transactions` using earliest qualifying refund per order and `ON CONFLICT DO NOTHING`. | Preserve the exact CTE, numeric/order-ID guards, join, ordering, and conflict behavior. This migration only records existing refunds; it must not call `refundOrderOnce` or credit wallets. |
| `supplier-worker.pg.js` | `8e57b6c4f926c873b54a06b3163fe3f14c1dbacc` | Imports and calls `runOrderRefundLedgerMigration(pool)` before entering the webhook/outbox loop. | Remove this implicit migration path only as part of the reviewed runtime implementation; worker must await read-only readiness before either webhook processing or `worker.runOnce()`. |

### Source-parity status

- This checkpoint verifies helper-level statement counts/order for supplier outbox (3), PacketUP inbox (2), proof retention (5), and refund ledger/backfill (2), plus the wallet lock/transaction behavior.
- It does **not** yet constitute complete SQL parity for the wallet helper or the inline `server.pg.js` startup statements. Those require full-file, statement-by-statement extraction against a frozen source commit and independent review.
- No source file was changed by this checkpoint. No database connection, SQL execution, migration, deployment, or object-store operation was performed.


## Inline startup statement count checkpoint

A fresh scan of the complete `start()` body in `server.pg.js` at blob `d61e2744256e4cc7846bee1f9121828547819ee9` counted 43 direct `await pool.query(...)` calls: one initial `SELECT 1` connectivity probe and 42 schema/data statements. The same body calls five migration helpers in this order: supplier outbox, PacketUP webhook inbox, wallet, proof retention, and order refund ledger. This count is a mechanical inventory checkpoint, not a SQL-equivalence proof.

The wallet helper at blob `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1` contains 20 `client.query(...)` calls: BEGIN, the existing transaction advisory lock, 16 schema/seed statements, COMMIT, and ROLLBACK. The 16 migration statements must retain their original order, including the payment-method seed, both constraint replacement pairs, request-key/index creation, and customer-history indexes.

### Parity gate before any extraction

1. Freeze the exact source commit and blob SHAs for `server.pg.js` and all five helper modules.
2. Capture each of the 42 inline DDL/DML payloads byte-for-byte, with source line, order, proposed migration version, and dependency notes. Keep the initial `SELECT 1` as a connectivity check, not a migration.
3. Capture the 16 wallet migration SQL payloads separately from transaction-control statements; retain `pg_advisory_xact_lock(74125,1)` on the same supplied transaction client.
4. Capture the helper SQL payloads and compare normalized execution traces against the frozen source. Do not normalize away meaningful whitespace inside literals, defaults, predicates, checks, or casts.
5. Build tests that compare the extracted ordered payload list with the frozen fixtures and fail on missing, reordered, duplicated, or altered statements.
6. Recount and regenerate the fixtures against the exact final implementation commit; a blob SHA from this checkpoint must never be treated as current after source changes.

The complete byte-for-byte parity fixture and independent reviewer sign-off remain outstanding. No runtime source was changed in this checkpoint.


## Wallet migration ordered statement fixture (source blob pinned)

Reviewed `wallet-migrations.js` blob: `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1`. The migration body contains 16 SQL statements in this exact order (transaction-control statements are excluded):

1. Create `wallet_payment_settings` with the KBZPay/WavePay check and account fields.
2. Seed KBZPay and WavePay with `ON CONFLICT(payment_method) DO NOTHING`.
3. Create `wallets` with unique customer FK and nonnegative balance.
4. Create `wallet_deposits` with amount, payment-method, and status checks.
5. Drop the legacy `wallet_deposits_status_check` constraint if present.
6. Add the replacement status check allowing Pending, Approved, Completed, and Rejected.
7. Create `wallet_transactions` with legacy transaction types and unique deposit reference.
8. Create `wallet_withdrawals` with payout/fee/total-debit consistency and status checks.
9. Add `wallet_withdrawals.request_key` if absent.
10. Create the partial unique customer/request-key index.
11. Create the customer withdrawal history index.
12. Create the withdrawal status/history index.
13. Drop the legacy `wallet_transactions_transaction_type_check` constraint if present.
14. Add the replacement transaction-type check including referral and withdrawal entry types.
15. Create the wallet-deposit customer history index.
16. Create the wallet-transaction customer history index.

The wallet parity fixture must preserve the two seed/constraint replacement points and the exact order above. It must also assert that the helper's current transaction-level advisory lock `pg_advisory_xact_lock(74125,1)` is executed before the first migration statement, on the same transaction client. Do not replace it with a session lock or silently remove it during extraction.

### Advisory-lock collision test requirement

The lock inventory already notes that application code also uses the two-integer key family `(74125, hashtext(customerKey))`. Add a deterministic test case for the customer key whose PostgreSQL `hashtext` result is `1`, if such a key can be found in the disposable test database/runtime, to demonstrate the possible key collision with the wallet migration lock. Do not manufacture a guessed string or change either lock key as part of this documentation-only phase. Independent lock review must decide whether the existing shared namespace is intentional and how migration serialization will coexist with it.

### Remaining parity work

This list is an ordered semantic fixture, not yet a byte-for-byte SQL fixture. Exact SQL payload capture, the full 42-statement inline startup mapping, and an independent reviewer comparison remain mandatory before extraction or runtime changes.


## Inline startup SQL ordered map (frozen source checkpoint)

Source: `server.pg.js`, blob `d61e2744256e4cc7846bee1f9121828547819ee9`, `start()` body beginning at line 3063. A mechanical extraction found 43 direct `await pool.query(...)` calls: connectivity probe #1 plus migration statements #2–#43. The following is the ordered grouping map; the source blob remains the authority for exact SQL text.

| Proposed logical group | Query ordinals | Source lines | Scope / parity-sensitive behavior |
|---|---:|---:|---|
| Customer visit tracking | #2–#3 | 3066, 3076 | Table, uniqueness and date/customer index. |
| Store pricing settings and package USD normalization | #4–#8 | 3082–3113 | Defaults inserted with conflict-no-op; additive `price_usd`; conditional precision conversion; null-only backfill using the existing 6000 rate. |
| Supplier provider, mappings, catalogs and supplier price history | #9–#17 | 3120–3213 | Preserve all FKs, uniqueness, nullable supplier codes, partial unique catalog-code predicates and index ordering. |
| Store package price history and pricing settings history | #18–#23 | 3219–3262 | Preserve history columns, additive source/title columns, nullable supplier-cost alterations and descending history indexes. |
| Catalog-backed mapping evolution | #24–#29 | 3268–3291 | Preserve nullability changes, additive catalog FKs with `ON DELETE SET NULL`, and both catalog indexes. |
| Supplier order attempts | #30–#35 | 3296–3331 | Preserve initial order table shape, provider/status index, removal of old one-order constraint, attempt default/check, unique order-attempt index and history index. |
| Customer idempotency and supplier attempt reconciliation | #36–#39 | 3338–3363, 3370 | Preserve request-key length check, request hash, reconciliation uniqueness/FKs, order index, and package mapping package index. |
| Disabled supplier provider seeds | #40 | 3377 | HEXZ, PACKETUP and IMOTOP inserted disabled with `ON CONFLICT(code) DO NOTHING`; never overwrite existing enabled/configuration values. |
| Game top-up settings | #41–#43 | 3405–3421 | Create table, additive server-input columns, then insert missing game rows only; preserve existing per-game configuration. |

Query #1 at line 3064 is `SELECT 1` and must remain a connectivity check, not be copied into a migration version.

### Extraction and verification requirements

- Keep this ordinal map as a review aid only. The final parity fixture must store the complete original SQL payload for each ordinal, including dollar-quoted `DO $$` body, literals, checks, defaults, casts, FK actions, partial-index predicates and exact ordering.
- The current grouping is a candidate extraction boundary, not a claim that each row is already an approved migration version. Validate dependencies against the full 17-group plan before assigning immutable version IDs.
- Each logical group must be applied in its own transaction with its ledger row; do not combine all startup statements into one transaction because the legacy startup used separate implicit transactions and partial earlier commits are observable behavior.
- Preserve all conflict behavior and avoid overwriting customer/admin settings. Seed rows are insert-if-missing only.
- For the conditional precision `DO $$` block, test both branches: already-correct numeric precision and legacy precision requiring conversion. Verify existing non-null package values are not overwritten by the subsequent null-only backfill.
- For supplier order constraint evolution, test a database containing the old unique constraint and a database where it is already absent; test duplicate order attempts with distinct attempt numbers and rejection of duplicate (order_id, attempt_number).
- For game top-up settings, test both pre-existing customized rows and missing game rows; the seed must not reset customized values.
- A full fixture generator should emit ordinal, source line, raw SQL, SHA-256 of raw SQL, and owning migration ID. Recompute against the exact final frozen source commit and require independent reviewer sign-off.

### Status

The nine logical groups above account for all 42 inline startup DDL/DML calls (#2–#43). This is an ordered source map based on the pinned blob, not yet the required raw-SQL fixture or a database-executed parity proof. No runtime source was edited and no SQL was executed.


## Remaining extracted-helper SQL and side-effect boundary fixtures

The helper source blobs below are pinned by the earlier source-parity checkpoint. These are ordered semantic fixtures; raw SQL byte capture and SHA-256 generation remain outstanding.

### Supplier outbox — `supplier-outbox.js`

Source blob: `4c43d551e21a1ef949f44876f2f40ae0d5bdf60d`.

1. Create `supplier_order_outbox`: one row per order; order FK cascades; fixed event type check; JSONB payload; unique idempotency key; supplier order ID; status allowlist; attempts and max-attempt checks; availability and lease fields; timestamps; and the invariant that lease owner/expiry are both present only while Processing.
2. Create pending partial index on `(available_at,id)` where status is Pending.
3. Create order history index on `(order_id,id DESC)`.

Extraction boundary: only these three DDL statements move into `up(client)`. The existing helper owns a client and transaction today; that ownership must move to the runner. Do not move enqueue, lease claiming, retry, completion, Unknown-state reconciliation, or any supplier API behavior into migration code. The DDL's default `max_attempts` is interpolated from `DEFAULT_MAX_ATTEMPTS`; freeze the resolved value (currently 5) in the reviewed SQL fixture and test that drift is detected.

### PacketUP webhook inbox — `suppliers/packetup-webhook-inbox.js`

Source blob: `3df0318a69ded928ac1afe514aeb350e8a4b183a`.

1. Create `supplier_webhook_events`: event ID primary key; provider code fixed to PACKETUP; event type check matching the six-event allowlist; JSONB payload; lowercase 64-character SHA-256 check; status allowlist; nonnegative attempts; received/updated/processed timestamps; last error.
2. Create pending partial index on `(received_at,event_id)` where status is Pending.

Extraction boundary: schema only. Signature verification, raw-body size checks, JSON/event/header validation, event acceptance, idempotency conflict checks, and webhook processing remain outside migration code. No secret is read and no webhook is accepted or processed by a migration. The helper owns its client and transaction today; extraction must leave transaction ownership with the runner.

### Proof retention and orphan outboxes — `wallet-proof-retention.js`

Source blob: `5d12fe5ee27693e7ff66fe1e7c3956871229d4bb`.

1. Create `proof_deletion_outbox` with source table allowlist (`orders`, `wallet_deposits`), source record ID, storage reference, nonnegative attempts, error code, retry timestamp, creation timestamp, and unique source/reference tuple.
2. Add `next_attempt_at` if absent, preserving compatibility with an existing older outbox table.
3. Create `proof_deletion_outbox_created_idx` on `(created_at,id)`.
4. Create `proof_storage_orphan_outbox` with unique storage reference, nonnegative attempts, error code, retry timestamp and creation timestamp.
5. Create `proof_storage_orphan_outbox_created_idx` on `(created_at,id)`.

The existing implementation issues five independent `pool.query` calls. Convert to five ordered `client.query` calls inside one runner-owned transaction. Preserve the additive column step even though the create-table definition also contains that column: it is part of the existing upgrade path for older installations.

Hard boundary: do not include retention selection, proof-reference parsing, reference locks, outbox draining, local unlink, S3/R2 HEAD/DELETE, orphan discovery, scheduling, or cleanup startup. Migration tests must assert that no storage provider method or cleanup function is called and that proof references and object storage are unchanged.

### Order refund ledger and legacy backfill — `order-refunds.js`

Source blob: `19174c01b560a09fa39f67c19c83c4e3fe644122`.

1. Create `order_refund_ledger`: order ID primary key/FK with cascade; customer FK; positive amount; unique nullable wallet transaction FK; creation timestamp.
2. Backfill from legacy `wallet_transactions` rows whose type is REFUND. Preserve the guarded `ORDER_REFUND:<digits>` parsing (prefix/split/length/numeric-range checks), join to existing orders, choose the earliest qualifying transaction per order with `DISTINCT ON` ordered by transaction ID ascending, and `ON CONFLICT(order_id) DO NOTHING`.

Hard boundary: the migration backfill records existing refunds only. It must not call `refundOrderOnce`, `finalizeFailedSupplierOrder`, create wallets, change balances, insert wallet transactions, update order statuses, or mutate supplier outbox/attempt state. Test with multiple legacy refunds per order, malformed/overflow references, missing orders, pre-existing ledger rows, and snapshot equality of all wallet balances/transactions before and after migration.

### Cross-helper transaction and call-graph assertions

For all five extracted helpers:

- The exported migration body accepts exactly the runner-supplied transaction client and uses only `client.query`; it must not call `pool.connect()`, `pool.query()`, or own BEGIN/COMMIT/ROLLBACK.
- The runner owns client acquisition, dedicated session migration lock, BEGIN/COMMIT/ROLLBACK, ledger insert, and release.
- A forced failure after each individual DDL/DML statement leaves no partial objects/data and no applied ledger row for that migration. A subsequent clean retry succeeds.
- A second apply after success is a no-op and does not rerun seed/backfill statements.
- Tests use disposable PostgreSQL only. Do not run migrations against staging or production during this phase.
- The wallet helper is the deliberate exception for its existing transaction advisory lock: it must execute on the same supplied client within the migration transaction, before wallet schema statements, and must not be confused with the runner's session-level migration lock.

### Current parity completion status

The inline startup source has an ordered 42-statement grouping map; the wallet helper has an ordered 16-statement semantic map; and the remaining helper DDL/backfill statements now have ordered semantic maps above. None of these semantic maps substitutes for the required byte-exact SQL fixture. Runtime extraction remains blocked pending fixture generation from the frozen source, lock audit/independent review, and disposable PostgreSQL rollback/retry proof.


## Independent executable entrypoint checkpoint: supplier worker

Pinned worker source blob: `supplier-worker.pg.js` — `8e57b6c4f926c873b54a06b3163fe3f14c1dbacc`.

Static call-path review confirms the worker's `main()` currently invokes `runOrderRefundLedgerMigration(pool)` before entering its processing loop. This is a second implicit migration path independent of web startup. The migration-gate change is incomplete unless this call is removed and replaced with the same read-only readiness verifier used by the web server.

Required worker invariants after extraction:

- No migration helper import or invocation in the worker entrypoint.
- No webhook processor or `worker.runOnce()` call before readiness resolves successfully.
- Readiness failure closes the pool and exits non-zero without supplier calls or cleanup side effects.
- Preserve existing explicit worker enablement and credential checks; readiness does not enable the worker.
- Ensure pool shutdown is exactly-once on readiness failure, signals, and unexpected errors.

The acceptance tests are specified in `docs/MIGRATION-RUNNER-CONTRACT.md`. No worker source was edited in this documentation-only phase.


## Frozen-source statement boundary index (pre-extraction)

This index pins the exact source locations to be captured as byte-exact fixtures before any migration extraction. Source line ranges include the SQL template contents and exclude the surrounding JavaScript call syntax. These ranges are a locator only; they are **not** the fixture payload, payload hash, or proof of parity. Capture the runtime SQL string exactly as supplied to `pg`, preserve statement order, and record UTF-8 byte length plus SHA-256 for each payload. Do not normalize whitespace, trim leading/trailing newlines, rewrite case, or interpolate dynamic defaults differently from the frozen source.

### `server.pg.js` inline startup SQL

Source blob: `d61e2744256e4cc7846bee1f9121828547819ee9`. `start()` begins at line 3062. Call 1 (`SELECT 1`) is a connectivity probe and is not a migration fixture. The following 42 DDL/DML calls are the migration candidates; the call sequence below deliberately excludes the probe.

| Fixture ID | Source lines | SQL purpose |
|---|---:|---|
| WEB-001 | 3065–3073 | `customer_daily_visits` table |
| WEB-002 | 3075–3078 | customer visit date index |
| WEB-003 | 3081–3086 | `store_settings` table |
| WEB-004 | 3087–3091 | default USD/MMK and margin settings seed |
| WEB-005 | 3092–3095 | add package `price_usd` |
| WEB-006 | 3096–3111 | conditional `price_usd` precision conversion |
| WEB-007 | 3112–3116 | null-only package USD backfill |
| WEB-008 | 3119–3129 | supplier providers table |
| WEB-009 | 3131–3142 | supplier game mappings table |
| WEB-010 | 3144–3155 | supplier package mappings table |
| WEB-011 | 3158–3168 | supplier catalog games table |
| WEB-012 | 3170–3174 | supplier catalog game code unique index |
| WEB-013 | 3176–3189 | supplier catalog packages table |
| WEB-014 | 3191–3195 | supplier catalog package code unique index |
| WEB-015 | 3198–3210 | supplier price history table |
| WEB-016 | 3212–3215 | supplier price history package index |
| WEB-017 | 3218–3232 | store package price history table |
| WEB-018 | 3233–3236 | store package price history changed index |
| WEB-019 | 3239–3243 | add manual-change history columns |
| WEB-020 | 3244–3248 | relax supplier-cost nullability |
| WEB-021 | 3251–3260 | pricing settings history table |
| WEB-022 | 3261–3264 | pricing settings history index |
| WEB-023 | 3267–3270 | relax supplier game code nullability |
| WEB-024 | 3271–3275 | add supplier catalog game reference |
| WEB-025 | 3276–3279 | supplier game catalog index |
| WEB-026 | 3281–3284 | relax supplier package code nullability |
| WEB-027 | 3285–3289 | add supplier catalog package reference |
| WEB-028 | 3290–3293 | supplier package catalog index |
| WEB-029 | 3295–3310 | supplier orders table |
| WEB-030 | 3312–3315 | supplier orders provider/status index |
| WEB-031 | 3317–3320 | drop old one-attempt-per-order constraint |
| WEB-032 | 3321–3325 | add supplier attempt number |
| WEB-033 | 3326–3329 | supplier order/attempt unique index |
| WEB-034 | 3330–3333 | supplier order history index |
| WEB-035 | 3337–3346 | customer order idempotency table |
| WEB-036 | 3348–3361 | supplier attempt reconciliation table |
| WEB-037 | 3362–3365 | reconciliation order index |
| WEB-038 | 3369–3373 | supplier package mapping package index |
| WEB-039 | 3376–3383 | disabled supplier provider seed |
| WEB-040 | 3404–3412 | game top-up settings table |
| WEB-041 | 3414–3419 | game top-up settings additive columns |
| WEB-042 | 3420–3424 | game top-up settings seed |

The original startup interleaves helper calls in this exact order: after WEB-034 run the three supplier-outbox DDL statements; after WEB-037 run the two PacketUP webhook-inbox DDL statements; after WEB-039 run wallet migrations (16 ordered statements), proof-retention outboxes (5 statements), then order-refund ledger/backfill (2 statements); then continue with WEB-040 through WEB-042. Preserve this interleaving in the global startup ordinal while retaining separate fixture IDs and per-helper local ordinals. Do not collapse web inline SQL and helper SQL into one synthetic statement group.

### Extracted helper migration payload boundaries

| Helper | Frozen source blob | Ordered migration payload locations |
|---|---|---|
| Supplier outbox | `supplier-outbox.js` — `4c43d551e21a1ef949f44876f2f40ae0d5bdf60d` | 38–65 (table), 66–70 (pending index), 71–74 (order index). Transaction control at 37, 75, 77 is runner-owned after extraction and must not be captured as DDL fixtures. `DEFAULT_MAX_ATTEMPTS` is interpolated at line 50; freeze the resolved value and record it in fixture metadata. |
| PacketUP webhook inbox | `suppliers/packetup-webhook-inbox.js` — `3df0318a69ded928ac1afe514aeb350e8a4b183a` | 72–92 (events table), 93–97 (pending index). Transaction control at 71, 98, 100 is not a migration payload. |
| Wallet migrations | `wallet-migrations.js` — `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1` | 13–20, 21–25, 27–34, 36–49, 52–55, 56–60, 62–74, 76–91, 92–95, 96–100, 101–104, 105–108, 111–114, 115–119, 121–124, 125–128 (16 ordered schema/seed statements). Preserve the lock call at line 11 as an explicit existing transaction-lock invariant, not as schema SQL. Preserve the original ordered query list exactly. |
| Proof retention outboxes | `wallet-proof-retention.js` — `5d12fe5ee27693e7ff66fe1e7c3956871229d4bb` | 14–26, 27–30, 31–34, 35–44, 45–48. These are five separate pool queries today; target extraction must pass the runner-owned client and one migration transaction. |
| Order refund ledger | `order-refunds.js` — `19174c01b560a09fa39f67c19c83c4e3fe644122` | 4–12 (ledger table), 14–45 (legacy refund backfill). Capture only these two migration statements; runtime refund functions below line 48 are expressly excluded. |

### Fixture metadata required for every payload

Each fixture record must include: stable fixture ID; migration ID (unassigned until lock audit/review); source path and frozen blob SHA; source line range; original statement ordinal across its source call path; exact UTF-8 byte length; SHA-256 of exact runtime SQL bytes; interpolation inputs and resolved values (if any); expected schema/data effects; and whether the statement is DDL or data backfill. For helpers, record both helper-local ordinal and original web-startup invocation position. The fixture test must compare the extracted migration payload byte-for-byte against the frozen baseline and fail on any whitespace-only drift.

This boundary index does not yet contain SQL payload bytes or their SHA-256 digests. Do not mark parity complete until those artifacts and executable disposable-PostgreSQL rollback/retry tests exist.


### Original global migration payload order

Counting only the 70 DDL/DML/backfill payloads (excluding the initial `SELECT 1` connectivity probe and excluding BEGIN/COMMIT/ROLLBACK plus the wallet transaction advisory-lock statement), the frozen startup call graph orders the fixtures as follows:

| Global ordinal(s) | Fixture IDs | Source group |
|---:|---|---|
| 1–34 | WEB-001–WEB-034 | Web inline startup SQL |
| 35–37 | OUT-001–OUT-003 | Supplier outbox helper |
| 38–40 | WEB-035–WEB-037 | Web inline startup SQL |
| 41–42 | PWI-001–PWI-002 | PacketUP webhook inbox helper |
| 43–44 | WEB-038–WEB-039 | Web inline startup SQL |
| 45–60 | WAL-001–WAL-016 | Wallet schema/seed statements; wallet xact lock is a separate invariant before these statements |
| 61–65 | PRT-001–PRT-005 | Proof-retention outbox schema |
| 66–67 | ORF-001–ORF-002 | Order refund ledger and legacy backfill |
| 68–70 | WEB-040–WEB-042 | Web inline startup SQL |

Fixture IDs in this global-order table are reserved names for the capture artifact; when the executable fixture manifest is introduced, retain these IDs exactly. The original initial connection probe is runtime call 1 (before the 70 migration payloads) and is not assigned a migration ordinal. This 70-payload count is an audit cross-check, not a substitute for capturing and hashing the exact payloads.


## Current migration-gate branch source-pin reconciliation

A follow-up fetch against `feat/explicit-startup-migration-gate` on 2026-12-10 found that the current branch's `wallet-proof-retention.js` blob is `04358d94961da89610c5af426aa01f0262a5ccb1`, while the earlier source checkpoint above records `5d12fe5ee27693e7ff66fe1e7c3956871229d4bb`. The earlier pin is retained as historical evidence for the source snapshot originally reviewed; it must not be treated as the current feature-branch source identity.

Before helper extraction, review the exact diff between those two blobs, regenerate the five proof-retention SQL fixtures from the current feature-branch implementation, and confirm that no SQL bytes, statement order, or cleanup side-effect boundaries changed. The candidate manifest map pins the current feature-branch blob. This reconciliation is a documentation/source-identity check only; no runtime migration or database operation was performed.


## Disposable full-fixture replay regression

`tests/startup-fixture-replay.postgres.integration.test.js` now replays all 70 immutable historical SQL payloads in the recorded global interleaving against a disposable PostgreSQL schema. The fixture creates only minimal synthetic `customers`, `orders`, `games`, and `packages` baseline relations; inserts synthetic rows to exercise package-price backfill, game top-up seed, and refund-ledger backfill; and asserts supplier slots remain disabled, payment settings are seeded, refund-ledger backfill is idempotent, and wallet balances are unchanged. It then applies the session-store schema callback. This test is CI-only and rolls the entire disposable schema back; it does not connect to staging/production or call supplier/object-storage services.
