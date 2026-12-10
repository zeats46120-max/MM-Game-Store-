# Advisory-lock wrapper trace — supplemental review

Date: 2026-12-10
Reviewed ref: `feat/explicit-startup-migration-gate`
Status: partial supplemental review; migration lock key remains unassigned.

No database connection or SQL execution was performed.

## Scope and verified additions

The existing `ADVISORY-LOCK-INVENTORY.md` records a direct source-text scan of the then-reviewed 71-file source/test tree and explicitly says it does not prove the absence of indirect or dynamically assembled lock acquisition.

The current branch tree contains 116 tracked files, including 75 JavaScript/TypeScript/SQL/shell source and test files. This supplemental pass fetched and inspected the following startup, worker, and proof-storage boundary modules:

| File | Finding |
|---|---|
| `pool-close-once.js` | Pool shutdown helper only; no query execution or advisory-lock expression. |
| `server.js` | Entrypoint/coordination module; no direct query call or advisory-lock expression. |
| `supplier-worker.pg.js` | Worker entrypoint; no direct query call or advisory-lock expression. |
| `supplier-outbox-worker.js` | Uses the supplied transaction client directly for transaction and business queries; no advisory-lock expression or generic query-wrapper abstraction observed. |
| `proof-storage/database-target.js` | Database target validation; no query execution or advisory-lock expression. |
| `proof-storage/runtime.js` | Runtime resource wiring; no query execution or advisory-lock expression. |
| `proof-storage/migrate.js` | Uses explicit pool/client query calls for proof-storage schema/data work; no advisory-lock expression or generic query-wrapper abstraction observed. |
| `scripts/proof-storage-migrate.js` | CLI orchestration; no query execution or advisory-lock expression. |

This pass did not inspect every source file in the 116-file tree and is not an independent second review. It therefore does not upgrade the earlier partial inventory into a complete indirect-lock audit.

## Wrapper-tracing conclusion

Within the eight inspected modules above, no generic database query wrapper was found that accepts arbitrary SQL and could conceal advisory-lock statements. The worker and proof-storage migration paths use explicit `.query(...)` calls on their supplied pool/client objects.

This is a bounded finding, not proof that no such wrapper exists elsewhere. Before key reservation, the final audit must inspect all current source files and follow:
- imported database adapters and pool/client factories;
- functions that accept SQL strings or construct query text;
- template-string or concatenated SQL passed to `.query()`;
- dynamically selected function names or indirect calls;
- generated code and migration callbacks;
- any third-party module that owns database connections.

Search both SQL function spellings and call sites, then manually trace every candidate to its implementation. Re-run this against the exact commit that introduces the runner, not merely an earlier branch snapshot.

## Existing lock behavior that extraction must preserve

1. `wallet-migrations.js` takes transaction-level two-integer lock `(74125, 1)`. When converted from a pool-owning helper to `up(client)`, the lock must execute on the runner's transaction client and remain transaction-scoped. Do not convert it to a session lock.
2. `server.pg.js` also uses `(74125, hashtext($1))` for wallet operation coordination. The possible collision at derived value `1` is an existing behavior to document and assess separately; do not change it as part of migration extraction.
3. `proof-storage/reference-lock.js` uses the one-bigint `hashtextextended($1, 0)` transaction-lock form. PostgreSQL treats the one-bigint and two-integer key forms as distinct lock-tag forms.
4. The migration runner needs a session-level lock held across multiple migration transactions on one dedicated connection. Its key is still deliberately unassigned. The runner must not reuse `(74125, 1)`, `(74124, 1)`, or a package-scoped key.

## Gate before assigning the runner lock key

- Complete a fresh, exact-commit scan across every tracked source/test file.
- Trace every query adapter, SQL-string wrapper, and dynamic SQL construction path.
- Have an independent reviewer reproduce the scan and wrapper trace.
- Reserve a distinct two-integer key pair and add a regression test for fixed-key uniqueness.
- Keep the session-level lock on the exact client that performs all ledger and migration transactions.

Until these gates are satisfied, no migration lock key should be selected and no migration apply implementation should be enabled.
