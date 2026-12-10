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

## Additional runtime dependency outside the 70 SQL fixtures

The session middleware in `session-security.js` configures `connect-pg-simple` with `createTableIfMissing: true`. This dependency is not represented in the 70 startup SQL fixtures and is not included in the 24 fixture-derived relation count.

The upstream `connect-pg-simple@10.0.0` table definition expects:

- relation `session`;
- `sid` VARCHAR NOT NULL, primary key;
- `sess` JSON NOT NULL;
- `expire` TIMESTAMP(6) NOT NULL;
- index `IDX_session_expire` on `expire`.

The package's stock `table.sql` includes the legacy `WITH (OIDS=FALSE)` clause. Do not copy that clause blindly; define a PostgreSQL-version-compatible migration and verify catalog semantics independently. The application must set `createTableIfMissing: false` once this relation is provisioned by the explicit migration path. Missing session schema must fail readiness, not trigger automatic creation after the server starts. The session store's expiry-pruning DELETE is runtime maintenance and must only become possible after readiness passes.

This relation is an additional runtime schema dependency, not part of the 24-table / 180-column / 91-constraint / 23-explicit-index source-derived fixture totals.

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

## Exact source-derived column definitions

The following 180 column definitions are copied from the 24 frozen `CREATE TABLE` payloads with whitespace normalized only. They preserve declared SQL types, nullability, defaults, identity/serial declarations, and inline constraints. They are not yet catalog-normalized expectations; the independent reviewer must translate them into explicit `pg_catalog` probes without weakening any property.

| Fixture | Relation | Exact column definition |
|---|---|---|
| `WEB-001` | `customer_daily_visits` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-001` | `customer_daily_visits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-001` | `customer_daily_visits` | `visit_date DATE NOT NULL` |
| `WEB-001` | `customer_daily_visits` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-003` | `store_settings` | `key TEXT PRIMARY KEY` |
| `WEB-003` | `store_settings` | `value NUMERIC(14,4) NOT NULL` |
| `WEB-008` | `supplier_providers` | `id SERIAL PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `code TEXT NOT NULL UNIQUE` |
| `WEB-008` | `supplier_providers` | `name TEXT NOT NULL` |
| `WEB-008` | `supplier_providers` | `base_url TEXT` |
| `WEB-008` | `supplier_providers` | `enabled BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-008` | `supplier_providers` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-008` | `supplier_providers` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-009` | `supplier_game_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-009` | `supplier_game_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `supplier_game_code TEXT NOT NULL` |
| `WEB-009` | `supplier_game_mappings` | `active BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-009` | `supplier_game_mappings` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-010` | `supplier_package_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-010` | `supplier_package_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `supplier_package_code TEXT NOT NULL` |
| `WEB-010` | `supplier_package_mappings` | `active BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-010` | `supplier_package_mappings` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-011` | `supplier_catalog_games` | `id SERIAL PRIMARY KEY` |
| `WEB-011` | `supplier_catalog_games` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-011` | `supplier_catalog_games` | `supplier_game_code TEXT` |
| `WEB-011` | `supplier_catalog_games` | `name TEXT NOT NULL` |
| `WEB-011` | `supplier_catalog_games` | `active BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-011` | `supplier_catalog_games` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-011` | `supplier_catalog_games` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-013` | `supplier_catalog_packages` | `id SERIAL PRIMARY KEY` |
| `WEB-013` | `supplier_catalog_packages` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `supplier_game_id INTEGER NOT NULL REFERENCES supplier_catalog_games(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `supplier_package_code TEXT` |
| `WEB-013` | `supplier_catalog_packages` | `name TEXT NOT NULL` |
| `WEB-013` | `supplier_catalog_packages` | `cost NUMERIC(18,6)` |
| `WEB-013` | `supplier_catalog_packages` | `currency TEXT NOT NULL DEFAULT 'USD'` |
| `WEB-013` | `supplier_catalog_packages` | `active BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-013` | `supplier_catalog_packages` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-013` | `supplier_catalog_packages` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-015` | `supplier_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-015` | `supplier_price_history` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-015` | `supplier_price_history` | `package_name TEXT NOT NULL` |
| `WEB-015` | `supplier_price_history` | `old_cost NUMERIC(18,6)` |
| `WEB-015` | `supplier_price_history` | `new_cost NUMERIC(18,6)` |
| `WEB-015` | `supplier_price_history` | `old_currency TEXT NOT NULL` |
| `WEB-015` | `supplier_price_history` | `new_currency TEXT NOT NULL` |
| `WEB-015` | `supplier_price_history` | `changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-017` | `store_package_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-017` | `store_package_price_history` | `package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL` |
| `WEB-017` | `store_package_price_history` | `package_title TEXT NOT NULL` |
| `WEB-017` | `store_package_price_history` | `game_name TEXT NOT NULL` |
| `WEB-017` | `store_package_price_history` | `old_price_usd NUMERIC(18,6) NOT NULL` |
| `WEB-017` | `store_package_price_history` | `new_price_usd NUMERIC(18,6) NOT NULL` |
| `WEB-017` | `store_package_price_history` | `old_price_mmk NUMERIC(18,2) NOT NULL` |
| `WEB-017` | `store_package_price_history` | `new_price_mmk NUMERIC(18,2) NOT NULL` |
| `WEB-017` | `store_package_price_history` | `old_supplier_cost_usd NUMERIC(18,6) NOT NULL` |
| `WEB-017` | `store_package_price_history` | `new_supplier_cost_usd NUMERIC(18,6) NOT NULL` |
| `WEB-017` | `store_package_price_history` | `changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-021` | `pricing_settings_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-021` | `pricing_settings_history` | `old_usd_mmk_rate NUMERIC(18,4)` |
| `WEB-021` | `pricing_settings_history` | `new_usd_mmk_rate NUMERIC(18,4)` |
| `WEB-021` | `pricing_settings_history` | `old_profit_margin_percent NUMERIC(8,2)` |
| `WEB-021` | `pricing_settings_history` | `new_profit_margin_percent NUMERIC(8,2)` |
| `WEB-021` | `pricing_settings_history` | `changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-029` | `supplier_orders` | `id SERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-029` | `supplier_orders` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id)` |
| `WEB-029` | `supplier_orders` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `WEB-029` | `supplier_orders` | `supplier_order_id TEXT` |
| `WEB-029` | `supplier_orders` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Submitted','Processing','Completed','Failed','Unknown'))` |
| `WEB-029` | `supplier_orders` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WEB-029` | `supplier_orders` | `last_error TEXT` |
| `WEB-029` | `supplier_orders` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-029` | `supplier_orders` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-029` | `supplier_orders` | `completed_at TIMESTAMPTZ` |
| `WEB-035` | `customer_order_idempotency` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `idempotency_key TEXT NOT NULL CHECK(char_length(idempotency_key) BETWEEN 16 AND 100)` |
| `WEB-035` | `customer_order_idempotency` | `request_hash TEXT NOT NULL CHECK(char_length(request_hash)=64)` |
| `WEB-035` | `customer_order_idempotency` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-036` | `supplier_attempt_reconciliations` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-036` | `supplier_attempt_reconciliations` | `supplier_order_id INTEGER NOT NULL UNIQUE REFERENCES supplier_orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `previous_status TEXT NOT NULL CHECK(previous_status='Unknown')` |
| `WEB-036` | `supplier_attempt_reconciliations` | `new_status TEXT NOT NULL CHECK(new_status IN ('Completed','Failed'))` |
| `WEB-036` | `supplier_attempt_reconciliations` | `admin_actor TEXT NOT NULL` |
| `WEB-036` | `supplier_attempt_reconciliations` | `reason TEXT NOT NULL CHECK(char_length(reason) BETWEEN 10 AND 500)` |
| `WEB-036` | `supplier_attempt_reconciliations` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WEB-040` | `game_topup_settings` | `game_id INTEGER PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE` |
| `WEB-040` | `game_topup_settings` | `player_id_required BOOLEAN NOT NULL DEFAULT TRUE` |
| `WEB-040` | `game_topup_settings` | `server_id_required BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-040` | `game_topup_settings` | `account_verification_enabled BOOLEAN NOT NULL DEFAULT FALSE` |
| `WEB-040` | `game_topup_settings` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `OUT-001` | `supplier_order_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `OUT-001` | `supplier_order_outbox` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `event_type TEXT NOT NULL DEFAULT 'supplier.order.submit' CHECK(event_type = 'supplier.order.submit')` |
| `OUT-001` | `supplier_order_outbox` | `payload JSONB NOT NULL` |
| `OUT-001` | `supplier_order_outbox` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `OUT-001` | `supplier_order_outbox` | `supplier_order_id TEXT` |
| `OUT-001` | `supplier_order_outbox` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Completed','Failed','Unknown'))` |
| `OUT-001` | `supplier_order_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `OUT-001` | `supplier_order_outbox` | `max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 20)` |
| `OUT-001` | `supplier_order_outbox` | `available_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `OUT-001` | `supplier_order_outbox` | `lease_owner TEXT` |
| `OUT-001` | `supplier_order_outbox` | `lease_expires_at TIMESTAMPTZ` |
| `OUT-001` | `supplier_order_outbox` | `last_error TEXT` |
| `OUT-001` | `supplier_order_outbox` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `OUT-001` | `supplier_order_outbox` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `OUT-001` | `supplier_order_outbox` | `completed_at TIMESTAMPTZ` |
| `PWI-001` | `supplier_webhook_events` | `event_id TEXT PRIMARY KEY` |
| `PWI-001` | `supplier_webhook_events` | `provider_code TEXT NOT NULL DEFAULT 'PACKETUP' CHECK(provider_code = 'PACKETUP')` |
| `PWI-001` | `supplier_webhook_events` | `event_type TEXT NOT NULL CHECK(event_type IN ( 'order.completed','order.partially_completed','order.failed', 'order.review','balance.credited','ping' ))` |
| `PWI-001` | `supplier_webhook_events` | `payload JSONB NOT NULL` |
| `PWI-001` | `supplier_webhook_events` | `payload_sha256 TEXT NOT NULL`; regex check: exactly 64 lowercase hexadecimal characters (see note below). |

