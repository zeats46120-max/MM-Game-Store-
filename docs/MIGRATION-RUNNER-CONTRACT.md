# Migration runner contract

Date: 2026-12-10

Status: design contract plus isolated candidate runtime modules. No CLI, immutable released manifest, application startup wiring, database connection, migration execution, or deployment is authorized.

## Goals and invariants

The migration runner is a one-shot administrative command. It is never imported by the web server's normal startup path and never starts HTTP listeners, cleanup schedulers, supplier workers, or payment/refund operations.

The runner must satisfy all of these invariants:

1. **Explicit target:** apply mode requires a separately supplied migration database URL and exact staging confirmation. No fallback to `DATABASE_URL`.
2. **No secrets in output:** redact URL credentials and never include raw SQL parameters or environment values in errors.
3. **Single writer:** take one dedicated session-level advisory lock on a dedicated connection before ledger inspection and hold it through the run, including across per-migration transactions.
4. **Immutable history:** an applied version's name and checksum never change. A correction is a new forward version.
5. **Atomic record:** a migration's schema/data changes and its ledger row commit together whenever the migration is transactional.
6. **Fail closed:** unknown newer versions, duplicate versions, malformed ledger rows, checksum drift, failed probes, and SQL errors stop the run.
7. **No implicit repair:** never edit/delete ledger rows, auto-rewrite checksums, or guess whether a partially applied migration succeeded.
8. **Read-only readiness:** normal startup performs SELECT/catalog probes only. It does not create the ledger or apply missing migrations.
9. **Workers after readiness:** cleanup is not started by the migration runner. Application workers start only after readiness passes and only under explicit enablement.
10. **No production access:** production targets must be rejected before opening a database connection, using a separately maintained denylist/fingerprint plus the explicit staging marker. A marker alone is not proof that a URL is staging.

## Additional startup-path findings from wrapper/lifecycle trace

The database access layer currently uses direct `pg` `Pool` instances in both `server.pg.js` and `supplier-worker.pg.js`; the reviewed source does not reveal a shared query wrapper that dynamically acquires advisory locks. The lock calls are issued through the transaction client supplied by those pools. This is a source-level trace of the current paths, not a guarantee about future modules or third-party code.

A migration-gate implementation must cover **both** executable entrypoints, not just the web server:

- `server.pg.js` calls `runSupplierOutboxMigration`, `runPacketUpWebhookInboxMigration`, `runWalletMigrations`, `runProofRetentionMigration`, and `runOrderRefundLedgerMigration` during normal startup before `app.listen()`.
- `supplier-worker.pg.js` independently calls `runOrderRefundLedgerMigration(pool)` in `main()` before entering its worker loop. Therefore extracting migrations from web startup but leaving this call in the worker would retain implicit DDL/DML at worker startup and bypass the explicit one-shot runner.
- `server.pg.js` schedules proof cleanup before creating/seeding `game_topup_settings` and before starting the HTTP listener. A readiness-gated refactor must ensure readiness passes before any cleanup scheduler or worker is started, and a failed readiness check must close the pool without side effects.

Required implementation rule: both web and supplier-worker processes must perform read-only readiness checks only; neither process may apply schema/data migrations. The supplier worker must not start its loop until readiness succeeds. The standalone migration command remains the sole schema/data migration entrypoint.

## Proposed command interface

- `npm run db:migrate`: report mode only; validates required configuration and prints pending migration IDs without applying changes.
- `npm run db:migrate -- --apply`: apply mode; requires all guards below.
- `npm run db:migrate -- --status`: read-only ledger and schema report.
- `npm run db:verify`: read-only schema/readiness verification; safe for CI against a disposable database and application startup.

Required apply guards:

- `PROOF_MIGRATION_ENV=staging`
- `PROOF_MIGRATION_CONFIRM=I_UNDERSTAND_STAGING_ONLY`
- `PROOF_MIGRATION_DATABASE_URL` (required; no fallback)
- PostgreSQL URL protocol only.
- URL must not match the configured production database fingerprint/host/database identity.
- An additional explicit allowlisted staging host/database identity must match. Do not accept any arbitrary non-production URL.
- `--apply` must be present; absence means report-only.
- The runner prints the target's non-secret identity (host + database name) for operator verification, not credentials.

The final allowlisted staging identity must be derived from the actual Render staging database configuration during a separately approved preparation step. It must not be guessed from a dashboard label or copied from an unverified URL.

## Current candidate module shape (not approved release format)

Each migration is a frozen data-only descriptor with:

- monotonically increasing positive safe-integer `version`;
- stable kebab-case `name`;
- explicit `transactional: true`;
- a non-empty frozen array of exact SQL strings in `payloads`;
- a non-empty ordered frozen `postconditions` array, each probe containing exactly `id`, `query`, and `params`;
- a lowercase SHA-256 `checksum` over the v2 canonical descriptor.

The descriptor key order is fixed as `version, name, transactional, payloads, postconditions, checksum`; each probe key order is fixed as `id, query, params`. The manifest is strictly ascending by version. Executable fields such as `verify`, `up`, closures, getters, and unknown properties are rejected. `manifest-utils.js` validates this descriptor shape and covers all SQL/probe data in the checksum before the runner opens a database connection.

The current implementation uses `mmgs-migration-checksum-v2` plus `mmgs-postcondition-engine-v1`. The exact-byte JSON parser requires compact canonical JSON, rejects duplicate keys and key-order variants, snapshots the input Buffer, deep-freezes parsed data, and validates the complete manifest. This is candidate infrastructure only: no approved checked-in manifest artifact or production loader callsite exists, and no migration versions have been frozen.

Do not checksum a mutable function's incidental transpiled representation. A source/engine semantic change requires a reviewed engine-version/checksum-format change and an explicit release review. Runtime timestamps, environment variables, secrets, and mutable ambient inputs remain excluded from migration identity.

### Verifier identity — candidate implementation updated; release freeze still blocked

The earlier callback-based candidate checksum covered only version, name, transaction mode, and SQL payload strings. It omitted executable `verify(client)` behavior and dependencies, and freezing a function reference did not make those dependencies immutable. That callback-based descriptor shape is no longer accepted by the candidate manifest validator.

