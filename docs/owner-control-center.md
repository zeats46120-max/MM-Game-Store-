# Owner Control Center — Security and Integration Plan

## Current UI state

The MM Game Store Admin page contains an Owner Control Center scaffold. It deliberately displays the Owner Server as disconnected, uses unknown values instead of invented counts, and keeps Approve/Reject controls disabled.

This is intentional. The Store Admin is hosted remotely, while AMI Owner Server currently exposes a protected Unix-domain socket inside the owner's Termux environment. A Render-hosted page cannot directly read that socket.

## Required architecture before enabling actions

1. Keep the Owner Server Unix socket as the authority for approval state and decisions.
2. Add a narrowly scoped local bridge on the owner's device, bound to loopback only. Do not expose the Owner Server socket or approval API publicly.
3. Enforce strict origin/host checks, CSRF protection, bounded request/response sizes, rate limits, and no-store caching on the bridge.
4. Read only the minimum approval metadata needed by the UI. Never expose private keys, signatures, session tokens, approved token payloads, customer data, or raw inbox storage.
5. Keep approval/rejection behind the existing Ed25519 owner challenge-signature flow. Do not replace it with a browser boolean, ordinary admin session, or shared API key.
6. Ensure each challenge/session is one-time, short-lived, replay-resistant, and bound to the exact request ID and action.
7. Record every decision and expose only bounded audit/recovery metadata.
8. Add integration tests for unauthorized origins, CSRF, replay, expired challenge, invalid signature, duplicate decisions, and disconnect/fail-closed behavior.

## Phased implementation

- Phase A: UI scaffold only (this change).
- Phase B: local read-only bridge and authenticated queue/history display.
- Phase C: owner-signed approve/reject workflow with explicit confirmation and end-to-end tests.
- Phase D: usability review on Android/Termux and controlled staging verification.

## Safety boundaries

- No production deployment is included.
- No merge of AMI Core or Owner Server approval changes is implied.
- No arbitrary command execution, supplier, wallet, refund, payment, customer-data, or deployment operation is exposed through this page.
- If the local bridge is unavailable, the UI must show disconnected/unknown and fail closed.
