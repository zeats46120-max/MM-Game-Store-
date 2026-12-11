# Migration manifest candidate map

Date: 2026-12-11
Reviewed branch: `feat/explicit-startup-migration-gate`
Status: candidate grouping only — NOT approved or frozen.

This map was produced by comparing the ordered 42 web SQL fixture records with the 28 helper SQL fixture records and the current startup source order. It maps all 70 captured SQL payload IDs exactly once. It does not claim that grouping is operationally safe for a live database. The candidate versions below intentionally remain provisional until independent source review, schema preflight design, and disposable-PostgreSQL tests pass.

At the time this candidate map was first generated, no database was connected and no SQL was executed. Subsequent PostgreSQL CI work has replayed the captured fixtures only inside disposable test schemas; no staging or production database has been accessed or changed.

## Fixture coverage

- Web startup SQL: `WEB-001` through `WEB-042` (42 payloads), in `globalOrdinal` order.
- Helper SQL: `OUT-001`–`OUT-003` (supplier outbox), `PWI-001`–`PWI-002` (PacketUP inbox), `WAL-001`–`WAL-016` (wallet), `PRT-001`–`PRT-005` (proof retention), and `ORF-001`–`ORF-002` (refund ledger).
- Total: 70 payloads. The existing fixture parity tests remain the authority for exact SQL bytes, byte lengths, SHA-256 digests, source Git blob identity, and interpolation values.
- The helper fixture records are not interleaved into the web globalOrdinal sequence; their placement follows the explicit helper calls in `server.pg.js`.

## Candidate ordered migration map

| Candidate version | Name | Exact fixture IDs | Boundary / review note |
|---:|---|---|---|
| 1 | customer-daily-visits | WEB-001–WEB-002 | Table + date index; FK requires baseline `customers`. |
| 2 | store-pricing-settings | WEB-003–WEB-004 | Settings table + default seed; preserve `ON CONFLICT DO NOTHING`. |
| 3 | package-usd-price-normalization | WEB-005–WEB-007 | Add column, conditional numeric type conversion, null-only backfill. High-impact preflight required; do not batch blindly on live data. |
| 4 | supplier-provider-and-store-mappings | WEB-008–WEB-010 | Provider, game mapping, package mapping base tables. |
| 5 | supplier-catalog-games | WEB-011–WEB-012 | Catalog games table + partial unique code index. |
| 6 | supplier-catalog-packages | WEB-013–WEB-014 | Catalog packages table + partial unique code index. |
| 7 | supplier-price-history | WEB-015–WEB-016 | Cost history table + package history index. |
| 8 | store-package-price-history | WEB-017–WEB-020 | History table/index plus additive columns and nullability change. |
| 9 | pricing-settings-history | WEB-021–WEB-022 | Settings history table + index. |
| 10 | supplier-game-catalog-link | WEB-023–WEB-025 | Nullable supplier code, catalog FK, lookup index. |
| 11 | supplier-package-catalog-link | WEB-026–WEB-028 | Nullable supplier code, catalog FK, lookup index. |
| 12 | supplier-orders-attempt-history | WEB-029–WEB-034 | Base table/index, removal of old one-order constraint, attempt number, unique order-attempt index, history index. Requires legacy duplicate/preflight checks. |
| 13 | supplier-order-outbox | OUT-001–OUT-003 | Existing helper transaction must become runner-owned; resolve `DEFAULT_MAX_ATTEMPTS` to the captured value 5 in canonical payload. |
| 14 | customer-order-idempotency-and-reconciliation | WEB-035–WEB-037 | Idempotency table, reconciliation table, order index. |
| 15 | packetup-webhook-inbox | PWI-001–PWI-002 | Schema only; no webhook execution or supplier API call. |
| 16 | supplier-package-mapping-index | WEB-038 | Standalone index payload; preserve exact index definition. |
| 17 | supplier-provider-disabled-seed | WEB-039 | Insert missing HEXZ/PACKETUP/IMOTOP placeholders with `base_url=NULL` and `enabled=FALSE`; `ON CONFLICT(code) DO NOTHING` intentionally leaves existing provider rows unchanged. This does not disable already-existing providers. No credentials or external calls. |
| 18 | wallet-schema-and-payment-method-seed | WAL-001–WAL-016 | The payload-only manifest must prepend the exact checksummed `SELECT pg_advisory_xact_lock(74125,1)` statement after runner `BEGIN` and before WAL-001; this lock invariant is separate from the 70 historical DDL/DML fixture IDs. Preserve same-client ordering, legacy data, and seed semantics. |
| 19 | proof-retention-outboxes | PRT-001–PRT-005 | Schema only. Must not schedule cleanup, drain outboxes, delete local files, or delete R2 objects. |
| 20 | order-refund-ledger-backfill | ORF-001–ORF-002 | Table + legacy ledger backfill in one transaction; must not credit wallets or call operational refund logic. |
| 21 | game-topup-settings | WEB-040–WEB-042 | Table, additive columns, seed existing games with `ON CONFLICT DO NOTHING`. |