**Candidate implementation now uses data-only `postconditions`.** Each migration descriptor must contain a non-empty ordered array of probes. Each probe has exactly three keys:
```json
{
  "id": "stable-kebab-case-id",
  "query": "SELECT EXISTS (...) AS ok",
  "params": ["literal", 17, true, null]
}
```
The ID is unique within its migration and uses stable kebab-case. The query is exact static single-statement SELECT text using positional parameters. Parameters are a dense array containing only strings, booleans, null, or safe integers other than negative zero. There is no caller-defined expected value: the fixed engine requires exactly one result row, exactly one result column named `ok`, PostgreSQL boolean OID 16, and the literal boolean value `true`. Probes run sequentially; the first failed result stops evaluation.

The migration checksum format is now `mmgs-migration-checksum-v2`. Its canonical UTF-8 JSON input includes the checksum format ID, `mmgs-postcondition-engine-v1`, version, name, transaction mode, exact SQL payload array, and ordered `[id, query, params]` tuples for every probe. Thus changing probe ID, exact query bytes, parameter values, or probe order changes the migration checksum. The validator rejects missing/unknown descriptor fields, executable callback fields, mutable/sparse/accessor-backed probe structures, duplicate IDs, invalid parameter types, and mismatched placeholders before `pool.connect()`.

Implemented candidate code:
- `src/db/migrations/postconditions.js`: safe parsed-JSON copier/freezer, descriptor validation, canonical probe checksum support, and a sequential engine that always wraps the supplied client with the existing conservative read-only query guard.
- `src/db/migrations/manifest-utils.js`: v2 migration checksum, canonical exact-byte JSON parser/deep-freezer, and frozen data-only manifest validation; executable `verify(client)` callbacks are no longer allowed.
- `src/db/migrations/runner.js`: apply path executes the shared declarative engine inside the migration transaction before the ledger insert.
- `src/db/migrations/readiness.js`: read-only readiness executes the same engine for every applied migration.
- Unit and disposable-PostgreSQL fixtures have been converted from per-migration callback functions to static boolean SELECT probes.

Important remaining limitations:
1. `parseMigrationManifestJson(bytes)` now accepts a bounded UTF-8 Buffer, requires byte-for-byte canonical compact JSON with fixed migration/probe property order (rejecting duplicate keys, key reordering, and whitespace variants), deep-freezes the parsed tree, and validates the complete manifest before returning it. However, there is still no approved checked-in released manifest JSON artifact and no production startup/CLI callsite uses this parser; the actual released manifest artifact and loading integration remain absent.
2. `mmgs-postcondition-engine-v1` is a semantic/version identifier, not a cryptographic hash of the engine source bytes. Any engine behavior change must be reviewed and bump the engine/checksum format identifier; independent review must verify this release discipline.
3. The SQL guard is a conservative text filter, not a complete PostgreSQL parser or a database privilege boundary. The apply path currently executes probes on the same connection/role that just performed DDL; it does not switch to or verify a restricted SELECT-only role. The readiness path also does not inspect role grants. Therefore the required non-superuser, non-owner, non-superuser-BYPASSRLS read-only role is a documented prerequisite but is not yet enforced by candidate code. Before release, add and test a privilege boundary (for example, reviewed transaction-local role switching with verified grants/default privileges, or a safer separately designed probe mechanism); do not treat the regex wrapper as sufficient. The detailed same-transaction role-switch design and negative PostgreSQL 16 acceptance tests are specified in [MIGRATION-POSTCONDITION-PRIVILEGE-BOUNDARY.md](./MIGRATION-POSTCONDITION-PRIVILEGE-BOUNDARY.md); this document is a design gate only, not an implemented control.
4. No independent reviewer has approved the manifest, engine, probes, or live-schema baseline. The candidate is not frozen, wired into application startup, or approved for apply.

If a genuinely necessary postcondition cannot be expressed as a static declarative probe, do not add a closure to the manifest. A separately versioned verifier artifact would need dependency-closed byte identity, no dynamic loading or ambient mutable inputs, same-buffer verification/execution, and independent review before use.

These changes resolve the specific per-migration callback checksum omission in the candidate runner, but they do **not** resolve all manifest release/freeze prerequisites. No manifest may be frozen or applied until the remaining items and independent review are complete.

### Database target identity limitation

The pure target guard compares the URL's hostname, port, and database name with configured fingerprints before connection. It does not resolve DNS, pin the resulting address, or authenticate the connected server's database identity. Hostname allowlisting alone is therefore not proof of the eventual network destination. Before any separately approved staging apply, target policy must include a verified server-identity check after TLS connection (and documented DNS/address expectations); the connected database identity must be checked before acquiring the migration lock or issuing DDL. This remains a design blocker, not permission to connect now.

The pure URL guard has since been hardened to require the exact `sslmode=verify-full` query value and reject a missing value or weaker modes such as `disable`, `require`, or `verify-ca`. It also rejects URL-level TLS/GSS overrides such as `sslrootcert`, `sslcert`, `sslkey`, `sslsni`, and `gssencmode`; any provider-specific CA material must be supplied only by separately reviewed trusted pool configuration, not by an untrusted URL parameter. This closes URL-parameter override gaps in the parser only. It does **not** prove that the actual `pg.Pool` was constructed from that exact URL without a conflicting `ssl` override, nor does it inspect the negotiated TLS socket or authenticate the peer observed by the connected client. A URL option is a requested configuration, not evidence of the connection that was actually established.

The target-identity design must, before any lock or DDL on the same checked-out connection:
- require the exact URL mode `sslmode=verify-full` (now enforced by the pure target parser), then independently prove the actual pool/socket uses full certificate-chain and hostname verification for the approved endpoint; reject a conflicting `pg.Pool` `ssl` override or any disabled, merely encrypted-but-unverified, or caller-overridden TLS configuration;
- verify the actual negotiated TLS peer identity, not just the requested URL option, and fail closed if the client cannot expose trustworthy verification state;
- query the connected server for `current_database()`, `current_user`, `server_version_num`, `inet_server_addr()`, and `inet_server_port()`, then compare the required database/role/version and record the server address as evidence;
- bind to a provider-specific immutable project/cluster/branch identity where the provider exposes one. Do not treat `inet_server_addr()` alone as a stable cluster identity when a managed proxy or backend pool may rotate addresses;
- document whether DNS addresses are fixed or provider-managed. If addresses legitimately rotate, authenticate the approved hostname and provider identity rather than pinning one transient backend IP. If the provider requires address pinning, resolve and constrain addresses in a way that closes the DNS time-of-check/time-of-use gap;
- prove with fake-client and disposable-PostgreSQL tests that wrong TLS identity, wrong database, wrong role, wrong provider identity, and missing identity evidence all abort before advisory-lock acquisition and before any DDL.

