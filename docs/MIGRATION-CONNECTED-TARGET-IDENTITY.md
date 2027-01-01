# Connected PostgreSQL target identity — release gate

Date: 2026-12-11

Status: **NOT IMPLEMENTED — release blocker**  
Scope: identity of the PostgreSQL server, database, role and provider project/branch used by the isolated migration runner.  
Safety: design and source review only. This document does not authorize staging or production connections, DNS probing, credential use, migration apply, role provisioning, startup cutover or deployment.

## Current source-derived state

The current target guard in src/db/migrations/target-guard.js parses a PostgreSQL URL, rejects destination/credential/TLS override query parameters, requires the exact sslmode=verify-full query value, and compares the URL hostname, port and database name against configured staging and production fingerprints. It returns only that URL-derived triple.

That is useful pre-connect input validation, but it does not authenticate the peer that actually answered the TCP connection. It does not inspect the TLS socket, negotiated authorization result, certificate SAN/hostname, SNI, remote address, actual pg Pool SSL configuration, authenticated session_user/current_user, server version, server-side database identity, or provider project/branch identity.

The target guard is currently an isolated candidate module; no production startup or CLI callsite uses it. The normal web and supplier-worker entrypoints construct pg.Pool directly from DATABASE_URL. Therefore neither the parser nor the existing verify-full string check currently protects those application connections.

## Required two-stage identity contract

### Stage A — before connecting

1. Require a dedicated migration URL and explicit staging marker. Never fall back to DATABASE_URL.
2. Parse and normalize the URL once. Reject all query parameters that can change the destination, credentials, TLS policy, connection routing or session startup options.
3. Compare host, port and database against separately maintained staging allowlists and production denylists. Reject ambiguous overlap, missing policy, duplicate/encoded aliases and any production match.
4. Resolve the approved hostname using a controlled resolver and retain the exact approved address set and resolution metadata for the connection attempt. Do not perform a second unbound DNS lookup between validation and connection.
5. Construct the actual pg Pool from this validated configuration. Do not accept a caller-provided Pool, connection string, stream factory or SSL object that can override the validated target.
6. Pin and test the node-postgres and pg-connection-string versions used by this path. Their URL parsing and SSL precedence are part of the security boundary.
7. Define the expected TLS trust roots and hostname-verification policy in trusted deployment configuration. Do not let URL parameters or a manifest replace CA roots, disable certificate verification, change SNI, or supply an alternate TLS socket.

A hostname allowlist plus sslmode=verify-full is necessary but not sufficient. Do not infer the actual TLS behavior from the URL alone.

### Stage B — on the checked-out connection, before advisory lock or DDL

Use one checked-out client from the validated pool. The same client must be used for all identity checks, advisory-lock acquisition, migration transactions, postcondition role switching, ledger operations and lock release.

Fail closed unless all checks are independently confirmed:

- The connection is a TCP/TLS connection when policy requires TLS; reject an unexpected Unix socket, plaintext stream or proxy mode that is not explicitly approved.
- The actual TLS session reports authorized=true and no authorization error. Verify the peer certificate chain, validity window and SAN against the exact configured hostname. Confirm SNI is the expected hostname. Do not accept a certificate merely because a socket object exists or the URL contained verify-full.
- Confirm the connected remote IP and port correspond to the approved resolution/pinning policy. If the provider uses dynamic addresses, use a documented provider network policy plus a provider-issued project/branch identity; do not silently skip peer-address verification.
- Query and compare server-side identity using a fixed, code-owned identity query: current_database(), session_user, current_user, current_setting('server_version_num'), inet_server_addr(), inet_server_port(), pg_is_in_recovery(), and any trusted cluster marker available on the selected provider. Reject unexpected nulls or values.
- Require the configured migration executor role exactly. Verify current_user and session_user before any lock or DDL; later role switching must preserve session_user and restore current_user before ledger insertion.
- Verify PostgreSQL major version exactly. The candidate replay and integration evidence currently target PostgreSQL 16; another major version requires a separate replay/review.
- Verify the provider-specific project/cluster and branch identifier against trusted configuration using a provider-supported mechanism. Database name and hostname alone do not distinguish branches or cloned databases on managed PostgreSQL.
- Verify the expected database identity and role attributes/ownership/ACLs required by the migration runner and postcondition query role. Identity checks must not depend on manifest-provided SQL or arbitrary functions.
- Record a redacted, non-secret identity result in audit output. Never log URL credentials, raw TLS private material, complete connection options or sensitive provider tokens.

