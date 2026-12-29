# MMGS Staging Operations Runbook

## Purpose and scope
This runbook covers read-only verification and controlled staging checks. It does not authorize production deployment, production database changes, real payment actions, live supplier fulfilment, wallet adjustments, or object deletion.

## Preflight identity checks
- Record Render service ID, deploy ID, commit SHA, and status.
- Identify database target through a safe non-secret identity check. Never print `DATABASE_URL`, passwords, tokens, or connection strings in logs, chat, or CI artifacts.
- Confirm intended Neon project, branch ID, and database name from provider metadata. If hosting connection cannot be tied to that identity, stop before migration or mutation.
- Query schema metadata only: migration ledger, expected tables/columns/indexes, and database identity. Do not query customer, wallet, order, or proof rows for routine readiness checks.

## Proof storage checks
Before proof upload, migration, or cleanup, verify with provider:
- Bucket is private and public access is blocked.
- Encryption at rest and TLS transport requirements are enabled.
- Credentials are least-privilege and scoped to intended bucket/prefix.
- Versioning state is known; deletion semantics account for versions and delete markers.
- Backup/restore and retrieval are tested with a disposable object in a separate test bucket.
- Legacy local references have an inventory and tested recovery path.

Do not write/delete test objects in the live proof bucket during a read-only audit. Do not enable retention cleanup until database target and recovery plan are verified and owner approval is recorded.

## CI and application checks
- Run `npm ci` and `npm test` in a disposable environment.
- Run GitLab CI for the exact MR head SHA.
- Review failed/retried jobs, test report totals, and job traces.
- Use synthetic customer/admin accounts and synthetic payment-proof fixtures only.
- Verify authorization, CSRF, wallet idempotency, terminal review states, duplicate proof rejection, and supplier pricing calculations.
- Keep real supplier integrations disabled during these tests.

## CSP rollout
- Collect Content-Security-Policy-Report-Only reports across customer/admin flows.
- Classify violations as required behavior, third-party asset, or unexpected injection.
- Fix required sources and remove unnecessary sources.
- Validate candidate enforcing policy on staging using the complete browser suite.
- Enforce only through a separate reviewed change with rollback instructions. Do not silently switch the live policy.

## Stop conditions
Stop and report to owner if database identity cannot be verified; migration state differs from expected schema; proof references cannot be mapped to recoverable objects; bucket privacy/encryption/versioning is unknown; tests touch non-synthetic records; or a pipeline attempts production deployment/live supplier/payment actions.

## Owner approval gates
Explicit owner approval is required before production deployment, database mutation outside disposable staging, enabling retention deletion, moving/deleting proof objects, live payment integration, supplier fulfilment, wallet adjustments, or payout actions. Keep merge approval specific to the requested MR.