# Advisory-lock source audit — partial checkpoint

Date: 2026-12-10
Branch: `feat/explicit-startup-migration-gate`
Status: partial source audit; NOT an exhaustive repository-wide lock inventory and NOT approval to reserve a migration-runner lock key.

## Scope inspected

The following current-branch files were fetched and inspected for direct advisory-lock expressions, connection ownership, and transaction boundaries:

- `server.pg.js` — blob `d61e2744256e4cc7846bee1f9121828547819ee9`
- `wallet-migrations.js` — blob `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1`
- `supplier-outbox.js` — blob `4c43d551e21a1ef949f44876f2f40ae0d5bdf60d`
- `suppliers/packetup-webhook-inbox.js` — blob `3df0318a69ded928ac1afe514aeb350e8a4b183a`
- `wallet-proof-retention.js` — blob `04358d94961da89610c5af426aa01f0262a5ccb1`
- `order-refunds.js` — blob `19174c01b560a09fa39f67c19c83c4e3fe644122`
- `proof-storage/reference-lock.js` — blob `88886312b6e7bf76f0fe253fc694a8a0efbe2170`
- `proof-storage/runtime.js` — blob `59e1cbf85e833d11382b5068c6760b91ce0ed6f6`
- `proof-storage/migrate.js` — blob `2d1d38d0f5284683a8da966bbf82f1601ac00c67`
- `supplier-worker.pg.js` — blob `2e9ddba31bd02c22bcda11c67ef675baa2bed2dc`
- `supplier-outbox-worker.js` — blob `485dbb23b5a926da77dbb9322a027d2b18f07ff3`
- `scripts/proof-storage-migrate.js` — blob `33ed0b7ae8512e26e15a625109a476a2b3a3dfda`

This is a targeted set around startup, migration helpers, wallet/refund, supplier worker, and proof-storage code. Imported modules and other repository paths remain to be audited. GitHub code search returned no indexed matches and is not treated as evidence of absence.

## Direct advisory-lock expressions confirmed

| Source | Expression | Scope / observed purpose |
|---|---|---|
| `server.pg.js` | `pg_advisory_xact_lock(74124, 1)` | Shared pricing/supplier-mapping coordination lock; also used in the pricing-settings update and supplier mapping/catalog/status mutation transactions. |
| `server.pg.js` | `pg_advisory_xact_lock(74123, $1::int)` | Package-scoped lock acquired in sorted package-ID order by `lockSupplierPricePackages`. |
| `server.pg.js` | `pg_advisory_xact_lock(74125, hashtext($1))` | Customer order idempotency coordination, keyed by customer ID plus idempotency key. |
| `wallet-migrations.js` | `pg_advisory_xact_lock(74125, 1)` | Wallet schema migration serialization inside its own transaction. |
| `proof-storage/reference-lock.js` | `pg_advisory_xact_lock(hashtextextended($1, 0))` | One-bigint transaction lock for a proof reference; documented as requiring an open transaction. |

PostgreSQL's one-bigint key form and two-integer key form are distinct advisory-lock tag forms. Within the two-integer namespace, the wallet migration key `(74125, 1)` can theoretically collide with the order-idempotency key `(74125, hashtext(...))` if the hash evaluates to 1. This is a low-probability but real namespace overlap and should be addressed deliberately in a separate compatibility review; do not silently change existing keys as part of migration-runner work.

No migration-runner session-level lock key is assigned in this audit.

## Transaction-boundary findings

- `runWalletMigrations(pool)`, `runSupplierOutboxMigration(pool)`, and `runPacketUpWebhookInboxMigration(pool)` each acquire a client, issue `BEGIN`, execute schema statements, then commit/rollback and release. Extraction must remove only connection/transaction ownership and preserve SQL order and the wallet transaction lock on the supplied client.
- `order-refunds.js` migration setup/backfill currently uses separate pool-level queries; the candidate callback must use the runner-supplied client so schema creation and historical ledger backfill are atomic.
- `wallet-proof-retention.js` is mixed-purpose: it contains schema migration code as well as runtime cleanup/outbox processing functions with their own transactions and operational side effects. Extract only the DDL/ALTER/index migration statements. Do not move cleanup loops, outbox draining, file deletion, or object-store deletion into a migration callback.
- `server.pg.js` contains numerous unrelated request-handler transactions in addition to startup SQL and advisory locks. A whole-file search is not sufficient to infer migration boundaries; startup statements must be mapped separately from runtime paths.
- The proof reference lock is a runtime per-reference lock and must not be confused with a schema-migration lock.

## Required remaining audit

1. Enumerate every tracked source file on the feature branch and scan direct lock expressions, wrappers, dynamic SQL, and imported query helpers.
2. Trace every caller of the lock-bearing functions and determine transaction/session lifetime.
3. Check string-built SQL and indirect wrappers, not only literal `pg_advisory_*` calls.
4. Review all startup migration statements and helper calls against the 70 SQL fixtures and their global order.
5. Independently review lock namespaces and possible collisions before selecting a session-level runner lock key.

## Safety boundary

No database was connected and no SQL was executed. No staging or production action was performed. This document is evidence of the files listed above only; it must not be read as a complete lock audit, migration approval, or authorization to apply migrations.