This is a design requirement only. No TLS connection, DNS lookup, staging/production database connection, or live target inspection was performed.


### Current payload/callback building blocks


### Explicit database target guard

\`src/db/migrations/target-guard.js\` provides a pure guard that accepts only an explicit PostgreSQL URL, the exact staging environment marker, the exact operator confirmation string, a non-empty staging identity allowlist, and a non-empty production identity denylist. It requires an explicit `sslmode=verify-full` URL parameter, compares host, port, and database name, rejects production matches before any connection is opened, and returns only non-secret target identity. The TLS mode check is a URL-policy check only: it does not prove the actual pool/socket used that URL unchanged, validate the negotiated peer, or identify the provider cluster. It does not read \`DATABASE_URL\` or any environment variable itself.

No Render staging database identity or production fingerprint has been copied into a runtime policy. Until those identities are independently confirmed and a policy file is populated, the target guard intentionally rejects every apply request as not configured. No migration CLI exists yet.

### Isolated runner-core implementation

\`src/db/migrations/runner.js\` now implements the generic transactional execution core:

- validates a frozen manifest before acquiring a connection;
- requires an explicitly injected, frozen, dense ordinary two-integer lock-key array with own data elements and no extra properties; validates and copies it before opening a connection (there is no default or hard-coded numeric key);
- acquires/releases a session-level advisory lock on the same dedicated client;
- bootstraps the ledger only in apply mode, under that lock;
- validates ledger shape/content, rejects unknown versions, checksum drift, duplicates, and non-prefix history;
- runs each transactional migration in its own BEGIN/COMMIT boundary and inserts its ledger row in the same transaction;
- rolls back on migration/verification/ledger-insert failure and discards a client if lock acquisition outcome is ambiguous;
- keeps report/status modes read-only and never creates a missing ledger.

The runner currently rejects non-transactional migrations. Its lock key remains unassigned pending the full exact-commit audit and independent review. There is no CLI, no target allowlist/production fingerprint enforcement, no versioned manifest, and no application entrypoint imports. It is a tested engine component, not an enabled migration command. Unit tests cover ordering, per-version transactions, rollback/retry, no-op replay, malformed/gapped/unknown ledger history, checksum drift, lock-release failure, ambiguous lock-acquisition cleanup, and rejection of non-transactional migrations. A PostgreSQL 16 integration test now exercises repeat apply, real transactional DDL+ledger rollback, retry, and two independent pools contending for one session lock against a disposable schema.

`src/db/migrations/readiness.js` adds a separate read-only candidate verifier. It checks connectivity, ledger presence/integrity, complete manifest application, and requires each migration to provide a read-only schema probe. It wraps the supplied client and rejects non-SELECT SQL, multi-statement text, comments, transaction/DDL/DML/lock/sequence/session-setting tokens, and a reviewed set of dangerous built-in functions. Separate isolated primitives now exist for the four external baseline FK targets, bounded startup data invariants, and exact catalog comparison; the 24-relation catalog candidate was derived from a disposable PostgreSQL 16 replay of all 70 fixtures. These candidate probes are not composed into `verifyReadiness`, the baseline tables are not represented by a complete catalog, and no staging schema has been inspected. The SQL guard is defense in depth, not a substitute for reviewed static probes and a restricted SELECT-only PostgreSQL role.

### Candidate checksum/manifest validator implementation

`src/db/migrations/manifest-utils.js` implements `mmgs-migration-checksum-v2`. Its canonical UTF-8 JSON input is the ordered tuple:

`[checksumFormat, postconditionEngineFormat, version, name, transactional, payloads, postconditions.map(p => [p.id, p.query, p.params])]`

The checksum covers exact SQL payload strings and every ordered probe ID/query/parameter tuple. Descriptor keys and probe keys have fixed canonical order. Executable `verify`/ `up` fields, accessors, unknown keys, mutable/sparse structures, duplicate IDs, invalid parameter types, and non-SELECT probes are rejected. The migration manifest validator verifies this before the runner calls `pool.connect()`.

`parseMigrationManifestJson(bytes)` snapshots a bounded UTF-8 Buffer, parses JSON, requires byte-for-byte compact canonical serialization, deep-freezes the parsed tree, and validates the complete manifest. Duplicate keys, whitespace variants, descriptor/probe key reordering, invalid UTF-8, and oversized input are rejected. This parser is tested but no approved checked-in manifest artifact or production startup/CLI callsite uses it yet.

The branch now contains `src/db/migrations/legacy-sql-payloads.js`, an immutable copy of the 70 historical SQL payload strings. It is deliberately only a payload catalog: it does not assign migration versions, transaction boundaries, checksums, or a session-lock key. Unit tests compare all 70 strings, byte lengths, and SHA-256 digests with the frozen fixture files.

`src/db/migrations/legacy-inline-callbacks.js` executes one captured WEB statement at a time on the caller-owned client, leaving order and transaction boundaries to the runner. `src/db/migrations/legacy-helper-callbacks.js` exposes five caller-owned-client callbacks for the helper SQL groups. These callbacks issue statements only; the future runner must own connection lifecycle, transactions, ledger writes, lock lifecycle, and migration ordering. They are not imported by either application entrypoint and do not replace the legacy startup helpers yet.

A separate `src/db/migrations/session-store-callback.js` provides a caller-owned callback for the `connect-pg-simple` session table and expiry index. It uses compatible DDL without the package's legacy OIDS clause and remains outside the 70 historical fixture payloads.

These files are preparatory building blocks, not the immutable versioned manifest or a permission to apply migrations.

## Ledger schema and locking

Proposed ledger fields:

- `version BIGINT PRIMARY KEY`
- `name TEXT NOT NULL UNIQUE`
- `checksum CHAR(64) NOT NULL`
- `applied_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- `execution_ms BIGINT NOT NULL CHECK (execution_ms >= 0)`

Do not store database URLs, secrets, full SQL, customer identifiers, or payment data in the ledger.

Use a dedicated advisory lock key distinct from existing wallet lock `74125,1` and pricing locks `74124,1` / `74123,id`. Do not select or hardcode the migration lock key until a repository-wide audit of every advisory-lock use is complete; then reserve and document a collision-free key pair. Acquire it with `pg_advisory_lock` on a dedicated client, not a pool-level query that may use a different connection. Release it in `finally` and close the client even after errors. If the process/session disappears, PostgreSQL releases the session lock.

