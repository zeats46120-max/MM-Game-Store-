# Legacy PostgreSQL and JSON Migration Readiness

Status: **preparation only**. This document does not perform a migration, read a live database, or authorize production access.

## Safety boundary

- Do not use the production Render service or production Neon branch for export, testing, or migration rehearsal.
- Do not paste database URLs, passwords, access tokens, session cookies, private keys, or customer records into GitLab issues, merge requests, chat, or CI logs.
- Use only a database explicitly designated as non-production and disposable/test data.
- Keep MR !28 Draft and unmerged until the owner explicitly approves the next step.

## 1. Obtain a schema-only reference (non-production only)

Ask the database owner/operator to confirm in writing that the selected database is non-production and contains no production customer/payment data. If no such database exists, stop here; do not substitute production.

On a trusted machine that already has PostgreSQL client tools installed, set the connection string locally in the shell as `NON_PROD_DATABASE_URL`. Do not put the value in a command, script, issue, or chat transcript.

Run:

```sh
test -n "${NON_PROD_DATABASE_URL:-}" || { echo "NON_PROD_DATABASE_URL is not set"; exit 1; }
pg_dump --schema-only --no-owner --no-privileges "$NON_PROD_DATABASE_URL" > nonprod-schema-only.sql
```

The output should contain schema definitions only, not table rows. Before sharing it, inspect it for embedded secrets, comments containing credentials, or private hostnames; remove those items without changing table/column/constraint definitions. Share only the sanitized schema file through an approved private channel. Never commit connection strings or database dumps containing data.

If the database provider offers a schema-only export through its dashboard, use that option instead and apply the same sanitization checks.

## 2. Legacy JSON and upload inventory (source device only)

The old Android MVP used `data.json` and an `uploads/` directory. Both are ignored by Git, so their contents cannot be inferred from this repository.

On the authorized source device, first check whether these paths exist. Do not upload or print their contents:

- `data.json`
- `uploads/`

Record only a non-sensitive inventory: whether each path exists, file count, total size, and (for JSON) top-level key names and array lengths. Do not include usernames, emails, password hashes, order details, payment references, proof images, or file contents in the inventory.

Proof filenames in JSON may refer to binary files in `uploads/`; a JSON-only import would not preserve proof attachments. Any later proof-file migration needs a separate private transfer and retention/security review.

## 3. Compatibility review required before writing an importer

Once an approved non-production schema reference and a sanitized legacy inventory are available, compare:

- Existing table and column names, types, nullability, defaults, unique constraints, indexes, and foreign keys.
- ID preservation and sequence/counter reset behavior.
- Customer bcrypt hash compatibility; never export or log plaintext passwords.
- Guest orders whose `customer_id` is null.
- Legacy order payment method and contact fields.
- Proof-file references and corresponding binary files.
- Existing wallet, deposit, withdrawal, referral, supplier, and price-history records, if present.

Do not map legacy order statuses such as `Approved` without an owner-approved business rule. Do not change financial rules during migration work.

## 4. Exit criteria

Migration implementation may be proposed only after:

1. A sanitized, non-production schema-only reference is reviewed.
2. The source-device inventory is reviewed without exposing personal or payment data.
3. A field-by-field mapping and conflict policy is documented.
4. A disposable-database import test proves row counts, IDs, references, sequences, password-hash handling, and proof-file handling.
5. Owner approval is obtained for the migration plan.

Until then, the only verified result is fresh-database bootstrap and repeat-startup CI. That does **not** prove compatibility with an existing database or successful legacy JSON import.