## Why this is not frozen

1. The previous runner contract's 17-group outline is coarser than this 21-unit fixture map. This map splits logically distinct operations to make exact payload ownership and failure recovery visible; an independent reviewer must decide whether any adjacent units can safely be combined without changing historical ordering or recovery semantics.
2. The inline startup statements historically run as separate `pool.query` operations. Candidate grouping changes failure atomicity unless the migration is proven and intentionally approved as one unit. Do not assume grouping is safe just because PostgreSQL supports transactional DDL.
3. Candidate 3 can rewrite/convert data and needs a read-only staging preflight plan covering row counts, null distribution, current column type, lock duration, and rollback/storage impact.
4. Candidate 12 drops an old uniqueness constraint and adds a new attempt model. It needs duplicate/order-state checks and explicit legacy compatibility tests.
5. Candidates 13, 15, 18, 19, and 20 need helper extraction to caller-owned transaction clients. The callback must not create/release connections or issue transaction control.
6. Proof retention and refund backfill are separate from runtime cleanup and wallet refund operations. No operational side effects may leak into migration callbacks.
7. The readiness inventory must be cross-checked against each candidate's exact postconditions; an index/table count alone is not sufficient proof.
8. The advisory-lock audit remains partial. Do not assign the migration runner's session lock key until every direct and indirect lock path is audited and independently reviewed.

## Required next gates

- [x] Verify each of the 70 fixture IDs appears exactly once in this map and that no unclassified fixture exists; `tests/migration-candidate-map.test.js` compares the expanded 21-unit map against the replay candidate order, both captured fixture catalogs, inline global ordinals, helper source order, and the ordered migration call anchors in `server.pg.js`.
- [x] Add a regression test for WEB-039: only the three named provider placeholders are inserted with `NULL` base URLs and `enabled=FALSE`; conflicts do nothing and do not overwrite existing provider configuration.
- [ ] Independent reviewer confirms source order, dependencies, transaction boundaries, and candidate grouping.
- [ ] For each candidate, define a deterministic checksum over canonical SQL bytes plus version/name/transaction mode.
- [x] Draft a source-derived per-unit postcondition review matrix for all 21 provisional units; `docs/MIGRATION-POSTCONDITION-CANDIDATE-MATRIX.md` is checked by `tests/migration-postcondition-matrix.test.js` for exact 70-fixture coverage. This is a review checklist only, not executable callbacks or intermediate-boundary proof.
- [ ] Bind read-only readiness probes to exact manifest versions and postconditions.
- [x] Implement isolated caller-owned-client helper callbacks for all five helper groups without changing SQL payload bytes; exact fixture parity is tested. They are not yet wired into the migration runner or application startup.
- [x] Add disposable-PostgreSQL full catalog snapshots at each of the 21 candidate-unit boundaries. The test compares every cumulative migration-owned relation (24 total, excluding four synthetic baseline relations) across all columns, defaults, nullability, collations, owned sequences, constraints, and indexes. Expected intermediate snapshots are projected from the exact PostgreSQL 16 terminal replay catalog using the captured fixture timeline; later mapping-table columns, FKs, nullability changes, and the WEB-038 package index are excluded until their actual candidate boundary. Existing boundary seed/data assertions remain focused invariants, not full table-row dumps.
- [x] Add generic runner PostgreSQL tests for migration-statement failure rollback/retry, verifier-failure rollback/retry, and ledger-insert failure rollback/retry; helper callback PostgreSQL tests also cover injected mid-callback failure/rollback and repeat application. These prove the generic runner and helper transaction behavior, not injected failure at every statement of every one of the 21 candidate units.
- [x] Add disposable-PostgreSQL failure injection after every individual SQL statement across all 70 captured fixture payloads within the 21 candidate units. A quote/comment/dollar-body-aware test lexer preserves multi-statement procedural payloads; each statement-prefix failure is rolled back, the exact complete candidate group is retried, and its boundary postconditions are re-checked. This does not replace independent source review or the remaining full data-row preservation review. Each unit's generated rollback probe now covers every table and index introduced by that unit, each explicitly identified new column, and provider placeholder seed rows where the table predates the seed boundary; the probes remain unique, single-statement, read-only checks. Data seeded into tables first created by that unit is covered by the table-absence check, not a full row snapshot.
- [x] Add a fixture-level regression guard rejecting concurrent-index/database/system DDL, advisory-lock calls, wallet balance/transaction mutations, row deletion, truncation, and explicit sequence mutation in the captured 70 SQL payloads. This guards the SQL payloads only; callback-level operational isolation still requires implementation tests.
- [x] Add callback import-boundary tests proving the five helper callbacks import only immutable SQL payloads and do not import operational cleanup, supplier, or refund executors; disposable-PostgreSQL tests prove proof/refund schema callback rollback and idempotent replay without wallet credits or transaction inserts. This is a source/dependency boundary plus exercised SQL behavior, not a sandbox proof against every possible transitive runtime side effect.
- [x] Add adversarial query-capability negative tests for all five helper callbacks: a Proxy-backed caller client rejects every property access except `query` and rejects client mutation/extension/deletion. Existing source-import guards and disposable-PostgreSQL rollback/idempotency tests remain complementary evidence. This proves the callbacks use only the supplied query capability; it is not an independent human review or a sandbox proof of transitive behavior inside PostgreSQL.
- [ ] Finish full advisory-lock/wrapper audit and independent review before reserving the runner lock key.
- [x] Run a fresh exact-commit direct advisory-lock / likely SQL-wrapper text scan over all 111 tracked source/test paths at `4d323f7764a11a558b6fcf7cac186930703a933a`; findings and limits are recorded in `docs/ADVISORY-LOCK-EXACT-COMMIT-SCAN-2026-12-11.md`. Independent review, manual transitive-wrapper trace, and lock-key reservation remain pending.
- [ ] Obtain separate explicit approval before any staging apply; no production apply is authorized by this document.

