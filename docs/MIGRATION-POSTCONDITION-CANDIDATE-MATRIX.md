# Candidate migration postcondition matrix

Date: 2026-12-11

Status: source-derived review artifact only. This is NOT a frozen manifest, executable probe set, or authorization to apply migrations.

This matrix translates the provisional 21-unit map into explicit object/data expectations to be reviewed before writing any `verify(client)` callbacks. Fixture IDs and SQL meanings are grounded in the captured 42 inline and 28 helper payloads plus the PostgreSQL 16 final replay catalog. It derives a complete expected catalog snapshot for every candidate boundary by projecting the exact PostgreSQL 16 terminal replay catalog backward along the captured fixture timeline. Later-added mapping columns, FKs, nullability changes, and the WEB-038 package index are omitted until their actual boundary. The disposable-PostgreSQL replay compares all cumulative migration-owned relations at every one of the 21 boundaries across columns/defaults/nullability/collations, owned sequences, constraints, and indexes. Selected seed/data invariants and data-preservation tests remain separate. Independent source review remains pending.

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
3. `tests/startup-fixture-replay.postgres.integration.test.js` compares a complete projected catalog snapshot after each of the 21 candidate units. It checks the exact cumulative relation set and every column, default, nullability flag, collation, owned sequence, constraint and index for those relations. The projection accounts for the exact later fixture events on the two mapping tables and the WEB-038 package index, so future objects are not expected early. The same replay also checks selected data invariants. A separate disposable-PostgreSQL test injects a failure after each candidate unit, verifies rollback, retries the exact fixture group, and checks its boundary postconditions. All 21 groups preserve the exact 70-fixture global interleaving. `tests/migration-postcondition-matrix.test.js` cross-checks all 21 replay boundary markers against the terminal fixture IDs.
4. Every future `verify(client)` must be a static, reviewed SELECT-only callback returning literal `true`; it must run through the existing restricted read-only wrapper before the ledger insert.
5. Focused disposable-PostgreSQL pre/post tests cover data preservation and prohibited operational effects for data-sensitive units 3, 12, 17, 18, 20 and 21 (details in Additional disposable-PostgreSQL data-preservation evidence). Candidate-unit rollback/retry is exercised for all 21 groups at the transaction boundary. Full catalog snapshots are compared at all 21 boundaries. Complete before/after row snapshots now cover all rows and columns in the four synthetic external baseline relations (`customers`, `orders`, `games`, `packages`), while focused preservation assertions cover selected migration-owned history, supplier, wallet, refund, and top-up rows. Full row snapshots for every migration-owned application table and independent source review remain outstanding.
6. This matrix is a review checklist, not a callback implementation. Do not generate checksums, assign released migration IDs, connect to staging/production, wire startup, or enable a CLI solely from this document.

At every candidate boundary, both the normal replay and per-unit rollback/retry checks compare complete JSONB snapshots of every original row and column in the four synthetic baseline relations (`customers`, `orders`, `games`, and `packages`). The fixtures include multiple pre-existing customer, order, game, and package rows, including a non-default inactive package with a distinct MMK price. For `packages`, the snapshot excludes only `price_usd`, because WEB-005–WEB-007 add that migration-owned column; it still verifies the original package title, game reference, MMK price, active flag, and all other pre-existing fields. The new USD value and its timing are asserted separately. This is stronger than checking IDs alone, but it validates only the disposable synthetic baseline and does not establish that any live database's complete baseline schema or data has been reviewed.

## Additional disposable-PostgreSQL data-preservation evidence

The replay integration suite now includes focused pre-existing-data and retry cases for the data-sensitive candidates:

- Candidate 3 (WEB-005–WEB-007): preserves non-NULL operator price_usd, backfills only NULL values, confirms the column remains nullable at NUMERIC(18,6), and proves an overflowing legacy value causes the conversion transaction to roll back without changing the original type or values; after correcting the bad value, the exact fixture sequence retries successfully.
- Candidate 12 (WEB-029–WEB-034): retains a legacy supplier order and its status/error/remote reference as attempt one, allows attempt two, and rejects a duplicate attempt number.
- Candidate 17 (WEB-039): preserves an existing PACKETUP base URL and enabled state when replaying provider seed rows; placeholder rows are inserted only when absent.
- Candidate 18 (WAL-001–WAL-016): existing wallet migration integration tests prove atomic repeatable schema migration and legacy-row preservation; seed replay tests preserve operator KBZPay account details.
- Candidate 20 (ORF-001–ORF-002): preserves an existing refund-ledger row, imports the earliest matching refund for an unrecorded order, ignores unrelated/invalid references, is idempotent, and leaves wallet balances and source wallet transactions unchanged.
- Candidate 21 (WEB-040–WEB-042): preserves existing per-game top-up requirements and server-input configuration on initial seed and replay.