Ledger bootstrap itself is a special, minimal operation: create the ledger table only in explicit apply mode, under the migration lock. Read-only readiness must report missing ledger as not ready and must not create it.

## Transaction policy and migration grouping

### Reconciliation with the 21-unit fixture candidate map

The 17 rows in the earlier table below are logical groupings only; their row numbers are **not** migration version IDs and must not be used to build a runtime manifest. The later, fixture-backed 21-unit map in `docs/MIGRATION-MANIFEST-CANDIDATE-MAP.md` is the current source-level candidate decomposition. It assigns one proposed unit to each explicitly reviewed payload group and records the original 70-statement global interleaving. Even those 21 units remain provisional: the final version IDs, grouping, transaction boundaries, and checksums must be frozen only after independent source/dependency review and disposable-PostgreSQL rollback testing.

The 17-row outline is retained below as historical logical grouping context, not as a competing manifest.

PostgreSQL supports transactional DDL for the operations observed in the current startup path, provided no future migration introduces commands such as `CREATE INDEX CONCURRENTLY`. The first extraction should therefore favor one transaction per migration, not one transaction for the entire historical startup sequence.

Proposed first-pass grouping (IDs are proposed; freeze only after source-parity review):

| Earlier logical group | Earlier grouping label | Existing behavior to preserve | Transaction policy |
|---:|---|---|---|
| 1 | customer visit table/index | Existing customer FK and date index | One transaction |
| 2 | store settings + default settings seed | Preserve `ON CONFLICT DO NOTHING` and current defaults | One transaction |
| 3 | package USD column/type normalization/backfill | Preserve exact conversion, conditional type change, and null-only backfill | Separate reviewed migration; preflight row count/lock plan required |
| 4 | supplier provider, game mapping, and package mapping base tables/indexes | Preserve exact FKs, uniqueness, defaults, and partial-index predicates | One transaction after source-parity review |
| 5 | supplier catalog games/packages and supplier price history | Preserve provider-scoped FKs, nullable code uniqueness, cost precision, and history | One transaction |
| 6 | store package price history + pricing settings history | Preserve all columns, defaults, indexes, and nullability changes | One transaction |
| 7 | extend supplier mappings with catalog FKs/indexes | Preserve nullable supplier codes and `ON DELETE SET NULL` behavior | One transaction |
| 8 | supplier orders and attempt history | Preserve old constraint removal, attempt number default/check, and unique order-attempt index | One transaction |
| 9 | supplier outbox schema | Preserve helper DDL and ledger insert in same transaction; runtime worker stays separate | One transaction; refactor helper to accept client |
| 10 | customer order idempotency + supplier attempt reconciliation | Preserve exact key/hash checks, FKs, uniqueness, and reconciliation constraints | One transaction |
| 11 | PacketUP webhook inbox schema | Schema only; no supplier API calls | One transaction; refactor helper to accept client |
| 12 | supplier package mapping package index | Preserve exact index definition | One transaction |
| 13 | supplier provider seed | New provider slots remain disabled; existing rows/config remain untouched | One transaction |
| 14 | wallet schema and payment-method seed | Preserve existing `74125,1` lock and legacy wallet compatibility | One transaction; refactor helper to accept client |
| 15 | proof deletion outbox schema | Preserve existing table, additive column, and index; no cleanup scheduling or object deletion | One transaction after helper is made client-based |
| 16 | order refund ledger + legacy backfill | Record earliest matching existing refunds only; no wallet credit or transaction insert | One transaction after helper is made client-based |
| 17 | per-game top-up settings schema and seed | Preserve all existing games, rows, and user configuration; `ON CONFLICT DO NOTHING` | One transaction |


This grouping is a proposal, not an approved migration manifest. Before implementation, compare every SQL statement and ordering against the source and test with a disposable PostgreSQL database. If package conversion or any other operation exceeds acceptable lock/runtime limits, split it into a separately reviewed expand/backfill/contract sequence with resumable batches and progress reporting; do not silently add batching that changes historical semantics.

Never use non-transactional concurrent index creation in the initial migration set. If a future large-table index requires it, make it a separately declared non-transactional migration with an explicit interrupted-state detector and operator recovery runbook. The runner must not insert the success ledger row until the operation is independently verified.

## Read-only readiness contract

Readiness must verify, without DDL/DML:

- ledger relation exists and is readable;
- every required manifest version exists exactly once;
- no unknown newer version exists;
- every stored name/checksum matches the local immutable manifest;
- required tables, columns, constraints, and indexes exist with expected definitions;
- application-critical baseline tables from the pre-migration schema exist;
- database connection is usable.

Use catalog queries (`pg_catalog` / `information_schema`) and explicit `SELECT` probes only. Readiness does not attempt to repair missing schema. Any failure returns a generic not-ready result and logs only a safe error code.

The readiness route must not disclose SQL, schema internals, hostnames, credentials, or stack traces. Keep liveness and readiness distinct. A readiness failure must close the startup pool and prevent the HTTP listener and all workers from starting.

## Legacy migration-helper transaction ownership audit

The current helpers do not share one transaction contract. The migration extraction must normalize them to an explicit checksummed SQL payload execution contract; do not simply call the existing pool-oriented functions from inside a runner transaction, because some helpers acquire their own connection and issue nested `BEGIN/COMMIT` while others issue independent autocommit statements.

| Existing helper | Current behavior | Required extraction |
|---|---|---|
| `runSupplierOutboxMigration(pool)` | Acquires its own client and owns BEGIN/COMMIT/ROLLBACK | Extract a client-only DDL function; runner owns transaction. Keep a compatibility wrapper only if another supported caller still needs it. |
| `runPacketUpWebhookInboxMigration(pool)` | Acquires its own client and owns transaction | Same client-only extraction; no nested transaction from runner. |
| `runWalletMigrations(pool)` | Acquires client, owns transaction, and takes transaction advisory lock `74125,1` | In the payload-only runner, include the exact `SELECT pg_advisory_xact_lock(74125,1)` statement as the first checksummed wallet-migration payload, after runner `BEGIN` and before `WAL-001`–`WAL-016`. It is a preserved lock invariant, not one of the 70 historical DDL/DML fixtures. The dedicated runner session lock remains additional, not a replacement. Assert same-client ordering and concurrent behavior in PostgreSQL tests. |
| `runProofRetentionMigration(pool)` | Executes five independent `pool.query` DDL statements, without a wrapping transaction | Convert all statements to the supplied client and run as one reviewed transaction. Verify that exact ordering and existing table/column/index definitions are preserved. No cleanup/deletion functions belong in migration `up`. |
| `runOrderRefundLedgerMigration(pool)` | Executes table creation and legacy refund backfill as two independent pool queries | Convert both statements to the supplied client and one transaction. Backfill must only record the earliest existing qualifying refund; it must not credit wallets or insert wallet transactions. |
| `server.pg.js` inline startup DDL/seeds | Many independent `pool.query` calls interleaved with the helper calls | Extract exact statements in their existing dependency order into immutable migration descriptors. Do not wrap the entire historical startup sequence in one transaction; preserve one transaction per version. |
| `supplier-worker.pg.js` | Calls `runOrderRefundLedgerMigration(pool)` before its polling loop | Remove all migration imports/calls; require read-only readiness before any webhook or outbox processing. |

