# Apply-time postcondition privilege boundary — design gate

Status: **NOT IMPLEMENTED — release blocker**  
Scope: the candidate migration runner's postcondition probes in explicit apply mode.  
Safety: this document is a design and acceptance-test specification only. It does not authorize a staging or production connection, role provisioning, migration apply, startup cutover, or deployment.

## Why this is required

The current apply path runs migration DDL and then calls `executePostconditions(client, ...)` on the same checked-out client and as the same effective database role. The wrapper rejects a conservative set of suspicious SQL text, but it is not a PostgreSQL parser and does not constrain database privileges. A SELECT expression can invoke functions, operators, casts, views, extension code, or other database objects with behavior that a regular-expression filter cannot completely enumerate.

The readiness path is different: it requires a checked-out dedicated client and confirms `transaction_read_only = true` before its ledger and schema reads. That protects the read-only readiness transaction, but it does not establish the apply-time privilege boundary and it does not prove that the role's grants are correct.

Do not describe the apply probes as running under a read-only role until the implementation and disposable-PostgreSQL tests below exist.

## Preferred design to evaluate

Keep migration DDL, postcondition probes, and the ledger insert in the same transaction so probes can see the uncommitted schema changes and a failed probe still rolls back the migration. On the already checked-out runner client:

1. Connect using a dedicated migration executor identity. The runner must know the expected executor role and a separately provisioned, non-login postcondition role. These values are trusted deployment configuration, never manifest-controlled identifiers.
2. Before acquiring the advisory lock or issuing any DDL, inspect and verify the connected session/database identity and the role configuration/membership required for the switch. Abort closed if any check is missing or ambiguous.
3. Require the postcondition role to be `NOLOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`, and `NOINHERIT`. It must not own the database, target schema, tables, views, sequences, functions, types, or other objects that a probe could affect. It must not be a member of any additional role. The migration executor may have only the narrowly scoped membership needed to `SET ROLE` to this role; on PostgreSQL 16, review the membership's `SET` and `INHERIT` options explicitly.
4. Give the postcondition role only schema `USAGE`, `SELECT` on the exact base tables required by reviewed probes, and the minimum catalog visibility needed. Do not grant INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, sequence USAGE/UPDATE, schema CREATE, database CREATE/TEMP, or ownership. Do not rely on a broad `GRANT SELECT ON ALL TABLES` if it would include unreviewed views, foreign tables, or other relations. **Important:** database `TEMP` is an ACL that may be granted to `PUBLIC` by default; a direct `REVOKE TEMP FROM probe_role` cannot cancel a grant inherited through `PUBLIC`. Inspect the effective database ACL. If `PUBLIC` has TEMP, either remove that PUBLIC grant only through a separately reviewed database-wide change with impact analysis, or record TEMP as a residual capability and ensure no probe can reach a function or SQL construct that creates temporary objects. Never claim the role lacks TEMP without checking the effective ACL.
5. Treat function execution as a separate privilege surface. Do not allow unreviewed SECURITY DEFINER functions, extension functions, procedural-language functions, dblink/large-object helpers, or user-defined operators/casts/types to become reachable from a probe. Revoke PUBLIC execution on application-schema functions where needed, then grant only an explicitly reviewed allowlist. Review built-in function calls too; PUBLIC execute on pg_catalog functions means table SELECT grants alone are not a complete sandbox.
6. After each migration's DDL, issue a transaction-local role switch on the same client (for example, a carefully quoted and validated `SET LOCAL ROLE`). Immediately verify `current_user` equals the configured postcondition role and `session_user` remains the migration executor. Run the complete ordered probe set only after that verification.
7. Restore the migration executor identity before inserting the ledger row (for example, explicit `RESET ROLE`, followed by a check of `current_user` and `session_user`). If role switch, identity verification, probe, or reset fails, roll back the entire migration transaction. Never continue to ledger insertion after an ambiguous role state.
8. Keep role identifiers out of SQL string interpolation unless they pass a dedicated strict identifier validator and are quoted as identifiers. SQL value parameters cannot bind a role identifier. Do not take role names from a manifest or untrusted request.

