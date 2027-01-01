# SQL parity fixture format and capture procedure

Date: 2026-12-10
Scope: documentation/test design only; no runtime source changes.

## Purpose and hard gate

The frozen startup inventory reserves 70 migration payload IDs across the web entrypoint and five helper migrations. This document defines the byte-preserving capture format before any extraction. The inventory's source line ranges and semantic summaries are locators only; they are not fixture bytes or hashes.

Do not mark SQL parity complete, assign immutable migration IDs, or begin runtime extraction until:
- every reserved payload has been captured from the frozen source revision;
- its exact runtime UTF-8 bytes and SHA-256 are recorded;
- interpolation inputs and resolved values are explicit;
- a second reviewer has independently compared the capture to the frozen source;
- executable tests prove byte equality and rollback/retry behavior on disposable PostgreSQL.

## Reserved fixture inventory

The IDs and global order are defined in `docs/STARTUP-MIGRATION-INVENTORY.md` and must remain stable:

- WEB-001 through WEB-042: 42 inline web-startup DDL/data statements.
- OUT-001 through OUT-003: supplier outbox schema.
- PWI-001 through PWI-002: PacketUP webhook inbox schema.
- WAL-001 through WAL-016: wallet schema/seed statements.
- PRT-001 through PRT-005: proof-retention outbox schema.
- ORF-001 through ORF-002: refund-ledger schema/backfill.

The total is 70 migration payloads. Exclude the initial `SELECT 1` connectivity probe, transaction-control SQL, and the wallet transaction advisory-lock call from this payload count. Record the wallet advisory lock as a separate invariant and assert it executes on the runner-supplied transaction client before WAL-001.

## Canonical manifest shape

The eventual machine-readable manifest should be JSON (UTF-8, stable key order for review) with one record per fixture:

```json
{
  "formatVersion": 1,
  "sourceCommit": "<full frozen commit SHA>",
  "fixtures": [
    {
      "id": "WEB-001",
      "migrationId": null,
      "globalOrdinal": 1,
      "source": {
        "path": "server.pg.js",
        "blobSha": "<frozen Git blob SHA>",
        "startLine": 3065,
        "endLine": 3073,
        "localOrdinal": 1
      },
      "payload": {
        "encoding": "utf-8",
        "byteLength": 0,
        "sha256": "<lowercase hex>",
        "sql": "<exact runtime SQL string>"
      },
      "interpolation": [],
      "kind": "ddl",
      "effects": []
    }
  ]
}
```

This is a schema example only; placeholder values are not valid fixture data. Do not check in empty lengths, fabricated hashes, inferred migration IDs, or semantic SQL in place of the original payload.

For helper records, preserve the original global invocation position and helper-local statement ordinal. The `source.blobSha` must identify the exact reviewed source file. `migrationId` remains null until the migration dependency/lock review assigns an immutable ID.

## Byte capture rules

1. Freeze a full Git commit SHA and all source blob SHAs before capture. A branch name alone is not an immutable baseline.
2. Capture the exact string passed to the PostgreSQL driver after JavaScript template interpolation. For dynamic defaults (for example, `DEFAULT_MAX_ATTEMPTS`), record the source expression, input value, and resolved value.
3. Encode the captured string as UTF-8 and compute:
   - `byteLength = Buffer.byteLength(sql, "utf8")`
   - `sha256 = crypto.createHash("sha256").update(Buffer.from(sql, "utf8")).digest("hex")`
4. Do not trim, normalize line endings, collapse whitespace, change capitalization, rewrite quotes, or remove leading/trailing newlines. A whitespace-only difference is a parity failure.
5. Do not hash the JavaScript source expression, a normalized SQL string, a pretty-printed query, or a semantic summary. Hash only the exact runtime SQL string.
6. Keep transaction commands and lock acquisition outside the SQL payload fixture list, but test their exact order and client ownership separately.
7. Store SQL payloads as UTF-8 text files or JSON strings without newline conversion. If a platform rewrites line endings, compare byte buffers rather than text-rendered diffs.

## Capture and review procedure

- Use a parser/token-aware extraction harness against the frozen source commit. It must identify the exact `pool.query` / `client.query` call expression and evaluate only known literal template substitutions in a controlled fixture harness.
- Do not execute application startup, connect to a database, import modules with side effects, invoke supplier adapters, or run cleanup to capture SQL.
- If a call cannot be safely evaluated without executing application code, manually transcribe the source template into a capture artifact and require a second reviewer to compare every byte against the frozen blob. Mark the record `captureMethod: "manual-double-review"` rather than pretending it was automatically extracted.
- Emit a capture report listing missing IDs, duplicate IDs, wrong global order, unresolved interpolations, byte lengths, and SHA-256 values. The report must fail closed if any record is missing or has a placeholder.
- A reviewer must verify both the payload and the source boundary independently. The person authoring the capture must not self-approve the independent-review gate.

## Required executable parity tests

1. Assert exactly 70 unique reserved IDs and exactly one record for each ID.
2. Assert global ordinals are contiguous and match the inventory's interleaving table.
3. Assert source commit/blob SHAs and line ranges match the frozen baseline.
4. Recompute every payload's UTF-8 byte length and SHA-256 at test time.
5. Compare extracted migration SQL byte-for-byte with the frozen payload; do not compare normalized strings.
6. Assert helper bodies use only the supplied transaction client and contain no pool acquisition, independent pool query, or nested BEGIN/COMMIT/ROLLBACK.
7. Assert the wallet transaction advisory lock remains on the same supplied client and precedes wallet schema statements.
8. Assert no migration fixture contains cleanup scheduling, object-store deletion, webhook processing, supplier API calls, refund execution, or worker activation.
9. Run failure injection after each statement on disposable PostgreSQL. Verify rollback removes all partial schema/data and the ledger row; retry succeeds; second apply is a no-op.
10. Preserve existing rows and configuration, including wallet balances/transactions, supplier enabled flags, game settings, package prices, refund ledger, and proof references.

## Current status

- Reserved inventory: 70 payload IDs and global ordering documented.
- Inline web payloads: 42 source templates captured in `tests/fixtures/startup-inline-sql.json`.
- Helper payloads: 28 source templates captured in `tests/fixtures/startup-helper-sql.json`.
- Executable byte-parity tests: added for both fixture sets; tests compare exact UTF-8 bytes against the pinned source files and independently recompute each source file's Git blob SHA-1.
- CI wiring: `.github/workflows/website-syntax.yml` runs both fixture tests explicitly with `node --test` before the full `npm test` suite; this ensures the parity checks are visible as a dedicated workflow step as well as part of the general test suite.
- Dynamic helper interpolation: supplier outbox default is explicitly resolved to `DEFAULT_MAX_ATTEMPTS=5` and recorded in fixture metadata.
- SHA-256 fields: populated for all 70 payloads; both Node.js parity tests now require a 64-character digest and verify it against the exact UTF-8 source bytes.
- Independent second review: outstanding.
- Disposable PostgreSQL failure/rollback/retry proof for the proposed runner: outstanding.
- Runtime migration extraction/refactor: not started; no migration IDs assigned.

The fixture files are capture artifacts, not proof that migration execution is implemented or that the independent review gate is complete. No runtime code, database, staging environment, production service, supplier integration, or object storage was changed or invoked.
