# Private payment-proof object storage migration plan

## Current implementation verified on main

- Wallet deposit uploads are received through Multer disk storage in the service-local `uploads/` directory, capped at 5 MiB, and then checked against JPEG, PNG, and WebP file signatures before the final filename is stored in `wallet_deposits.proof_file`.
- Wallet deposit proof downloads query the database with either the admin session or the owning customer ID, then serve the local file with `private, no-store` and `nosniff` headers.
- The `/api/orders/:id/proof` endpoint is a private read endpoint using the admin-or-owning-customer authorization pattern and the local upload directory. The current customer order flow does not expose an order-proof upload route; do not treat legacy `orders.proof_file` values as evidence that new order uploads are supported.
- The scheduled 15-day cleanup handles both reviewed wallet deposits and non-Pending orders. Pending records are excluded from both paths. Deposit age is measured from `COALESCE(reviewed_at, created_at)`; order age is measured from `orders.created_at`. The deployed durable deletion outbox queues the deletion intent and clears the proof reference atomically, then drains idempotent local-file deletions with retry state.
- Render's current Free service filesystem is ephemeral. A successful deployment does not make local proof files durable.


## Additional pre-migration findings (2026-12-09)

### Order proof upload scope

The current main-branch source has a private order-proof **download** endpoint, but no customer-facing order-proof upload endpoint was found in the server routes or customer UI. Wallet deposit screenshots are uploaded through the deposit route. Therefore:

- Keep order-proof migration and retention support for any legacy/non-empty `orders.proof_file` references.
- Do not add or advertise a new order screenshot upload flow as part of the R2 migration unless a separate product requirement is approved.
- Inventory order proof references before migration; an empty inventory is valid and should be reported as such.

### Cleanup transaction crash window — addressed for local storage; live R2 mode still gated

The deployed local cleanup path now uses `proof_deletion_outbox`: it commits a deletion intent and clears the matching proof reference atomically, then drains the outbox. If a local unlink succeeds but the process crashes before the outbox row is removed, retry treats an already-missing file as success. Failed deletions remain queued with retry state. The feature branch now preserves this protocol for versioned S3 references and adds an orphan-deletion outbox for uploads whose database insert fails after object creation. Unit/PostgreSQL tests cover provider timeout, retained intent, and retry recovery. Live R2 restart/recovery and authenticated route verification are still required before object-storage mode is enabled.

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

## Chosen provider: Cloudflare R2

The owner selected Cloudflare R2 for private proof-object storage. This is a provider selection only; it does not authorize production migration or switching uploads away from local storage.

### Owner account setup

1. In Cloudflare Dashboard, open **Storage & databases → R2 object storage → Overview** and enable/purchase R2 if the account requires it before creating API tokens.
2. Create one bucket, suggested name: `mm-game-store-private-proofs`. Use the **Standard** storage class. Keep the bucket private; do not connect a public custom domain, enable public access, or enable public listing.
3. For the bucket location hint, choose **Asia-Pacific (APAC)** if offered, because most expected readers are in Myanmar. This is a best-effort placement hint, not a location guarantee. Leave jurisdiction at the default; do not choose EU/US jurisdiction unless there is a specific compliance requirement because jurisdiction-specific endpoints must then be used.
4. After the bucket exists, open **Manage R2 API Tokens → Create Account API token** (or the equivalent available option).
5. Choose **Object Read & Write** and scope it to this bucket only. Do not choose Admin Read & Write or all-buckets access.
6. Copy the **Access Key ID**, **Secret Access Key**, **Account ID**, bucket name, and S3 endpoint into the owner's password manager. The Secret Access Key is shown only once. Never paste it into this chat, GitHub, source files, screenshots, or ordinary messages.
7. The standard endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`; the S3 SDK region is `auto`. Use the endpoint shown by Cloudflare for the account/bucket configuration.

Official setup references:
- Cloudflare R2 S3 setup: https://developers.cloudflare.com/r2/get-started/s3/
- R2 token permissions and endpoint: https://developers.cloudflare.com/r2/api/tokens/
- R2 data-location hints: https://developers.cloudflare.com/r2/reference/data-location/
- AWS SDK for JavaScript v3 with R2: https://developers.cloudflare.com/r2/examples/aws/aws-sdk-js-v3/

### Render secret names (values are never committed)

After application adapter code and staging tests are ready, configure these as Render environment secrets only:
- `PROOF_STORAGE_DRIVER=s3` (do not set this yet)
- `PROOF_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
- `PROOF_S3_REGION=auto`
- `PROOF_S3_BUCKET=mm-game-store-private-proofs`
- `PROOF_S3_ACCESS_KEY_ID=<R2 Access Key ID>`
- `PROOF_S3_SECRET_ACCESS_KEY=<R2 Secret Access Key>`