Historical extraction guidance: the earlier design considered named client-only functions such as `applySupplierOutboxSchema(client)` and `applyWalletSchema(client)`. The current runner contract deliberately supersedes that approach for migration execution: every manifest entry contains an immutable `payloads` array, and the runner executes those exact checksummed SQL strings directly on its transaction client. The older `legacy-helper-callbacks.js` and `legacy-inline-callbacks.js` modules remain isolated source-parity/audit artifacts; they are not invoked by the runner and must not be wired into a manifest as arbitrary apply callbacks. For each migration, the runner begins one transaction, executes each payload in array order, runs the mandatory postcondition through the shared SELECT-only client, inserts the ledger row, and commits. This makes the executed SQL bytes identical to the bytes covered by the checksum.

Before extraction, capture the full SQL and statement order from the exact source commit. For the inline `server.pg.js` statements, create source-parity fixtures/tests that compare every extracted SQL payload and seed behavior; the brief helper inventory above is not sufficient to authorize implementation. Add fault-injection tests proving DDL/backfill and ledger row roll back together, and rerun each migration twice on a disposable PostgreSQL schema. The existing wallet integration test is skipped unless `TEST_DATABASE_URL` is set, so CI must explicitly provision and pass a disposable test database or report that integration coverage did not run.

## Startup extraction regression tests (required)

The current startup test coverage is not sufficient to guard a migration-gate extraction: the supplier-worker entrypoint test currently verifies only its enable flag/credentials and separate-process script, while the web health test verifies only a database `SELECT 1`. Add focused tests before changing either entrypoint:

1. **Web startup is read-only:** statically and behaviorally verify that `start()` invokes the read-only readiness verifier and contains no calls to the legacy migration helpers or raw startup DDL/DML. A failed verifier must prevent `app.listen()`, must not schedule proof cleanup, and must close the pool and storage runtime.
2. **Worker startup is read-only:** verify that `supplier-worker.pg.js` no longer imports/calls `runOrderRefundLedgerMigration` (or any migration helper), awaits readiness before the first webhook poll / `worker.runOnce()`, and closes the pool on readiness failure without entering the loop.
3. **Readiness is genuinely read-only:** use a PostgreSQL test role/schema with DDL/DML denied (or a transaction configured read-only) and prove the verifier succeeds on a valid migrated schema while performing only catalog reads and `SELECT` probes. Missing ledger/schema, checksum drift, missing columns/constraints/indexes, and unknown future versions must return not-ready without creating or modifying objects.
4. **No early side effects:** inject a readiness failure and assert zero calls to cleanup scheduling, supplier polling, webhook processing, HTTP listen, and migration helpers.
5. **Pool lifecycle:** on all startup failure paths, assert pool closure exactly once; if proof storage runtime was initialized, assert it is closed. Preserve graceful shutdown registration only after the listener is successfully created.
6. **Separate migration command:** assert only the one-shot migration CLI imports migration descriptors and that neither application entrypoint imports the migration runner's apply path.

Do not rely solely on regex tests. Prefer dependency-injected startup functions and fake pool/server/worker collaborators so ordering and side effects can be asserted deterministically; retain a small source-wiring test as a guard against accidental reintroduction of DDL calls.

## Failure and recovery behavior

- A transactional migration failure rolls back both SQL and ledger row. The runner stops immediately.
- A connection loss during commit is an ambiguous outcome. Reconnect in status-only mode; inspect ledger and postconditions. Never blindly replay or delete the ledger row.
- A checksum mismatch requires a new forward migration or a reviewed repair procedure; never overwrite history.
- An unknown newer version means the running code is older than the database; fail closed.
- A partially completed non-transactional migration must be detected by explicit pre/postcondition probes and handled only by a documented operator procedure.
- A rerun after successful application is a no-op for already verified versions.
- Migration logs contain version, name, duration, and outcome only.

## Test matrix required before runtime implementation is considered complete

Use disposable PostgreSQL databases/schemas only:

1. Empty ledger: readiness returns not-ready without creating any relation.
2. Dry-run: no schema/data/ledger changes; reports exact pending versions.
3. Staging guard: rejects missing marker, confirmation, dedicated URL, wrong host/database identity, malformed URL, and unsupported protocol before connection.
4. Production guard: rejects production URL fingerprints and verifies no query reaches that target.
5. Ordered apply: versions run once in ascending order under one advisory lock.
6. Concurrent apply: two processes serialize; no duplicate migration or ledger row.
7. Rollback: injected failure leaves neither partial transactional DDL/DML nor a ledger row.
8. Ambiguous commit simulation: status-only recovery detects whether commit landed and never blindly repeats.
9. Checksum/name/version drift: runner and readiness fail closed.
10. Unknown newer ledger version: readiness and migration command fail closed.
11. Read-only proof: instrument query calls and assert readiness contains only SELECT/catalog queries.
12. Startup gate: readiness failure prevents listener binding, cleanup scheduling, supplier worker start, and all operational side effects.
13. Cleanup policy: disabled or unset retention policy results in zero cleanup calls; enabled cleanup starts only after readiness success.
14. Legacy parity: wallet balances/transactions/payment methods, refund ledger, supplier disabled flags, game settings, package prices, and proof references remain unchanged except for the exact intended schema/backfill outcomes.
15. Repeatability: a second apply is a no-op and produces no additional seeds, refunds, wallet transactions, or object operations.

## Implementation stop conditions

Do not proceed to staging apply until all of these are independently satisfied:

- SQL/source parity review is complete.
- CI passes on the exact implementation head.
- Disposable PostgreSQL integration tests pass.
- A read-only staging schema/data preflight report has been reviewed.
- The actual staging database identity has been independently verified.
- Cleanup remains disabled during initial staging validation.
- A backup/rollback and recovery plan is documented.
- The user separately approves staging deployment and migration.

