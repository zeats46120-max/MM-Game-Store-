# Candidate migration postcondition matrix

Date: 2026-12-11

Status: source-derived review artifact only. This is NOT a frozen manifest, executable probe set, or authorization to apply migrations.

This matrix translates the provisional 21-unit map into explicit object/data expectations to be reviewed before writing any `verify(client)` callbacks. Fixture IDs and SQL meanings are grounded in the captured 42 inline and 28 helper payloads plus the PostgreSQL 16 final replay catalog. It deliberately does not infer intermediate catalog snapshots from the final snapshot. Each row has a disposable-PostgreSQL boundary smoke assertion for selected objects/data. A separate test injects failure immediately after each candidate unit, verifies representative schema/data rollback, retries the exact fixture group, and checks the boundary postconditions. Exact per-unit catalog snapshots and independent review remain pending.

## Candidate per-unit postconditions

| Version | Fixture IDs | Required postcondition candidate | Important preservation / failure condition |
|---:|---|---|---|
| 1 | WEB-001–WEB-002 | `customer_daily_visits` has the exact captured columns, BIGSERIAL primary key, customer FK with CASCADE, unique (customer_id, visit_date), and `customer_daily_visits_date_idx` on (visit_date, customer_id). | Baseline `customers(id)` must already exist and be uniquely backed. No customer rows may be changed. |
| 2 | WEB-003–WEB-004 | `store_settings` has its key primary key and numeric value; both `usd_mmk_rate` and `profit_margin_percent` exist after seed. | Preserve exact seed values 6000 and 3.5; `ON CONFLICT DO NOTHING` must not overwrite operator values. |
| 3 | WEB-005–WEB-007 | `packages.price_usd` exists as NUMERIC(18,6); conditional type conversion is complete; no NULL remains after the null-only backfill. | High-risk data conversion. Requires read-only preflight of current type, null count, row count and conversion/overflow risk. The legacy column remains nullable (the readiness data invariant requires current rows to be populated, not a new NOT NULL constraint); existing non-NULL prices must remain unchanged. |
| 4 | WEB-008–WEB-010 | `supplier_providers`, `supplier_game_mappings`, and `supplier_package_mappings` have exact captured columns, defaults, primary/unique keys and provider/game/package foreign keys. | Baseline `games(id)` and `packages(id)` must exist. Preserve provider mapping semantics and FK delete actions. |
| 5 | WEB-011–WEB-012 | `supplier_catalog_games` has its exact columns and provider FK; partial unique index `supplier_catalog_games_code_unique` covers (provider_id, supplier_game_code) only for non-NULL, non-empty codes. | Preserve NULL/empty-code semantics; do not strengthen the partial predicate. |
| 6 | WEB-013–WEB-014 | `supplier_catalog_packages` has exact columns, provider and supplier-game FKs; partial unique index `supplier_catalog_packages_code_unique` covers provider/code only for non-NULL, non-empty codes. | Preserve cost precision, currency default, FK delete actions and partial predicate. |
| 7 | WEB-015–WEB-016 | `supplier_price_history` has exact columns, provider FK, nullable catalog-package FK with SET NULL; `supplier_price_history_package_idx` has exact key order and DESC changed_at. | No catalog or price rows are seeded or rewritten. |
| 8 | WEB-017–WEB-020 | `store_package_price_history` has exact final columns; `store_package_price_history_changed_idx` is (changed_at DESC, id DESC); `change_source` default is supplier_auto; `old_package_title` exists; old/new supplier cost columns are nullable. | The nullability relaxation is intentional; do not broaden it to other columns or rewrite history rows. |
| 9 | WEB-021–WEB-022 | `pricing_settings_history` has exact captured columns and `pricing_settings_history_changed_idx` on (changed_at DESC, id DESC). | No pricing settings or history data is seeded by this unit. |
| 10 | WEB-023–WEB-025 | `supplier_game_mappings.supplier_game_code` is nullable; `supplier_catalog_game_id` exists with FK to catalog games ON DELETE SET NULL; `supplier_game_mappings_catalog_idx` is exact. | Preserve existing mapping rows; catalog association remains nullable. |
| 11 | WEB-026–WEB-028 | `supplier_package_mappings.supplier_package_code` is nullable; `supplier_catalog_package_id` exists with FK to catalog packages ON DELETE SET NULL; `supplier_package_mappings_catalog_idx` is exact. | Preserve existing mapping rows; catalog association remains nullable. |
| 12 | WEB-029–WEB-034 | `supplier_orders` has the attempt model: old one-order unique constraint removed; `attempt_number` is NOT NULL DEFAULT 1 with CHECK >= 1; provider/status, order/attempt unique, and order-history indexes match exact definitions. | Requires duplicate and legacy-order preflight. Must preserve order/provider FKs, idempotency uniqueness and status/attempt semantics. |
| 13 | OUT-001–OUT-003 | `supplier_order_outbox` has exact captured columns/checks/defaults; `max_attempts` default resolves to 5; pending partial index and order-history index match exact definitions. | Helper SQL runs on the runner-owned client/transaction. No queue claim, supplier call, retry scheduling or worker execution. |
| 14 | WEB-035–WEB-037 | `customer_order_idempotency` has exact composite primary key, key/hash checks and order FK; `supplier_attempt_reconciliations` has exact constraints/FKs; order reconciliation index matches exact definition. | Schema and index only. No order creation, supplier reconciliation or customer data mutation. |
| 15 | PWI-001–PWI-002 | `supplier_webhook_events` has exact PacketUP event/provider/status/hash constraints and `supplier_webhook_events_pending_idx` partial predicate on Pending. | Schema only. No webhook processing, supplier API request or inbox draining. |
| 16 | WEB-038 | `supplier_package_mappings_package_idx` exists with exact single-column package_id key. | Standalone index payload; do not reorder relative to provider seed or wallet helper. |
| 17 | WEB-039 | Provider slots HEXZ, PACKETUP and IMOTOP exist if absent, with captured names, NULL base_url and enabled FALSE for inserted rows. | Conflict does nothing: existing provider rows and credentials/configuration must remain unchanged. This unit does not disable existing providers. |
| 18 | WAL-001–WAL-016 | Wallet payment settings, wallets, deposits, transactions and withdrawals have exact columns, constraints, indexes and status/type checks; KBZPay and WavePay seed rows exist; request_key and expanded transaction types are present. | First checksummed payload must be exact `SELECT pg_advisory_xact_lock(74125,1)` inside the runner's BEGIN and before WAL-001. Same client/order required. No wallet balance/transaction credit or payment execution. |
| 19 | PRT-001–PRT-005 | `proof_deletion_outbox` and `proof_storage_orphan_outbox` have exact columns/constraints; next_attempt_at exists with TIMESTAMPTZ NOT NULL DEFAULT NOW(); both created indexes match exact keys. | Schema only. No cleanup scheduling, DB row deletion, local file unlink, R2 deletion or outbox draining. |
| 20 | ORF-001–ORF-002 | `order_refund_ledger` has exact PK/FKs/positive amount/unique wallet transaction constraint; legacy backfill selects the earliest matching existing REFUND transaction per existing order and is idempotent. | Backfill records references only. Must not credit wallet, insert wallet transaction, call refund logic or alter source transaction rows. |
| 21 | WEB-040–WEB-042 | `game_topup_settings` has game_id PK/FK and exact server_input_type/server_options/server_label columns/defaults; every existing game has a settings row. | Seed uses ON CONFLICT DO NOTHING and preserves existing user configuration. No supplier calls or customer/order changes. |

