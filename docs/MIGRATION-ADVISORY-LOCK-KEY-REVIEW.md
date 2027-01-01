# Migration advisory-lock key review

Date: 2026-12-11

## Decision

Reserve two-integer advisory-lock key (74126, 1) as the proposed migration-runner session-lock key. The runner deliberately continues to require its caller to supply an explicitly reviewed, frozen two-integer key; this review does not wire a default into the runner or authorize applying migrations.

## PostgreSQL key-space semantics

PostgreSQL documents two distinct advisory-lock identifier spaces: one 64-bit bigint key, or a pair of 32-bit integer keys. The two key spaces do not overlap. The pg_locks view exposes the distinction as objsubid = 1 for the bigint form and objsubid = 2 for the two-integer form. Therefore the existing one-key hashtextextended(reference, 0) lock in proof-storage/reference-lock.js cannot collide with a two-integer migration key merely because the numeric bit patterns happen to match.

References:
- PostgreSQL 19, Advisory Lock Functions: https://www.postgresql.org/docs/19/functions-admin.html
- PostgreSQL 17, pg_locks view: https://www.postgresql.org/docs/17/view-pg-locks.html

## Two-integer source inventory

At reviewed head 757c859f9ab91f11765e78c1e100f81fd27abdd8, the production-source inventory test enumerates the known two-integer advisory-lock families:
- server.pg.js: (74124, 1) supplier/pricing coordination; (74123, package_id) package coordination; (74125, hashtext(customer_key)) order idempotency.
- wallet-migrations.js and src/db/migrations/legacy-helper-callbacks.js: (74125, 1) wallet migration coordination.

The existing order-idempotency lock uses the same first key 74125 with hashtext(customer_id || ':' || idempotency_key) as its second integer. It therefore shares that two-integer family with the wallet migration's fixed (74125, 1) key; if a particular hash result is 1, those two operations will serialize on the same lock resource. This is a pre-existing application-level namespace overlap, not a collision with the proposed (74126, 1) key. No change to the existing lock behavior is included in this migration-gate work.

The proposed first-key namespace 74126 is not claimed by the reviewed production source. The regression test now rejects any advisory-lock call using first integer key 74126, not only the exact pair (74126, 1).
A PostgreSQL integration test also acquires the two-integer key (74126, 1) and the numerically corresponding bigint key ((74126 << 32) | 1) simultaneously on the same backend, then asserts that pg_locks reports both rows with objsubid values 2 and 1 respectively. This exercises the documented key-space distinction on the PostgreSQL version used by CI; it does not establish that an unrelated application has not claimed the candidate key.

## Scope and limitations

This is a bounded source-level collision review of the tracked production code in this repository. It cannot prove that an external process, an untracked deployment script, another application sharing the same database, or future code does not independently claim (74126, 1). Before wiring the key into a live entrypoint, confirm the shared-database lock namespace with the operational owner and repeat the source/configuration inventory against the exact deployment artifact.

A separate payload-catalog regression test also scans all 70 captured SQL fixtures for a bounded list of known server-side execution, external-access, backend-control, sleep, and sequence-mutation primitives. This is a lexical guard over the captured source text, not a SQL parser or proof against effects of unknown triggers, rules, extensions, or database-side code.

No migration manifest is frozen by this note. No staging or production database was queried or changed. The runner remains unwired to the website/worker startup paths, and no migration was applied.