The following 91 definitions are copied from the 24 frozen `CREATE TABLE` fixture payloads, with whitespace normalized only. They are source-review evidence, not yet the final normalized `pg_catalog` expectations. Preserve each definition's key columns, check expression, FK target, and `ON DELETE` action when writing the immutable readiness manifest.

| Fixture | Relation | Exact column/table constraint fragment |
|---|---|---|
| `WEB-001` | `customer_daily_visits` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-001` | `customer_daily_visits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-001` | `customer_daily_visits` | `UNIQUE(customer_id,visit_date)` |
| `WEB-003` | `store_settings` | `key TEXT PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `id SERIAL PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `code TEXT NOT NULL UNIQUE` |
| `WEB-009` | `supplier_game_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-009` | `supplier_game_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `UNIQUE(provider_id, game_id)` |
| `WEB-009` | `supplier_game_mappings` | `UNIQUE(provider_id, supplier_game_code)` |
| `WEB-010` | `supplier_package_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-010` | `supplier_package_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `UNIQUE(provider_id, package_id)` |
| `WEB-010` | `supplier_package_mappings` | `UNIQUE(provider_id, supplier_package_code)` |
| `WEB-011` | `supplier_catalog_games` | `id SERIAL PRIMARY KEY` |
| `WEB-011` | `supplier_catalog_games` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `id SERIAL PRIMARY KEY` |
| `WEB-013` | `supplier_catalog_packages` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `supplier_game_id INTEGER NOT NULL REFERENCES supplier_catalog_games(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-015` | `supplier_price_history` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-017` | `store_package_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-017` | `store_package_price_history` | `package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL` |
| `WEB-021` | `pricing_settings_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `id SERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-029` | `supplier_orders` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id)` |
| `WEB-029` | `supplier_orders` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `WEB-029` | `supplier_orders` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Submitted','Processing','Completed','Failed','Unknown'))` |
| `WEB-029` | `supplier_orders` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WEB-035` | `customer_order_idempotency` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `idempotency_key TEXT NOT NULL CHECK(char_length(idempotency_key) BETWEEN 16 AND 100)` |
| `WEB-035` | `customer_order_idempotency` | `request_hash TEXT NOT NULL CHECK(char_length(request_hash)=64)` |
| `WEB-035` | `customer_order_idempotency` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `PRIMARY KEY(customer_id,idempotency_key)` |
| `WEB-036` | `supplier_attempt_reconciliations` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-036` | `supplier_attempt_reconciliations` | `supplier_order_id INTEGER NOT NULL UNIQUE REFERENCES supplier_orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `previous_status TEXT NOT NULL CHECK(previous_status='Unknown')` |
| `WEB-036` | `supplier_attempt_reconciliations` | `new_status TEXT NOT NULL CHECK(new_status IN ('Completed','Failed'))` |
| `WEB-036` | `supplier_attempt_reconciliations` | `reason TEXT NOT NULL CHECK(char_length(reason) BETWEEN 10 AND 500)` |
| `WEB-040` | `game_topup_settings` | `game_id INTEGER PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `OUT-001` | `supplier_order_outbox` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `event_type TEXT NOT NULL DEFAULT 'supplier.order.submit' CHECK(event_type = 'supplier.order.submit')` |
| `OUT-001` | `supplier_order_outbox` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `OUT-001` | `supplier_order_outbox` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Completed','Failed','Unknown'))` |
| `OUT-001` | `supplier_order_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `OUT-001` | `supplier_order_outbox` | `max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 20)` |
| `OUT-001` | `supplier_order_outbox` | `CHECK ( (status = 'Processing' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL) OR (status <> 'Processing' AND lease_owner IS NULL AND lease_expires_at IS NULL) )` |
| `PWI-001` | `supplier_webhook_events` | `event_id TEXT PRIMARY KEY` |
| `PWI-001` | `supplier_webhook_events` | `provider_code TEXT NOT NULL DEFAULT 'PACKETUP' CHECK(provider_code = 'PACKETUP')` |
| `PWI-001` | `supplier_webhook_events` | `event_type TEXT NOT NULL CHECK(event_type IN ( 'order.completed','order.partially_completed','order.failed', 'order.review','balance.credited','ping' ))` |
| `PWI-001` | `supplier_webhook_events` | `payload_sha256 TEXT NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}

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

)` |
| `PWI-001` | `supplier_webhook_events` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Processed','Failed'))` |
| `PWI-001` | `supplier_webhook_events` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WAL-001` | `wallet_payment_settings` | `payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-003` | `wallets` | `id SERIAL PRIMARY KEY` |
| `WAL-003` | `wallets` | `customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-003` | `wallets` | `balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0)` |
| `WAL-004` | `wallet_deposits` | `id SERIAL PRIMARY KEY` |
| `WAL-004` | `wallet_deposits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-004` | `wallet_deposits` | `amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000)` |
| `WAL-004` | `wallet_deposits` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-004` | `wallet_deposits` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected'))` |
| `WAL-007` | `wallet_transactions` | `id SERIAL PRIMARY KEY` |
| `WAL-007` | `wallet_transactions` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-007` | `wallet_transactions` | `deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id)` |
| `WAL-007` | `wallet_transactions` | `transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT'))` |
| `WAL-007` | `wallet_transactions` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `id SERIAL PRIMARY KEY` |
| `WAL-008` | `wallet_withdrawals` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-008` | `wallet_withdrawals` | `payout_amount BIGINT NOT NULL CHECK(payout_amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0)` |
| `WAL-008` | `wallet_withdrawals` | `total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount)` |
| `WAL-008` | `wallet_withdrawals` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-008` | `wallet_withdrawals` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected'))` |
| `PRT-001` | `proof_deletion_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-001` | `proof_deletion_outbox` | `source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits'))` |
| `PRT-001` | `proof_deletion_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-001` | `proof_deletion_outbox` | `UNIQUE(source_table,source_record_id,storage_ref)` |
| `PRT-004` | `proof_storage_orphan_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-004` | `proof_storage_orphan_outbox` | `storage_ref TEXT NOT NULL UNIQUE` |
| `PRT-004` | `proof_storage_orphan_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `ORF-001` | `order_refund_ledger` | `order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE` |
| `ORF-001` | `order_refund_ledger` | `customer_id INTEGER NOT NULL REFERENCES customers(id)` |
| `ORF-001` | `order_refund_ledger` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `ORF-001` | `order_refund_ledger` | `wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id)` |

PWI-001 source check: `payload_sha256` is NOT NULL and must match exactly 64 lowercase hexadecimal characters with start and end anchors. The exact regular-expression bytes remain pinned in the PWI-001 fixture; this prose records the catalog-level semantic expectation without embedding regex quantifier braces in the Markdown source.

Exact WEB-006 conditional payload (whitespace normalized only):

```sql
DO $$ BEGIN IF EXISTS ( SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='packages' AND column_name='price_usd' AND (numeric_precision<>18 OR numeric_scale<>6) ) THEN ALTER TABLE packages ALTER COLUMN price_usd TYPE NUMERIC(18,6) USING price_usd::numeric(18,6); END IF; END $$
```

The following payloads include all 17 source-detected `ALTER TABLE` occurrences, including the conditional numeric-type normalization in WEB-006. Whitespace is normalized; SQL semantics and statement order are unchanged.

| Fixture | Exact source payload |
|---|---|
| `WEB-005` | `ALTER TABLE packages ADD COLUMN IF NOT EXISTS price_usd NUMERIC(18,6)` |
| `WEB-006` | Conditional numeric precision normalization; exact DO payload is in the SQL block below. |
| `WEB-019` | `ALTER TABLE store_package_price_history ADD COLUMN IF NOT EXISTS change_source TEXT NOT NULL DEFAULT 'supplier_auto', ADD COLUMN IF NOT EXISTS old_package_title TEXT` |
| `WEB-020` | `ALTER TABLE store_package_price_history ALTER COLUMN old_supplier_cost_usd DROP NOT NULL, ALTER COLUMN new_supplier_cost_usd DROP NOT NULL` |
| `WEB-023` | `ALTER TABLE supplier_game_mappings ALTER COLUMN supplier_game_code DROP NOT NULL` |
| `WEB-024` | `ALTER TABLE supplier_game_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_game_id INTEGER REFERENCES supplier_catalog_games(id) ON DELETE SET NULL` |
| `WEB-026` | `ALTER TABLE supplier_package_mappings ALTER COLUMN supplier_package_code DROP NOT NULL` |
| `WEB-027` | `ALTER TABLE supplier_package_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-031` | `ALTER TABLE supplier_orders DROP CONSTRAINT IF EXISTS supplier_orders_order_id_key` |
| `WEB-032` | `ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1 CHECK(attempt_number >= 1)` |
| `WEB-041` | `ALTER TABLE game_topup_settings ADD COLUMN IF NOT EXISTS server_input_type TEXT NOT NULL DEFAULT 'text', ADD COLUMN IF NOT EXISTS server_options JSONB NOT NULL DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS server_label TEXT NOT NULL DEFAULT 'Server ID'` |
| `WAL-005` | `ALTER TABLE wallet_deposits DROP CONSTRAINT IF EXISTS wallet_deposits_status_check` |
| `WAL-006` | `ALTER TABLE wallet_deposits ADD CONSTRAINT wallet_deposits_status_check CHECK(status IN ('Pending','Approved','Completed','Rejected'))` |
| `WAL-009` | `ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS request_key TEXT` |
| `WAL-013` | `ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check` |
| `WAL-014` | `ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_transaction_type_check CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))` |
| `PRT-002` | `ALTER TABLE proof_deletion_outbox ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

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

)` |
| `PWI-001` | `supplier_webhook_events` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Processed','Failed'))` |
| `PWI-001` | `supplier_webhook_events` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PWI-001` | `supplier_webhook_events` | `received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PWI-001` | `supplier_webhook_events` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PWI-001` | `supplier_webhook_events` | `processed_at TIMESTAMPTZ` |
| `PWI-001` | `supplier_webhook_events` | `last_error TEXT` |
| `WAL-001` | `wallet_payment_settings` | `payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-001` | `wallet_payment_settings` | `account_name TEXT NOT NULL DEFAULT ''` |
| `WAL-001` | `wallet_payment_settings` | `phone_number TEXT NOT NULL DEFAULT ''` |
| `WAL-001` | `wallet_payment_settings` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-003` | `wallets` | `id SERIAL PRIMARY KEY` |
| `WAL-003` | `wallets` | `customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-003` | `wallets` | `balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0)` |
| `WAL-003` | `wallets` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-004` | `wallet_deposits` | `id SERIAL PRIMARY KEY` |
| `WAL-004` | `wallet_deposits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-004` | `wallet_deposits` | `amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000)` |
| `WAL-004` | `wallet_deposits` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-004` | `wallet_deposits` | `proof_file TEXT NOT NULL` |
| `WAL-004` | `wallet_deposits` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected'))` |
| `WAL-004` | `wallet_deposits` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-004` | `wallet_deposits` | `reviewed_at TIMESTAMPTZ` |
| `WAL-004` | `wallet_deposits` | `rejection_reason TEXT` |
| `WAL-007` | `wallet_transactions` | `id SERIAL PRIMARY KEY` |
| `WAL-007` | `wallet_transactions` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-007` | `wallet_transactions` | `deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id)` |
| `WAL-007` | `wallet_transactions` | `transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT'))` |
| `WAL-007` | `wallet_transactions` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `WAL-007` | `wallet_transactions` | `reference_id TEXT` |
| `WAL-007` | `wallet_transactions` | `description TEXT` |
| `WAL-007` | `wallet_transactions` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-008` | `wallet_withdrawals` | `id SERIAL PRIMARY KEY` |
| `WAL-008` | `wallet_withdrawals` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-008` | `wallet_withdrawals` | `payout_amount BIGINT NOT NULL CHECK(payout_amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0)` |
| `WAL-008` | `wallet_withdrawals` | `total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount)` |
| `WAL-008` | `wallet_withdrawals` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-008` | `wallet_withdrawals` | `account_name TEXT NOT NULL` |
| `WAL-008` | `wallet_withdrawals` | `account_number TEXT NOT NULL` |
| `WAL-008` | `wallet_withdrawals` | `request_key TEXT` |
| `WAL-008` | `wallet_withdrawals` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected'))` |
| `WAL-008` | `wallet_withdrawals` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-008` | `wallet_withdrawals` | `reviewed_at TIMESTAMPTZ` |
| `PRT-001` | `proof_deletion_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-001` | `proof_deletion_outbox` | `source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits'))` |
| `PRT-001` | `proof_deletion_outbox` | `source_record_id BIGINT NOT NULL` |
| `PRT-001` | `proof_deletion_outbox` | `storage_ref TEXT NOT NULL` |
| `PRT-001` | `proof_deletion_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-001` | `proof_deletion_outbox` | `last_error_code TEXT` |
| `PRT-001` | `proof_deletion_outbox` | `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PRT-001` | `proof_deletion_outbox` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PRT-004` | `proof_storage_orphan_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-004` | `proof_storage_orphan_outbox` | `storage_ref TEXT NOT NULL UNIQUE` |
| `PRT-004` | `proof_storage_orphan_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-004` | `proof_storage_orphan_outbox` | `last_error_code TEXT` |
| `PRT-004` | `proof_storage_orphan_outbox` | `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PRT-004` | `proof_storage_orphan_outbox` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `ORF-001` | `order_refund_ledger` | `order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE` |
| `ORF-001` | `order_refund_ledger` | `customer_id INTEGER NOT NULL REFERENCES customers(id)` |
| `ORF-001` | `order_refund_ledger` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `ORF-001` | `order_refund_ledger` | `wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id)` |
| `ORF-001` | `order_refund_ledger` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## Exact source-derived constraint definitions

The following 91 definitions are copied from the 24 frozen `CREATE TABLE` fixture payloads, with whitespace normalized only. They are source-review evidence, not yet the final normalized `pg_catalog` expectations. Preserve each definition's key columns, check expression, FK target, and `ON DELETE` action when writing the immutable readiness manifest.

| Fixture | Relation | Exact column/table constraint fragment |
|---|---|---|
| `WEB-001` | `customer_daily_visits` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-001` | `customer_daily_visits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-001` | `customer_daily_visits` | `UNIQUE(customer_id,visit_date)` |
| `WEB-003` | `store_settings` | `key TEXT PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `id SERIAL PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `code TEXT NOT NULL UNIQUE` |
| `WEB-009` | `supplier_game_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-009` | `supplier_game_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `UNIQUE(provider_id, game_id)` |
| `WEB-009` | `supplier_game_mappings` | `UNIQUE(provider_id, supplier_game_code)` |
| `WEB-010` | `supplier_package_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-010` | `supplier_package_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `UNIQUE(provider_id, package_id)` |
| `WEB-010` | `supplier_package_mappings` | `UNIQUE(provider_id, supplier_package_code)` |
| `WEB-011` | `supplier_catalog_games` | `id SERIAL PRIMARY KEY` |
| `WEB-011` | `supplier_catalog_games` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `id SERIAL PRIMARY KEY` |
| `WEB-013` | `supplier_catalog_packages` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `supplier_game_id INTEGER NOT NULL REFERENCES supplier_catalog_games(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-015` | `supplier_price_history` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-017` | `store_package_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-017` | `store_package_price_history` | `package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL` |
| `WEB-021` | `pricing_settings_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `id SERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-029` | `supplier_orders` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id)` |
| `WEB-029` | `supplier_orders` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `WEB-029` | `supplier_orders` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Submitted','Processing','Completed','Failed','Unknown'))` |
| `WEB-029` | `supplier_orders` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WEB-035` | `customer_order_idempotency` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `idempotency_key TEXT NOT NULL CHECK(char_length(idempotency_key) BETWEEN 16 AND 100)` |
| `WEB-035` | `customer_order_idempotency` | `request_hash TEXT NOT NULL CHECK(char_length(request_hash)=64)` |
| `WEB-035` | `customer_order_idempotency` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `PRIMARY KEY(customer_id,idempotency_key)` |
| `WEB-036` | `supplier_attempt_reconciliations` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-036` | `supplier_attempt_reconciliations` | `supplier_order_id INTEGER NOT NULL UNIQUE REFERENCES supplier_orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `previous_status TEXT NOT NULL CHECK(previous_status='Unknown')` |
| `WEB-036` | `supplier_attempt_reconciliations` | `new_status TEXT NOT NULL CHECK(new_status IN ('Completed','Failed'))` |
| `WEB-036` | `supplier_attempt_reconciliations` | `reason TEXT NOT NULL CHECK(char_length(reason) BETWEEN 10 AND 500)` |
| `WEB-040` | `game_topup_settings` | `game_id INTEGER PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `OUT-001` | `supplier_order_outbox` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `event_type TEXT NOT NULL DEFAULT 'supplier.order.submit' CHECK(event_type = 'supplier.order.submit')` |
| `OUT-001` | `supplier_order_outbox` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `OUT-001` | `supplier_order_outbox` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Completed','Failed','Unknown'))` |
| `OUT-001` | `supplier_order_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `OUT-001` | `supplier_order_outbox` | `max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 20)` |
| `OUT-001` | `supplier_order_outbox` | `CHECK ( (status = 'Processing' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL) OR (status <> 'Processing' AND lease_owner IS NULL AND lease_expires_at IS NULL) )` |
| `PWI-001` | `supplier_webhook_events` | `event_id TEXT PRIMARY KEY` |
| `PWI-001` | `supplier_webhook_events` | `provider_code TEXT NOT NULL DEFAULT 'PACKETUP' CHECK(provider_code = 'PACKETUP')` |
| `PWI-001` | `supplier_webhook_events` | `event_type TEXT NOT NULL CHECK(event_type IN ( 'order.completed','order.partially_completed','order.failed', 'order.review','balance.credited','ping' ))` |
| `PWI-001` | `supplier_webhook_events` | `payload_sha256 TEXT NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}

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

)` |
| `PWI-001` | `supplier_webhook_events` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Processed','Failed'))` |
| `PWI-001` | `supplier_webhook_events` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WAL-001` | `wallet_payment_settings` | `payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-003` | `wallets` | `id SERIAL PRIMARY KEY` |
| `WAL-003` | `wallets` | `customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-003` | `wallets` | `balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0)` |
| `WAL-004` | `wallet_deposits` | `id SERIAL PRIMARY KEY` |
| `WAL-004` | `wallet_deposits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-004` | `wallet_deposits` | `amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000)` |
| `WAL-004` | `wallet_deposits` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-004` | `wallet_deposits` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected'))` |
| `WAL-007` | `wallet_transactions` | `id SERIAL PRIMARY KEY` |
| `WAL-007` | `wallet_transactions` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-007` | `wallet_transactions` | `deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id)` |
| `WAL-007` | `wallet_transactions` | `transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT'))` |
| `WAL-007` | `wallet_transactions` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `id SERIAL PRIMARY KEY` |
| `WAL-008` | `wallet_withdrawals` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-008` | `wallet_withdrawals` | `payout_amount BIGINT NOT NULL CHECK(payout_amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0)` |
| `WAL-008` | `wallet_withdrawals` | `total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount)` |
| `WAL-008` | `wallet_withdrawals` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-008` | `wallet_withdrawals` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected'))` |
| `PRT-001` | `proof_deletion_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-001` | `proof_deletion_outbox` | `source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits'))` |
| `PRT-001` | `proof_deletion_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-001` | `proof_deletion_outbox` | `UNIQUE(source_table,source_record_id,storage_ref)` |
| `PRT-004` | `proof_storage_orphan_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-004` | `proof_storage_orphan_outbox` | `storage_ref TEXT NOT NULL UNIQUE` |
| `PRT-004` | `proof_storage_orphan_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `ORF-001` | `order_refund_ledger` | `order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE` |
| `ORF-001` | `order_refund_ledger` | `customer_id INTEGER NOT NULL REFERENCES customers(id)` |
| `ORF-001` | `order_refund_ledger` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `ORF-001` | `order_refund_ledger` | `wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id)` |

## Exact ALTER TABLE payloads

The following payloads include all 17 source-detected `ALTER TABLE` occurrences, including the conditional numeric-type normalization in WEB-006. Whitespace is normalized; SQL semantics and statement order are unchanged.

| Fixture | Exact source payload |
|---|---|
| `WEB-005` | `ALTER TABLE packages ADD COLUMN IF NOT EXISTS price_usd NUMERIC(18,6)` |
| `WEB-006` | `DO $ BEGIN IF EXISTS ( SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='packages' AND column_name='price_usd' AND (numeric_precision<>18 OR numeric_scale<>6) ) THEN ALTER TABLE packages ALTER COLUMN price_usd TYPE NUMERIC(18,6) USING price_usd::numeric(18,6); END IF; END $` |
| `WEB-019` | `ALTER TABLE store_package_price_history ADD COLUMN IF NOT EXISTS change_source TEXT NOT NULL DEFAULT 'supplier_auto', ADD COLUMN IF NOT EXISTS old_package_title TEXT` |
| `WEB-020` | `ALTER TABLE store_package_price_history ALTER COLUMN old_supplier_cost_usd DROP NOT NULL, ALTER COLUMN new_supplier_cost_usd DROP NOT NULL` |
| `WEB-023` | `ALTER TABLE supplier_game_mappings ALTER COLUMN supplier_game_code DROP NOT NULL` |
| `WEB-024` | `ALTER TABLE supplier_game_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_game_id INTEGER REFERENCES supplier_catalog_games(id) ON DELETE SET NULL` |
| `WEB-026` | `ALTER TABLE supplier_package_mappings ALTER COLUMN supplier_package_code DROP NOT NULL` |
| `WEB-027` | `ALTER TABLE supplier_package_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-031` | `ALTER TABLE supplier_orders DROP CONSTRAINT IF EXISTS supplier_orders_order_id_key` |
| `WEB-032` | `ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1 CHECK(attempt_number >= 1)` |
| `WEB-041` | `ALTER TABLE game_topup_settings ADD COLUMN IF NOT EXISTS server_input_type TEXT NOT NULL DEFAULT 'text', ADD COLUMN IF NOT EXISTS server_options JSONB NOT NULL DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS server_label TEXT NOT NULL DEFAULT 'Server ID'` |
| `WAL-005` | `ALTER TABLE wallet_deposits DROP CONSTRAINT IF EXISTS wallet_deposits_status_check` |
| `WAL-006` | `ALTER TABLE wallet_deposits ADD CONSTRAINT wallet_deposits_status_check CHECK(status IN ('Pending','Approved','Completed','Rejected'))` |
| `WAL-009` | `ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS request_key TEXT` |
| `WAL-013` | `ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check` |
| `WAL-014` | `ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_transaction_type_check CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))` |
| `PRT-002` | `ALTER TABLE proof_deletion_outbox ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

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

)
```

## Exact ALTER TABLE payloads

The following payloads include all 17 source-detected `ALTER TABLE` occurrences, including the conditional numeric-type normalization in WEB-006. Whitespace is normalized; SQL semantics and statement order are unchanged.

| Fixture | Exact source payload |
|---|---|
| `WEB-005` | `ALTER TABLE packages ADD COLUMN IF NOT EXISTS price_usd NUMERIC(18,6)` |
| `WEB-006` | Conditional numeric precision normalization; exact DO payload is in the SQL block below. |
| `WEB-019` | `ALTER TABLE store_package_price_history ADD COLUMN IF NOT EXISTS change_source TEXT NOT NULL DEFAULT 'supplier_auto', ADD COLUMN IF NOT EXISTS old_package_title TEXT` |
| `WEB-020` | `ALTER TABLE store_package_price_history ALTER COLUMN old_supplier_cost_usd DROP NOT NULL, ALTER COLUMN new_supplier_cost_usd DROP NOT NULL` |
| `WEB-023` | `ALTER TABLE supplier_game_mappings ALTER COLUMN supplier_game_code DROP NOT NULL` |
| `WEB-024` | `ALTER TABLE supplier_game_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_game_id INTEGER REFERENCES supplier_catalog_games(id) ON DELETE SET NULL` |
| `WEB-026` | `ALTER TABLE supplier_package_mappings ALTER COLUMN supplier_package_code DROP NOT NULL` |
| `WEB-027` | `ALTER TABLE supplier_package_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-031` | `ALTER TABLE supplier_orders DROP CONSTRAINT IF EXISTS supplier_orders_order_id_key` |
| `WEB-032` | `ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1 CHECK(attempt_number >= 1)` |
| `WEB-041` | `ALTER TABLE game_topup_settings ADD COLUMN IF NOT EXISTS server_input_type TEXT NOT NULL DEFAULT 'text', ADD COLUMN IF NOT EXISTS server_options JSONB NOT NULL DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS server_label TEXT NOT NULL DEFAULT 'Server ID'` |
| `WAL-005` | `ALTER TABLE wallet_deposits DROP CONSTRAINT IF EXISTS wallet_deposits_status_check` |
| `WAL-006` | `ALTER TABLE wallet_deposits ADD CONSTRAINT wallet_deposits_status_check CHECK(status IN ('Pending','Approved','Completed','Rejected'))` |
| `WAL-009` | `ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS request_key TEXT` |
| `WAL-013` | `ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check` |
| `WAL-014` | `ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_transaction_type_check CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))` |
| `PRT-002` | `ALTER TABLE proof_deletion_outbox ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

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

)` |
| `PWI-001` | `supplier_webhook_events` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Processed','Failed'))` |
| `PWI-001` | `supplier_webhook_events` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PWI-001` | `supplier_webhook_events` | `received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PWI-001` | `supplier_webhook_events` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PWI-001` | `supplier_webhook_events` | `processed_at TIMESTAMPTZ` |
| `PWI-001` | `supplier_webhook_events` | `last_error TEXT` |
| `WAL-001` | `wallet_payment_settings` | `payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-001` | `wallet_payment_settings` | `account_name TEXT NOT NULL DEFAULT ''` |
| `WAL-001` | `wallet_payment_settings` | `phone_number TEXT NOT NULL DEFAULT ''` |
| `WAL-001` | `wallet_payment_settings` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-003` | `wallets` | `id SERIAL PRIMARY KEY` |
| `WAL-003` | `wallets` | `customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-003` | `wallets` | `balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0)` |
| `WAL-003` | `wallets` | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-004` | `wallet_deposits` | `id SERIAL PRIMARY KEY` |
| `WAL-004` | `wallet_deposits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-004` | `wallet_deposits` | `amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000)` |
| `WAL-004` | `wallet_deposits` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-004` | `wallet_deposits` | `proof_file TEXT NOT NULL` |
| `WAL-004` | `wallet_deposits` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected'))` |
| `WAL-004` | `wallet_deposits` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-004` | `wallet_deposits` | `reviewed_at TIMESTAMPTZ` |
| `WAL-004` | `wallet_deposits` | `rejection_reason TEXT` |
| `WAL-007` | `wallet_transactions` | `id SERIAL PRIMARY KEY` |
| `WAL-007` | `wallet_transactions` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-007` | `wallet_transactions` | `deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id)` |
| `WAL-007` | `wallet_transactions` | `transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT'))` |
| `WAL-007` | `wallet_transactions` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `WAL-007` | `wallet_transactions` | `reference_id TEXT` |
| `WAL-007` | `wallet_transactions` | `description TEXT` |
| `WAL-007` | `wallet_transactions` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-008` | `wallet_withdrawals` | `id SERIAL PRIMARY KEY` |
| `WAL-008` | `wallet_withdrawals` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-008` | `wallet_withdrawals` | `payout_amount BIGINT NOT NULL CHECK(payout_amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0)` |
| `WAL-008` | `wallet_withdrawals` | `total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount)` |
| `WAL-008` | `wallet_withdrawals` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-008` | `wallet_withdrawals` | `account_name TEXT NOT NULL` |
| `WAL-008` | `wallet_withdrawals` | `account_number TEXT NOT NULL` |
| `WAL-008` | `wallet_withdrawals` | `request_key TEXT` |
| `WAL-008` | `wallet_withdrawals` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected'))` |
| `WAL-008` | `wallet_withdrawals` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `WAL-008` | `wallet_withdrawals` | `reviewed_at TIMESTAMPTZ` |
| `PRT-001` | `proof_deletion_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-001` | `proof_deletion_outbox` | `source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits'))` |
| `PRT-001` | `proof_deletion_outbox` | `source_record_id BIGINT NOT NULL` |
| `PRT-001` | `proof_deletion_outbox` | `storage_ref TEXT NOT NULL` |
| `PRT-001` | `proof_deletion_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-001` | `proof_deletion_outbox` | `last_error_code TEXT` |
| `PRT-001` | `proof_deletion_outbox` | `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PRT-001` | `proof_deletion_outbox` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PRT-004` | `proof_storage_orphan_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-004` | `proof_storage_orphan_outbox` | `storage_ref TEXT NOT NULL UNIQUE` |
| `PRT-004` | `proof_storage_orphan_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-004` | `proof_storage_orphan_outbox` | `last_error_code TEXT` |
| `PRT-004` | `proof_storage_orphan_outbox` | `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `PRT-004` | `proof_storage_orphan_outbox` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `ORF-001` | `order_refund_ledger` | `order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE` |
| `ORF-001` | `order_refund_ledger` | `customer_id INTEGER NOT NULL REFERENCES customers(id)` |
| `ORF-001` | `order_refund_ledger` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `ORF-001` | `order_refund_ledger` | `wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id)` |
| `ORF-001` | `order_refund_ledger` | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## Exact source-derived constraint definitions