## Cross-unit and global postconditions

1. The 70 fixture payload IDs execute in the exact original global interleaving already asserted by `tests/migration-candidate-map.test.js`; candidate versions must not be sorted by prefix or regrouped in a way that changes this order.
2. The four external FK baseline targets (`customers`, `games`, `packages`, `orders`) must exist in the explicit schema as permanent/unlogged table relations; each must expose a non-null `id` backed by a valid, ready, live, non-partial, non-expression single-column unique index.
3. `tests/startup-fixture-replay.postgres.integration.test.js` asserts expected table/index/column/data presence at all 21 unit boundaries during disposable PostgreSQL replay. A separate disposable-PostgreSQL test injects a failure immediately after each candidate unit, verifies a representative schema/data effect is absent after rollback, retries that exact fixture group, and checks its boundary postconditions. It binds all 21 groups to the exact 70-fixture global interleaving and terminal boundary IDs. These remain boundary smoke assertions, not complete intermediate catalog snapshots; the exact catalog comparison still proves the final replay state only. `tests/migration-postcondition-matrix.test.js` cross-checks all 21 replay boundary markers against the terminal fixture IDs of the ordered candidate units.
4. Every future `verify(client)` must be a static, reviewed SELECT-only callback returning literal `true`; it must run through the existing restricted read-only wrapper before the ledger insert.
5. Focused disposable-PostgreSQL pre/post tests cover data preservation and prohibited operational effects for data-sensitive units 3, 12, 17, 18, 20 and 21 (details in Additional disposable-PostgreSQL data-preservation evidence). Candidate-unit rollback/retry is now exercised for all 21 groups at the transaction boundary. Exact intermediate catalog snapshots and independent review remain outstanding.
6. This matrix is a review checklist, not a callback implementation. Do not generate checksums, assign released migration IDs, connect to staging/production, wire startup, or enable a CLI solely from this document.