No production action is included in this contract.


## Helper-specific rollback and preservation fixtures

The generic rollback matrix above must be instantiated for each extracted helper. A single synthetic migration test is not sufficient because the legacy helpers have different transaction and data-preservation risks.

| Extracted migration body | Injected failure point | Required post-rollback assertions |
|---|---|---|
| Supplier outbox schema | After the first table/index statement but before the final schema statement and ledger insert | No newly created outbox relation/index remains; no ledger row exists; a retry on the same disposable schema succeeds exactly once. |
| PacketUP webhook inbox schema | After table creation but before index creation and ledger insert | Neither inbox table nor partial index remains; no ledger row exists; retry succeeds. No webhook event is processed and no supplier API call occurs. |
| Wallet schema/seed | After schema DDL and separately after payment-method seed writes, before ledger insert | All migration-created DDL and seed rows roll back; pre-existing wallet balances, wallet transactions, payment methods, and configuration remain unchanged; no ledger row exists. The existing transaction advisory lock (74125,1) remains held on the same transaction client and concurrent migration behavior is tested. |
| Proof retention / deletion outbox schema | After each DDL statement in turn, including the additive column and index | No partial table/column/index remains after rollback; no ledger row exists; existing proof references and object-store contents are untouched. The migration body must not invoke cleanup, deletion, or scheduler functions. |
| Order refund ledger + legacy backfill | After table creation; after backfill insert; before ledger insert | Table and all backfill rows roll back together; no ledger row exists; wallet balances and wallet transaction counts remain unchanged; earliest qualifying legacy refund selection is stable; pre-existing ledger rows are preserved. |
| Inline startup migration groups | After each statement/seed boundary within each proposed version | All statements for that one version roll back; prior committed versions remain intact and accurately ledgered; later versions do not run. Compare extracted SQL/order against the captured source fixture. |

### Fixture rules

- Each test uses a newly created disposable PostgreSQL database or isolated schema with a dedicated test role; never point fault-injection tests at staging or production.
- Inject failures through a test-only client/query hook or a controlled database constraint/permission failure. Do not add production environment flags that can trigger partial failures.
- Assert catalog state (pg_class, pg_attribute, pg_indexes, constraints) as well as ledger rows after rollback; checking only that the helper rejected is insufficient.
- Snapshot relevant pre-existing rows before each run and compare them after failure and after successful retry. Include wallet balances/transactions, enabled supplier-provider configuration, game settings, package prices, refund-ledger rows, and proof-reference rows where applicable.
- For each migration, run: clean apply, immediate second apply (no-op), injected failure from a clean baseline, post-failure catalog/data inspection, and retry. Record which earlier versions remain committed when a later version fails.
- The runner must insert the migration ledger row using the exact same transaction client as the migration body. Tests must fail if a helper calls pool.connect(), pool.query(), BEGIN, COMMIT, or ROLLBACK instead of using the supplied client.
- Do not assert that an external object-store deletion can be rolled back by PostgreSQL. Instead assert that migration code performs zero object-store calls; object lifecycle remains a separate approved workflow.


## Supplier-worker readiness gate: explicit acceptance tests

The current `supplier-worker.pg.js` source blob reviewed for this plan is `8e57b6c4f926c873b54a06b3163fe3f14c1dbacc`. Its `main()` currently calls `runOrderRefundLedgerMigration(pool)` before the worker loop. This is a separate executable path and must be removed from the migration call graph; changing only `server.pg.js` is insufficient.

The post-extraction worker startup sequence must be:

1. Validate the existing worker enablement and required supplier credential configuration without logging credential values.
2. Create the worker's application pool.
3. Run the shared read-only `db:verify` readiness implementation using that pool (or a dedicated read-only verification connection).
4. If readiness fails, do not call the webhook processor, `worker.runOnce()`, cleanup scheduler, migration runner, or any supplier adapter method; close the pool and exit non-zero.
5. Only after readiness passes, construct/activate processing and enter the existing loop.
6. On SIGTERM/SIGINT or an unexpected startup/loop failure, close the pool exactly once; preserve safe error-code logging.

Required tests (stubbed pool and worker collaborators; no live supplier credentials):

- Missing ledger / missing required schema: readiness fails, pool closes, webhook processor call count is zero, `runOnce` call count is zero.
- Checksum drift / unknown future ledger version: same fail-closed assertions.
- Readiness query error: same fail-closed assertions; no fallback to migration helper.
- Readiness success: processor and worker loop may begin only after the readiness promise resolves.
- Assert the worker module does not import or invoke `runOrderRefundLedgerMigration` after extraction.
- Assert startup never invokes `db:migrate -- --apply` or any DDL/DML path.
- Assert shutdown closes the pool once even if a processing cycle throws.

This gate must not weaken the existing `ENABLE_SUPPLIER_WORKER=true`, PacketUP credential, or staging-approval protections. It adds schema readiness; it does not authorize enabling the worker, supplier calls, or a staging deployment.


## Web-startup failure and shutdown lifecycle audit

Pinned source reviewed: `server.pg.js` blob `d61e2744256e4cc7846bee1f9121828547819ee9`; `graceful-shutdown.js` blob `207947ec4ca5a8ee64823e316e45c0a4bb8b019f`.

The current startup ordering has a concrete cleanup hazard:

- `scheduleDepositProofCleanup(...)` is invoked after the proof/refund helpers but **before** the final three `game_topup_settings` DDL/seed queries.
- The HTTP listener and `installGracefulShutdown(...)` are created only after those final queries.
- Therefore, if any of the final queries rejects, the outer `start().catch(... process.exit(1))` exits without stopping the already-started cleanup scheduler, explicitly ending the PostgreSQL pool, or awaiting `proofStorage.close()`.
- Any failure earlier in startup also bypasses explicit pool/storage cleanup because the graceful-shutdown handlers are not installed until after `app.listen()`.
- The current graceful-shutdown implementation invokes each `stopTask` synchronously without awaiting a returned promise. The supplied `()=>proofStorage?.close()` therefore may still be in flight when the pool shutdown and process exit proceed.

Required lifecycle refactor (design requirement; no runtime edits made):

