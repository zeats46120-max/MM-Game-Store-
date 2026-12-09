# Private payment-proof object storage migration plan

## Current implementation verified on main

- Wallet deposit uploads are received through Multer disk storage in the service-local `uploads/` directory, capped at 5 MiB, and then checked against JPEG, PNG, and WebP file signatures before the final filename is stored in `wallet_deposits.proof_file`.
- Wallet deposit proof downloads query the database with either the admin session or the owning customer ID, then serve the local file with `private, no-store` and `nosniff` headers.
- Order proof downloads use the same admin-or-owning-customer authorization pattern and the same local upload directory.
- The scheduled 15-day cleanup handles both reviewed wallet deposits and non-Pending orders. Pending records are excluded from both paths. Deposit age is measured from `COALESCE(reviewed_at, created_at)`; order age is measured from `orders.created_at`. Cleanup deletes one file per short transaction and clears only the matching proof reference after local deletion succeeds or the file is already absent.
- Render's current Free service filesystem is ephemeral. A successful deployment does not make local proof files durable.

## Non-negotiable invariants

1. Both order and wallet-deposit proof routes must use the same private storage abstraction. Do not migrate only one route.
2. Keep bucket/container private. Never enable public ACLs, public listing, or permanent public object URLs.
3. Keep authorization in the application before reading an object: admin may review; a customer may read only their own record. An opaque key is not authorization.
4. Keep `Cache-Control: private, no-store`, the verified MIME type, and `X-Content-Type-Options: nosniff` on downloads.
5. Enforce the 5 MiB limit and validate file signatures (not just browser MIME or filename extension) before object upload.
6. Use server-generated, unpredictable object keys. Never use customer-supplied filenames, IDs, or paths as object keys.
7. Do not delete a database reference until object deletion has succeeded or the provider confirms the object is absent.
8. Never change wallet balances, deposit status, order status, supplier state, or refund ledgers as part of proof-storage migration.
9. Do not enable object-storage mode until staging tests, existing-file migration, rollback, and persistence checks have passed.

## Provider selection

Use a private S3-compatible object store only after the owner chooses a provider. Compare total monthly cost, Myanmar access latency, supported region, egress fees, lifecycle controls, encryption, versioning, access logging, and credential rotation. Keep the application adapter provider-neutral so an S3-compatible endpoint can be configured without changing route authorization.

Credentials belong only in Render environment secrets. Expected configuration should be explicit and validated at startup, for example:

- `PROOF_STORAGE_DRIVER=local|s3`
- `PROOF_S3_ENDPOINT` (provider endpoint; HTTPS required outside local tests)
- `PROOF_S3_REGION`
- `PROOF_S3_BUCKET`
- `PROOF_S3_ACCESS_KEY_ID`
- `PROOF_S3_SECRET_ACCESS_KEY`

Do not add real values to source control, examples, logs, test fixtures, or browser JavaScript. Do not silently fall back from a configured S3 driver to local storage: fail startup clearly if required configuration is missing.

## Storage adapter contract

Implement and unit-test a small server-only adapter with these operations:

- `put({ key, body, contentType, contentLength })`: private upload; reject unsupported MIME types and sizes over 5 MiB.
- `get({ key })`: return a readable stream and trusted content metadata; distinguish not-found from provider/network errors.
- `delete({ key })`: idempotent deletion; treat provider-confirmed not-found as success.
- `head({ key })`: verify existence and metadata for migration/reconciliation.

The adapter must not generate signed public URLs. Routes should stream bytes through the authenticated application endpoint. Apply bounded network timeouts and retry only safe idempotent operations. Do not log credentials, object bodies, customer information, or complete provider request headers.

## Object-key and database compatibility

- New keys should use a fixed namespace and cryptographically random identifier, for example `proofs/v1/<random-hex>.<validated-extension>`.
- Keep the existing `proof_file` column as the reference during the first migration to avoid a risky simultaneous schema redesign.
- Use a recognizable, versioned storage reference for new objects (for example `s3:v1:proofs/v1/<key>`) while treating legacy bare filenames as local references. Parse references strictly; reject path traversal, backslashes, NUL bytes, unexpected prefixes, and malformed keys.
- Do not store provider URLs or credentials in the database.
- The adapter must never infer a storage backend from an arbitrary URL or accept a client-supplied key.

