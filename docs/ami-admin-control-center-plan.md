# AMI Admin Control Center — Implementation Plan

## Status

Planning document only. This branch is isolated from `main`. No routes, database migrations, device credentials, background workers, or production behavior are changed by this document.

## Verified existing application security

- The application uses PostgreSQL-backed `express-session` sessions.
- The Admin login route verifies `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH`, regenerates the session, then sets `session.admin`, `session.adminUsername`, and a random CSRF token.
- The `admin` middleware currently authorizes any authenticated Admin session.
- CSRF protection is mounted on `/api` for state-changing requests and compares the `x-csrf-token` header using a timing-safe comparison.
- Session cookies are HttpOnly, SameSite=Lax, eight-hour max age, and Secure in production.
- The existing Admin identity is a single configured account, not a role/permission system. AMI-specific authorization must therefore be added explicitly rather than assuming that `admin` alone is sufficient.

## Proposed first release: visibility-only

The first release must be read-only and disabled unless an explicit feature flag is enabled. It must not connect to Termux or execute tasks.

Proposed endpoints, all under `/api/admin/ami/v1`:

- `GET /status`: report feature availability and gateway connectivity state without exposing secrets or environment values.
- `GET /tasks`: return a paginated list of sanitized task summaries from an AMI-specific table only.
- `GET /tasks/:taskId`: return one task's sanitized state, project binding, timestamps, and redacted event history.

Every endpoint must require both the existing authenticated Admin session and an explicit AMI permission check. Responses must set `Cache-Control: no-store`. No customer, order, wallet, deposit, withdrawal, payment, supplier, or credential data may be selected or returned.

## Explicitly deferred

Do not implement task creation, owner approval, device enrollment, device polling, code writes, shell execution, Git push, merge, or deployment in this first release. These require separate threat modeling and acceptance tests.

## Security requirements for later phases

1. Add an explicit `amiAdmin` authorization capability; do not treat every future Admin account as automatically authorized for AMI.
2. Keep CSRF validation on every browser-originated state-changing route.
3. Add request body and response size limits, per-route rate limits, schema validation, and strict task ID validation.
4. Use parameterized SQL and an AMI-only schema/table namespace. Never query business tables for AMI pages.
5. Persist append-only, redacted audit events with actor, task ID, correlation ID, event type, timestamp, and version.
6. Do not store raw device credentials. Future device credentials must be per-device, revocable, rotatable, and stored only as one-way verifiers.
7. Termux must initiate outbound HTTPS; never open an inbound phone port or expose the Owner Server Unix socket.
8. The gateway cannot mint or impersonate Owner Server approval tokens. Local Owner Server remains the sole cryptographic approval authority for writes.
9. No customer data, wallet/refund/payment actions, supplier secrets, arbitrary URLs, or arbitrary shell commands are in scope.
10. Keep merge and deployment as separate, explicit owner actions.

## Acceptance tests before any endpoint is enabled

- Unauthenticated requests return 401.
- An authenticated non-AMI-authorized Admin returns 403.
- Missing/invalid CSRF on mutations returns 403.
- Feature flag off returns a safe unavailable response and performs no task operation.
- List/detail responses are paginated, bounded, no-store, and contain only allowlisted fields.
- Task IDs cannot be used for SQL injection or cross-project access.
- Audit output is redacted and cannot contain tokens or business/customer data.
- Existing Admin login, logout, wallet, order, supplier, and customer tests remain unchanged and pass.

## Next implementation gate

Before coding the read-only routes, review the existing test harness and deployment environment-variable conventions, add tests for the AMI-specific authorization middleware, and implement the isolated AMI read-only module behind a default-off feature flag. Do not merge or deploy this branch without owner approval.
