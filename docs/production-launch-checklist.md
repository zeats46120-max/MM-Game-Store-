# MM GAME STORE production launch checklist

This checklist records deployment gates that must be verified before opening the store to real customer transactions. A checked item means evidence has been collected, not merely that code exists.

## Render service

- [ ] Change auto-deploy from **On Commit** to **After CI Checks Pass**. The current service auto-deploys commits to `main`.
- [ ] After the `/health` endpoint is merged, configure the Render HTTP health-check path as `/health`.
- [ ] Reassess the current Free plan, single instance, and Ohio region against the expected Myanmar customer load and latency target.
- [ ] Confirm graceful shutdown behavior for the web service and any future background worker.
- [ ] Configure service alerts and verify error/5xx log visibility.

## Database and recovery

- [ ] Confirm the external Neon database region, plan limits, connection limits, and SSL requirements.
- [ ] Confirm automated backup/PITR retention on the Neon plan.
- [ ] Perform and record a restore drill into a separate staging database.
- [ ] Verify startup migrations against a production-like copy before deploying them to production.
- [ ] Verify wallet/order/refund ledger consistency after restore.

## Supplier fulfillment

- [ ] Merge and test the customer idempotency, supplier mapping, outbox, worker, and webhook changes in dependency order.
- [ ] Deploy a separate Render Background Worker only after its runner and graceful-shutdown behavior are ready.
- [ ] Add PacketUP API credentials and webhook secrets as Render environment secrets; never commit or paste them into source control.
- [ ] Verify each provider's SKU, game, region, UID, and server/zone mapping against the provider catalog.
- [ ] Keep Hexz and iMo Top disabled until their API clients and reconciliation paths are independently tested.
- [ ] Test duplicate submissions, timeouts, rate limits, out-of-order webhooks, ambiguous outcomes, and manual reconciliation in staging.

## Wallet and order acceptance

- [ ] Test deposits with the actual payment provider's sandbox or a controlled non-production method.
- [ ] Verify the deposit fee remains 0%.
- [ ] Verify the 5% withdrawal fee is charged separately from the requested payout.
- [ ] Verify referral rewards (1%, 0.3%, 0.15%, 0.05%) are credited only for completed deposits and are withdrawable.
- [ ] Verify supplier failure refunds the exact customer debit at most once.
- [ ] Run concurrent order and refund tests against PostgreSQL.
- [ ] Verify customer-facing order states for Pending, Processing, Completed, Rejected, and Unknown.

## Final staging sign-off

- [ ] Run the complete customer journey with test accounts and test balances.
- [ ] Verify admin actions, audit history, rate limits, session expiry, CSRF, and password reset flows.
- [ ] Verify no secrets or customer data appear in logs.
- [ ] Record a successful end-to-end smoke test and a tested rollback procedure.
- [ ] Obtain explicit approval before enabling suppliers, real payments, or production customer transactions.
