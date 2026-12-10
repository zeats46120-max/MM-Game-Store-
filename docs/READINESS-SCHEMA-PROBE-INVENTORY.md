# Readiness schema-probe inventory

Date: 2026-12-10

Status: source-derived probe inventory; no live database was queried. This document translates the 70 byte-exact startup SQL fixtures into a review checklist. It is not itself a migration manifest, a readiness implementation, or proof that any staging/production schema matches.

## Frozen inputs

- Inline fixture file: `tests/fixtures/startup-inline-sql.json` (42 records; fixture file blob SHA `fe35bde06d4e1d6e95257ba45eedd292e6ce3510`).
- Helper fixture file: `tests/fixtures/startup-helper-sql.json` (28 records; fixture file blob SHA `8be8c469b59eb5c326b60b9245ef3c4688a447a8`).
- Frozen source identities are recorded per fixture. The readiness implementation must bind to a separately reviewed, immutable manifest and must not trust mutable fixture data as runtime authority.
- The global migration order is recorded in `docs/STARTUP-MIGRATION-INVENTORY.md`; retain that interleaving when assigning migration versions after the advisory-lock audit and independent review.

## Required pre-existing baseline relations

The verifier must check these before migration-owned relation probes because the frozen SQL references them as pre-existing application data:

- `customers`
- `orders`
- `packages`
- `games`

Minimum baseline columns directly referenced by the frozen SQL:
- `customers.id`
- `orders.id`
- `games.id`
- `packages.id`, `packages.price`, and `packages.price_usd` (the last is added/normalized by WEB-005/006).

This is only the minimum dependency set visible in the migration fixtures. The verifier must additionally include any baseline columns/constraints referenced by application runtime queries after a separate source audit; do not infer a complete application schema from this list.

## Migration-owned relations and column inventory

Column names below are extracted from each frozen CREATE TABLE payload. Exact types, nullability, defaults, generated/identity attributes, and column-level constraints must be checked from the corresponding SQL fixture and catalog metadata; a name-only existence check is insufficient. Table-level constraints are not repeated in this column-name list and must be separately verified.

- `customer_daily_visits` — `id`, `customer_id`, `visit_date`, `created_at` (created by WEB-001).
- `store_settings` — `key`, `value` (created by WEB-003).
- `supplier_providers` — `id`, `code`, `name`, `base_url`, `enabled`, `created_at`, `updated_at` (created by WEB-008).
- `supplier_game_mappings` — `id`, `provider_id`, `game_id`, `supplier_game_code`, `active`, `created_at` (created by WEB-009).
- `supplier_package_mappings` — `id`, `provider_id`, `package_id`, `supplier_package_code`, `active`, `created_at` (created by WEB-010).
- `supplier_catalog_games` — `id`, `provider_id`, `supplier_game_code`, `name`, `active`, `created_at`, `updated_at` (created by WEB-011).
- `supplier_catalog_packages` — `id`, `provider_id`, `supplier_game_id`, `supplier_package_code`, `name`, `cost`, `currency`, `active`, `created_at`, `updated_at` (created by WEB-013).
- `supplier_price_history` — `id`, `provider_id`, `supplier_catalog_package_id`, `package_name`, `old_cost`, `new_cost`, `old_currency`, `new_currency`, `changed_at` (created by WEB-015).
- `store_package_price_history` — `id`, `package_id`, `package_title`, `game_name`, `old_price_usd`, `new_price_usd`, `old_price_mmk`, `new_price_mmk`, `old_supplier_cost_usd`, `new_supplier_cost_usd`, `changed_at` (created by WEB-017).
- `pricing_settings_history` — `id`, `old_usd_mmk_rate`, `new_usd_mmk_rate`, `old_profit_margin_percent`, `new_profit_margin_percent`, `changed_at` (created by WEB-021).
- `supplier_orders` — `id`, `order_id`, `provider_id`, `idempotency_key`, `supplier_order_id`, `status`, `attempts`, `last_error`, `created_at`, `updated_at`, `completed_at` (created by WEB-029).
- `customer_order_idempotency` — `customer_id`, `idempotency_key`, `request_hash`, `order_id`, `created_at` (created by WEB-035).
- `supplier_attempt_reconciliations` — `id`, `supplier_order_id`, `order_id`, `previous_status`, `new_status`, `admin_actor`, `reason`, `created_at` (created by WEB-036).
- `game_topup_settings` — `game_id`, `player_id_required`, `server_id_required`, `account_verification_enabled`, `updated_at` (created by WEB-040).
- `supplier_order_outbox` — `id`, `order_id`, `event_type`, `payload`, `idempotency_key`, `supplier_order_id`, `status`, `attempts`, `max_attempts`, `available_at`, `lease_owner`, `lease_expires_at`, `last_error`, `created_at`, `updated_at`, `completed_at` (created by OUT-001).
- `supplier_webhook_events` — `event_id`, `provider_code`, `event_type`, `payload`, `payload_sha256`, `status`, `attempts`, `received_at`, `updated_at`, `processed_at`, `last_error` (created by PWI-001).
- `wallet_payment_settings` — `payment_method`, `account_name`, `phone_number`, `updated_at` (created by WAL-001).
- `wallets` — `id`, `customer_id`, `balance`, `updated_at` (created by WAL-003).
- `wallet_deposits` — `id`, `customer_id`, `amount`, `payment_method`, `proof_file`, `status`, `created_at`, `reviewed_at`, `rejection_reason` (created by WAL-004).
- `wallet_transactions` — `id`, `customer_id`, `deposit_id`, `transaction_type`, `amount`, `reference_id`, `description`, `created_at` (created by WAL-007).
- `wallet_withdrawals` — `id`, `customer_id`, `payout_amount`, `fee_amount`, `total_debit`, `payment_method`, `account_name`, `account_number`, `request_key`, `status`, `created_at`, `reviewed_at` (created by WAL-008).
- `proof_deletion_outbox` — `id`, `source_table`, `source_record_id`, `storage_ref`, `attempts`, `last_error_code`, `next_attempt_at`, `created_at` (created by PRT-001).
- `proof_storage_orphan_outbox` — `id`, `storage_ref`, `attempts`, `last_error_code`, `next_attempt_at`, `created_at` (created by PRT-004).
- `order_refund_ledger` — `order_id`, `customer_id`, `amount`, `wallet_transaction_id`, `created_at` (created by ORF-001).