These focused tests strengthen data-sensitive boundary evidence and complement the full intermediate catalog snapshots; independent source review remains outstanding. The replay integration now lexes every captured SQL payload without splitting quoted strings, comments, or dollar-quoted procedural bodies, injects failure after each individual SQL statement across all 70 payloads, verifies rollback probes, then retries each complete candidate unit and re-checks its boundary.

## Evidence and boundaries

- Fixture parity source: `tests/fixtures/startup-inline-sql.json` (42) and `tests/fixtures/startup-helper-sql.json` (28).
- Object-level candidate source: `tests/fixtures/readiness-schema-catalog-candidate.json` and PostgreSQL 16 replay snapshot.
- Candidate ordering: `docs/MIGRATION-MANIFEST-CANDIDATE-MAP.md` and `tests/migration-candidate-map.test.js`.
- No staging/production database was accessed or changed. No migration was applied or deployed.

Statement-level rollback coverage now uses a dedicated SQL fixture lexer that respects single/double quoted values, nested block comments, line comments, and tagged/untagged dollar-quoted bodies. The PostgreSQL integration injects after each parsed statement across all 70 captured fixture payloads, checks rollback absence probes, then commits an exact full-unit retry. Full intermediate catalog comparisons are implemented separately and now run at all 21 boundaries; statement-level rollback coverage does not freeze the provisional candidate manifest.

The PostgreSQL boundary replay compares the complete projected catalog snapshot after each of the 21 candidate units: cumulative migration-owned relations, columns and defaults, nullability, collations, owned sequences, constraints, and indexes. Expected intermediate catalogs are projected backward from the exact PostgreSQL 16 terminal replay catalog using the captured fixture timeline, with later mapping-table changes and the WEB-038 package index withheld until their actual boundaries. The disposable-PostgreSQL replay validates every projection against the live catalog at that boundary. This is complete catalog metadata coverage, not 21 independently captured catalog files; selected seed/data invariants and focused data-preservation tests are separate, and full table-row snapshots plus independent source review remain outstanding.


Rollback-probe coverage was strengthened alongside statement-level failure injection. Each of the 21 generated absence probes checks all tables and indexes introduced at its boundary, explicitly identified newly introduced columns, and supplier-provider seed rows where the provider table already exists. Seed data in a table created by the same candidate is covered by the table's absence after rollback. These are rollback-state probes, not complete table-row snapshots; the separate full data-row preservation review remains outstanding.

## Exact-head data-changing fixture inventory and focused preservation coverage — 2026-12-11

A source-derived scan of all 70 captured payloads at this head found six payloads with direct row-changing DML. No captured payload contains a DELETE, TRUNCATE, or MERGE statement.

| Fixture | Data effect | Existing focused preservation evidence | Remaining limitation |
|---|---|---|---|
| WEB-004 | Insert default pricing settings with `ON CONFLICT(key) DO NOTHING`. | `tests/startup-fixture-replay.postgres.integration.test.js` seed-preservation test preloads operator pricing values and asserts they remain unchanged. | Synthetic disposable rows only; no live store_settings snapshot. |
| WEB-007 | Backfill `packages.price_usd` only where NULL. | Focused PostgreSQL tests retain existing non-NULL operator values, backfill NULL values, preserve the original MMK price, and prove a failed numeric conversion rolls back with original type/values intact before a corrected retry. | Conversion risk against actual live types, row counts, precision, and extreme values remains unknown until a separately approved read-only live preflight. |
| WEB-039 | Insert missing supplier-provider placeholders with `ON CONFLICT(code) DO NOTHING`. | Seed-preservation test retains an existing PACKETUP name, base URL, and enabled state. | Only the synthetic provider configuration used by the test is covered. |
| WAL-002 | Insert KBZPay/WavePay method rows with `ON CONFLICT(payment_method) DO NOTHING`. | Seed-preservation test retains an existing KBZPay account name and phone number; wallet migration integration covers schema/legacy compatibility. | Synthetic payment account details only; no live account configuration snapshot. |
| ORF-002 | Insert a refund-ledger reference for the earliest valid legacy REFUND transaction per order; no source wallet transaction update. | Focused test covers pre-existing ledger rows, multiple legacy refunds, malformed/missing references, idempotency, unchanged wallet balances, and unchanged wallet transaction rows. | Test dataset is synthetic; no live wallet/refund reconciliation snapshot. |
| WEB-042 | Insert missing per-game top-up settings from existing games with `ON CONFLICT(game_id) DO NOTHING`. | Seed-preservation test retains existing per-game requirements and server input configuration; missing game rows are inserted. | Synthetic game/configuration rows only. |

