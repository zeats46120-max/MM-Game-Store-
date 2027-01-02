# MM Game Store production release — 2027-01-02

Owner explicitly approved backup and live deployment. Fresh copy-on-write recovery branch `br-round-shape-azj81n28` ready; original snapshot retained. See `docs/checkpoint-live-cutover-backup-20270102.md`.

## Verified live release
- Render production deployment `dep-dcs675lckfvc73enrmp0` completed live 02:41:18 UTC (09:11:18 Myanmar), exact GitHub commit `aa5b2144084caf46f42a841c81834b5d57184870` as tested in staging. Previous deployment `dep-dcdn3jdvmsbs7398ls1g` is the rollback app target. Manual specific-commit deploy disabled auto-deploy; verified `off`, linked main remains unchanged. Do not enable auto-deploy until branch history and release policy reconciled.
- Render launch logs: `[PROOF_STORAGE] selected driver: s3`, proof-retention cleanup disabled, PostgreSQL server ready, service live, no error-level entries in the initial 44 log rows.
- Live HTTP `/health` 200 ok=true; homepage, admin page, catalog and anonymous `/api/customer/me` 200; external customer/admin scripts present; enforced CSP and nosniff; anonymous wallet, admin orders, deposit screenshot each 401.
- Live browser successfully rendered Home, Games (8 catalog game entries), and guest Wallet sign-in/register screen. No customer creation, payment, deposit, order or supplier call made on production.
- Neon after rollout: unchanged aggregate customers, orders, deposits, wallets and ledger counts/totals compared with immediately before; no proof refs, invalid wallet transaction types, invalid statuses, or pending deletion jobs. `proof_sha256` column, unique hash index and versioned migration ledger now present; migration versions 0002,0003,0005 recorded. No database restore performed.
- Private production R2 bucket and scoped token configured securely; app startup selected S3-compatible driver. Staging authenticated proof upload/read across redeploy verified separately. Production end-to-end proof object write/read has not been exercised (no real or fake financial transaction created). Confirm during an explicitly approved synthetic non-payment smoke or actual first deposit; do not claim production proof upload was tested yet.

Package/pricing/supplier/AMI left untouched. Live public URL: https://mm-game-store.onrender.com/. Current rollback instructions and unmodified old snapshot retained. Keep automatic deletion disabled until separately approved.
