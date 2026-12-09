# MM GAME STORE production launch checklist

A checked item means evidence has been collected, not merely that code exists.

## Render service
- [ ] Configure the HTTP health-check path as `/health`.
- [ ] Change auto-deploy to wait for CI checks to pass.
- [ ] Reassess the Free plan, single instance, and Ohio region against Myanmar customer load and latency.
- [ ] Confirm graceful shutdown behavior for the web service and any future background worker.
- [ ] Configure service alerts and verify error/5xx log visibility.

## Database and recovery
- [ ] Confirm Neon database region, plan limits, connection limits, and SSL requirements.
- [ ] Confirm automated backup/PITR retention on the Neon plan.
- [ ] Perform a restore drill into a separate staging database.
- [ ] Verify startup migrations against a production-like copy before deploying them.
- [ ] Verify wallet/order/refund ledger consistency after restore.

## Supplier fulfillment
- [ ] Merge and test customer idempotency, supplier mapping, outbox, worker, and webhook changes in dependency order.
- [ ] Deploy a separate Render Background Worker only after runner and graceful-shutdown behavior are ready.
- [ ] Add PacketUP API credentials and webhook secrets as Render environment secrets; never commit them.
- [ ] Verify provider SKU, game, region, UID, and server/zone mappings against provider catalogs.
- [ ] Keep Hexz and iMo Top disabled until their API clients and reconciliation paths are independently tested.
- [ ] Test duplicate submissions, timeouts, rate limits, out-of-order webhooks, ambiguous outcomes, and manual reconciliation in staging.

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
