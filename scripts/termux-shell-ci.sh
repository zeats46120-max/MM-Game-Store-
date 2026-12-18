#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

[ "$(node -p "require('./package.json').name")" = "mm-game-store-android" ] || {
  echo "STOP: unexpected project directory" >&2
  exit 1
}
node -e 'const major=Number(process.versions.node.split(".")[0]); if(major<20) { console.error("Node.js >=20 is required"); process.exit(1); }'
for command in initdb pg_ctl createdb psql npm node; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "STOP: required command missing: $command" >&2
    exit 1
  }
done

# PostgreSQL refuses to initialize a cluster as root. Under the Debian
# proot runner, run the server as nobody; PostgreSQL maps that Android UID
# to the database role "overflowuid". Native non-root Termux keeps its own UID.
PG_OS_USER=""
if [ "$(id -u)" -eq 0 ]; then
  PG_OS_USER="${MMGS_CI_PG_OS_USER:-nobody}"
  DB_USER="${MMGS_CI_PG_USER:-overflowuid}"
  TMP="$(mktemp -d /tmp/.mmgs-termux-ci.XXXXXX)"
  chown "$PG_OS_USER":"$(id -gn "$PG_OS_USER")" "$TMP"
else
  DB_USER="${MMGS_CI_PG_USER:-${USER:-$(id -un)}}"
  TMP="$(mktemp -d "${HOME}/.mmgs-termux-ci.XXXXXX")"
fi
PGDATA="$TMP/pgdata"
PGPORT="${MMGS_CI_PGPORT:-55432}"
DB_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}"

pg_run() {
  if [ -n "$PG_OS_USER" ]; then
    runuser -u "$PG_OS_USER" -- "$@"
  else
    "$@"
  fi
}

cleanup() {
  status=$?
  if [ -d "$PGDATA" ]; then
    pg_run pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null 2>&1 || true
  fi
  rm -rf -- "$ROOT/node_modules" "$TMP"
  exit "$status"
}
trap cleanup EXIT HUP INT TERM

echo "=== MM GAME STORE TERMUX SHELL CI ==="
echo "Node: $(node --version)"
echo "PostgreSQL: $(psql --version)"
echo "PostgreSQL OS user: ${PG_OS_USER:-$(id -un)}"
echo "PostgreSQL DB user: $DB_USER"
echo "Commit: $(git rev-parse HEAD)"

echo "=== INSTALL LOCKFILE DEPENDENCIES ==="
npm ci --no-audit --no-fund --cache "$TMP/npm-cache"

echo "=== START ISOLATED TEMPORARY POSTGRESQL ==="
pg_run initdb -D "$PGDATA" -U "$DB_USER" --no-locale -E UTF8
pg_run pg_ctl -D "$PGDATA" \
  -o "-h 127.0.0.1 -p $PGPORT -k $TMP -c shared_buffers=64MB -c max_connections=30" \
  -l "$TMP/postgres.log" -w start

for db in mmgs_schema_test mmgs_outbox_test mmgs_wallet_http_test mmgs_wallet_finance_test mmgs_security_e2e_test mmgs_csp_browser_test mmgs_storage_server_test mmgs_suppliers_test; do
  createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" "$db"
done

export PGHOST=127.0.0.1 PGPORT PGUSER="$DB_USER"
export SESSION_SECRET="ci-only-session-secret-not-for-production"
export NODE_ENV=test
export PROOF_STORAGE_DRIVER=local

echo "=== BASE SCHEMA + HEALTH ==="
export DATABASE_URL="$DB_URL/mmgs_schema_test"
npm run test:db-schema
npm run test:health
node --test tests/csp-inline-script-extraction.test.js
sh scripts/ci-startup-smoke.sh

echo "=== PROOF STORAGE UNIT + HTTP TESTS ==="
node --test \
  tests/proof-storage.test.js \
  tests/proof-storage-runtime.test.js \
  tests/proof-upload-compensation.test.js \
  tests/proof-storage-fixes.test.js \
  tests/proof-http.test.js \
  tests/proof-route-integration.test.js

echo "=== MULTER 2.5.0 COMPATIBILITY + APPLICATION REGRESSION ==="
node -e 'const v=require("multer/package.json").version; console.log("Installed lockfile Multer:",v); if(v!=="2.5.0") process.exit(1)'
node --test \
  tests/multer-v2-compat.test.js \
  tests/proof-storage.test.js \
  tests/proof-storage-runtime.test.js \
  tests/proof-upload-compensation.test.js \
  tests/proof-storage-fixes.test.js \
  tests/proof-http.test.js \
  tests/proof-route-integration.test.js

echo "=== PROOF DELETION OUTBOX POSTGRES TEST ==="
export DATABASE_URL="$DB_URL/mmgs_outbox_test"
node --test tests/proof-deletion-outbox.test.js

echo "=== AUTHENTICATED WALLET HTTP E2E ==="
export DATABASE_URL="$DB_URL/mmgs_wallet_http_test"
node scripts/ci-wallet-http-e2e.js

echo "=== WALLET FINANCE TESTS ==="
export DATABASE_URL="$DB_URL/mmgs_wallet_finance_test"
npm run test:wallet-finance

echo "=== SECURITY, CONCURRENCY & INTEGRATION E2E ==="
export DATABASE_URL="$DB_URL/mmgs_security_e2e_test"
npm run test:security-e2e

echo "=== SERVER-LEVEL PROOF STORAGE DRIVER CONFIGURATION ==="
export DATABASE_URL="$DB_URL/mmgs_storage_server_test"
npm run test:storage-server

echo "=== SUPPLIER ADAPTERS & MOCK E2E INTEGRATION ==="
export DATABASE_URL="$DB_URL/mmgs_suppliers_test"
npm run test:suppliers

echo "=== BROWSER-LEVEL CSP REPORT-ONLY VERIFICATION ==="
export DATABASE_URL="$DB_URL/mmgs_csp_browser_test"
npm run test:csp-browser

echo "=== ALL TERMUX SHELL CI CHECKS PASSED ==="