## Source pins used for this candidate map

- `tests/fixtures/startup-inline-sql.json`: blob `fe35bde06d4e1d6e95257ba45eedd292e6ce3510`; 42 fixture records.
- `tests/fixtures/startup-helper-sql.json`: blob `8be8c469b59eb5c326b60b9245ef3c4688a447a8`; 28 fixture records.
- `server.pg.js`: blob `d61e2744256e4cc7846bee1f9121828547819ee9`.
- `supplier-outbox.js`: blob `4c43d551e21a1ef949f44876f2f40ae0d5bdf60d`.
- `suppliers/packetup-webhook-inbox.js`: blob `3df0318a69ded928ac1afe514aeb350e8a4b183a`.
- `wallet-migrations.js`: blob `39c53fbe5855ed537b4f4a62c4c2e634d90a47b1`.
- `wallet-proof-retention.js`: blob `04358d94961da89610c5af426aa01f0262a5ccb1`.
- `order-refunds.js`: blob `19174c01b560a09fa39f67c19c83c4e3fe644122`.

If any pinned source or fixture blob changes, regenerate and re-review this map; do not silently reuse these IDs against different source content.


## Original global startup order — verified cross-check

The 70 candidate payload IDs must execute in the original interleaving, not simply by sorting fixture prefixes or helper groups. The exact order recorded in the startup inventory is:

| Global ordinal(s) | Payload IDs | Source |
|---:|---|---|
| 1–34 | WEB-001–WEB-034 | Web inline startup |
| 35–37 | OUT-001–OUT-003 | Supplier outbox helper |
| 38–40 | WEB-035–WEB-037 | Web inline startup |
| 41–42 | PWI-001–PWI-002 | PacketUP webhook inbox helper |
| 43–44 | WEB-038–WEB-039 | Web inline startup |
| 45–60 | WAL-001–WAL-016 | Wallet helper; transaction advisory lock precedes these statements |
| 61–65 | PRT-001–PRT-005 | Proof-retention helper |
| 66–67 | ORF-001–ORF-002 | Refund-ledger helper |
| 68–70 | WEB-040–WEB-042 | Web inline startup |

The initial `SELECT 1` is a connectivity probe and is excluded. BEGIN/COMMIT/ROLLBACK and the wallet transaction advisory-lock statement are control/locking invariants, not members of the 70 DDL/DML payload count.

Candidate versions in this document follow the above ordering. The 21 candidate units are intentionally more granular than the 17 logical groups outlined in the earlier runner contract; do not merge or reorder units until an independent reviewer confirms that doing so preserves partial-commit recovery, dependency order, and rollback semantics. The original startup interleaving is the ordering authority.
