# Read-only database readiness verifier contract

Date: 2026-12-10

Status: design contract plus an isolated candidate read-only verifier. No database, staging service, production service, supplier API, wallet, refund, or object storage was connected, changed, or invoked.

## Purpose

Normal web and supplier-worker startup must prove that the database already has the exact schema/data baseline required by the application. Startup must never create, alter, seed, repair, or backfill schema. The standalone explicit migration runner is the only migration writer.

This verifier is separate from the migration runner. It is safe to call from application startup and from a read-only database role.

## Public API

Candidate module: `src/db/migrations/readiness.js` (not imported by either application entrypoint).

Proposed API:

- `verifyReadiness({ client, manifest })`
- returns a safe `{ ready, code, ... }` result; it does not expose SQL, parameters, row contents, hostnames, credentials, or raw database errors.
- Current codes include `READY`, `MIGRATIONS_PENDING`, `MIGRATION_LEDGER_MISSING`, `MIGRATION_LEDGER_CORRUPT`, `MIGRATION_LEDGER_CHECKSUM_MISMATCH`, `READINESS_PROBE_MISSING`, `SCHEMA_PROBE_FAILED`, and `READINESS_CHECK_FAILED`.
- never returns database URLs, SQL text, parameters, row contents, hostnames, credentials, or raw database error messages.

The verifier receives an already-connected client. It must not create a pool, acquire another connection, start a transaction, or change connection/session settings. This keeps connection ownership and startup cleanup in the entrypoint.

## Read-only guarantee

Allowed operations are SELECT statements against:

- `pg_catalog` and `information_schema`;
- the migration ledger;
- explicitly required application tables, using zero-row or bounded existence probes.

Forbidden operations include all DDL, DML, transaction control, advisory locks, temporary tables, `SELECT ... INTO`, every row-lock clause (`FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE`, `FOR KEY SHARE`), sequence advancement, session configuration, and any function with side effects.

The implementation must be tested with a PostgreSQL role that has CONNECT and SELECT access to the required relations but no CREATE, INSERT, UPDATE, DELETE, TRUNCATE, sequence USAGE/UPDATE, or schema ownership privileges. The verifier must pass when the schema is correct and must not be able to repair a missing object.

## Schema probe inventory

The source-derived relation, column, index, ALTER TABLE, baseline-dependency, and data-invariant checklist is maintained in `docs/READINESS-SCHEMA-PROBE-INVENTORY.md`. It is derived from the 70 frozen startup SQL payload fixtures (42 inline and 28 helper statements), and a regression test verifies that its relation/index/ALTER coverage stays aligned with those fixtures.

That inventory is a review aid, not runtime authority. Before implementing catalog comparisons, an independent reviewer must verify every expected type, nullability, default, constraint, foreign-key action, index key/predicate, and data invariant against the exact fixture payloads and application runtime query dependencies. The final immutable runtime manifest must be separate from editable documentation and fixture files.

## Required checks and order

1. Database connectivity: a minimal `SELECT 1`.
2. Ledger relation: confirm the migration ledger exists in the expected schema and its required columns/types/constraints are readable. Missing ledger is not-ready; never bootstrap it.
3. Ledger integrity:
   - reject duplicate versions or names;
   - reject malformed versions, names, or checksum encodings;
   - reject unknown versions newer than the local manifest;
   - require every version in the required manifest exactly once;
   - require exact immutable name and checksum equality for each version;
   - do not rewrite, delete, or repair any ledger row.
4. Baseline relations: confirm required pre-existing application tables (including customers, orders, packages, games, and other dependencies identified by the frozen inventory) exist before probing migration-owned objects.
5. Migration-owned schema probes: validate every required table, column, data type, nullability, default, primary/unique/foreign/check constraint, and index against reviewed expectations. Do not treat a relation's name alone as proof of correctness.
6. Data invariants: use bounded, read-only checks only for required seeded rows/configuration invariants. Do not assume optional supplier providers are enabled; provider seed rows must remain disabled as specified by the migration contract. Existing customer, wallet, price, game, package, and proof data must not be dumped or logged.
7. Completion: return ready only when all required checks pass. Any mismatch fails closed.

The manifest and probe definitions must be immutable, versioned, and reviewed with the migration SQL fixtures. A migration version is not ready merely because its ledger row exists; its postcondition probes must also pass.


### Session-store dependency outside the frozen fixture set

The runtime dependency inventory includes the PostgreSQL session table used by `connect-pg-simple`, even though its DDL is not part of the 70 captured startup SQL fixtures. The verifier must check the reviewed `session` table definition (`sid` primary key, `sess` JSON, `expire` timestamp, and expiry index) as part of readiness. Provision it through an explicitly reviewed migration/provisioning path; do not treat it as optional merely because it is absent from the historical fixture set.

After provisioning, configure `createSessionMiddleware` with `createTableIfMissing: false`. A missing session table must fail readiness rather than being created implicitly on the first session lookup. The session store's automatic expiry pruning is runtime maintenance and must not run before the listener is exposed after readiness succeeds. Avoid copying the package's legacy `WITH (OIDS=FALSE)` table.sql clause into modern PostgreSQL DDL without compatibility review.


## Current implementation boundary

