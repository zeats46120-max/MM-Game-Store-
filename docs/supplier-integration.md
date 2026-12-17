# MM Game Store — Supplier Integration (PacketUP HUB & Hexz Distribution)

This document describes the modular supplier adapter architecture for **PacketUP HUB** (`PACKETUP`) and **Hexz Distribution** (`HEXZ`), safety controls, and the credentials/sandbox requirements needed before enabling live orders.

## Architecture

- `suppliers/http-client.js`: HTTPS-only HTTP client with configurable timeout, bounded exponential backoff retries for transient failures (`408`, `429`, `500`, `502`, `503`, `504`, network errors), strict idempotency enforcement on `POST` retries, and secret redaction in errors.
- `suppliers/base-adapter.js`: Status normalization, timing-safe HMAC-SHA256 verification, replay-window timestamp checks (±300s), live-order safety gate (`SUPPLIER_LIVE_ORDERS_ENABLED=true`), and canonical MMK pricing helper (`Supplier USD × 1.035 × 6000 MMK`, rounded to nearest 10 MMK).
- `suppliers/packetup-adapter.js`: PacketUP HUB Reseller API v1 adapter (4-line & 5-line `Idempotency-Key` HMAC-SHA256 signing, `/v1/products`, `/v1/balance`, `/v1/players/check`, `/v1/orders`, `/v1/orders/{id}`, and dual-secret rotation webhook verification).
- `suppliers/hexz-adapter.js`: Hexz Distribution API v1 adapter (`Authorization: Bearer`, optional HMAC timestamp+nonce signing, `/catalog`, `/balance`, `/player/validate`, `/orders` with `items[{product_id, quantity, target}]` and `Idempotency-Key`, `/orders/{id}`, and signed webhook verification).
- `suppliers/registry.js`: Provider registry mapping `PACKETUP` and `HEXZ`.
- `suppliers/service.js`: Database-integrated catalog sync, order attempt submission, status polling, and idempotent webhook ingestion (`supplier_webhook_events`).

## Safety Guarantees

1. **Mock Mode by Default**: When credentials are absent or `<PROVIDER>_MODE=mock`, adapters run in deterministic Mock Mode without external network calls or real orders.
2. **Explicit Live Safety Gate**: Even with live credentials configured, `POST` order submission in `live` mode is blocked unless `SUPPLIER_LIVE_ORDERS_ENABLED=true` is explicitly set.
3. **Timeout Safety Rule**: A request timeout or ambiguous network/partial/review outcome transitions `supplier_orders.status` to `Unknown` and **never** marks the customer order `Completed`.
4. **No Wallet Mutation**: Supplier submission, polling, and webhook handlers never deduct from `wallets` or write customer wallet debits.
5. **Pricing Formula Unchanged**: Catalog sync feeds existing `applySupplierPriceTransitions` (`Supplier USD × 1.035 × 6000 MMK`, rounded to nearest 10 MMK).
6. **Secret Hygiene**: All keys and webhook secrets come strictly from Environment Secrets and are never logged, committed, or returned by runtime status endpoints.

## API Access, Credentials & Sandbox Checklist

### 1. PacketUP HUB (`PACKETUP`)
- **Account & Access Unlock**: Create reseller account at `https://packetuphub.com`. Official API docs state API access unlocks after total deposits reach **$50 USD** (otherwise endpoints return `403 api_locked`).
- **Required API Key Scopes (capability-dependent)**: `catalog:read`, `balance:read`, `orders:read`; `orders:write` is required for player validation and order submission, while `webhooks:write` is required to manage webhook registration. The currently provisioned key has read-only scopes (`balance:read`, `catalog:read`, `orders:read`), so player validation, order submission, and webhook management must remain unavailable until separately approved scopes are issued.
- **Environment Secrets Needed**:
  - `PACKETUP_API_KEY` (`kh_…`)
  - `PACKETUP_API_SECRET` (`sk_…`)
  - `PACKETUP_WEBHOOK_SECRET` (`whsec_…`, returned once when registering `PUT /v1/webhook`)
- **Optional Non-Secret Config**: `PACKETUP_MODE` (`mock` | `sandbox` | `live`), `PACKETUP_BASE_URL` (`https://packetuphub.com`).
- **Webhook Endpoint to Register**: `https://<your-domain>/api/webhooks/suppliers/PACKETUP` for events `order.completed`, `order.partially_completed`, `order.failed`, `order.review`.
- **IP Allowlist**: Configure your server's outbound static IP(s) in the PacketUP cabinet if IP restriction is enabled.

### 2. Hexz Distribution (`HEXZ`)
- **Account & Access Approval**: Submit distributor access request at `https://hexzdistribution.com/en/api` (free account, no monthly fee). Approval unlocks portal documentation and API keys.
- **Sandbox Key**: Create an `hxd_test_…` key inside the Hexz Portal. A provider-issued `hxd_test_…` key is intrinsically Sandbox-only and can never select Live, even if `HEXZ_MODE` is unset or set to `live`. For non-test keys, only an explicit `HEXZ_MODE=sandbox` or `HEXZ_MODE=live` selects those modes; missing or invalid mode defaults to Mock.
- **Environment Secrets Needed**:
  - `HEXZ_API_KEY` (`hxd_test_…` for Sandbox, `hxd_live_…` for Live)
  - `HEXZ_API_SECRET` (HMAC signing secret from Hexz Portal; verify exact HMAC header names in the portal docs upon approval)
  - `HEXZ_WEBHOOK_SECRET` (webhook signing secret from Hexz Portal)
- **Optional Non-Secret Config**: `HEXZ_MODE` (`mock` | `sandbox` | `live`), `HEXZ_BASE_URL` (`https://distribution.hexzrecargas.com/api/v1`).
- **Webhook Endpoint to Register**: `https://<your-domain>/api/webhooks/suppliers/HEXZ`.
- **IP Allowlist**: Register your outbound server IP(s) per key inside the Hexz Portal.
