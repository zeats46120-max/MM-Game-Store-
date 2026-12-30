# PostgreSQL session-store bootstrap audit

Date: 2026-12-30
Application dependency: `connect-pg-simple@10.0.0` (verified from package-lock)
Application configuration: `new PgSession({ pool, createTableIfMissing: true })`
Cookie max age: 28,800,000 ms (8 hours)

## Verified upstream table contract

The upstream `connect-pg-simple` table SQL defines:
- `public.session.sid`: `varchar NOT NULL`, primary key `session_pkey`
- `public.session.sess`: `json NOT NULL`
- `public.session.expire`: `timestamp(6) NOT NULL` (without time zone in the supplied SQL)
- index `IDX_session_expire` on `expire`

Do not silently substitute `timestamptz`, `jsonb`, a different index name, or different key semantics. Before precreating this table, compare the exact generated DDL from the installed 10.0.0 package in a disposable database with the upstream SQL and the actual table produced by the application.

## Expiration and cleanup behavior

The package documentation describes:
- `ttl` defaults to the session cookie's `maxAge` when set; otherwise one day.
- `pruneSessionInterval` defaults to 900 seconds (15 minutes), randomized by default between 50% and 150% of that interval.
- `createTableIfMissing` defaults to false; this application currently explicitly sets it true.

The app cookie maxAge is eight hours. The database expiry and cleanup settings must remain consistent with the active session-store version and app cookie configuration. Do not change retention or pruning settings as part of migration work without separate evidence and approval.

## Current verified application behavior

- The application currently creates/ensures the session table through `connect-pg-simple` with `createTableIfMissing: true`.
- Exact-head CI pipeline `3262241448` verified a synthetic customer session remained valid after a full app restart using the same disposable PostgreSQL fixture database. The full pipeline passed 96/96 JUnit tests.
- Read-only Staging metadata currently shows the expected `sid varchar NOT NULL`, `sess json NOT NULL`, and `expire timestamp without time zone NOT NULL` columns plus `session_pkey` and `IDX_session_expire`. The table has 5 rows, including 1 expired row at query time, and is owned by `neondb_owner` with no explicit table ACL. This does not identify the role Render uses at runtime.
- This proves persistence through restart for the disposable fixture; it does not prove exact runtime-role grants, schema search path, expiry cleanup timing, or that an independently precreated table is equivalent.

## Required disposable verification before disabling automatic creation

1. Pin the exact installed package version (currently 10.0.0) and extract its shipped `table.sql` / generated create-table query from the package artifact.
2. Start an empty loopback-only disposable PostgreSQL database with application role and a separate bootstrap role matching intended privileges.
3. Let the current app create the table; capture column types, nullability, collation, primary key, index definition, owner, grants, and schema.
4. In a second disposable database, precreate the candidate table with the exact captured DDL and grants.
5. Start the app with `createTableIfMissing: false`; create/authenticate a synthetic customer session, restart the app, and prove the same session still authenticates.
6. Verify the expiry index is used by the package's cleanup query and expired rows are pruned under a controlled clock/short test interval.
7. Verify the app runtime role can SELECT/INSERT/UPDATE/DELETE sessions but cannot alter/drop the table or index.
8. Compare schema fingerprints between auto-created and precreated cases; assert no differences in types, constraints, indexes, owner/grants, or behavior.

## Decision

**Keep `createTableIfMissing: true` for now.** No session DDL extraction and no change to startup behavior is authorized by this audit. Session persistence through restart is already covered and passing; the remaining work is exact schema/permissions/expiry equivalence.