Do not add any of these secrets until the adapter is implemented and tested in a separate staging service. The production driver must remain `local`/unset until the full migration and rollback gates below pass. Never ask the owner to send secret values in chat.

## Owner setup status (2026-12-09)

The owner completed the Cloudflare R2 dashboard setup during this work session:

- R2 subscription activated.
- Private bucket created: `mm-game-store-private-proofs`.
- Bucket storage class: Standard; location selection: Automatic with Cloudflare showing Asia Pacific; jurisdiction left at the default.
- Account API token created with Object Read & Write, scoped only to `mm-game-store-private-proofs`, with a one-year TTL. Client IP filtering was left unset because a stable Render egress IP has not been established.
- The owner reports saving the credential details locally. No credential values were shared in chat or committed to GitHub.

This confirms dashboard setup only. It does not prove API connectivity from the application, and it does not authorize adding production environment variables or switching the live service to R2. The bucket must remain private.

## Provider selection

Cloudflare R2 is the selected provider. Keep the application adapter provider-neutral so an S3-compatible endpoint can be configured without changing route authorization. Before rollout, still verify current plan costs, APAC placement, egress terms, lifecycle controls, encryption, versioning, access logging, and credential rotation.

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

## Implementation integration notes (verified against current source)

- The current runtime keeps Multer disk storage as a bounded temporary upload location. `PROOF_STORAGE_DRIVER` defaults to `local`; only an explicit `s3` setting constructs the S3 client and requires the complete HTTPS endpoint/credential configuration. The deposit route validates JPEG/PNG/WebP signatures before the shared runtime stores the proof.
- Private order and deposit proof downloads retain their existing admin-or-owning-customer database predicates, then use a shared private streaming helper for local files or S3 object streams. The helper preserves `private, no-store` and `nosniff`; authorization remains in the routes, never in the storage adapter.
- The retention module distinguishes legacy local basenames from strict `s3:v1:` references and routes S3 deletion intents through an injected storage adapter. Malformed or unknown schemes are retained for investigation; unavailable providers record retryable errors. A separate `proof_storage_orphan_outbox` handles failed cleanup after an uploaded object cannot be linked to a database record.
- S3 proof-reference writes and orphan deletion now share a PostgreSQL transaction-scoped advisory lock keyed by the validated reference. Deposit uploads acquire it and verify the object with `HeadObject` before inserting the reference; migration acquires it around the conditional reference update; orphan cleanup holds it across both source-table checks, provider deletion, and outbox commit. PostgreSQL integration tests exercise both possible lock orderings.
- The repository uses `npm ci` in both GitHub Actions workflows. Adding `@aws-sdk/client-s3` requires a real regenerated and committed `package-lock.json`; changing only `package.json` will make CI fail. Do not hand-edit lockfile dependency trees.
- GitHub Actions runs unit tests and PostgreSQL proof-retention integration tests on pull requests. The branch adds injected S3-client tests, PostgreSQL orphan-outbox retry coverage, real HTTP tests for private order/deposit download authorization and streaming, plus static wiring checks for signature-before-upload. Live R2 connectivity, multipart upload failure-path verification, and provider restart/persistence checks still belong in a separate staging environment.
- The current workflows install dependencies with `npm ci`, so the adapter branch must be validated by the existing CI before it can be considered merge-ready. The production Render service must continue deploying only from `main`; do not add R2 secrets or change the production storage driver as part of this implementation PR.



## Implementation status on the feature branch (2026-12-09)

The open implementation PR adds a first server-only foundation:

- `proof-storage/s3.js` uses AWS SDK for JavaScript v3 with an HTTPS-only endpoint, bucket-scoped credentials, path-style S3 requests, bounded connection/request timeouts, and a limited retry count. It exposes private `put`, `get`, `head`, and idempotent `delete` operations; it does not create public URLs or set public ACLs.
- New object keys are restricted to `proofs/v1/<48 lowercase hex characters>.(jpg|png|webp)`. Upload metadata is limited to the supported image MIME types and 5 MiB maximum. Signature verification remains the responsibility of the existing upload route before calling the adapter.
- `wallet-proof-retention.js` now parses legacy local references and versioned `s3:v1:` references. S3 outbox deletion requires an injected provider; provider errors remain retryable, and malformed references are not silently deleted.
- Isolated unit tests cover key validation, private command inputs, MIME/size checks, missing objects, provider timeout propagation, retained outbox intents, and simulated retry recovery. HTTP tests cover admin/owner access, unauthorized customers, logged-out denial, private headers, local legacy reads, and S3 streaming.

The adapter is now wired into `server.pg.js` behind the explicit `PROOF_STORAGE_DRIVER=s3` feature flag. The live Render service has not been configured with that flag or any R2 secrets, so production remains on local storage. The orphan outbox is durable when PostgreSQL is reachable; if the database itself is unavailable during an ambiguous upload failure, a separate bucket inventory/reconciliation pass is still required. Existing-file migration/reconciliation, live R2 connectivity, authenticated multipart upload failure-path tests, and staging restart/rollback drills remain outstanding.


## Read-only inventory command

The feature branch adds `npm run proofs:inventory` (`scripts/proof-storage-inventory.js`). It reads only `orders.proof_file`, `wallet_deposits.proof_file`, and the local `uploads/` directory. It reports counts for local/S3/invalid/duplicate/missing references, disk file count/bytes, and unreferenced local files. It deliberately omits filenames, record IDs, customer data, and object keys from output. It does not modify the database or files and does not verify remote S3 objects; run it in staging first and retain its count-only report as migration evidence.


## Guarded local-to-R2 migration command

The feature branch also adds `npm run proofs:migrate`. It is dry-run by default and reports counts only. Apply mode requires `--apply` plus all explicit guards: `PROOF_MIGRATION_ENV=staging`, `PROOF_MIGRATION_ALLOW_WRITE=1`, `PROOF_MIGRATION_CONFIRM=I_UNDERSTAND_STAGING_ONLY`, and `PROOF_STORAGE_DRIVER=s3`, plus the R2 credentials. It processes bounded batches, validates the actual image signature and extension, uploads to a random key, verifies object MIME/size with `HeadObject`, and conditionally updates only the matching `proof_file` value. A concurrent reference change causes the new object to be deleted or queued as an orphan. Original local files are never deleted by this command. It must first be exercised against a staging database and bucket; do not run apply mode against production.


### Migration CLI safety

- `npm run proofs:inventory` is read-only and prints aggregate counts only.
- `npm run proofs:migrate` defaults to dry-run and reads `DATABASE_URL`.
- Apply mode requires `--apply`, `PROOF_MIGRATION_ENV=staging`, `PROOF_MIGRATION_ALLOW_WRITE=1`, `PROOF_MIGRATION_CONFIRM=I_UNDERSTAND_STAGING_ONLY`, `PROOF_STORAGE_DRIVER=s3`, and a separate `PROOF_MIGRATION_DATABASE_URL`. It refuses to use the same URL as `DATABASE_URL`.
- Never set the apply flags or migration database URL on the production Render service. Apply mode has not been run; the operator must first create and verify a separate staging database and test backups/rollback.


### Additional hardening (2026-12-09)

- Legacy local proof migration now opens files with `O_NOFOLLOW` and checks the opened file descriptor's type and size before reading. This closes the symlink-swap gap between a path check and a later read.
- Legacy local proof downloads use the same no-follow file-handle approach and stream the opened descriptor through the authenticated application response; symlinks that escape the uploads directory are rejected.
- S3 proof downloads now require exact MIME metadata and a valid 1-byte-to-5-MiB content length before streaming. Missing metadata is treated as invalid rather than silently inferred.
- S3 uploads accept bounded in-memory buffers only; arbitrary streams are not accepted by the adapter.
- Migration scans each table using an increasing record-ID cursor, so large datasets continue beyond the first batch. An ambiguous database commit preserves the uploaded object until its reference can be reconciled.
- CI syntax-checks the migration engine and exercises symlink rejection, strict object metadata, private local streaming, and migration pagination. At feature-branch head `e52fbbc66a441df00c79b5261304fd9d1996d565`, the Website Syntax Checks workflow completed successfully with 141 tests passing, 0 failing, and 12 skipped; the PostgreSQL Transaction Tests workflow also completed successfully. These are automated CI results only: they do not establish live R2 connectivity or staging/production readiness.