The candidate verifier currently performs connectivity, ledger presence/integrity, complete version-prefix comparison, and per-migration read-only probes through a guarded client wrapper. It does not yet implement the required baseline relation inventory or exact \`pg_catalog\` checks for every table/column/default/constraint/index. Its query wrapper blocks non-SELECT statements, multi-statement SQL, comments, known mutation/lock/sequence/session-setting tokens, and a reviewed list of dangerous built-in function calls (including server-file access, all PostgreSQL sleep variants, dblink, large-object read/write/open operations, row locks, SELECT INTO, and logical-replication mutation). Every migration probe must return literal `true`; false, undefined, null, truthy non-boolean values, and thrown errors fail closed. This is defense in depth, not a SQL parser or a guarantee against every side-effecting built-in or user-defined function. Keep the verifier on a dedicated restricted SELECT-only role and admit only reviewed static probe callbacks. A PostgreSQL 16 integration test now provisions a disposable schema and a role with only schema USAGE plus SELECT on the ledger; it verifies readiness succeeds and confirms the same role cannot create tables or insert ledger rows. The final implementation must also pass tests using a dedicated PostgreSQL role that has SELECT but no write/DDL privileges.

The verifier is not yet called from \`server.pg.js\` or \`supplier-worker.pg.js\`; current legacy startup migrations remain active until a complete replacement and entrypoint tests are ready.

## Application startup integration

### Web server

- Establish the pool.
- Connect a client and run the read-only verifier.
- Release the verifier client.
- Only after readiness succeeds may the server schedule proof cleanup, start background workers, install/activate operational listeners, or bind the HTTP listener.
- On any readiness error, stop any task that was already created (preferably none), close the pool, and exit non-zero.
- Move all current startup DDL/seed operations, including the final `game_topup_settings` statements, out of `server.pg.js` into the explicit migration manifest before removing them from startup.

### Supplier worker

- Preserve the explicit `ENABLE_SUPPLIER_WORKER === "true"` guard and required environment checks.
- Establish the pool and verify readiness before constructing or starting any processor loop that can claim webhook/outbox work.
- Remove `runOrderRefundLedgerMigration(pool)` only in the same change that installs this verifier and tests its fail-closed behavior.
- If readiness fails or throws, close the pool exactly once and do not call webhook processing, outbox claiming, supplier adapters, refund logic, or any worker cycle.
- If readiness succeeds, enter the existing loop; shutdown must prevent another cycle after the current one settles and close the pool exactly once.

## Test contract

Unit tests with a recording fake client must assert:

- all verifier statements are SELECT-only and contain no forbidden SQL verbs or side-effecting constructs;
- call order is deterministic;
- no pool acquisition or client release is performed by the verifier;
- missing ledger, missing version, unknown version, duplicate version, checksum drift, malformed ledger, missing relation/column/index/constraint, and failed data invariant each produce a safe typed error;
- database errors are converted to safe error codes without leaking connection strings, parameters, SQL, or raw server messages;
- correct schema and ledger return ready.

PostgreSQL integration tests must use a disposable database and include:

- read-only role success on a fully prepared schema;
- the same role fails to mutate if the verifier implementation is accidentally changed to issue DDL/DML;
- dropping one required relation or changing one required definition makes readiness fail;
- checksum drift and missing ledger fail without creating or altering anything;
- before/after snapshots prove the verifier leaves schema, rows, sequences, and ledger byte-for-byte unchanged.

Entrypoint tests must prove:

- web listener and cleanup scheduler do not start before readiness resolves;
- worker processors and outbox claims do not start before readiness resolves;
- readiness false/rejection closes the pool and no operational side effect occurs;
- readiness true permits startup in the specified order;
- neither entrypoint imports or calls any migration helper.

## Security and operational boundaries

- A readiness success is not authorization to run migrations, deploy, enable suppliers, or access production.
- Readiness must not use a superuser connection in integration tests.
- Do not query or print live staging/prod schema as part of implementing this contract.
- Do not assign migration IDs, a migration lock key, or a staging database fingerprint from this document.
- Independent review of the frozen SQL fixtures and disposable PostgreSQL rollback/retry proof remain mandatory before runtime extraction.
- Keep the PR draft and unmerged until the complete migration runner, readiness verifier, worker/web startup refactor, and all required tests are implemented and reviewed.

## Read-only catalog comparison primitive (isolated; not yet wired to manifest)

Candidate module: `src/db/migrations/catalog-probes.js`.
API: `verifySchemaCatalog({ client, schema, expected }) -> boolean`.

The isolated catalog comparison primitive now issues four static, parameterized SELECTs against `pg_catalog` and requires an explicit schema identifier plus a deeply frozen expected descriptor. It compares:

- Relation kind and persistence.
- Every non-dropped column's formatted type, nullability, identity/generated markers, default expression, and collation name/schema/provider/determinism (or explicit absence for non-collatable types).
- Every table constraint's name, type, normalized definition, validation state, deferrability, initial-deferred state, and inheritance flag.
- Every index's normalized definition, validity/readiness/liveness, uniqueness, primary/exclusion status, and NULLS NOT DISTINCT flag.
- Every owned serial/identity sequence's name, owning relation/column, integer type, start/increment/min/max/cache values, cycle flag, and ownership dependency type.

The expected descriptor rejects duplicate relation/column/constraint/index names and mutable descriptor objects. Catalog SQL is passed through the same SELECT-only query guard in unit tests. A PostgreSQL integration test exercises the queries using a role with schema USAGE and table SELECT only, then changes a column type and expects a mismatch.

This is a reusable verification primitive, **not yet a completed immutable schema catalog**. No full 24-table descriptor has been populated or independently reviewed; baseline relations and data invariants are not yet composed; `verifyReadiness` does not yet invoke this helper. The current integration test derives its expected snapshot from a disposable schema to validate catalog access and mismatch detection, not to certify the production schema contract. Do not claim full schema readiness or wire startup to this helper until a separately reviewed, frozen catalog and exact fixture-backed postconditions are committed.