Total: 24 CREATE TABLE relations in the 70 captured payloads. This count includes relations created by inline startup SQL and helper migrations. It excludes the four pre-existing baseline relations above.

## Explicit index inventory

The verifier must check each index's relation, uniqueness, access method, key columns and order, included columns if any, predicate, and validity/readiness. Do not check only index names. Exact definitions below are the source SQL expectations:

- `customer_daily_visits_date_idx` — non-unique; CREATE INDEX IF NOT EXISTS customer_daily_visits_date_idx ON customer_daily_visits(visit_date,customer_id) (fixture WEB-002).
- `supplier_catalog_games_code_unique` — unique; CREATE UNIQUE INDEX IF NOT EXISTS supplier_catalog_games_code_unique ON supplier_catalog_games(provider_id, supplier_game_code) WHERE supplier_game_code IS NOT NULL AND supplier_game_code <> '' (fixture WEB-012).
- `supplier_catalog_packages_code_unique` — unique; CREATE UNIQUE INDEX IF NOT EXISTS supplier_catalog_packages_code_unique ON supplier_catalog_packages(provider_id, supplier_package_code) WHERE supplier_package_code IS NOT NULL AND supplier_package_code <> '' (fixture WEB-014).
- `supplier_price_history_package_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_price_history_package_idx ON supplier_price_history(provider_id, supplier_catalog_package_id, changed_at DESC) (fixture WEB-016).
- `store_package_price_history_changed_idx` — non-unique; CREATE INDEX IF NOT EXISTS store_package_price_history_changed_idx ON store_package_price_history(changed_at DESC, id DESC) (fixture WEB-018).
- `pricing_settings_history_changed_idx` — non-unique; CREATE INDEX IF NOT EXISTS pricing_settings_history_changed_idx ON pricing_settings_history(changed_at DESC, id DESC) (fixture WEB-022).
- `supplier_game_mappings_catalog_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_game_mappings_catalog_idx ON supplier_game_mappings(provider_id, supplier_catalog_game_id) (fixture WEB-025).
- `supplier_package_mappings_catalog_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_package_mappings_catalog_idx ON supplier_package_mappings(provider_id, supplier_catalog_package_id) (fixture WEB-028).
- `supplier_orders_provider_status_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_orders_provider_status_idx ON supplier_orders(provider_id, status, id DESC) (fixture WEB-030).
- `supplier_orders_order_attempt_unique` — unique; CREATE UNIQUE INDEX IF NOT EXISTS supplier_orders_order_attempt_unique ON supplier_orders(order_id, attempt_number) (fixture WEB-033).
- `supplier_orders_order_history_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_orders_order_history_idx ON supplier_orders(order_id, id DESC) (fixture WEB-034).
- `supplier_attempt_reconciliations_order_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_attempt_reconciliations_order_idx ON supplier_attempt_reconciliations(order_id, created_at DESC, id DESC) (fixture WEB-037).
- `supplier_package_mappings_package_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_package_mappings_package_idx ON supplier_package_mappings(package_id) (fixture WEB-038).
- `supplier_order_outbox_pending_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_order_outbox_pending_idx ON supplier_order_outbox(available_at, id) WHERE status = 'Pending' (fixture OUT-002).
- `supplier_order_outbox_order_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_order_outbox_order_idx ON supplier_order_outbox(order_id, id DESC) (fixture OUT-003).
- `supplier_webhook_events_pending_idx` — non-unique; CREATE INDEX IF NOT EXISTS supplier_webhook_events_pending_idx ON supplier_webhook_events(received_at, event_id) WHERE status = 'Pending' (fixture PWI-002).
- `wallet_withdrawals_customer_request_key_uidx` — unique; CREATE UNIQUE INDEX IF NOT EXISTS wallet_withdrawals_customer_request_key_uidx ON wallet_withdrawals(customer_id,request_key) WHERE request_key IS NOT NULL (fixture WAL-010).
- `wallet_withdrawals_customer_idx` — non-unique; CREATE INDEX IF NOT EXISTS wallet_withdrawals_customer_idx ON wallet_withdrawals(customer_id,id DESC) (fixture WAL-011).
- `wallet_withdrawals_status_idx` — non-unique; CREATE INDEX IF NOT EXISTS wallet_withdrawals_status_idx ON wallet_withdrawals(status,id DESC) (fixture WAL-012).
- `wallet_deposits_customer_idx` — non-unique; CREATE INDEX IF NOT EXISTS wallet_deposits_customer_idx ON wallet_deposits(customer_id,id DESC) (fixture WAL-015).
- `wallet_transactions_customer_idx` — non-unique; CREATE INDEX IF NOT EXISTS wallet_transactions_customer_idx ON wallet_transactions(customer_id,id DESC) (fixture WAL-016).
- `proof_deletion_outbox_created_idx` — non-unique; CREATE INDEX IF NOT EXISTS proof_deletion_outbox_created_idx ON proof_deletion_outbox(created_at,id) (fixture PRT-003).
- `proof_storage_orphan_outbox_created_idx` — non-unique; CREATE INDEX IF NOT EXISTS proof_storage_orphan_outbox_created_idx ON proof_storage_orphan_outbox(created_at,id) (fixture PRT-005).

Total explicit CREATE INDEX statements: 23. Primary-key and unique constraints that create backing indexes must also be checked through pg_constraint/pg_index rather than counted as these explicit index statements.

## ALTER TABLE postconditions

These changes are part of the final schema contract even though they are not CREATE TABLE definitions. Verify the resulting state, not merely that a migration row exists:

- WEB-005: `packages` — ADD COLUMN IF NOT EXISTS price_usd NUMERIC(18,6)
- WEB-006: `packages` — ALTER COLUMN price_usd TYPE NUMERIC(18,6) USING price_usd::numeric(18,6); END IF; END $$
- WEB-019: `store_package_price_history` — ADD COLUMN IF NOT EXISTS change_source TEXT NOT NULL DEFAULT 'supplier_auto', ADD COLUMN IF NOT EXISTS old_package_title TEXT
- WEB-020: `store_package_price_history` — ALTER COLUMN old_supplier_cost_usd DROP NOT NULL, ALTER COLUMN new_supplier_cost_usd DROP NOT NULL
- WEB-023: `supplier_game_mappings` — ALTER COLUMN supplier_game_code DROP NOT NULL
- WEB-024: `supplier_game_mappings` — ADD COLUMN IF NOT EXISTS supplier_catalog_game_id INTEGER REFERENCES supplier_catalog_games(id) ON DELETE SET NULL
- WEB-026: `supplier_package_mappings` — ALTER COLUMN supplier_package_code DROP NOT NULL
- WEB-027: `supplier_package_mappings` — ADD COLUMN IF NOT EXISTS supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL
- WEB-031: `supplier_orders` — DROP CONSTRAINT IF EXISTS supplier_orders_order_id_key
- WEB-032: `supplier_orders` — ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1 CHECK(attempt_number >= 1)
- WEB-041: `game_topup_settings` — ADD COLUMN IF NOT EXISTS server_input_type TEXT NOT NULL DEFAULT 'text', ADD COLUMN IF NOT EXISTS server_options JSONB NOT NULL DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS server_label TEXT NOT NULL DEFAULT 'Server ID'
- WAL-005: `wallet_deposits` — DROP CONSTRAINT IF EXISTS wallet_deposits_status_check
- WAL-006: `wallet_deposits` — ADD CONSTRAINT wallet_deposits_status_check CHECK(status IN ('Pending','Approved','Completed','Rejected'))
- WAL-009: `wallet_withdrawals` — ADD COLUMN IF NOT EXISTS request_key TEXT
- WAL-013: `wallet_transactions` — DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check
- WAL-014: `wallet_transactions` — ADD CONSTRAINT wallet_transactions_transaction_type_check CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))
- PRT-002: `proof_deletion_outbox` — ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

Also verify WEB-006's conditional numeric normalization: `packages.price_usd` must be `NUMERIC(18,6)` after migration, regardless of whether it was newly added or converted from a prior numeric precision/scale.

## Required constraints and relationships

The verifier's expected-constraint inventory must be derived from every frozen CREATE TABLE and ALTER TABLE statement, including:

- Primary keys and unique constraints (including composite keys and the unique constraints used by `ON CONFLICT`).
- Foreign keys, referenced relation/columns, and ON DELETE behavior.
- CHECK expressions, including status allowlists, positive/nonnegative numeric checks, request-key/hash lengths, provider/event allowlists, and outbox lease-state consistency.
- Named constraints replaced by WAL-005/WAL-006 and WAL-013/WAL-014.
- The legacy `supplier_orders_order_id_key` removal and the replacement `supplier_orders_order_attempt_unique` uniqueness semantics.

The implementation should normalize PostgreSQL catalog expressions structurally and compare reviewed expected definitions. Do not use fragile raw text equality for `pg_get_constraintdef` without a documented normalization strategy, and do not weaken a check merely to make a pre-existing database pass.

## Required data invariants

Only bounded, read-only checks are permitted. Never select or log customer rows, wallet balances, proof references, or supplier payloads.

1. `store_settings`: both `usd_mmk_rate` and `profit_margin_percent` keys must exist. Their initial values are 6000 and 3.5 only for a fresh database; existing values are intentionally preserved by `ON CONFLICT DO NOTHING`, so do not require those literal values on an existing installation.
2. `supplier_providers`: `HEXZ`, `PACKETUP`, and `IMOTOP` rows must exist. The migration inserts new rows with `enabled = FALSE` and `base_url = NULL`, but ON CONFLICT preserves existing rows. Readiness must not enable suppliers or require them to be disabled if an operator has separately enabled them; the provider activation state is governed by explicit operational controls, not a migration repair.
3. `wallet_payment_settings`: both `KBZPay` and `WavePay` rows must exist; their account fields are intentionally preserved if already configured.
4. `game_topup_settings`: each existing `games.id` must have a corresponding row. Use bounded anti-join existence checks and return only a boolean/count bucket, not game/customer data.
5. `order_refund_ledger`: migration backfill is idempotent. Readiness should validate schema and ledger integrity; it must not re-run or attempt to repair the legacy refund backfill.
6. Do not assert wallet balance totals, proof object existence, supplier API connectivity, or refund behavior as part of schema readiness.

## Read-only catalog probe design

A future `verifyDatabaseReadiness({ client, manifest, requiredBaseline, logger })` implementation should use parameterized SELECTs only:

- `pg_class`, `pg_namespace`, `pg_attribute`, `pg_type`, and `pg_attrdef` for relation kind, columns, formatted data types, nullability, and defaults.
- `pg_constraint` plus `pg_get_constraintdef(oid)` for primary/unique/foreign/check constraints and FK delete actions.
- `pg_index`, `pg_class`, `pg_am`, `pg_get_indexdef(indexrelid)`, and `pg_get_expr(indpred, indrelid)` for index uniqueness, keys, validity, and partial predicates.
- `information_schema.columns` may be used for readable cross-checks, but catalog metadata is required for complete index/constraint semantics.
- Use `to_regclass($1)` or schema-qualified catalog joins; never concatenate untrusted schema/table names into SQL.
- Every relation lookup must explicitly bind the expected schema (normally `current_schema()` only if the connection's search_path is independently constrained; otherwise require an explicit schema name from immutable configuration).

The verifier must not issue DDL/DML, BEGIN/COMMIT/ROLLBACK, advisory locks, SET/RESET, sequence operations, temporary object creation, row locks, or calls to application functions. Run it with a database role that has only CONNECT and SELECT on required relations.

## Outstanding work before runtime implementation

1. Independently review this derived inventory against all 70 original SQL payloads and the application runtime's baseline relation dependencies.
2. Resolve migration IDs and a dedicated migration lock key only after the full advisory-lock audit and independent review; do not assume an unused key.
3. Define immutable expected catalog metadata for all columns, constraints, and indexes. The SQL fixtures are source-parity evidence, not a substitute for this reviewed schema manifest.
4. Implement migration-runner extraction with client-owned transactions, immutable checksums, rollback/retry tests, and no worker activation.
5. Implement the read-only verifier and test with a restricted PostgreSQL role plus before/after schema/data/sequence snapshots.
6. Refactor web and supplier-worker startup only in the same coordinated change that installs and tests the verifier. Until then, do not remove the worker's legacy migration call or any web startup DDL.
7. Keep PR #56 draft and unmerged. No staging/production database, object storage, supplier API, wallet, refund, or deployment operation is authorized by readiness success.