This design is not automatically secure merely because it uses `SET LOCAL ROLE`. The role graph, object ownership, grants, function execution, relation kinds, and connected target identity all require explicit verification. If those guarantees cannot be established on the same transaction, stop and design a different mechanism; do not silently fall back to the DDL role.

## Provisioning and grant policy

- Provision the role out of band through a reviewed infrastructure procedure; the application migration runner must not create or elevate it.
- Record the expected role name and expected migration executor name in trusted configuration, not in SQL payloads or manifest JSON.
- Grant SELECT only on exact probe dependencies. Include those grants in reviewed/checksummed migration payloads when the migration creates the relation, or provision them through a separately audited mechanism.
- For existing relations, verify ownership and ACLs rather than assuming a prior grant is still present.
- Avoid probing ordinary views, materialized views, foreign tables, or user-defined function paths unless their execution semantics and ownership are explicitly reviewed. Prefer base-table and pg_catalog checks.
- Check that no role membership, PUBLIC ACL, default-privilege rule, ownership, or extension install silently expands the postcondition role's capabilities.
- Verify the role remains non-owner and non-privileged after DDL, not just before it. A migration must not be able to grant itself a path that defeats the probe boundary.

## Executable PostgreSQL 16 evidence added

The workflow now runs `tests/migration-privilege-boundary.postgres.integration.test.js` against its disposable PostgreSQL 16 service. This is an adversarial proof of why the current SELECT-text filter and table-level SELECT grants are insufficient; it is **not** an implementation of the runner's privilege boundary.

The test creates temporary executor/probe roles and an isolated schema, then verifies all of the following:

- The probe role has the expected non-login, non-superuser, non-owner-style role attributes, and its PostgreSQL 16 membership edge has `SET TRUE` with `INHERIT FALSE`.
- Direct UPDATE against a protected table is denied when the session has switched to the probe role and the role has only schema USAGE plus table SELECT.
- A SECURITY DEFINER function whose default EXECUTE grant remains available to PUBLIC can nevertheless update that protected table when called by the probe role. This demonstrates a real privilege escape around table-only SELECT grants.
- The test then invokes the actual candidate `runMigrations` path using a real, non-superuser executor login. A migration's SELECT postcondition calls the same PUBLIC-executable SECURITY DEFINER function; the protected row changes and the migration ledger commits. This proves the current runner still executes probes as its DDL executor rather than the restricted probe role.
- Database TEMP and function EXECUTE can be inherited through PUBLIC; revoking TEMP directly from the probe role does not remove the inherited PUBLIC grant.
- The explicit role-switch proof uses a real executor login and the same checked-out PostgreSQL client/transaction. The separate current-runner exploit uses the runner's own checked-out client and transaction.

The test intentionally demonstrates the unsafe condition so the release gate cannot be mistaken for complete merely because direct DML is denied. Passing this test means the documented PostgreSQL behavior was reproduced; it does **not** mean the candidate runner is safe to cut over.

## Required disposable PostgreSQL 16 tests

All tests must run only against a newly created disposable database or isolated schema. They must never use staging or production.

### Positive path

- Apply a migration that creates a table and its exact SELECT grant to the postcondition role.
- Prove the role switch occurs on the same backend PID and inside the same transaction that executed DDL.
- Prove the probe can see the uncommitted new table and returns exactly one boolean `ok=true`.
- Prove the role is reset to the migration executor before the ledger INSERT.
- Prove a successful run commits both the DDL and the ledger row; a second run is a no-op.

### Negative privilege tests

Each attempt must fail under the postcondition role, and the migration must roll back without a ledger row:

