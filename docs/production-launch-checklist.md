# MM GAME STORE production launch checklist

A checked item means evidence has been collected, not merely that code exists.

## Render service
- [x] Configure the HTTP health-check path as `/health` in Render Dashboard → service → Settings → Health Check Path → Save (verified in Render service configuration on 2026-12-09).
- [x] Change auto-deploy to wait for CI checks to pass (Render reports `autoDeployTrigger=checksPass`, verified on 2026-12-09).
- [ ] Reassess the Free plan, single instance, and Ohio region against Myanmar customer load and latency.
- [ ] Confirm graceful shutdown behavior for the web service and any future background worker.
- [ ] Configure service alerts and verify error/5xx log visibility.
- [ ] Run the application smoke check from a trusted terminal: `SMOKE_BASE_URL=https://mm-game-store.onrender.com npm run smoke:health`. It must receive HTTP 200 with JSON `{\"ok\":true}`. This external HTTP check is still pending as of 2026-12-09.
- [ ] Re-run the smoke check after each production deployment and record the deployment ID and result; do not put credentials in the smoke-check URL.

## Payment-proof storage (launch blocker)

See [private proof storage migration plan](private-proof-storage-migration.md) for the verified current implementation, adapter contract, rollout gates, retention behavior, and rollback procedure.
- [x] Select Cloudflare R2 and create the private `mm-game-store-private-proofs` bucket; a scoped API token has also been generated. Keep the token private; it is not configured in the app.
- [ ] Add credentials only as Render environment secrets; never commit credentials or put them in client-side code.
- [x] Implement server-side wallet-deposit upload, authenticated wallet-deposit/order download proxy, and storage-router deletion. Real R2 connectivity and production switching remain pending.
- [ ] Preserve current authorization: admins may review proofs; customers may access only their own order/deposit proofs.
- [ ] Keep objects private (no public ACLs or public bucket); do not return permanent public object URLs.
- [ ] Validate actual file signatures (JPEG/PNG/WebP), enforce the 5 MiB limit, generate opaque random object keys, and set safe response headers.
- [ ] Support both order payment proofs and wallet-deposit proofs; do not migrate only one proof route.
- [ ] Keep the 15-day retention policy for reviewed wallet deposits and non-Pending order proofs; exclude Pending records from both cleanup paths. Deposit age is measured from review time (falling back to creation time); order age is measured from order creation.
- [x] Implement the PostgreSQL deletion outbox for the current local-file backend: commit the deletion intent and clear the reference transactionally, then unlink with retry handling.
- [x] Add local/S3 adapter contracts, strict versioned object references, legacy extensionless proof compatibility, and backend dispatch for outbox deletion; unit tests cover local/S3 operations and retry behavior.
- [x] Add AWS SDK dependencies, HTTPS-only fail-closed R2 runtime configuration, bounded provider timeouts, route/scheduler wiring, and a committed 15-minute outbox claim lease. R2 credentials are not configured.
- [ ] Add real-R2 provider timeout/restart fault tests, full authenticated-route integration tests, and staging rollback verification before switching storage.
- [ ] Plan and verify a one-time migration for any existing proof files before enabling object-storage-only reads.
- [ ] Test upload, owner/admin authorization, cross-customer denial, missing objects, provider timeouts, cleanup retries, and redeploy persistence in staging.

**Important:** Render's local filesystem is ephemeral on the current Free web-service plan. The existing local upload directory is not durable storage. Do not switch production uploads to an unconfigured object store, and do not treat local files as a reliable backup.

## Database and recovery
- [ ] Confirm Neon database region, plan limits, connection limits, and SSL requirements.
- [ ] Resolve the PostgreSQL startup SSL-mode warning in a staging environment: the current Render runtime logs that `prefer`, `require`, and `verify-ca` are treated as aliases for `verify-full` by the installed `pg-connection-string` version. If the deployed connection string uses one of those modes, make the current strict behavior explicit with `sslmode=verify-full` in the Render `DATABASE_URL` only after verifying the Neon hostname/certificate and a staging connection; do not switch to `uselibpqcompat=true` or weaker certificate validation as a warning workaround. Never copy the connection string into tickets or logs.
- [ ] Confirm automated backup/PITR retention on the Neon plan. Neon documents a 6-hour maximum history window on Free, up to 7 days on Launch, and up to 30 days on Scale; scheduled snapshot backups are not available on Free. Verify the actual account plan and project settings rather than assuming a tier.
- [ ] For portable backups, use `pg_dump` with Neon's direct (unpooled) connection string; do not use the pooled/PgBouncer endpoint. Store the archive encrypted outside Render and outside the database provider.
- [ ] Restore with `pg_restore` into a newly created, isolated staging database first. Never point a restore command at production during a drill.
- [ ] Configure an independent encrypted backup destination with access restricted to the owner.
- [ ] Document backup cadence, retention, encryption, and who can access recovery credentials.
- [ ] Perform a restore drill into a separate staging database using a recent backup; never test restore over production.
- [ ] Verify startup migrations against a production-like copy before deploying them.
- [ ] Verify wallet/order/refund ledger consistency after restore.

## Supplier fulfillment
- [ ] Merge and test customer idempotency, supplier mapping, outbox, worker, and webhook changes in dependency order.
- [ ] Deploy a separate Render Background Worker only after runner and graceful-shutdown behavior are ready.
- [ ] Add PacketUP API credentials and webhook secrets as Render environment secrets; never commit them.
- [ ] Verify provider SKU, game, region, UID, and server/zone mappings against provider catalogs.
- [ ] Keep Hexz and iMo Top disabled until their API clients and reconciliation paths are independently tested.
- [ ] Test duplicate submissions, timeouts, rate limits, out-of-order webhooks, ambiguous outcomes, and manual reconciliation in staging.
- [ ] Keep the supplier worker disabled until the owner explicitly approves a controlled production activation.

## Wallet and order acceptance
- [ ] Test deposits with the actual payment provider's sandbox or a controlled non-production method.
- [ ] Verify deposit fee remains 0%.
- [ ] Verify the 5% withdrawal fee is charged separately from the requested payout.
- [ ] Verify referral rewards (1%, 0.3%, 0.15%, 0.05%) are credited only for completed deposits and are withdrawable.
- [ ] Verify supplier failure refunds the exact customer debit at most once.
- [ ] Run concurrent order and refund tests against PostgreSQL.
- [ ] Verify customer-facing states for Pending, Processing, Completed, Rejected, and Unknown.

## Final staging sign-off
- [ ] Run the complete customer journey with test accounts and test balances.
- [ ] Verify admin actions, audit history, rate limits, session expiry, CSRF, and password reset flows.
- [ ] Verify no secrets or customer data appear in logs.
- [ ] Record a successful end-to-end smoke test and a tested rollback procedure.
- [ ] Obtain explicit approval before enabling suppliers, real payments, or production customer transactions.
