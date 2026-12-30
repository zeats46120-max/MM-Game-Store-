# Legacy schema reconciliation test matrix

Date: 2026-12-29
Branch: `feat/mmgs-versioned-migration-runner-v1`
Status: **design and disposable-fixture plan only**. No startup SQL is changed and no live database is read or modified.

## Safety contract

- All tests use synthetic rows and a loopback-only disposable PostgreSQL database.
- Never run the fixtures against Neon Staging, Neon Production, Render, or a database containing customer/payment records.
- Do not change the current startup migration behavior until the fixtures, business semantics, and owner review are complete.
- Do not delete, overwrite, or silently coalesce historical financial values.
- Keep the catalog empty; supplier tests must not call external providers.

## A. Supplier attempt history

### Source behavior being reconciled

Current startup code:
1. Conditionally drops legacy constraint `supplier_orders_order_id_key`.
2. Adds `attempt_number INTEGER NOT NULL DEFAULT 1 CHECK (attempt_number >= 1)`.
3. Creates unique index `supplier_orders_order_attempt_unique` on `(order_id, attempt_number)`.
4. Creates history index `supplier_orders_order_history_idx` on `(order_id, id DESC)`.

A legacy database with multiple supplier rows for one `order_id` will receive the same default attempt number for every old row. Creating the unique index can then fail. The current source does not define a historical attempt-number backfill.

### Required synthetic fixture cases

| Case | Initial shape | Required assertion |
|---|---|---|
| S0 | One supplier row per order; legacy unique constraint present | Constraint transition preserves all rows and references |
| S1 | Two historical rows for one order; old unique constraint absent | Preflight detects collision before unique index creation; no row is modified |
| S2 | Several rows with equal `created_at` | Ordering is deterministic only with a documented tie-breaker; do not infer attempt chronology |
| S3 | Multiple orders, mixed provider/status/reference values | All source values, IDs, and timestamps remain unchanged |
| S4 | Partially upgraded schema with `attempt_number` already present | Validate existing values and uniqueness; never reset them to 1 |
| S5 | Invalid values (0, NULL if nullable legacy shape, duplicate attempt numbers) | Fail closed with row identifiers/counts, without exposing provider secrets |

### Backfill decision gate

Do not implement a production backfill until the owner confirms what defines chronological attempt order. Candidate evidence to inspect in synthetic fixtures includes `created_at`, row ID, provider request/reference metadata, and reconciliation records. A stable SQL ordering alone is not proof of real-world attempt chronology.

Once semantics are approved, the future migration must:
- preflight and report per-order collision counts;
- compute and persist an explicit mapping from supplier row ID to assigned attempt number;
- assert every original row remains and every `(order_id, attempt_number)` pair is unique;
- verify provider/status/reference/response metadata and timestamps are unchanged;
- apply DDL, backfill, and constraints atomically where PostgreSQL permits;
- provide a rollback/repair procedure that does not discard rows.

## B. Wallet withdrawal legacy column reconciliation

### Source behavior being reconciled

Startup renames these columns only when the old column exists and the new one does not:
- `amount` → `payout_amount`
- `held_amount` → `total_debit`
- `phone_number` → `account_number`

If both columns exist, the current code leaves both and continues. A destination column that is NULL or divergent can therefore hide a populated legacy value from current application queries.

### Required synthetic fixture matrix

Run each pair independently, then run all three together:

| Case | Legacy column | Destination column | Expected preflight |
|---|---|---|---|
| W0 | only old column | absent | Rename is eligible; value and type preserved |
| W1 | absent | only new column | No-op; value preserved |
| W2 | populated | same populated value | Report dual-column state; do not drop either column automatically |
| W3 | populated | different populated value | Hard failure; preserve both values |
| W4 | populated | NULL | Hard failure; do not silently copy or hide value |
| W5 | NULL | populated | Hard failure pending explicit reconciliation policy |
| W6 | NULL | NULL | Report ambiguous dual-column state; no destructive action |
| W7 | mixed values across multiple rows | mixed | Report conflicting row IDs and counts; do not partially update |

For every case assert:
- row count and primary keys are unchanged;
- original and destination values remain byte/value identical to the preflight snapshot;
- wallet balances, withdrawal status, fee, account/payment metadata, and ledger references are untouched;
- no implicit cast, rounding, truncation, or default is introduced.

### Decision gate

Cases W2–W7 require an owner-approved reconciliation policy before any automated data merge. Even equal columns should not be dropped by a generic migration without explicit review and a verified backup/rollback plan. A safe initial implementation should detect ambiguity and stop before altering the table.

## C. Disposable CI requirements

- Use a new database named exactly `customer_order_legacy_reconciliation_test`, created on the local CI PostgreSQL service.
- Enforce loopback host and exact database name inside the script before connecting.
- Use synthetic IDs and `.invalid` emails; never copy staging rows.
- Emit only case names, row counts, and synthetic row IDs. Do not print connection strings or secrets.
- Verify failed preflight leaves schema fingerprint and row snapshots unchanged.
- Verify passing cases preserve IDs, row counts, foreign keys, and all non-target fields.
- Include a cleanup path that terminates the app/child process and closes PostgreSQL clients even after failure.

## D. Current completion status

- Source-level hazard identified for supplier attempt numbering.
- Source-level hazard identified for dual legacy/destination wallet columns.
- A fail-closed PostgreSQL preflight fixture is implemented in `scripts/legacy-schema-preflight.js` and `scripts/ci-legacy-schema-preflight-postgres.js`. Exact-head MR !28 pipeline `3262190447` (commit `7e66e24c9dfa42c2d1b982389956830736b1fac0`) ran this fixture on the Termux ARM64 runner and reported **5/5 PASS**. Coverage includes duplicate supplier history with and without `attempt_number`, single-row history, distinct attempt numbers, legacy-only/destination-only withdrawal columns, and dual-column fixtures containing both equal and divergent values. This is partial matrix coverage; the full S2/S3/S5 supplier cases and each individual W2-W7 wallet combination remain unverified.
- Existing-schema CI tests legacy withdrawal queue behavior and full refund semantics. The separate PostgreSQL preflight fixture now exercises a dual-column conflict shape and proves values remain unchanged on rejection; it does not yet cover every W2-W7 combination.
- Existing migration-engine legacy fixture remains a narrow runner compatibility test, not a full application schema migration.
- This matrix is documentation only; it is not an executable migration or authorization to change Staging.