- INSERT, UPDATE, DELETE, TRUNCATE, and DDL against an existing application table.
- CREATE in the target schema and CREATE TEMP where policy requires it to be unavailable.
- GRANT/REVOKE, ownership changes, role changes, and database/schema changes.
- Sequence mutation such as `nextval` / `setval`, and access to large-object write/import/export functions.
- Calls to a SECURITY DEFINER function with a controlled side effect, including a function whose owner could otherwise write to a protected table.
- Calls to unreviewed extension/procedural/dblink functions and any user-defined operator/cast/function path deliberately planted in the disposable schema.
- Reads through a view or foreign table whose owner/handler could expose a side effect; these must be denied unless separately reviewed and explicitly allowed.
- Role membership in a second role, PUBLIC/application-schema function grants, object ownership, BYPASSRLS, superuser, or any elevated role attribute.
- Missing SELECT grant, wrong role name, wrong executor membership options, unexpected effective `current_user`, or a role reset failure.

### Failure injection and cleanup

- Inject an error after DDL but before/during role switch, after the first probe, and during `RESET ROLE`. Verify no partial DDL and no ledger row survive.
- Inject ledger insert failure after role reset. Verify DDL and all migration changes roll back.
- Assert lock release and client release behavior remains correct after every failure.
- Use two independent connections to prove the session advisory lock remains held while the transaction-local role changes and is released only by the original session.
- Assert no pool-level query is used for the role switch or probes; every operation uses the same checked-out client.

## Implementation stop conditions

Do not implement a partial `SET ROLE` patch and label it secure. Do not proceed to manifest freeze, staging preflight, or startup cutover until:

- The exact PostgreSQL version and role-membership semantics are pinned.
- The connected target identity is independently verified before lock/DDL.
- Role attributes, membership graph, ownership, schema/database ACLs, relation ACLs, sequence ACLs, PUBLIC grants, default privileges, and function execution paths are checked fail-closed.
- The same-session/same-transaction role-switch and reset behavior is covered by PostgreSQL 16 integration tests.
- Negative side-effect tests demonstrate the role cannot mutate objects or reach unreviewed side-effect functions.
- An independent reviewer approves the SQL, role provisioning procedure, and test evidence.

Until then, the candidate runner remains isolated and the existing explicit release blockers remain in force.


## Additional prerequisite: code-owned postcondition query registry

The role-switch design above is not sufficient while the manifest can supply arbitrary SQL text. The next implementation must remove manifest-controlled SQL from the probe execution path before attempting to rely on a restricted database role. A SELECT-only lexical filter is not an authorization boundary, and a restricted role does not make arbitrary expressions safe: SECURITY DEFINER functions, PUBLIC EXECUTE, user-defined operators/casts, views, RLS policies, extension code, and temporary-object capabilities can all create indirect behavior.

### Source-derived registry inventory

The current checked-in probe implementations provide a bounded starting inventory of code-owned query templates:

| Stable query ID | Source | Purpose | Inputs |
|---|---|---|---|
| baseline-relations-v1 | src/db/migrations/baseline-probes.js | Confirm the four external baseline relations and their non-null unique id key. | Validated schema name; fixed relation-name set owned by code. |
| catalog-relations-v1 | src/db/migrations/catalog-probes.js | Read relation kind and persistence for the expected candidate relation set. | Validated schema name; relation names from a frozen code-owned catalog descriptor. |
| catalog-columns-v1 | Same | Read column type, nullability, identity/generated/default and collation metadata. | Same. |
| catalog-sequences-v1 | Same | Read owned sequence definitions and ownership metadata. | Same. |
| catalog-constraints-v1 | Same | Read constraint definitions and validation/deferrability flags. | Same. |
| catalog-indexes-v1 | Same | Read index definitions and validity/uniqueness flags. | Same. |
| startup-data-invariants-v1 | src/db/migrations/data-invariants.js | Check the fixed pricing, supplier-slot, payment-method, package-price and game-top-up invariants. | Validated schema name only. |

This is an inventory of existing source templates, not approval to use them as a complete 21-unit migration manifest. The candidate matrix still describes per-boundary expectations, while the startup catalog candidate represents the terminal replay shape. A released manifest must map each migration boundary to reviewed registry IDs and immutable, typed parameters; it must not embed SQL text or choose arbitrary relation names, function names, operators, casts, sort expressions, or SQL fragments.

### Required registry API and validation

