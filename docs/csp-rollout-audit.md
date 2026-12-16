# CSP rollout audit (staging hardening baseline)

Date: 2026-12-15
Audit base: `c3c7c01d6acec17992d001391b1fa881b091afdc`
Branch: `security/csp-audit-v1`

## Scope and findings

Read-only inspection of `public/index.html`, `public/admin.html`, and the Express security middleware in `server.pg.js`.

| Surface | Customer page | Admin page |
|---|---:|---:|
| Inline script blocks | 1 | 1 |
| Inline JavaScript characters | 28,683 | 87,755 |
| Inline event-handler attributes (for example `onclick`) | 2 | 91 |
| Inline `style=` attributes | 27 | 121 |
| External script tags | 0 | 0 |

The server currently configures Helmet with `contentSecurityPolicy:false`. Neither HTML page declares a CSP meta policy.

## First implementation increment (2026-12-15)

- Extracted the single inline classic script from each page into same-origin files: `public/js/customer-page.js` and `public/js/admin-page.js`.
- Replaced each inline script block at its original document position with a classic external script tag. This preserves parser-blocking execution order and avoids changing application logic or adding `defer`.
- Added a Node test that verifies both pages load the expected same-origin script and contain no remaining inline script blocks.
- Inline event-handler attributes and inline styles remain; therefore CSP is still NOT ready to enforce. No CSP runtime setting was changed.

## Risk

Enabling a restrictive `script-src 'self'` policy now would block the existing inline script blocks and inline event-handler attributes. A restrictive `style-src` policy would also affect inline style attributes and embedded style blocks. This can break customer login/registration, order flows, admin navigation, and dashboard interactions.

## Safe rollout plan

1. Keep CSP disabled on the currently verified staging deployment; do not change Production.
2. Move each page's inline JavaScript into versioned same-origin JS files.
3. Replace inline event-handler attributes with `addEventListener` bindings.
4. Move inline style attributes and embedded style blocks into same-origin CSS files (or document and narrowly justify any unavoidable exception).
5. Add automated checks that fail if inline scripts, event handlers, or inline styles are reintroduced.
6. Introduce CSP in report-only mode first, with a restrictive baseline such as `default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self'; form-action 'self'`, then add only the required source directives after reviewing browser reports.
7. Test customer and admin flows on an isolated staging deployment. Enforce CSP only after report-only violations are resolved and the full CI + manual E2E checks pass.

## Explicit non-goals

- No CSP middleware change in this audit commit.
- No deployment or environment change.
- No Production changes.
- No allowance for `unsafe-eval`; avoid broad `unsafe-inline` allowances as a shortcut.

This is an audit and implementation plan only, not a claim that CSP is already enabled or that the pages are CSP-compatible.


## CSP Report-Only preparation (2026-12-16)

- Added an explicit opt-in environment switch: `CSP_REPORT_ONLY=true`. The default remains CSP disabled; setting the variable is required before any report-only header is emitted.
- The opt-in policy is report-only (not enforcing), with same-origin scripts/styles, no inline style attributes, and a small set of required resource directives. It does not add `unsafe-inline` or `unsafe-eval`.
- Added a bounded same-origin `POST /api/csp-report` receiver before the API CSRF guard. Logs include only the violated directive and blocked origin, not full URLs or query strings.
- The current source audit finds 3 dynamic style attributes in customer JS and 8 in admin JS. These remain visible to the report-only policy and are intentionally not granted an unsafe-inline exception.\n- Expected: existing dynamic inline style attributes and any third-party resource dependencies may generate reports. Because the policy is report-only, these reports do not block page behavior.
- This commit does not set the Render environment variable, deploy, merge the MR, or change Production. After CI passes, enable the flag on the isolated Staging service only, inspect logs and test customer/admin workflows before considering any enforcement.

## Dynamic inline style cleanup (2026-12-16)

- Migrated all remaining 3 customer (`public/js/customer-page.js`) and 8 admin (`public/js/admin-page.js`) dynamic inline `style=` attributes to semantic CSS classes in `public/css/customer-page.css` and `public/css/admin-page.css` (with sales chart bar heights applied via CSSOM `element.style.height` after render).
- Tightened `tests/csp-inline-script-extraction.test.js` to fail if any HTML or JS template reintroduces an inline `style=` attribute.
- `CSP_REPORT_ONLY` remains opt-in (`false` by default) until Staging verification confirms zero unexpected CSP reports.
