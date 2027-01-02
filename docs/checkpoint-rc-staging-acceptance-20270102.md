# MMGS release candidate staging acceptance — 2027-01-02

## Verified
- Candidate: `release/mmgs-web-compat-20270102` at `aa5b2144084caf46f42a841c81834b5d57184870` (204 tests and 32 isolated browser checks passed, pipeline 3272507735, job 19464951916).
- Render staging deployment `dep-dcs4uin40ujc73aqqmeg` live on that exact SHA, finished 01:14:15 UTC. Startup selected S3-compatible private proof storage and PostgreSQL ready.
- `/health`, homepage, admin page, catalog and anonymous customer status returned 200; enforced CSP on homepage/admin page; anonymous wallet, admin orders and deposit proof returned 401.
- Staging customer registration, login, identity, wallet/history, logout and re-login passed; customer cannot access admin orders. Synthetic customer balance 0, transactions 0, orders 0; account absent from production.
- At approximately 02:12 UTC, owner completed staging Admin login. Dashboard displayed 5 registered customers, zero wallet balance and zero orders. Wallet displayed 0 pending, 0 completed, 1 rejected, no withdrawals and no transactions. Opened only previously created synthetic rejected Deposit #1 via Admin screenshot link; actual private 440×110 PNG rendered: `MMGS STAGING TEST ONLY - NOT PAYMENT`. No actual payment, approval, rejection or balance modification in this post-deploy verification.
- Prior staging proof upload and R2 object verification documented in `docs/checkpoint-r2-staging-20270102.md`.

## Production gates — not released
- Production remains on previous GitHub revision `590597b6fc929c916d8ddbc710da996293d0f7b6`. GitLab main is not the release candidate. No production deployment or changes authorized in this staging pass.
- Verify production durable private proof storage environment (staging uses S3-compatible R2; production service direct env key names previously lacked explicit proof storage keys). Verify linked environment groups and existing proofs/retention migration before selecting rollout; no raw secret values in notes. Confirm rollback and owner approval before production changes/deploy.
- Keep package/pricing/supplier and AMI work deferred. Do not approve real payments or run live supplier orders as tests.