- Replace each manifest probe's query field with a stable queryId and a bounded params array. The registry owns the complete SQL text and the exact parameter schema for each ID.
- Reject unknown IDs, unknown fields, duplicate IDs where prohibited, unsupported parameter types, sparse arrays, accessors, mutable descriptors, extra properties, and out-of-range values before acquiring a database connection.
- Parameters may represent data only. They must never be interpolated as SQL fragments or used as identifiers. Schema identifiers must come from trusted configuration, pass the existing strict identifier validator, and be quoted by code. Relation lists must come from a frozen code-owned descriptor, not caller/manifest-controlled names.
- Keep the checksum format/version explicit and include the query ID plus canonical typed parameters in the checksum tuple. Changing from SQL-text probes to registry IDs is a manifest-format change; do not silently reinterpret existing checksums or reuse the old format label.
- Keep query templates immutable and reviewed in source. Each template must return exactly one row and one boolean ok column, and the engine must continue to require exactly one PostgreSQL boolean true result.
- Make every built-in function, cast, type, collation and operator resolution explicit and trusted. Prefer schema-qualified pg_catalog functions and operators, explicit built-in casts, and fully qualified application relations. Do not depend on the migration target's first-in-search-path operator/function resolution.
- The registry must not execute dynamic SQL, invoke arbitrary functions, read arbitrary views/foreign tables, access extension/procedural/dblink helpers, create temporary objects, or accept caller-provided SQL fragments.
- For any registry query that reads application tables, verify the exact relation kind, owner, RLS state and policies before relying on it. A SELECT against a table can execute policy expressions; policies containing user-defined functions are part of the executable surface. Prefer catalog-only checks where possible and make data checks limited to explicitly reviewed ordinary base tables with reviewed RLS behavior.
- Review all code-owned query templates as executable SQL, including operators, casts and catalog helper functions. A finite registry narrows the surface; it is not a substitute for the role ACL/ownership checks or target identity checks in this document.

### Implementation sequence and acceptance evidence

1. Inventory every existing and proposed postcondition and map it to a fixed registry template. If a required assertion cannot be expressed safely by an existing template, add a new narrowly scoped code-owned template and its negative tests; do not fall back to arbitrary SQL.
2. Introduce a new manifest/checksum format for queryId probes, with canonical JSON parsing and strict typed-parameter validation. Keep the current SQL-text format isolated and explicitly non-releasable until the transition is complete; do not accept both formats ambiguously in one manifest.
3. Add unit tests proving unknown IDs, extra keys, SQL fragments in parameters, arbitrary query text, invalid relation names, and mutable/sparse parameter objects are rejected before any database call.
4. Add disposable PostgreSQL 16 tests that plant SECURITY DEFINER functions, PUBLIC-executable functions, user-defined operators/casts, views, foreign tables, RLS policies with side-effect functions, temporary-object paths, and extension-like functions. Prove that no registry template can invoke any planted object or mutate protected state.
5. Only after the registry tests pass, implement the same-client/same-transaction role switch and reset, with effective role graph, ownership, ACL, PUBLIC grants, relation kind, RLS, function execution and target identity checks. Test failure and rollback at every transition.
6. Obtain independent review of the registry SQL, manifest format, role provisioning and test evidence before freezing the manifest or considering any startup wiring.

**Current status:** NOT IMPLEMENTED. The existing postconditions.js still accepts a manifest-supplied query string and executes it after lexical validation. The existing candidate runner still runs apply-time probes as the migration DDL executor. The adversarial PostgreSQL test intentionally demonstrates that the current runner can invoke a PUBLIC-executable SECURITY DEFINER function and commit its side effect. This registry section is a design requirement only; it does not change that result or authorize cutover.


### Additional PostgreSQL 16 evidence: SET LOCAL ROLE is not a sufficient sandbox

