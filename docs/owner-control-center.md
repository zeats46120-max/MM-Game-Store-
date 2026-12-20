# Owner Control Center — Persistent Connection and Approval Workflow

## Current implementation in this feature branch

- The Admin page verifies the same-origin Admin session before reading the phone's local bridge.
- Opening Owner Control automatically connects to `http://127.0.0.1:41737`.
- While the Owner Control page is visible, approval metadata, checkpoint metadata, and recovery metadata refresh every 30 seconds.
- The page retries after a connection failure, when the browser returns to the page, and when the device comes back online.
- The browser stores no Owner token, private key, signature, or approval credential.
- The HTTP bridge remains read-only. It exposes no approve/reject/consume endpoint.
- Approve/Reject remain in the separate loopback-only Secure Local Approval Inbox at `http://127.0.0.1:41738/`.

## Owner approval session

- The local inbox asks for the current 10-digit startup Access Code once per session.
- A successful session stays active across multiple individually confirmed decisions.
- Session expiry is sliding: 10 minutes idle, with a hard 30-minute maximum from login.
- The inbox includes an explicit Lock Inbox action.
- Each decision still requires selecting one pending request, checking its confirmation box, and confirming the action.
- Each approval/rejection is signed locally by the Owner Server using the protected Ed25519 key; the key is never sent to the website.

## Connection and network boundaries

- The local bridge binds only to `127.0.0.1`; do not bind to `0.0.0.0`, a LAN address, or a public interface.
- Owner Server continues to use its protected Unix-domain socket as the authority for Owner Core.
- The Admin page omits credentials from cross-origin local fetches and verifies its Admin session separately.
- The local bridge checks exact Host and HTTPS Origin allowlist, rate-limits reads, and sends no-store headers.
- Browser Private Network Access behavior and Android browser prompts still require verification on the actual device.

## Verification still required

1. Run Owner Server tests, including multi-request session reuse, explicit lock, expiry, invalid Access Code, and unauthorized-origin cases.
2. Sync this branch to Termux and run the complete local Owner Server suite.
3. Start Owner Server on the phone and verify loopback-only bridge and inbox access.
4. Test Android browser connection, 30-second refresh, offline recovery, tab return, and session timeout.
5. Verify no approval token, signature, private key, customer data, or raw inbox internals are exposed through the read-only bridge.
6. Keep staging/production deployment and all merges separate until tests and device verification pass.

## Safety boundaries

- No production deployment or merge is included.
- No direct internet exposure of Owner Server.
- No arbitrary command execution, supplier, wallet, refund, payment, customer-data, or deployment operation is added to the Admin bridge.
- AI/AMI may request an approval but cannot approve its own request.
- If local bridge access fails, the Admin UI shows disconnected and fails closed.