## Additional disposable-PostgreSQL data-preservation evidence

The replay integration suite now includes focused pre-existing-data and retry cases for the data-sensitive candidates:

- Candidate 3 (WEB-005–WEB-007): preserves non-NULL operator price_usd, backfills only NULL values, confirms the column remains nullable at NUMERIC(18,6), and proves an overflowing legacy value causes the conversion transaction to roll back without changing the original type or values; after correcting the bad value, the exact fixture sequence retries successfully.
- Candidate 12 (WEB-029–WEB-034): retains a legacy supplier order and its status/error/remote reference as attempt one, allows attempt two, and rejects a duplicate attempt number.
- Candidate 17 (WEB-039): preserves an existing PACKETUP base URL and enabled state when replaying provider seed rows; placeholder rows are inserted only when absent.
- Candidate 18 (WAL-001–WAL-016): existing wallet migration integration tests prove atomic repeatable schema migration and legacy-row preservation; seed replay tests preserve operator KBZPay account details.
- Candidate 20 (ORF-001–ORF-002): preserves an existing refund-ledger row, imports the earliest matching refund for an unrecorded order, ignores unrelated/invalid references, is idempotent, and leaves wallet balances and source wallet transactions unchanged.
- Candidate 21 (WEB-040–WEB-042): preserves existing per-game top-up requirements and server-input configuration on initial seed and replay.

These focused tests strengthen data-sensitive boundary evidence; they do not replace exact intermediate catalog snapshots, failure injection after each individual SQL statement inside multi-statement payloads, or independent review. The replay integration now injects after each of the 70 captured fixture payload positions across the 21 candidate units, then rolls back and retries each complete unit.

## Evidence and boundaries

- Fixture parity source: `tests/fixtures/startup-inline-sql.json` (42) and `tests/fixtures/startup-helper-sql.json` (28).
- Object-level candidate source: `tests/fixtures/readiness-schema-catalog-candidate.json` and PostgreSQL 16 replay snapshot.
- Candidate ordering: `docs/MIGRATION-MANIFEST-CANDIDATE-MAP.md` and `tests/migration-candidate-map.test.js`.
- No staging/production database was accessed or changed. No migration was applied or deployed.