The adversarial integration test now exercises the proposed role-switch shape itself, not only the current executor-role path. It connects as a disposable non-superuser migration executor, opens one transaction, runs `SET LOCAL ROLE` to the non-login probe role, confirms `current_user` is the probe role while `session_user` remains the executor, and proves a direct UPDATE is denied. It then invokes the schema-qualified function that has the default PUBLIC EXECUTE grant. The SECURITY DEFINER function changes the protected row successfully. After `RESET ROLE`, the test confirms the executor identity is restored, commits, and observes the changed row from the admin test session.

Therefore a same-client/same-transaction `SET LOCAL ROLE` implementation, even when the role has only table SELECT and direct UPDATE is denied, does not close the demonstrated escape while arbitrary manifest SQL can invoke PUBLIC-executable SECURITY DEFINER functions. Role switching remains necessary for least privilege, but it must be combined with the fixed code-owned query registry and reviewed PostgreSQL object/function surface. The runner-level exploit remains a separate proof showing that the current candidate does not yet switch roles at all.

This is an intentionally passing exploit demonstration on a disposable PostgreSQL 16 test database. It is not evidence that production roles or databases were accessed, and it does not authorize cutover.


## Partial fixed-query registry implementation — 2026-12-11

A code-owned registry now exists at `src/db/migrations/startup-probe-registry.js` for the seven existing startup baseline/catalog/data-invariant helper queries:

- `baseline-relations-v1`
- `catalog-relations-v1`
- `catalog-columns-v1`
- `catalog-sequences-v1`
- `catalog-constraints-v1`
- `catalog-indexes-v1`
- `startup-data-invariants-v1`

The existing `baseline-probes.js`, `catalog-probes.js`, and `data-invariants.js` helpers now obtain their SQL from these fixed registry entries. The data-invariant query accepts only a validated schema identifier and quotes it before interpolation. A dedicated test pins the exact registry ID set, rejects unknown IDs, verifies the fixed catalog queries remain read-only/parameterized, and rejects unsafe schema identifiers.

**Scope limitation — the apply-time manifest path is still NOT IMPLEMENTED.** This registry currently centralizes the existing startup verification helpers only. `postconditions.js`, `manifest-utils.js`, and `runner.js` still accept and execute manifest-provided `query` SQL strings for per-migration postconditions. The seven helper IDs have not yet been integrated into the manifest/checksum format, and they do not cover all migration-by-migration schema states. Do not treat this partial registry as closing the arbitrary-SQL privilege escape or as satisfying the release gate. A separate, reviewed finite registry/DSL is still required for every migration postcondition before apply-time execution can be considered safe.


## Registered postcondition resolver prototype — 2026-12-11

A separate candidate module, `src/db/migrations/registered-postconditions.js`, now provides a strict code-owned query-ID resolver:

- The module constructs and exports one frozen registry internally; callers and manifest data cannot supply or replace registry definitions. The exported API intentionally omits registry construction/replacement functions, and a test pins the exact export surface. The initial fixed entry is `relation-present-v1`, a parameterized catalog lookup using only PostgreSQL catalog relations; it rejects system schemas and malformed schema/relation identifiers.
- Manifest-side probe shape is exactly `{ id, queryId, params }`; arbitrary `query` text or unknown IDs are rejected before the database client is queried.
- The role-guarded execution path requires a checked-out client exposing both `query()` and `release()`, rejects Pool-shaped clients, and performs a role/ACL preflight before switching.
- The resolver substitutes the fixed code-owned SQL for each query ID, then delegates result validation and execution to the existing boolean postcondition engine.
- Unit tests cover registry immutability, unknown-ID rejection, SQL smuggling rejection, sparse/extended probe rejection, accessor rejection without getter invocation, system-schema/identifier parameter rejection, Pool-shaped client rejection, and execution of only the module-owned registry SQL.

**This is a resolver prototype, not yet the migration runner's active execution path.** The current `postconditions.js`, `manifest-utils.js`, and `runner.js` still validate and execute manifest-supplied `query` strings. No migration descriptors/checksums have been converted to `queryId`; no complete per-unit query inventory has been frozen. The resolver API must be independently reviewed and then wired into a new manifest/checksum format before it can be considered an enforcement boundary. The existing SECURITY DEFINER privilege escape remains a release blocker.