The following 91 definitions are copied from the 24 frozen `CREATE TABLE` fixture payloads, with whitespace normalized only. They are source-review evidence, not yet the final normalized `pg_catalog` expectations. Preserve each definition's key columns, check expression, FK target, and `ON DELETE` action when writing the immutable readiness manifest.

| Fixture | Relation | Exact column/table constraint fragment |
|---|---|---|
| `WEB-001` | `customer_daily_visits` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-001` | `customer_daily_visits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-001` | `customer_daily_visits` | `UNIQUE(customer_id,visit_date)` |
| `WEB-003` | `store_settings` | `key TEXT PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `id SERIAL PRIMARY KEY` |
| `WEB-008` | `supplier_providers` | `code TEXT NOT NULL UNIQUE` |
| `WEB-009` | `supplier_game_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-009` | `supplier_game_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE` |
| `WEB-009` | `supplier_game_mappings` | `UNIQUE(provider_id, game_id)` |
| `WEB-009` | `supplier_game_mappings` | `UNIQUE(provider_id, supplier_game_code)` |
| `WEB-010` | `supplier_package_mappings` | `id SERIAL PRIMARY KEY` |
| `WEB-010` | `supplier_package_mappings` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE` |
| `WEB-010` | `supplier_package_mappings` | `UNIQUE(provider_id, package_id)` |
| `WEB-010` | `supplier_package_mappings` | `UNIQUE(provider_id, supplier_package_code)` |
| `WEB-011` | `supplier_catalog_games` | `id SERIAL PRIMARY KEY` |
| `WEB-011` | `supplier_catalog_games` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `id SERIAL PRIMARY KEY` |
| `WEB-013` | `supplier_catalog_packages` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-013` | `supplier_catalog_packages` | `supplier_game_id INTEGER NOT NULL REFERENCES supplier_catalog_games(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-015` | `supplier_price_history` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id) ON DELETE CASCADE` |
| `WEB-015` | `supplier_price_history` | `supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-017` | `store_package_price_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-017` | `store_package_price_history` | `package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL` |
| `WEB-021` | `pricing_settings_history` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `id SERIAL PRIMARY KEY` |
| `WEB-029` | `supplier_orders` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-029` | `supplier_orders` | `provider_id INTEGER NOT NULL REFERENCES supplier_providers(id)` |
| `WEB-029` | `supplier_orders` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `WEB-029` | `supplier_orders` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Submitted','Processing','Completed','Failed','Unknown'))` |
| `WEB-029` | `supplier_orders` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WEB-035` | `customer_order_idempotency` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `idempotency_key TEXT NOT NULL CHECK(char_length(idempotency_key) BETWEEN 16 AND 100)` |
| `WEB-035` | `customer_order_idempotency` | `request_hash TEXT NOT NULL CHECK(char_length(request_hash)=64)` |
| `WEB-035` | `customer_order_idempotency` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-035` | `customer_order_idempotency` | `PRIMARY KEY(customer_id,idempotency_key)` |
| `WEB-036` | `supplier_attempt_reconciliations` | `id BIGSERIAL PRIMARY KEY` |
| `WEB-036` | `supplier_attempt_reconciliations` | `supplier_order_id INTEGER NOT NULL UNIQUE REFERENCES supplier_orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE` |
| `WEB-036` | `supplier_attempt_reconciliations` | `previous_status TEXT NOT NULL CHECK(previous_status='Unknown')` |
| `WEB-036` | `supplier_attempt_reconciliations` | `new_status TEXT NOT NULL CHECK(new_status IN ('Completed','Failed'))` |
| `WEB-036` | `supplier_attempt_reconciliations` | `reason TEXT NOT NULL CHECK(char_length(reason) BETWEEN 10 AND 500)` |
| `WEB-040` | `game_topup_settings` | `game_id INTEGER PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `OUT-001` | `supplier_order_outbox` | `order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE` |
| `OUT-001` | `supplier_order_outbox` | `event_type TEXT NOT NULL DEFAULT 'supplier.order.submit' CHECK(event_type = 'supplier.order.submit')` |
| `OUT-001` | `supplier_order_outbox` | `idempotency_key TEXT NOT NULL UNIQUE` |
| `OUT-001` | `supplier_order_outbox` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Completed','Failed','Unknown'))` |
| `OUT-001` | `supplier_order_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `OUT-001` | `supplier_order_outbox` | `max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 20)` |
| `OUT-001` | `supplier_order_outbox` | `CHECK ( (status = 'Processing' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL) OR (status <> 'Processing' AND lease_owner IS NULL AND lease_expires_at IS NULL) )` |
| `PWI-001` | `supplier_webhook_events` | `event_id TEXT PRIMARY KEY` |
| `PWI-001` | `supplier_webhook_events` | `provider_code TEXT NOT NULL DEFAULT 'PACKETUP' CHECK(provider_code = 'PACKETUP')` |
| `PWI-001` | `supplier_webhook_events` | `event_type TEXT NOT NULL CHECK(event_type IN ( 'order.completed','order.partially_completed','order.failed', 'order.review','balance.credited','ping' ))` |
| `PWI-001` | `supplier_webhook_events` | `payload_sha256 TEXT NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}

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

)` |
| `PWI-001` | `supplier_webhook_events` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Processing','Processed','Failed'))` |
| `PWI-001` | `supplier_webhook_events` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `WAL-001` | `wallet_payment_settings` | `payment_method TEXT PRIMARY KEY CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-003` | `wallets` | `id SERIAL PRIMARY KEY` |
| `WAL-003` | `wallets` | `customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-003` | `wallets` | `balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0)` |
| `WAL-004` | `wallet_deposits` | `id SERIAL PRIMARY KEY` |
| `WAL-004` | `wallet_deposits` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-004` | `wallet_deposits` | `amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000)` |
| `WAL-004` | `wallet_deposits` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-004` | `wallet_deposits` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected'))` |
| `WAL-007` | `wallet_transactions` | `id SERIAL PRIMARY KEY` |
| `WAL-007` | `wallet_transactions` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-007` | `wallet_transactions` | `deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id)` |
| `WAL-007` | `wallet_transactions` | `transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT'))` |
| `WAL-007` | `wallet_transactions` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `id SERIAL PRIMARY KEY` |
| `WAL-008` | `wallet_withdrawals` | `customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE` |
| `WAL-008` | `wallet_withdrawals` | `payout_amount BIGINT NOT NULL CHECK(payout_amount > 0)` |
| `WAL-008` | `wallet_withdrawals` | `fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0)` |
| `WAL-008` | `wallet_withdrawals` | `total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount)` |
| `WAL-008` | `wallet_withdrawals` | `payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay'))` |
| `WAL-008` | `wallet_withdrawals` | `status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected'))` |
| `PRT-001` | `proof_deletion_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-001` | `proof_deletion_outbox` | `source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits'))` |
| `PRT-001` | `proof_deletion_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `PRT-001` | `proof_deletion_outbox` | `UNIQUE(source_table,source_record_id,storage_ref)` |
| `PRT-004` | `proof_storage_orphan_outbox` | `id BIGSERIAL PRIMARY KEY` |
| `PRT-004` | `proof_storage_orphan_outbox` | `storage_ref TEXT NOT NULL UNIQUE` |
| `PRT-004` | `proof_storage_orphan_outbox` | `attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)` |
| `ORF-001` | `order_refund_ledger` | `order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE` |
| `ORF-001` | `order_refund_ledger` | `customer_id INTEGER NOT NULL REFERENCES customers(id)` |
| `ORF-001` | `order_refund_ledger` | `amount BIGINT NOT NULL CHECK(amount > 0)` |
| `ORF-001` | `order_refund_ledger` | `wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id)` |

## Exact ALTER TABLE payloads

The following payloads include all 17 source-detected `ALTER TABLE` occurrences, including the conditional numeric-type normalization in WEB-006. Whitespace is normalized; SQL semantics and statement order are unchanged.

| Fixture | Exact source payload |
|---|---|
| `WEB-005` | `ALTER TABLE packages ADD COLUMN IF NOT EXISTS price_usd NUMERIC(18,6)` |
| `WEB-006` | `DO $ BEGIN IF EXISTS ( SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='packages' AND column_name='price_usd' AND (numeric_precision<>18 OR numeric_scale<>6) ) THEN ALTER TABLE packages ALTER COLUMN price_usd TYPE NUMERIC(18,6) USING price_usd::numeric(18,6); END IF; END $` |
| `WEB-019` | `ALTER TABLE store_package_price_history ADD COLUMN IF NOT EXISTS change_source TEXT NOT NULL DEFAULT 'supplier_auto', ADD COLUMN IF NOT EXISTS old_package_title TEXT` |
| `WEB-020` | `ALTER TABLE store_package_price_history ALTER COLUMN old_supplier_cost_usd DROP NOT NULL, ALTER COLUMN new_supplier_cost_usd DROP NOT NULL` |
| `WEB-023` | `ALTER TABLE supplier_game_mappings ALTER COLUMN supplier_game_code DROP NOT NULL` |
| `WEB-024` | `ALTER TABLE supplier_game_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_game_id INTEGER REFERENCES supplier_catalog_games(id) ON DELETE SET NULL` |
| `WEB-026` | `ALTER TABLE supplier_package_mappings ALTER COLUMN supplier_package_code DROP NOT NULL` |
| `WEB-027` | `ALTER TABLE supplier_package_mappings ADD COLUMN IF NOT EXISTS supplier_catalog_package_id INTEGER REFERENCES supplier_catalog_packages(id) ON DELETE SET NULL` |
| `WEB-031` | `ALTER TABLE supplier_orders DROP CONSTRAINT IF EXISTS supplier_orders_order_id_key` |
| `WEB-032` | `ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1 CHECK(attempt_number >= 1)` |
| `WEB-041` | `ALTER TABLE game_topup_settings ADD COLUMN IF NOT EXISTS server_input_type TEXT NOT NULL DEFAULT 'text', ADD COLUMN IF NOT EXISTS server_options JSONB NOT NULL DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS server_label TEXT NOT NULL DEFAULT 'Server ID'` |
| `WAL-005` | `ALTER TABLE wallet_deposits DROP CONSTRAINT IF EXISTS wallet_deposits_status_check` |
| `WAL-006` | `ALTER TABLE wallet_deposits ADD CONSTRAINT wallet_deposits_status_check CHECK(status IN ('Pending','Approved','Completed','Rejected'))` |
| `WAL-009` | `ALTER TABLE wallet_withdrawals ADD COLUMN IF NOT EXISTS request_key TEXT` |
| `WAL-013` | `ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check` |
| `WAL-014` | `ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_transaction_type_check CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'))` |
| `PRT-002` | `ALTER TABLE proof_deletion_outbox ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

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


## Machine-readable source candidate (review only)

`tests/fixtures/readiness-schema-catalog-candidate.json` now captures the source-derived review input in machine-readable form. Its regression test proves exact coverage of all 70 fixture IDs and exact SQL parity for every extracted column definition, constraint fragment, explicit index, ALTER TABLE payload, and remaining seed/data statement.

Candidate totals: 24 CREATE TABLE relations, 180 CREATE TABLE column definitions, 91 source constraint fragments, 23 explicit CREATE INDEX statements, 17 ALTER TABLE occurrences, and 6 remaining seed/data statements.

This artifact deliberately retains raw source definitions and does not pretend to be final PostgreSQL catalog expectations. In particular, ALTER TABLE effects must be folded into final column/constraint/index state, serial/sequence dependencies must be reviewed, and baseline tables/session schema/data invariants still require independent review. It is not imported by runtime code and must not be used to authorize migration apply or startup readiness.

The machine-readable candidate also records a provisional 70-entry `executionOrder` array with explicit helper/inline interleaving boundaries. It is regression-checked for complete unique fixture coverage and the known outbox → order/reconciliation → webhook → provider seed → wallet → proof-retention → refund-ledger → game-top-up sequence. This reconstructed order is review input only; re-verify it against the exact startup source before freezing migration version IDs.

## Sequence and ownership metadata

Every `SERIAL`, `BIGSERIAL`, or `SMALLSERIAL` column in the source-derived catalog implies a PostgreSQL sequence dependency. Readiness must verify the owned sequence exists and is attached to the expected relation/column, and must compare its integer type, start/increment/min/max/cache values, cycle flag, and ownership dependency type. The isolated `catalog-probes.js` helper now includes this `pg_sequence`/`pg_depend` probe. Sequence names and options still require explicit review in the final frozen catalog; do not assume a serial declaration alone proves that an existing table has the expected owned sequence.

Source fixture parsing identifies **18 SERIAL/BIGSERIAL-owned sequence candidates** across the 24 migration-owned relations. Their provisional names, declared integer widths, default start/increment/cache/cycle values, ownership type, and originating fixture IDs are recorded in `tests/fixtures/readiness-schema-catalog-candidate.json`. A regression test derives this list from the frozen CREATE TABLE definitions; PostgreSQL integration now changes a sequence increment and confirms catalog readiness detects the drift. The final expected sequence catalog still requires independent review against actual PostgreSQL semantics.

Column probes also compare collation identity (schema/name), provider, and determinism, while requiring an explicit null collation for non-collatable types. This is important for text/varchar fields and the session adapter's explicitly collated `sid` column; type/nullability checks alone are insufficient.

The session adapter schema now has a separate deeply frozen runtime catalog descriptor in `src/db/migrations/session-store-catalog.js`. It specifies the three columns, explicit default collation on `sid`, primary-key constraint, expiry index, and absence of owned sequences. The disposable PostgreSQL session migration integration test invokes this descriptor through the SELECT-only query wrapper after running the same caller-owned schema callback. This keeps the session relation distinct from the 24 startup-fixture relations while making its schema expectation executable.


## Reviewed execution order and external baseline dependencies

A direct second pass against `server.pg.js` `start()` and the exact helper callback arrays in `legacy-helper-callbacks.js` has now verified the complete 70-fixture interleaving recorded in the candidate artifact. The order preserves inline WEB statements, supplier outbox callback, PacketUP inbox callback, provider seed, wallet callback, proof-retention callback, refund-ledger callback, and final game-top-up statements. The wallet helper's transaction-scoped advisory lock `pg_advisory_xact_lock(74125,1)` remains before its 16 captured WAL statements. The candidate now records the reviewed source ref and a regression test locks the complete 70-entry order, not just selected boundaries.

The candidate also explicitly lists the four external baseline FK targets: `customers(id)`, `games(id)`, `packages(id)`, and `orders(id)`. This is only a dependency inventory derived from source FK declarations. It does **not** establish the complete baseline relation definitions, types, constraints, indexes, data distributions, or invariants in an actual database. Those expectations must be independently reviewed and added to the final runtime catalog; no live schema was inspected.


## PostgreSQL 16 replayed final catalog

The existing disposable fixture-replay integration test now snapshots the final `pg_catalog` state after replaying all 70 historical SQL payloads in the reviewed order. The generated review artifact is `tests/fixtures/readiness-schema-catalog-replayed.json`. It records **24 relations, 188 final columns, 18 owned sequences, 103 constraints, and 63 indexes**. The replay test compares the complete live disposable catalog against this frozen snapshot and then passes the frozen snapshot through the SELECT-only catalog verifier.

The final column count is 188, not the original 180 CREATE TABLE column fragments: the replay incorporates ALTER effects. It confirms that WEB-019, WEB-024, WEB-027, WEB-032, and WEB-041 add eight columns to the 24 migration-owned relations. WAL-009's `request_key` and PRT-002's `next_attempt_at` are already present in their earlier CREATE TABLE payloads, so those two later `ADD COLUMN IF NOT EXISTS` statements are no-ops on a clean replay. The candidate artifact records these effects explicitly.

This replay is isolated to a temporary PostgreSQL 16 schema with minimal baseline FK target stubs. The resulting snapshot is a source-derived review artifact, **not evidence of the actual staging or production schema**, and is not yet approved as the runtime readiness authority. The four baseline relations' complete definitions and live data invariants remain outside this snapshot.

The replay snapshot is now copied into `src/db/migrations/startup-schema-catalog-candidate.json` and exposed through a deeply frozen `startup-schema-catalog-candidate.js` module. Its verifier reuses the isolated catalog probe. Unit tests assert the candidate is immutable and has the replayed relation/column/sequence/constraint/index totals; the disposable replay test checks byte-structured equality between PostgreSQL's actual replay metadata and both checked-in snapshots. The module name and docs intentionally retain **candidate** status: it is not yet included in a migration manifest or called by web/worker startup.


The candidate verifier is now composed with `src/db/migrations/baseline-probes.js`. Its static SELECT checks that all four external baseline relations exist as permanent/unlogged tables and each has a non-null `id` column backed by a valid, ready, live, non-partial, non-expression single-column unique index. This proves the minimum referenced-key prerequisite without pretending to describe every baseline column. Unit and disposable PostgreSQL tests cover missing relations and missing unique keys through the read-only wrapper. Full baseline table definitions and business-data invariants remain unverified.


The candidate verifier now also invokes `src/db/migrations/data-invariants.js` after baseline and catalog checks. Its single bounded SELECT binds the requested schema to `current_schema()` before reading unqualified relations, returns only booleans, and requires: both pricing settings keys exist; all three supplier provider slots exist (without asserting their mutable `enabled` state); KBZPay and WavePay settings exist; every package has a non-null `price_usd`; and every existing game has a `game_topup_settings` row. Unit tests require literal booleans. The full PostgreSQL fixture replay now removes/restores representative price, payment-method, and per-game settings rows to prove each drift fails readiness. These checks validate required seed/backfill presence only; they do not expose row contents or certify every business-data invariant.
