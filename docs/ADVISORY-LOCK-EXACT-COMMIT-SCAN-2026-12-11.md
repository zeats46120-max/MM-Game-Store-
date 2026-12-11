# Advisory-lock and SQL-wrapper exact-commit scan

Date: 2026-12-11  
Scanned source commit: `4d323f7764a11a558b6fcf7cac186930703a933a`  
Branch: `feat/explicit-startup-migration-gate`

Status: fresh automated direct-text scan completed for the exact code-tested commit. This is not independent reviewer sign-off, a runtime database trace, or authorization to reserve a migration lock key.

## Coverage

The recursive Git tree response was not truncated. It contained 160 tracked files, of which 111 were JavaScript, CommonJS, MJS, TypeScript, TSX, SQL, or shell source/test paths. All 111 paths were fetched from the scanned ref and checked for direct `pg_advisory_*` spellings and likely SQL/query wrapper declarations.

- 63 test files
- 48 non-test application, migration, worker, library, and script files

## Direct production lock findings

| File | Exact lock expression | Count / role |
|---|---|---|
| `server.pg.js` | `pg_advisory_xact_lock(74124,1)` | 11 occurrences; pricing and supplier mapping/catalog coordination |
| `server.pg.js` | `pg_advisory_xact_lock(74123,$1::int)` | 1 occurrence; package-scoped coordination |
| `server.pg.js` | `pg_advisory_xact_lock(74125,hashtext($1))` | 1 occurrence; customer order idempotency |
| `wallet-migrations.js` | `pg_advisory_xact_lock(74125,1)` | 1 occurrence; wallet schema migration |
| `src/db/migrations/legacy-helper-callbacks.js` | `pg_advisory_xact_lock(74125,1)` | 1 occurrence; preserves the wallet transaction lock on the runner-supplied client |
| `proof-storage/reference-lock.js` | `pg_advisory_xact_lock(hashtextextended($1, 0))` | 1 occurrence; proof-reference transaction coordination |
| `src/db/migrations/runner.js` | `pg_advisory_lock($1::integer, $2::integer)` | 1 parameterized session-level acquisition; caller supplies the key |
| `src/db/migrations/runner.js` | `pg_advisory_unlock($1::integer, $2::integer)` | 1 matching parameterized session-level release |

No other direct production advisory-lock spellings were found in the 48 non-test paths. The runner contains no hardcoded/default lock-key assignment; its apply mode requires an explicit frozen two-int key from its caller.

## Wrapper-pattern findings

The scan's broad function-parameter heuristic found these production candidates, which were manually classified from their fetched source:

- `legacy-helper-callbacks.js:runStatements(client, statements)` executes arrays assembled from the frozen captured SQL payload map; it is not an arbitrary SQL-string wrapper.
- `read-only-client.js:assertReadOnlyQuery(sql)` validates the SQL passed through the read-only capability; it does not acquire a connection or execute SQL itself.
- `suppliers/packetup-client.js:createSignature(...bodyText)` is an HMAC/signature helper, not a database query wrapper.

The remaining matches were test-only helpers for constructing migration fixtures, parsing captured SQL, or faking runner behavior. No additional production function accepting arbitrary SQL and forwarding it to a database client was identified by this scan.

## Lock namespace and lifecycle notes

- PostgreSQL's one-bigint and two-integer advisory-lock forms are distinct lock-tag namespaces.
- Existing two-int keys include `(74124,1)`, `(74123, package_id)`, `(74125, hashtext(idempotency_key))`, and wallet migration `(74125,1)`.
- The existing wallet key and idempotency-derived key can theoretically collide if `hashtext(...)` evaluates to `1`; this is existing behavior and must not be silently changed in this migration work.
- The runner uses a session-level lock on its dedicated client across per-migration transactions. It must not reuse an existing application or wallet key.
- The exact runner key remains unassigned pending independent review and an explicit collision/namespace decision.

## Limits and next gate

This is a reproducible static text scan of the exact commit, not a parser for arbitrary generated SQL. It cannot prove absence of lock acquisition through dynamically assembled strings, uninspected runtime dependencies, or future code. It does not replace tracing imported adapters and callers or independent reviewer reproduction.

No database connection or SQL execution was performed. No staging/production database, migration apply, deployment, wallet, supplier, payment, refund, or storage operation was performed.

Before a runner key is reserved or startup is wired, an independent reviewer must reproduce the exact-commit scan, manually trace imported database adapters and all lock-bearing call paths, assess the existing `(74125,1)` collision possibility, and approve a distinct key with a regression test.