## Expanded apply-time query-registry candidate — 2026-12-11

The isolated resolver module now has seven fixed boolean query IDs of its own (separate from the seven row-returning startup-helper registry IDs):

- `relation-present-v1` and `relation-shape-v1` — relation existence, kind, and persistence.
- `column-definition-v1` — exact type, nullability, identity/generated markers, default expression, and collation metadata.
- `constraint-definition-v1` — exact PostgreSQL constraint definition and validation/deferrability flags.
- `index-definition-v1` — exact index definition and validity/readiness/live/unique/primary/exclusion/nulls-not-distinct flags.
- `owned-sequence-definition-v1` — owned sequence type, bounds, increment/cache/cycle, and ownership dependency.
- `startup-data-invariants-v1` — fixed application seed/completeness invariants, scoped to the active target schema via the transaction search path.

Each query is a module-owned static SELECT; the manifest can provide only `{ id, queryId, params }`. Per-query parameter validation rejects malformed/system schemas, unsafe relation identifiers, invalid catalog flags, and incorrect arity. Parameter arrays are snapshotted through own data-property descriptors so accessor-backed values are rejected without invoking getters. The PostgreSQL 16 integration test now builds an isolated schema and executes all seven query IDs.

**Runner integration status:** `runner.js` now exposes a separate `runRegisteredMigrations` candidate path that validates the v3 manifest before connecting and executes only registered query IDs. The original `runMigrations` API remains v2/query-string based for existing tests/compatibility, and `readiness.js` remains v2/query-string based. No application startup or CLI callsite invokes the new API. The registry covers generic catalog/data checks but does not yet provide a frozen, reviewed per-migration expected-state manifest. This is not yet a complete arbitrary-SQL removal or a database privilege boundary.


## Registered manifest checksum v3 candidate — 2026-12-11

Added a parallel, non-production manifest API in `manifest-utils.js`:

- `mmgs-migration-checksum-v3` binds the registry format identifier, migration metadata, exact SQL payload bytes, and ordered `[id, queryId, params]` tuples. The SQL template itself is not copied into the manifest checksum tuple; it is selected by the immutable code-owned registry format.
- `validateRegisteredMigrationManifest` checks frozen manifest/descriptor/payload/probe data, ascending unique versions/names, known query IDs and typed parameters, and checksum equality.
- `parseRegisteredMigrationManifestJson` applies the bounded canonical UTF-8 JSON parser and deep-freezes the parsed data before validation.
- Unit tests cover query-ID/parameter checksum drift, unknown IDs, SQL smuggling, descriptor extras, payload drift, canonical byte enforcement, invalid UTF-8, and deep-freezing.

**Still a separate candidate API:** the existing `validateMigrationManifest`, `parseMigrationManifestJson`, and production candidate `runMigrations` remain v2/query-string based. No runner/readiness callsite consumes v3 yet; no checked-in approved v3 manifest exists. This is a format prototype and test coverage, not a completed migration cutover or privilege boundary.


## Registered runner API — isolated candidate path

`runner.js` now exports `runRegisteredMigrations(options)` alongside the legacy v2 `runMigrations(options)`. The registered path validates the v3 manifest before opening a connection and injects the fixed-query executor into the same lock/ledger/transaction engine. It executes no manifest SQL text for postconditions. Tests cover successful fixed-query execution, rejection of legacy SQL-string manifests before connecting, and rollback/no-ledger on a false registered probe.

The legacy v2 runner remains available and still executes arbitrary manifest query strings through the lexical read-only wrapper. Readiness has not yet been converted to v3. Neither path is wired to application startup; the registered path is an isolated candidate API only.


## Registered readiness API — isolated candidate path

`readiness.js` now also exports `verifyRegisteredReadiness(options)`. It validates the v3 manifest, requires a dedicated checked-out client, verifies `transaction_read_only=true` before ledger/schema probes, reads the ledger on that same session, and runs the registered fixed-query executor on the same checked-out client. The executor itself wraps SQL in the conservative read-only query client. Tests cover a successful ready result, writable-session rejection before ledger access, and a false fixed probe.

