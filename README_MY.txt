# MM Game Store

MM Game Store is a Node.js/Express application backed by PostgreSQL. The current staging architecture is intended for controlled testing; it is not approval for production deployment, payment processing, or customer-data migration.

## Runtime requirements
- Node.js 20 or newer.
- PostgreSQL connection supplied through `DATABASE_URL`.
- A strong `SESSION_SECRET`.
- Admin credentials supplied through `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH`; never commit or share the password.
- Proof storage configuration supplied through environment variables. Staging selects the S3 driver; verify bucket policy, encryption, versioning, and permissions before enabling operational retention or deletion.

Install dependencies and start:
```sh
npm ci
npm start
```

The server entry point is `server.pg.js`. PostgreSQL is the application database and sessions use PostgreSQL-backed persistence. Do not treat local JSON files or in-memory sessions as the current deployment architecture.

## Tests
Run the Node.js test suite:
```sh
npm test
```
PostgreSQL-dependent tests are skipped when their test database URL is absent. When supplied, database-mutating tests accept only loopback PostgreSQL URLs with the exact disposable CI database name; remote/Staging/Production URLs are rejected before connecting. Never point tests at a database containing customer or financial records.

Wallet-focused tests:
```sh
npm run test:wallet-finance
```

GitLab CI additionally runs integration/browser checks from `scripts/termux-mr19-ci.sh`. Those checks use synthetic fixtures and the configured test database. `npm test` is not a substitute for the full CI pipeline.

## Security and operational boundaries
- Keep secrets in the hosting provider's secret store. Never commit `.env`, passwords, access keys, database URLs, session secrets, or payment credentials.
- Keep proof objects private; do not make the proof bucket public or expose raw object URLs.
- Do not enable proof-retention cleanup until database target, eligibility rules, backup/recovery, versioning/delete semantics, and owner approval are verified.
- Legacy local proof files are not proven migrated to object storage. Confirm references and recoverability before storage reset or migration.
- Keep CSP in report-only mode until reports show required flows work under a candidate enforcing policy; then introduce enforcement through a reviewed staging change.
- Do not run schema migrations manually against an unknown database target.
- Supplier catalog/pricing management does not authorize live supplier ordering or fulfilment.
- Wallet, deposits, withdrawals, payment-provider integration, and production operations require explicit owner approval.

## Staging release checklist
1. Confirm Render service, deploy ID, and exact commit SHA.
2. Confirm `DATABASE_URL` target without printing credentials; compare non-secret database/branch identity with intended staging target.
3. Verify migration/schema state on that staging target using metadata-only checks.
4. Confirm proof bucket privacy, encryption, versioning, retention, and restore behavior.
5. Run CI and review the complete pipeline and test report.
6. Perform browser/API smoke tests using synthetic accounts only.
7. Keep deployment and data-changing operations behind the owner approval gate.

## Current known limitations
- Exact database branch used by Render staging has not been independently confirmed.
- Inspected Neon staging and production branches did not show the expected startup migration ledger/columns at audit time. This remains unresolved; do not infer which database Render uses.
- Proof-retention cleanup is disabled in inspected staging logs.
- Provider-side S3 policy, encryption defaults, versioning, and deletion semantics have not been independently verified.
- Legacy local-proof recovery/migration still needs a verified rehearsal.

Resolve these limitations before treating staging as release-ready.