The identity query itself must be a fixed code-owned registry entry with an exact result schema. Do not accept a caller-supplied identity SQL string. The check must run before advisory-lock acquisition, ledger creation/inspection that could mutate, or any DDL.

## TLS and node-postgres implementation cautions

- node-postgres may derive SSL configuration from connection-string parameters. Do not assume a separately supplied ssl object wins when SSL query parameters are present; pin the exact library behavior with tests and construct the final pool configuration without ambiguous competing sources.
- Do not read private undocumented client internals and call them stable without pinning the dependency version and testing the exact stream lifecycle. If the required TLS socket/certificate/SNI/remote-address evidence is not available through a stable supported surface, introduce a narrowly scoped, reviewed connection adapter that captures it at socket creation, or stop. Do not substitute a weaker check.
- Certificate hostname verification and provider project identity are separate controls. A valid certificate for a managed database hostname does not prove the intended project or branch.
- DNS pinning and certificate validation are complementary. An approved hostname can resolve to multiple addresses; the connection must be bound to the validated resolution policy, not merely re-resolved later.
- Do not add broad provider CIDR exceptions without independent review and an exact project/branch identity signal.

## Disposable-only acceptance tests

Run these only against a newly created disposable PostgreSQL 16 instance or a controlled local TLS test server. Never test by connecting to staging or production.

1. Correct hostname, certificate SAN, SNI, remote address, database, role, major version and provider marker are accepted.
2. Wrong CA, expired/not-yet-valid certificate, SAN mismatch, wrong SNI, unauthorized TLS session, plaintext transport and unexpected Unix socket are rejected before any advisory lock or DDL.
3. URL sslmode=verify-full with a conflicting Pool ssl override is rejected. URL query aliases, duplicate keys, host/hostaddr/port/dbname/service overrides, options, passfile, client certificate/key and alternate TLS roots are rejected.
4. DNS resolution changes between validation and connect; prove the connection uses only the retained approved address set or fails closed.
5. A proxy, connection pooler, failover endpoint or load-balanced address that hides the expected server identity is rejected unless its exact identity semantics are explicitly approved.
6. Correct hostname and valid certificate but wrong database, role, PostgreSQL major version, cluster marker or provider branch are rejected before lock acquisition.
7. A cloned database with the same database name but a different provider project/branch identifier is rejected.
8. Every rejection test asserts zero advisory-lock calls, zero ledger creation/inspection that mutates, zero migration DDL and no ledger rows.
9. Identity-check query failure, malformed result metadata, duplicate/missing fields, unexpected NULLs and role changes fail closed.
10. Audit output contains only approved non-secret identity fields and never includes credentials or private TLS material.

## Implementation order and stop conditions

1. Keep the current URL parser as Stage A only; rename/document its result as an expected target fingerprint, not authenticated identity.
2. Implement the trusted Pool/connection adapter and Stage B checks with a fixed query ID and strict result schema.
3. Add disposable TLS/connection tests for the exact pinned node-postgres versions and PostgreSQL 16 integration tests for database/role/version identity.
4. Add provider-specific project/branch proof and its negative tests. If the provider cannot expose a trustworthy identity signal, do not claim branch-level authentication and do not proceed.
5. Integrate identity verification into the isolated one-shot runner before lock/DDL. Keep normal web and worker startup unchanged until all migration release gates pass.
6. Obtain independent review of DNS policy, TLS configuration, certificate handling, provider identity, role identity, and test evidence.

**Current status:** NOT IMPLEMENTED. The current guard validates URL text and allowlisted host/port/database only. It does not authenticate the negotiated peer or the connected PostgreSQL server/database/role/provider branch. The candidate runner has no production loader or startup callsite. This remains a hard release blocker.
