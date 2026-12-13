# Owner Control Center — Security and Integration Plan

## Current implementation

- The MM Game Store Admin contains an Owner Control Center page with an explicit Connect action.
- The page checks the same-origin `/api/admin/me` session before attempting a local connection.
- The browser reads only approval metadata, checkpoint metadata, and recovery metadata from `http://127.0.0.1:41737`.
- The local Owner Server HTTP bridge binds to `127.0.0.1`, accepts only GET/OPTIONS, checks the exact Host and an HTTPS Origin allowlist, sets no-store headers, bounds responses, and rate-limits requests.
- The bridge does not expose approve, reject, token, signature, private-key, or consume endpoints.
- Approve/Reject controls remain disabled in the Admin UI.

The protected Unix-domain socket remains the authority for Owner Core. The HTTP bridge is a read-only local projection; it does not replace the socket or Owner authentication.

## Local bridge configuration

- Default local port: `41737`.
- Default allowed web origin: `https://mm-game-store.onrender.com`.
- Additional HTTPS origins must be explicitly configured through `AMI_OWNER_BRIDGE_ALLOWED_ORIGINS` as a comma-separated allowlist.
- Do not bind the bridge to `0.0.0.0`, a LAN address, or a public interface.
- The Admin page omits credentials from cross-origin local fetches. It checks the Admin session separately on the same-origin server first.
- Browser Private Network Access behavior and Android browser permission prompts must be verified on the actual device.

## Remaining verification before use

1. Sync the Owner Server feature branch into Termux and run the full local test suite.
2. Start the Owner Server on the phone and verify the bridge is reachable only through loopback.
3. Open the Admin page in the Android browser while logged in and test the explicit Connect action.
4. Verify unauthorized origins, non-GET methods, incorrect Host headers, rate limits, bridge startup failure cleanup, and disconnect/fail-closed behavior.
5. Confirm that no approval tokens, signatures, private keys, customer data, or raw inbox data are exposed.
6. Only after read-only integration is verified, design a separate owner-signed approval UI using the existing Ed25519 challenge flow and explicit confirmation.

## Phased implementation

- Phase A: UI scaffold — complete in the feature branch.
- Phase B: read-only loopback bridge and Admin queue/history integration — implemented in feature branches; local Android/Termux verification remains.
- Phase C: owner-signed approve/reject workflow — not implemented; controls remain disabled.
- Phase D: Android/Termux usability review and controlled staging verification — pending.

## Safety boundaries

- No production deployment is included.
- No merge of AMI Core or Owner Server approval changes is implied.
- No arbitrary command execution, supplier, wallet, refund, payment, customer-data, or deployment operation is exposed through this page.
- If the local bridge is unavailable, the UI must show disconnected/unknown and fail closed.
