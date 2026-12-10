# Migration helper extraction matrix

Date: 2026-12-10
Reviewed ref: `feat/explicit-startup-migration-gate`
Status: source-level extraction plan; no runtime helper was modified.

No database connection, SQL execution, staging operation, or deployment was performed.

## Purpose

This matrix records the transaction ownership that must change when the existing startup helpers are converted into migration callbacks. It complements `STARTUP-MIGRATION-INVENTORY.md`, `MIGRATION-RUNNER-CONTRACT.md`, and the SQL parity fixtures. It is not a frozen migration manifest and does not authorize applying migrations.

## Required callback contract

The migration runner owns the connection and transaction:

```js
{
  version: 1,
  name: "stable-name",
  transactional: true,
  checksum: "sha256-of-reviewed-canonical-payload",
  async up(client) {
    // Execute migration statements only on this supplied client.
    // No pool.connect(), client.release(), BEGIN, COMMIT, or ROLLBACK.
  },
  async verify(client) {
    // Optional bounded read-only postcondition checks.
  }
}
```

Rules:

- `up(client)` must not accept a pool, create another connection, release the supplied client, or manage transaction boundaries.
- The runner issues `BEGIN`, calls `up(client)`, runs postconditions, inserts the ledger row, and commits on the same client.
- On failure, the runner performs best-effort rollback and aborts the run.
- Existing transaction-level advisory locks that protect a migration remain explicit statements inside `up(client)`; they execute on the runner's transaction client and release at commit/rollback.
- The runner's separate session-level migration lock remains held on that same connection across all migration transactions. Do not replace or conflate existing transaction-level locks with the runner lock.
- SQL payload bytes/order must remain covered by the existing 70-record fixture parity tests. Refactoring control flow is not permission to rewrite SQL.

## Helper extraction matrix

| Existing helper | Current connection/transaction ownership | Required extraction | Special preservation requirements |
|---|---|---|---|
| `runSupplierOutboxMigration(pool)` in `supplier-outbox.js` | Calls `pool.connect()`, then owns `BEGIN/COMMIT/ROLLBACK`, releases client. | Extract an `upSupplierOutbox(client)` callback containing only the existing DDL statements. | Preserve exact table columns, checks, defaults, and both indexes. Runtime enqueue/claim/process code must not enter the migration callback. |
| `runPacketUpWebhookInboxMigration(pool)` in `suppliers/packetup-webhook-inbox.js` | Calls `pool.connect()`, owns transaction and release. | Extract `upPacketUpWebhookInbox(client)` with schema statements only. | Preserve event uniqueness, payload constraints, status defaults, and pending index. No webhook processing or supplier connectivity in migration code. |
| `runWalletMigrations(pool)` in `wallet-migrations.js` | Calls `pool.connect()`, owns transaction, takes `pg_advisory_xact_lock(74125,1)`, then commits/rolls back and releases. | Extract `upWalletSchema(client)`; remove only the helper's connection/transaction/release wrapper. | Keep `pg_advisory_xact_lock(74125,1)` inside callback on the runner's transaction client. Preserve payment-method seed semantics and legacy schema compatibility. Do not nest `BEGIN` or change the lock to session-level. |
| `runProofRetentionMigration(pool)` in `wallet-proof-retention.js` | Uses separate `pool.query()` statements; no encompassing transaction. | Extract one client-only callback and explicitly make the reviewed schema change transactional if every statement supports it. | Preserve create/alter/index SQL and order. Never include `scheduleDepositProofCleanup`, immediate cleanup, outbox draining, filesystem unlink, or object-store deletion. |
| `runOrderRefundLedgerMigration(pool)` in `order-refunds.js` | Uses separate `pool.query()` statements; no encompassing transaction. | Extract a client-only callback with table creation and historical backfill in one runner-owned transaction. | Backfill only existing matching refund transactions. Must not call `refundOrderOnce`, alter wallet balances, insert wallet transactions, or trigger supplier/order processing. Prove idempotency and unchanged wallet balances in disposable PostgreSQL tests. |

## Source identity at review time

The following Git blob IDs identify the helper snapshots inspected for this matrix. Refresh them before implementing extraction; a changed blob requires a new review of the helper and fixture parity.

| File | Blob SHA-1 |
|---|---|
| `wallet-migrations.js` | `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1` |
| `supplier-outbox.js` | `4c43d551e21a1ef949f44876f2f40ae0d5bdf60d` |
| `suppliers/packetup-webhook-inbox.js` | `3df0318a69ded928ac1afe514aeb350e8a4b183a` |
| `order-refunds.js` | `19174c01b560a09fa39f67c19c83c4e3fe644122` |
| `proof-storage/reference-lock.js` | `88886312b6e7bf76f0fe253fc694a8a0efbe2170` |

## Tests required for each extracted helper

1. Existing source-fixture SQL order and exact bytes remain unchanged.
2. Callback receives and uses only the supplied transaction client; assert no pool is available to it.
3. Inject failure after each SQL statement and assert the entire migration transaction rolls back, including its ledger row.
4. Retry after injected failure and assert exactly one matching ledger row.
5. Run the migration twice and assert the second invocation is a no-op.
6. Wallet: assert the transaction advisory lock statement is executed on the supplied client before wallet schema statements; assert legacy balances/rows and payment settings remain compatible.
7. Proof retention: assert migration callback performs no cleanup scheduling, outbox draining, file deletion, or object-store call.
8. Refund ledger: assert backfill does not increase wallet balances or wallet transaction counts and remains idempotent.
9. Supplier helpers: assert no supplier HTTP client, webhook processor, or worker is imported or invoked by the callback.

All integration tests must use disposable PostgreSQL. Do not point these tests at staging or production.

## Manifest freeze gates

The proposed version groups in `MIGRATION-RUNNER-CONTRACT.md` remain provisional. Before freezing them:

- compare every SQL statement against the 70 captured fixture records;
- review dependency order and transaction boundaries with an independent reviewer;
- resolve the package price type conversion/backfill's operational impact separately;
- confirm all helper callbacks are transaction-client-only;
- add migration-level rollback/retry tests against disposable PostgreSQL;
- complete advisory-lock wrapper audit and independent review before assigning the runner's session-lock key.

Until these gates pass, do not create a production-capable apply path and do not remove the current startup migration calls.