The complete source scan classified the remaining captured payloads as schema/catalog changes (CREATE/ALTER/INDEX/constraint changes) without direct row-changing DML. This inventory is based on the exact immutable captured payload strings, not on inferred behavior from fixture IDs.

### Preservation evidence beyond direct DML

- WEB-029–WEB-034 has a focused test that retains a legacy supplier-order row and its provider/idempotency/status/remote-reference/attempt/error state as attempt one, permits a later attempt, and rejects duplicate attempt numbers.
- WAL-001–WAL-016 has dedicated wallet migration compatibility integration coverage; the startup replay also checks wallet seed preservation and refund non-credit behavior.
- The four synthetic baseline relations are checked at each candidate boundary, but only their seeded IDs and the baseline package price are asserted in that common replay. Focused tests supply deeper preservation assertions for the data-sensitive cases above.

### Explicit scope boundary

This is a complete inventory of direct row-changing SQL in the 70 captured startup payloads and a map to the focused preservation tests found at this head. It is **not** a complete before/after row snapshot of every pre-existing application table, does not cover unknown live triggers/rules/extensions, and does not prove that an unknown live database matches the synthetic baseline. Existing rows affected by type conversion, future schema drift, and operational effects from unknown database objects still require an independently reviewed read-only preflight and an approved baseline-preservation plan. Do not interpret this inventory as approval to freeze the manifest or apply migrations.

## Additional existing-row preservation evidence — 2026-12-11

The disposable-PostgreSQL 70-fixture replay now seeds a representative pre-existing row in `store_package_price_history` immediately after WEB-017 creates the relation and before WEB-019/WEB-020 alter it. At the WEB-020 boundary, the test checks the original package reference/title, game name, old/new USD and MMK prices, and old/new supplier-cost values are unchanged. It also checks that WEB-019's added `change_source` receives its expected default (`supplier_auto`) and `old_package_title` remains NULL, while WEB-020 has relaxed the two supplier-cost columns to nullable without rewriting the seeded values.

This adds an actual before/after row-preservation assertion for that schema-evolution path. It does not convert the broader matrix into a complete snapshot of every pre-existing row in every application table; the remaining focused evidence and gaps above still apply.

## Existing supplier mapping preservation — 2026-12-11

The disposable-PostgreSQL candidate-unit replay now seeds one pre-existing PACKETUP provider, one supplier-game mapping, and one supplier-package mapping immediately after WEB-010. The subsequent WEB-023/WEB-024 changes (relaxing `supplier_game_code` nullability and adding the catalog-game reference) are checked at WEB-025; the original provider/game/code/active fields remain unchanged and the new catalog reference is NULL. The subsequent WEB-026/WEB-027 changes receive the equivalent assertion at WEB-028 for the supplier-package mapping.

The full 70-fixture replay uses the same pre-existing PACKETUP provider values, so WEB-039's `ON CONFLICT(code) DO NOTHING` path is exercised against an existing operator-defined name and base URL rather than only a clean insert. This is a focused synthetic preservation case, not a snapshot of every existing supplier mapping or provider row in a live database.

## Existing wallet-deposit preservation — 2026-12-11

The disposable-PostgreSQL candidate-unit replay now seeds an existing approved KBZPay deposit immediately after WAL-004 creates `wallet_deposits`, before WAL-005/WAL-006 drop and recreate the status check constraint. At the WAL-016 boundary, the test verifies customer, amount, payment method, proof reference, status, reviewed timestamp, and rejection reason are unchanged. The row uses an existing status (`Approved`) accepted by both the original and replacement constraints.

