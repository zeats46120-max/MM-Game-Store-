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