## Upload flow

1. Receive the file into a bounded temporary location; enforce the 5 MiB limit.
2. Read enough bytes to identify the actual JPEG/PNG/WebP signature; reject mismatches and unsupported content.
3. Generate the opaque key on the server and upload to the private bucket.
4. Insert the returned storage reference into the appropriate database row.
5. If the database insert fails after the object upload, attempt an idempotent object deletion. If deletion fails, record a safe server-side error and let an orphan-reconciliation job find it; never return a successful upload response.
6. Remove the local temporary file in every success and failure path.

A storage outage must fail the upload clearly. It must not create a database row pointing at an object that was never stored.

## Download flow

1. Validate the route ID.
2. Query the relevant record with the existing authorization predicate (admin session or matching customer ID).
3. Parse the stored reference as either a legacy local filename or a versioned object key.
4. Fetch from the configured private backend and stream through the application response.
5. Set trusted content type from validated metadata/extension, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`.
6. Map provider-confirmed missing objects to 404. Treat provider timeouts/errors as 503/500 without leaking provider details.
7. Never redirect the customer to a public bucket URL.

## Retention and deletion

- Preserve the wallet-deposit policy: delete proof objects 15 days after review for Completed/Approved/Rejected deposits; Pending deposits are excluded. Deposit age uses `COALESCE(reviewed_at, created_at)`.
- Preserve the owner-approved order-proof policy: delete proof objects 15 days after `orders.created_at` for non-Pending orders; Pending orders are excluded.
- For both record types, delete from the selected backend first and clear only the corresponding `proof_file` reference after confirmed deletion or provider-confirmed absence. A provider timeout or deletion error must leave the database reference intact for retry.
- Proof cleanup must not delete order, deposit, wallet, transaction, or refund records and must not change balances or statuses.
- Add metrics/counters for deleted, missing, retried, and failed objects without logging keys or customer identifiers.
- Add a dry-run mode and a bounded orphan scan before enabling automatic cleanup.

## Existing-file migration and rollback

1. Keep production in local mode while the provider is configured and validated in a separate staging service/bucket.
2. Inventory every non-empty `orders.proof_file` and `wallet_deposits.proof_file` reference, count files on disk, and identify missing, duplicate, unsafe, or unsupported entries. Do not print filenames or customer data into public logs.
3. Copy each valid local file to a new private object key; verify size and content signature after upload.
4. Update only that row's storage reference after the uploaded object is verified. Use a conditional update so concurrent changes are not overwritten.
5. Keep the original local file until the object reference has been read back successfully through the authenticated application route.
6. Produce a reconciliation report of total references, copied objects, verified objects, missing local files, failures, and remaining legacy references.
7. Test rollback by switching the staging service back to local mode while retaining the original files and database backup.
8. Only after all references are verified should production be switched to object-storage mode. Keep legacy local reads during a defined rollback window.
9. Do not delete old local files until a separate owner-approved retention/cleanup step and a fresh independent database backup are complete.

## Required tests before production switch

- Valid JPEG, PNG, and WebP upload; spoofed MIME, mismatched extension/signature, empty, oversized, and malformed files.
- Upload success followed by database failure; ensure orphan cleanup is retryable.
- Admin can read both proof types; customer can read only their own; another customer and logged-out visitor are denied.
- Object key traversal, malformed prefixes, unexpected extensions, and arbitrary URL values are rejected.
- Missing object, timeout, throttling, provider 5xx, and deletion failure behavior.
- Repeated delete is safe; a failed delete never clears the database reference.
- Pending deposits and Pending orders are never removed; reviewed deposits become eligible 15 days after review (falling back to creation time), and non-Pending order proofs become eligible 15 days after order creation.
- Cleanup changes only proof files and their matching database references; order/deposit/wallet/transaction records and balances remain unchanged.
- Redeploy/restart does not lose newly uploaded proofs; reads continue through the private application proxy.
- Restore database backup and reconcile object references in an isolated staging environment.

## Rollout gate

The production switch is blocked until all tests above pass, existing files are migrated and verified, the provider and budget are chosen, secrets are installed securely, and a rollback drill is recorded. Supplier workers, payment processing, wallet logic, and customer order/refund behavior are outside this change and must remain unchanged.
