# Production catalog transition preflight — 2027-01-02
This checkpoint is read-only. The staging environment has 350 selected SKU mappings across 20 games; the production storefront is not modified.

## Observed evidence
- Staging expected and actual mapped rows: 350/350. No missing or unexpected SKUs, no identity/region/title mismatches, no ID/server field mismatch, no USD price mismatch against the staged supplier catalog, no active supplier/catalog/mapping/package rows.
- Production: 21 games, 233 packages, 9 active legacy packages, 4 customers, 4 wallets, 2 orders; zero enabled suppliers, active supply mappings or open supplier jobs.
- Of 20 selected games, 15 match exactly one existing game name; five are additions. All 350 region-specific titles are absent in production, and no duplicate exact title or ambiguous game match was found.
- The approved test order #21830 was accepted but fulfillment failed; refund was verified and actual charge displayed as $0.00. Support reply pending. Never retry or enable purchases based on this check.
- Fresh supplier availability and USD cost must still be fetched before a production import. Stored staging cost match is **not** a live price recheck.

## Repeat the checks
`node scripts/packetup-release-audit.js staging` prints the exact SELECT for the designated staging database. `node scripts/packetup-release-audit.js production` prints the exact SELECT for the live database. Use the appropriate branch and a read-only connection; these scripts do not connect or execute writes. Both generated queries byte-match the successful read-only Neon checks. `node --test tests/packetup-release-audit.test.js` runs four regression tests.

## Release sequence
1. Prepare the production migration in a separate branch/copy. Keep the 233 existing packages and records; add new rows disabled and match games by verified unique names; no deletion or customer/wallet change.
2. Decide explicit treatment of the nine active legacy packages prior to activation (no silent remapping or unverified sales).
3. Validate new prices against fresh supplier catalog; match SKU, region, ID/server fields, and prices. Verify SSRF/signature/credential isolation and exact money/refund/idempotency controls.
4. Resolve supplier fulfillment issue; stage the full customer journey with mock fulfillment and full failure/refund. A new actual order requires specific authorization.
5. Back up production and verify rollback. Only after explicit release approval enable the selected mappings and the correctly scoped worker, and verify webhook, order reconciliation and wallet ledger. No activation with open unresolved supplier failure.