This supplements the existing wallet transaction/refund-ledger and wallet balance preservation assertions. It remains a representative synthetic row, not a complete snapshot of live wallet deposit history.

## Existing wallet-transaction preservation — 2026-12-11

The disposable-PostgreSQL candidate-unit replay seeds an existing REFUND wallet transaction immediately after WAL-007 creates the table and before WAL-013/WAL-014 replace the transaction-type check constraint. At the WAL-016 boundary, the test verifies customer, type, amount, reference, and description remain unchanged. The complete 70-fixture replay repeats the assertion after all later startup fixtures, including ORF-002 refund-ledger backfill, to confirm that the original wallet transaction is neither rewritten nor removed.

This is a focused synthetic row-preservation assertion; it does not replace a complete snapshot of all live wallet_transactions rows or prove that an unknown live database contains only transaction types accepted by the replacement constraint.

## Complete catalog assertions at every candidate-unit boundary — 2026-12-11

The disposable-PostgreSQL replay now captures and compares the full projected catalog at all 21 candidate-unit boundaries, not only selected table/index/column names. Each boundary comparison covers relation kind and persistence; every column's type, nullability, identity/generated flags, default expression and collation metadata; owned sequence definition and ownership; complete constraint definitions and validation/deferrability flags; and index definitions plus valid/ready/live/unique/primary/exclusion/nulls-not-distinct flags.

The expected intermediate states are projected from the checked-in terminal PostgreSQL 16 replay snapshot, with explicit reverse-projection rules for the later supplier-game/package mapping column, nullability, foreign-key and index changes. The integration test compares those projections against live catalog queries on the disposable PostgreSQL instance. It is strong intermediate-boundary regression coverage, but it is not a second independent catalog capture or evidence about an unknown live database.

Latest verified head 757c859f9ab91f11765e78c1e100f81fd27abdd8: the candidate-unit rollback/retry test, complete 70-fixture replay, all 21 full catalog boundary comparisons, and the website syntax workflow passed.

## Existing wallet-withdrawal preservation — 2026-12-11

The disposable-PostgreSQL candidate-unit replay and complete 70-fixture replay now each seed two pre-existing withdrawal rows immediately after WAL-008 creates `wallet_withdrawals` and before WAL-009/WAL-010 apply the request-key column guard and partial unique index. At the WAL-016 boundary in both replay paths, it verifies both rows retain customer, payout/fee/total amounts, payment method, account name/number, status, and NULL request key. Keeping two legacy rows with NULL request keys also exercises the intended partial-index behavior: historical rows without an idempotency key remain present and are not rejected as duplicates by the new index.

This is representative synthetic preservation coverage only. It does not establish the number, contents, or uniqueness state of withdrawals in any live database, nor does it validate a live database that already has non-NULL duplicate request keys.

## Complete synthetic row-preservation snapshots — 2026-12-11

The PostgreSQL replay now captures every pre-existing row and every original column as JSONB before the relevant schema evolution, then compares the full snapshots at the candidate boundary and during the complete 70-fixture replay. Migration-added columns are excluded only where they did not exist at snapshot time (`change_source`, `old_package_title`, supplier catalog reference columns, and withdrawal `request_key`); their expected post-migration values remain covered by separate assertions and catalog checks.

The full-row snapshots cover:
- Every seeded legacy row in `store_package_price_history` across WEB-018–WEB-020.
- Every seeded legacy row in `supplier_game_mappings` and `supplier_package_mappings` across WEB-023–WEB-028.
- Every seeded legacy row in `wallet_deposits` across WAL-005/WAL-006 constraint replacement.
- Every seeded legacy row in `wallet_transactions` across WAL-013/WAL-014 constraint replacement and ORF-002 backfill.
- Both legacy `wallet_withdrawals` rows across WAL-009/WAL-010 request-key/index creation.
- The complete original `supplier_orders` row across WEB-029–WEB-034, excluding only the added `attempt_number` column.
- Full JSONB rows for existing pricing settings, KBZPay payment account, PACKETUP provider configuration, and per-game top-up settings across their insert-on-conflict seed fixtures, including repeat replay.

