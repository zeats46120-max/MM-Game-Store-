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
