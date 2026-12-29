# Proof storage configuration

This document is UTF-8 Markdown. Keep credentials in the secrets manager, not in this file or the example environment file.

Development and disposable CI may use private local disk storage (`PROOF_STORAGE_DRIVER=local`). In `NODE_ENV=production`, the app requires an explicit durable backend: `PROOF_STORAGE_DRIVER=s3` or `PROOF_STORAGE_DRIVER=r2`; an unset or local driver fails closed. R2/S3 is never selected implicitly.

## Cloudflare R2

Set `PROOF_STORAGE_DRIVER=r2` and configure these environment variables through the deployment secrets manager (never commit credentials):

- `PROOF_R2_ENDPOINT`: `https://<account-id>.r2.cloudflarestorage.com`
- `PROOF_R2_BUCKET`: private bucket name
- `PROOF_R2_ACCESS_KEY_ID` and `PROOF_R2_SECRET_ACCESS_KEY`: R2 S3 API credentials
- `PROOF_R2_REGION`: optional; defaults to `auto`

R2 mode validates HTTPS, a Cloudflare R2 hostname, root endpoint path, and the presence of required configuration before constructing the S3-compatible client. The app does not make a network call during configuration.

## Other S3-compatible services

The existing `PROOF_STORAGE_DRIVER=s3` configuration remains available with `PROOF_S3_ENDPOINT`, `PROOF_S3_REGION`, `PROOF_S3_BUCKET`, `PROOF_S3_ACCESS_KEY_ID`, and `PROOF_S3_SECRET_ACCESS_KEY`.

## Rollout safety

Use local storage only for development and disposable CI. Production-like deployments must explicitly configure and verify a durable private S3/R2 backend before accepting proof uploads. Switching write drivers does not migrate existing proof objects; legacy local references still need their original local files, and object references require the configured bucket. Do not switch production storage drivers without a separately approved migration and backup plan.


## Proof retention cleanup

Legacy wallet deposits with the historical `Approved` status are treated as already-credited terminal deposits for retention only. The migration preserves `reviewed_at` when available and does not treat `Approved` as terminal for game orders. The versioned `0005_legacy_approved_deposit_proof_retention` migration updates the deposit trigger and expiry index for this compatibility case.

Automatic deletion of completed or rejected order/deposit proof objects is disabled unless `PROOF_RETENTION_CLEANUP_ENABLED=true` is explicitly set in the deployment secrets manager. When enabled, the server enqueues eligible proofs immediately at startup and every five minutes after the 15-day retention period; the deletion worker checks the outbox every 60 seconds. Any unset, false, or unrecognized value leaves the deletion worker stopped; proof uploads and authenticated proof access continue to use the configured storage driver. The versioned retention schema migration still runs at startup only when its migration version has not been applied.
