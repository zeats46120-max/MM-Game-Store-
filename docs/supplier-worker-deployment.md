# Supplier outbox worker deployment

The worker is deliberately opt-in and is not part of the public web process.

## Safety gates
- Keep `ENABLE_SUPPLIER_WORKER` unset or `false` until staging tests and owner approval are complete.
- Never enable the worker with production credentials during development.
- The process refuses to start unless the explicit enable flag, database URL, PacketUP API key and PacketUP API secret are present.
- The PacketUP client uses HTTPS, request signing, a stable per-attempt idempotency key and marks ambiguous outcomes for reconciliation.

## Render Background Worker
When approved, create a separate Background Worker for the same repository and `main` branch:
- Build command: `npm install`
- Start command: `npm run start:supplier-worker`
- Configure `DATABASE_URL`, `ENABLE_SUPPLIER_WORKER=true`, `PACKETUP_API_KEY`, and `PACKETUP_API_SECRET` on the worker from the approved staging environment first.
- Configure `PACKETUP_WEBHOOK_SECRET` on the public web service so signed callbacks can enter the inbox. Keep the API key/secret on the worker only.
- Do not put supplier credentials in the public web service unless webhook handling is separately configured.
- Verify the worker is healthy and test duplicate, definitive failure, timeout/unknown and reconciliation cases before any production enablement.

The worker is not created or enabled by this code change. No supplier API request is sent by CI.

## Sequential backup provider policy (owner clarification, 2027-01-02)
- Snapshot and sort eligible mapped suppliers from the customer order when the wallet debit is committed. The worker chooses the cheapest usable configured adapter first and each remaining eligible provider only once, using its own stable per-provider idempotency key.
- A definitive failure after supplier acceptance queues the next unattempted provider in the same snapshot. While fallback remains, the customer order stays Processing and there is no refund or extra customer debit. Replayed failure notifications are processed without disturbing an already queued or submitted successor.
- A timeout, partial delivery, unresolved previous attempt or conflicting callback requires reconciliation; never send another purchase automatically under uncertainty.
- If no eligible configured provider remains and all attempted suppliers definitively failed, finalization issues one wallet refund and rejects the order in the same transaction. A confirmed no-order-created HTTP 429 may repeat that exact attempt with the same idempotency key and bounded retry budget.
- Currently the runtime registers only PACKETUP. Other providers such as HEXZ are not enabled or real-order verified; the backup tests use simulated adapters. The single approved real test order #21830 is terminal and refunded; no retry is authorized.
