# Private payment-proof object storage migration plan

## Current implementation verified on main

- Wallet deposit uploads are received through Multer disk storage in the service-local `uploads/` directory, capped at 5 MiB, and then checked against JPEG, PNG, and WebP file signatures before the final filename is stored in `wallet_deposits.proof_file`.
- Wallet deposit proof downloads query the database with either the admin session or the owning customer ID, then serve the local file with `private, no-store` and `nosniff` headers.
- The `/api/orders/:id/proof` endpoint is a private read endpoint using the admin-or-owning-customer authorization pattern and the local upload directory. The current customer order flow does not expose an order-proof upload route; do not treat legacy `orders.proof_file` values as evidence that new order uploads are supported.
- The scheduled 15-day cleanup handles both reviewed wallet deposits and non-Pending orders. Pending records are excluded from both paths. Deposit age is measured from `COALESCE(reviewed_at, created_at)`; order age is measured from `orders.created_at`. Cleanup records a durable deletion-outbox item and clears the source reference in one transaction; file deletion runs afterward and failed deletions remain retryable.
- Render's current Free service filesystem is ephemeral. A successful deployment does not make local proof files durable.


## Additional pre-migration findings (2026-12-09)

### Order proof upload scope

The current main-branch source has a private order-proof **download** endpoint, but no customer-facing order-proof upload endpoint was found in the server routes or customer UI. Wallet deposit screenshots are uploaded through the deposit route. Therefore:

- Keep order-proof migration and retention support for any legacy/non-empty `orders.proof_file` references.
- Do not add or advertise a new order screenshot upload flow as part of the R2 migration unless a separate product requirement is approved.
- Inventory order proof references before migration; an empty inventory is valid and should be reported as such.

### Cleanup transaction crash window — status corrected on migration branch

The paragraph above describes the earlier main-branch implementation observed before the migration-branch outbox work. It is superseded by the implementation verified on `migration/github-main-20261213` on 2026-12-13:

- The source proof reference is cleared and the durable deletion intent is inserted in the same PostgreSQL transaction.
- Local file unlink happens only after that transaction commits.
- Failed unlinks retain retry metadata; retry after an unlink-before-outbox-delete crash treats the missing local file as success.
- Unit and PostgreSQL integration tests cover failed reference updates, failed deletes, and retry after an already-completed unlink.

Therefore, the local-backend unlink-before-commit crash window is closed on this branch. The remaining R2-specific blockers are backend-aware outbox dispatch, provider timeout/restart/retry tests, and the upload/download adapter integration described below. Do not enable R2 mode or change production storage until those gates pass.

## Migration branch implementation status (2026-12-13)

The migration branch now implements a durable PostgreSQL deletion outbox for the existing local-file backend:

- Expired proof references are inserted into `proof_deletion_outbox` and cleared from the source row in the same database transaction.
- The file is unlinked only after that transaction commits.
- If unlink fails, the outbox item remains with retry metadata. If the process stops after unlink but before removing the outbox item, a retry treats the already-absent file as success.
- The branch includes unit and PostgreSQL integration coverage for transactional enqueue, failed reference updates, failed deletes, and retry after an already-completed unlink.

This closes the previously documented unlink-before-database-commit crash window for the local backend.

The migration branch now also contains an initial provider-neutral adapter layer:

- Strictly parses legacy local references and versioned `s3:v1:proofs/v1/<random-key>` references; arbitrary URLs, traversal, malformed prefixes, and unexpected extensions are rejected.
- Provides local and S3-compatible adapter contracts for private put/get/head/delete operations. The runtime loads AWS SDK for JavaScript v3 and the Smithy Node HTTP handler only when `PROOF_STORAGE_DRIVER=s3`; both packages are declared in `package.json` and the lockfile. Local mode does not load the SDK or require network access.
- Allows the retention outbox to dispatch deletion through an injected storage router. Unit tests cover S3 reference dispatch and a failed provider delete remaining retryable.