The snapshots are synthetic disposable-PostgreSQL fixtures and cover all rows present in those test tables, not every possible production row or unknown live schema. The source-level regression test asserts the full-row snapshot coverage. Exact-head CI for code commit `d55910fda5a95fd2a1d8752f5514d2d1c7e73809` completed successfully: website syntax/unit workflow `48712691393` (297 passed, 33 skipped, 0 failed) and PostgreSQL transaction/integration workflow `48712691410` (all configured steps passed, including the complete 70-fixture replay, all 21 candidate-unit rollback/retry checks, full-row preservation, and legacy proof-outbox test). Independent review and live-schema preflight remain separate no-go gates.
Follow-up coverage for two previously underrepresented additive-column paths:
- WEB-040–WEB-042 now seed two legacy `game_topup_settings` rows after table creation but before WEB-041 adds `server_input_type`, `server_options`, and `server_label`. The replay snapshots every old column/row, verifies the added defaults, then checks WEB-042 leaves all pre-existing rows intact.
- A separate PostgreSQL integration test models a pre-existing `proof_deletion_outbox` relation without `next_attempt_at`, inserts two legacy rows, executes PRT-001 and PRT-002 twice, and compares every original column/row while requiring the new retry timestamp to be populated.

These are still synthetic compatibility cases. They do not establish that a live database has the expected historical table shape or that every live row satisfies all future constraints.
The source regression suite now derives the target relation for every one of the 17 captured `ALTER TABLE` fixtures and asserts the complete fixture-to-table map. It also requires explicit row-preservation evidence for each affected relation, including the package baseline snapshot, supplier-order JSONB comparison, and dedicated legacy proof-outbox case. This makes a newly added or retargeted ALTER fixture fail the review suite until its preservation evidence is deliberately updated.
## Source-derived direct row-changing fixture inventory — 2026-12-11

A fresh scan of all 70 captured SQL payloads finds exactly six direct row-changing fixtures and no captured `DELETE`, `MERGE`, or `TRUNCATE` statements:

| Fixture | Target relation | Existing-row risk | Synthetic preservation evidence |
|---|---|---|---|
| WEB-004 | `store_settings` | `ON CONFLICT DO NOTHING` must not overwrite operator pricing settings. | Complete JSONB snapshot before/after, plus repeat replay comparison. |
| WEB-007 | `packages` | Backfill must affect only `price_usd IS NULL`; operator-entered USD values and all original package columns remain unchanged. | Two-row package baseline plus separate operator-value and NULL-only backfill test. |
| WEB-039 | `supplier_providers` | Existing provider credentials, name, and enabled state must not be overwritten. | Complete PACKETUP JSONB row snapshot before/after and repeat replay comparison. |
| WEB-042 | `game_topup_settings` | `ON CONFLICT DO NOTHING` must preserve existing per-game operator configuration. | Complete row snapshots before/after and repeat replay comparison; additive-column defaults checked separately at WEB-041. |
| WAL-002 | `wallet_payment_settings` | Existing payment account details must not be overwritten when payment methods are seeded. | Complete KBZPay JSONB row snapshot before/after and repeat replay comparison. |
| ORF-002 | `order_refund_ledger` | Import only the earliest valid legacy refund per order; never credit wallets or rewrite/delete source wallet transactions. | Existing ledger row retained; multiple, malformed, missing-order and duplicate legacy refunds covered; wallet balances and complete source transaction values compared before/after; repeat replay checked. |

The regression suite now derives the target relation from each captured payload and pins the exact six-fixture map. Any new direct INSERT/UPDATE fixture changes the expected map and forces explicit review. This inventory describes direct DML only; schema changes and implicit effects (defaults, constraints, triggers, sequences, and foreign-key actions) require separate catalog and behavior checks.

Limit: these fixtures are disposable synthetic cases. They do not prove all possible production row distributions, trigger behavior, unknown historical schemas, or live-data compatibility.

## Readiness transaction-mode guard — 2026-12-11

`verifyReadiness()` now checks `current_setting('transaction_read_only')::boolean` through its SELECT-only query wrapper before reading the migration ledger. A writable transaction returns `READINESS_TRANSACTION_NOT_READ_ONLY` without attempting ledger or schema probes. Unit and disposable-PostgreSQL integration tests cover the negative and positive cases. This defense-in-depth check supplements, and does not replace, the required least-privilege SELECT-only database role.