The legacy `verifyReadiness` API remains v2/query-string based. No production `/ready` route or application startup uses the new v3 verifier; role/ACL and connected-target identity enforcement remain release blockers.


## Restricted probe-role preflight — candidate enforcement

Added `src/db/migrations/probe-role-guard.js` and wired the registered v3 runner/readiness paths through it. Before a probe role is assumed, the guard checks on the same checked-out client:

- executor identity is still `session_user = current_user`, and the executor has PostgreSQL 16 `SET` membership to the configured probe role;
- probe role is NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS, NOINHERIT, has no role memberships of its own, and has no role-level config;
- probe role has schema USAGE but not CREATE, no database CREATE, and does not own the target schema, relations, functions, or types;
- no executable SECURITY DEFINER function is reachable by the probe role anywhere in the database;
- no target-schema RLS is enabled and no same-name temporary relation can shadow a required relation;
- every relation required by the fixed probes and every inherited/partition descendant is in the target schema, a persistent/unlogged ordinary or partitioned table, not owned by the probe role, has SELECT, and has no INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER privileges.

The guard then uses `SET LOCAL ROLE`, verifies `session_user/current_user` and `pg_backend_pid()` before and after the switch, runs only fixed registry SQL, executes `RESET ROLE`, and verifies the same backend/executor identity is restored before the runner inserts the migration ledger row. Any failed preflight, switch, probe, or reset causes the migration transaction to roll back. The raw query executor is no longer exported from the registry module; runner/readiness reach it only through the role guard.

Unit tests prove the runner rolls back before probing when a PUBLIC-executable SECURITY DEFINER function is available or when the probe role has a mutating table privilege. PostgreSQL 16 integration coverage provisions an isolated NOLOGIN role, verifies the same-session role switch and SELECT-only grants, then creates a PUBLIC SECURITY DEFINER function and confirms the guard rejects it before switching.

**Still not a complete release boundary:** this is candidate enforcement for the registered v3 API only. The legacy v2 `runMigrations` / `verifyReadiness` paths remain query-string based and do not use the role guard. There is no production startup/CLI callsite for the v3 path, no approved per-migration manifest, and no connected-target identity/TLS provider verification. The DB role and object ACL setup remains an out-of-band prerequisite and requires independent review.


The startup-data invariant registry query explicitly qualifies equality operators as `OPERATOR(pg_catalog.=)` for schema checks, seed-key comparisons, and game/settings joins. This prevents a custom operator in the target schema from being selected for those comparisons. The probe role still must pass the object/ACL/RLS/SECURITY DEFINER preflight; operator qualification is additional hardening, not a substitute for that boundary.


The relation privilege audit follows `pg_inherits` recursively. Foreign-table partitions, descendants outside the target schema, RLS-enabled descendants, ownership by the probe role, or mutation grants on any descendant cause preflight rejection before `SET LOCAL ROLE`. A unit regression covers a foreign-table descendant.


The role audit also verifies `current_schema()` equals the explicit target schema before switching roles. The registered readiness verifier sets `SET LOCAL search_path TO <target>, pg_temp` only after confirming `transaction_read_only=true`, then checks the resulting current schema and backend PID. It therefore requires the caller to supply a checked-out client already inside an explicit read-only transaction; if `SET LOCAL` does not take effect, the schema/role identity checks fail closed.


Registry semantic format was bumped to `mmgs-code-owned-postcondition-registry-v4` when startup-data equality operators were pinned to `pg_catalog` and relation probes were restricted to durable ordinary/partitioned tables (`relkind r/p`, persistence `p/u`). Since the checksum v3 tuple binds this registry-format identifier, any future SQL semantic change must bump the registry format again.


Because `RESET ROLE` can restore role-specific session defaults, the guard explicitly reapplies `SET LOCAL search_path` to the target schema after role reset and before confirming restored identity/returning to the runner. This keeps subsequent probes and the ledger insert bound to the requested schema.