The migration branch wires wallet-deposit proof uploads and private wallet-deposit/order proof downloads through the storage abstraction. Uploads land in a local temporary file first, are checked against JPEG/PNG/WebP signatures, and are stored through the selected backend. Both download routes retain admin-or-owning-customer authorization and stream bytes through the application with private no-store and nosniff headers. The retention scheduler uses the same storage router. If a database insert fails after object upload, the application first attempts idempotent provider deletion; if that fails, it queues the object in `proof_deletion_outbox` using the reserved `wallet_deposits` source record ID `-1`, which the existing worker retries. Only when PostgreSQL is unavailable for both the original insert and the enqueue attempt does the helper return a deferred-cleanup result; that exceptional case still requires external lifecycle/operations recovery. The leased outbox commits its claim before filesystem/provider I/O; a crash after deletion but before outbox removal is safe because deletion is idempotent and the lease makes the intent retryable. The current branch CI pipeline passes, but this does not establish real R2 connectivity or production readiness. Still unproven: real R2 connectivity, provider timeout/restart fault tests, full authenticated-route integration tests, existing-file migration, and staging rollback. Do not enable R2 mode.

Owner setup update: the private bucket `mm-game-store-private-proofs` has been created in Cloudflare R2 and a scoped R2 API token has been generated. Keep its credentials private; never put them in GitLab or chat. Bucket creation does not mean the application is connected.

## Non-negotiable invariants

1. Both order and wallet-deposit proof routes must use the same private storage abstraction. Do not migrate only one route.
2. Keep bucket/container private. Never enable public ACLs, public listing, or permanent public object URLs.
3. Keep authorization in the application before reading an object: admin may review; a customer may read only their own record. An opaque key is not authorization.
4. Keep `Cache-Control: private, no-store`, the verified MIME type, and `X-Content-Type-Options: nosniff` on downloads.
5. Enforce the 5 MiB limit and validate file signatures (not just browser MIME or filename extension) before object upload.
6. Use server-generated, unpredictable object keys. Never use customer-supplied filenames, IDs, or paths as object keys.
7. Do not clear a database reference unless a durable deletion-outbox record is inserted in the same transaction. The outbox may then retry deletion after commit; do not discard the intent until deletion succeeds or the provider confirms the object is absent.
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
5. If the database insert fails after the object upload, attempt an idempotent object deletion. If deletion fails, enqueue the object in `proof_deletion_outbox` with the reserved `wallet_deposits` source record ID `-1` so the existing worker can retry it; never return a successful upload response. If PostgreSQL is unavailable for both the insert and enqueue, report deferred cleanup for external operational recovery.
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
- For both record types, insert a durable deletion-outbox intent and clear only the corresponding `proof_file` reference in the same database transaction. Delete from the selected backend after commit. A provider timeout or deletion error must leave the outbox intent and retry metadata intact; do not discard the intent until deletion succeeds or the provider confirms the object is absent.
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
- Repeated delete is safe. If backend deletion fails after the transaction commits, the source reference may already be cleared, but the durable outbox intent and retry metadata must remain until deletion succeeds or the provider confirms the object is absent.
- Pending deposits and Pending orders are never removed; reviewed deposits become eligible 15 days after review (falling back to creation time), and non-Pending order proofs become eligible 15 days after order creation.
- Cleanup changes only proof files and their matching database references; order/deposit/wallet/transaction records and balances remain unchanged.
- Redeploy/restart does not lose newly uploaded proofs; reads continue through the private application proxy.
- Restore database backup and reconcile object references in an isolated staging environment.

## Rollout gate

The production switch is blocked until all tests above pass, existing files are migrated and verified, the provider and budget are chosen, secrets are installed securely, and a rollback drill is recorded. Supplier workers, payment processing, wallet logic, and customer order/refund behavior are outside this change and must remain unchanged.


## Staging inventory evidence (2026-12-13)

A read-only query against the Render-managed `mm-game-store-staging-db` confirmed that both `orders.proof_file` and `wallet_deposits.proof_file` exist, and that both tables currently have zero non-empty proof references (zero Pending and zero non-Pending rows with references). This is staging-only evidence and is not a substitute for production inventory.

The production database is hosted separately on Neon and is not available through the connected Render Postgres query. Production proof inventory therefore remains an explicit migration blocker until an owner-approved, read-only Neon inventory check is performed.

At this check, the staging Render service still has no configured health-check path. Configure `/health` in the staging service settings and perform an external HTTP smoke check before any staging rollout that depends on Render health checks.

No production database was queried or changed. No proof objects were migrated, and R2 remains disabled.