1. Establish one idempotent resource-cleanup function as soon as the pool and optional proof-storage adapter exist. It must stop any scheduler if one has started, await adapter close, and await pool end; repeated calls must share the same promise.
2. Install signal handling before any asynchronous startup/readiness work, not after binding the HTTP listener. It must be safe when no listener or scheduler has been created yet.
3. Keep startup in strict order: connection probe; read-only migration/schema readiness; all remaining read-only initialization; then bind listener; only after successful readiness and listener startup, start explicitly enabled background cleanup.
4. In the migration-gate target architecture, normal startup must not execute any of the current 42 DDL/DML statements or helper migration functions. Readiness must be read-only and must pass before listener binding or any scheduler/worker activation.
5. On any startup exception, await the same idempotent cleanup function before setting a non-zero exit code. Do not call immediate `process.exit()` before cleanup completes.
6. Make graceful shutdown await asynchronous stop tasks, collect failures without skipping later cleanup, close the HTTP listener (if it exists), then close storage and pool in a documented safe order. Retain timeout handling and exactly-once semantics.
7. Keep liveness/readiness separate. A healthy `SELECT 1` does not authorize listener startup; readiness must verify the migration ledger and required schema without writes.

Required tests:

- Inject a failure after each startup phase: connection, readiness, listener bind, scheduler start. Assert the pool and storage adapter are closed exactly once and no scheduler remains active.
- Specifically simulate readiness success followed by listener bind failure; verify no scheduler was started.
- Simulate the legacy final-settings-query failure point; assert no cleanup task is left running (this protects against the current scheduler-before-final-DDL ordering).
- Use an async stop task that resolves only after a controlled promise; assert pool.end and process exit do not occur until it resolves.
- Make one stop task reject and verify remaining stop tasks and pool close still run; final exit code must be non-zero.
- Send SIGTERM and SIGINT concurrently; assert one shared shutdown promise and one pool.end call.
- Trigger startup failure and a signal concurrently; assert cleanup is still exactly once and no unhandled rejection occurs.

No changes to `server.pg.js`, `graceful-shutdown.js`, or runtime behavior were made in this documentation-only checkpoint. Do not enable cleanup, deploy, or apply migrations as part of these tests; use stubs/unit tests and disposable PostgreSQL only.


## Proof-cleanup scheduler cancellation and in-flight work

Pinned scheduler source reviewed: `wallet-proof-retention.js` blob `5d12fe5ee27693e7ff66fe1e7c3956871229d4bb`.

The current `scheduleDepositProofCleanup` behavior has two shutdown details that must be handled explicitly:

- It invokes `void run()` immediately before installing the recurring interval; scheduling it is already an operational cleanup invocation.
- Its returned stop function only calls `clearInterval(timer)`. It does not wait for an already-running cleanup pass to finish, and it does not prevent the immediate pass from continuing.

Required post-refactor scheduler contract:

1. Scheduler creation must be a separate explicit activation after readiness and listener startup; the migration runner and readiness verifier must never call it.
2. The scheduler must expose an idempotent asynchronous `stop()` (or equivalent) that prevents future runs, clears the interval, and awaits the current run promise.
3. A stop requested during the immediate first pass must await that pass; no DB query, local unlink, or object-store delete may continue after resource shutdown begins.
4. Prevent overlap between scheduled passes; preserve the existing single-run guard while retaining a handle to the active promise.
5. If scheduler activation throws after allocating a timer or starting a pass, its own failure path must cancel the timer and await/settle the active pass before propagating the error.
6. Shutdown must await each asynchronous stop task. A failed stop task must be recorded but must not prevent remaining stop tasks, storage close, and pool close.
7. Add deterministic tests using deferred promises/fake timers: immediate-run cancellation, cancellation during a DB phase, cancellation during storage deletion, repeated stop calls, no future interval ticks, and stop-task rejection.

The current stop function is synchronous and interval-only. This checkpoint records the required target behavior; it does not alter the scheduler or run cleanup against any database or object store.


## Supplier-worker pool ownership and startup failure edge case

Pinned worker source reviewed: `supplier-worker.pg.js` blob `8e57b6c4f926c873b54a06b3163fe3f14c1dbacc`.

The worker currently has a top-level `main().catch(... pool.end())` and a `finally { await pool.end(); }` around its polling loop. The migration call occurs before that `try/finally`.

Observed behavior:

- If the current migration call fails, the top-level catch closes the pool.
- If the polling loop exits normally, the finally block closes the pool.
- If `pool.end()` itself rejects inside the finally block, that rejection reaches the top-level catch, which attempts `pool.end()` a second time. Pool close is therefore not represented by one shared idempotent promise.
- SIGTERM/SIGINT only set a stopping flag; the loop may finish its current awaited webhook/worker cycle and delay before it observes the flag. Preserve graceful in-flight operation, but make shutdown state explicit and tested.

Required worker refactor tests and contract:

1. Create one shared idempotent `closePool()` promise and route readiness failure, loop exit, unexpected errors, and signals through it.
2. Install signal handling before asynchronous readiness begins. A signal during readiness must prevent processing from starting and still close the pool once.
3. Readiness must finish successfully before the webhook processor or `worker.runOnce()` is invoked. No migration import or fallback may remain.
4. On readiness rejection, no processing collaborator or supplier adapter method may run; close the pool once and set non-zero exit status only after cleanup settles.
5. If pool close rejects, do not recursively retry close through a second catch path; report a safe error and preserve non-zero exit status.
6. If a processing cycle is in flight when shutdown is requested, do not begin another cycle. Bound and document the maximum shutdown wait; do not close the pool while the current cycle is still using it.
7. Cover readiness rejection, signal during readiness, signal during webhook processing, signal during worker processing, cycle error, and pool.end rejection with deterministic stubs.

This is a static source finding and test contract only. No worker was started and no supplier credential or API was used.


## Existing-test coverage audit — current behavior versus target contract

Pinned test/source files reviewed:

- `tests/health-readiness.test.js` blob `0912b0d9834fa8dff9d3be4b975de033f22cbc05`.
- `tests/graceful-shutdown.test.js` blob `10f786faa0062417b1f57aae708a54d4d2d82818`.
- `tests/supplier-worker-entrypoint.test.js` blob `0bbecc0d29b91ff892369bda9af80522dd2b5dc5`.
- `tests/proof-storage-server-wiring.test.js` blob `56d692f9fb140c85454cd24c8a847e6fc1f41fc7`.
- `graceful-shutdown.js` blob `207947ec4ca5a8ee64823e316e45c0a4bb8b019f`.

The current test suite has useful guard tests, but its names should not be mistaken for proof that the migration gate exists:

| Existing test | What it actually verifies today | Missing target coverage |
|---|---|---|
| `health-readiness.test.js` | Static assertions that `/health` executes `SELECT 1`, returns generic 200/503, and is before session/CSRF middleware. | There is no `/ready` migration-ledger/checksum/schema verification test; no read-only SQL assertion for readiness. |
| `graceful-shutdown.test.js` | Synchronous stop callback order, HTTP close timeout/error handling, pool close, and shared shutdown promise for signals. | No async stop-task awaiting, stop-task rejection continuation, startup-before-listener cleanup, storage close, scheduler in-flight cancellation, or signal/startup race. |
| `supplier-worker-entrypoint.test.js` | Static checks for explicit worker enablement, credentials, and separate npm script. | No readiness gate, no no-migration-import assertion, no injected proof that webhook/worker calls are blocked until readiness, and no exactly-once close test. |
| `proof-storage-server-wiring.test.js` | Static wiring and environment-flag assertions, including that cleanup is disabled by the explicit false setting. | No test that readiness gates cleanup activation, and no scheduler stop/await test for active DB or object-storage work. |

### Required test additions before runtime implementation can be considered complete

1. Add isolated unit tests for the migration ledger verifier: empty/missing ledger, missing version, checksum drift, unknown future version, missing relation/column/index/constraint, database error, and success. Assert no write-capable SQL is issued.
2. Add `/ready` route tests for 200 only on a fully valid schema, generic 503 on every failure, no leaked exception details, and no mutation SQL.
3. Add startup coordinator tests with injected pool, verifier, listener, storage, and scheduler collaborators. Assert the exact order and that failure at every phase closes initialized resources once.
4. Extend graceful-shutdown tests with deferred async stop promises, rejected stop tasks, concurrent signals, and exactly-once storage/pool closure.
5. Add scheduler tests with fake timers and deferred cleanup/storage operations; stop must cancel future ticks and await in-flight work.
6. Add supplier-worker tests with injected readiness and processing collaborators; readiness failure or a signal during readiness must produce zero webhook/outbox calls and exactly one pool close.
7. Add a static regression test that normal `npm start` and `start:supplier-worker` cannot import or invoke migration modules after extraction.
8. Run all new tests in the syntax/unit workflow; run transaction, rollback, concurrency, checksum, and retry tests against the CI disposable PostgreSQL service.

### Current completion classification

- Existing liveness check: present; it proves PostgreSQL connectivity only.
- Migration ledger / explicit runner / read-only schema verifier / `/ready`: not implemented.
- Web startup no-migration guarantee: not implemented.
- Supplier worker read-only readiness: not implemented.
- Async resource lifecycle and scheduler cancellation: not implemented.
- Existing shutdown tests: partial coverage only, and currently align with synchronous stop callbacks.
- Migration SQL byte-parity fixtures and disposable-PostgreSQL rollback/retry proof: still outstanding.

This audit is a documentation and test-gap checkpoint. It does not claim that the migration gate is implemented or that any of these target tests have passed.


## Current data-only postcondition execution behavior (candidate implementation)

- Before any connection, manifest validation checks descriptor shape, exact canonical key order, frozen payload/probe arrays, probe IDs, parameter types/placeholders, read-only SELECT text, and the v2 checksum.
- Apply mode executes migration SQL in its transaction, then runs every declarative probe sequentially through the runner-owned conservative lexical SELECT wrapper (not a database privilege boundary). Exactly one PostgreSQL boolean field named `ok`, exactly one row, and literal `true` are required before the ledger insert and commit. Any false/ambiguous result or query error rolls back the migration.
- Readiness requires a checked-out dedicated PostgreSQL client (`query()` plus `release()`), not a `pg.Pool` object whose separate `query()` calls could use different backend sessions. It confirms `transaction_read_only = true` before ledger/schema probes, uses the same client for all checks, and leaves release/ownership to its caller. It does not apply migrations or write the ledger.
- The old callback-based fixture design has been removed from the candidate runner and the unit/disposable-PostgreSQL migration fixtures. Caller-owned callbacks in legacy helper modules are separate historical SQL extraction artifacts and are not per-migration verifier callbacks.
- This is still a candidate runner only. The released manifest artifact, production loading callsite, connected target identity proof, startup wiring, and independent review remain outstanding. No migration may be frozen or applied.


## Connected target identity — release blocker

The URL parser validates an expected host/port/database fingerprint and requires sslmode=verify-full, but it does not authenticate the negotiated TLS peer or the connected PostgreSQL database, role, major version, or provider project/branch. The actual pg.Pool configuration and TLS socket must be verified on the checked-out connection before advisory-lock acquisition or DDL. See [MIGRATION-CONNECTED-TARGET-IDENTITY.md](./MIGRATION-CONNECTED-TARGET-IDENTITY.md) for the two-stage pre-connect/connected-peer contract, node-postgres SSL precedence cautions, provider identity requirements, and disposable-only negative tests. This remains NOT IMPLEMENTED; the URL parser is not connected-server authentication.


## Registered query runner candidate

A separate `runRegisteredMigrations(options)` API now accepts only the v3 registered-query manifest, validates it before acquiring a connection, and executes fixed registry SQL during each migration transaction. The existing `runMigrations(options)` remains the v2 compatibility/candidate path and still accepts query-string postconditions. The registered path is not wired to web/worker startup or a production manifest loader. Readiness remains v2 and must be migrated before the two paths can share one reviewed release artifact.


## Registered query readiness candidate

`verifyRegisteredReadiness(options)` is available for the v3 manifest. It requires the same dedicated checked-out client across the transaction-read-only check, ledger read, and fixed registry probes; it rejects a writable session before ledger access. The legacy `verifyReadiness` remains v2/query-string based. No production route/startup callsite invokes the registered verifier.


## Registered runner probe-role boundary candidate

The v3 `runRegisteredMigrations` and `verifyRegisteredReadiness` APIs now execute probes through `probe-role-guard.js`. It validates the configured non-login probe role's attributes, membership, schema/table privileges, ownership, RLS and SECURITY DEFINER exposure before `SET LOCAL ROLE`; it verifies the role switch and reset identities on the same checked-out session. The migration runner resets to the executor before ledger insertion. This guard does not affect legacy v2 APIs and is not wired to application startup.


Registered readiness also sets and verifies the target schema's local search path before executing the registry probes. Callers must provide a checked-out client in an explicit read-only transaction; `SET LOCAL ROLE` and `SET LOCAL search_path` are verified to take effect on that same backend.
