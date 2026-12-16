#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

[ "$(node -p "require('./package.json').name")" = "mm-game-store-android" ] || {
  echo "STOP: unexpected project directory" >&2
  exit 1
}
node -e 'const major=Number(process.versions.node.split(".")[0]); if(major<20) { console.error("Node.js >=20 is required"); process.exit(1); }'
[ "$(id -u)" -eq 0 ] || {
  echo "STOP: Chromium provisioning requires the Debian ARM64 runner root user" >&2
  exit 1
}
for command in apt-get dpkg initdb pg_ctl createdb psql npm node runuser chown; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "STOP: required command missing: $command" >&2
    exit 1
  }
done

. /etc/os-release
[ "${ID:-}" = "debian" ] || {
  echo "STOP: expected Debian runner, got ${ID:-unknown}" >&2
  exit 1
}
[ "$(dpkg --print-architecture)" = "arm64" ] || {
  echo "STOP: expected Debian arm64 architecture" >&2
  exit 1
}

PG_OS_USER=nobody
DB_USER="${MMGS_CI_PG_USER:-overflowuid}"
TMP="$(mktemp -d /tmp/.mmgs-csp-browser-ci.XXXXXX)"
PGDATA="$TMP/pgdata"
PGPORT=""
chown "$PG_OS_USER":"$(id -gn "$PG_OS_USER")" "$TMP"

pg_run() {
  runuser -u "$PG_OS_USER" -- "$@"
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

echo "=== PROVISION HEADLESS CHROMIUM ON DEBIAN ARM64 ==="
echo "Debian: ${VERSION_CODENAME:-unknown}"
echo "Architecture: $(dpkg --print-architecture)"
mkdir -p "$TMP/apt-lists/partial" "$TMP/apt-cache/archives/partial"
apt-get \
  -o "Dir::State::lists=$TMP/apt-lists" \
  -o "Dir::Cache=$TMP/apt-cache" \
  -o "Dir::Cache::archives=$TMP/apt-cache/archives" \
  update -qq
DEBIAN_FRONTEND=noninteractive apt-get \
  -o "Dir::State::lists=$TMP/apt-lists" \
  -o "Dir::Cache=$TMP/apt-cache" \
  -o "Dir::Cache::archives=$TMP/apt-cache/archives" \
  install -y --no-install-recommends chromium
CHROMIUM_PATH="$(command -v chromium || command -v chromium-browser || true)"
[ -n "$CHROMIUM_PATH" ] && [ -x "$CHROMIUM_PATH" ] || {
  echo "STOP: Debian chromium package installed without an executable browser" >&2
  exit 1
}
export CHROMIUM_PATH REQUIRE_CHROMIUM=1
echo "Chromium package: $(dpkg-query -W -f='${Version}' chromium)"
"$CHROMIUM_PATH" --version

echo "=== INSTALL LOCKFILE DEPENDENCIES ==="
npm ci --no-audit --no-fund --cache "$TMP/npm-cache"

echo "=== START ISOLATED TEMPORARY POSTGRESQL ==="
PGPORT="$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();});')"
pg_run initdb -D "$PGDATA" -U "$DB_USER" --no-locale -E UTF8
pg_run pg_ctl -D "$PGDATA" \
  -o "-h 127.0.0.1 -p $PGPORT -k $TMP -c shared_buffers=64MB -c max_connections=20" \
  -l "$TMP/postgres.log" -w start

createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" mmgs_csp_browser_test
export PGHOST=127.0.0.1 PGPORT PGUSER="$DB_USER"
export DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/mmgs_csp_browser_test"
export NODE_ENV=test
export SESSION_SECRET="ci-only-csp-browser-session-secret-not-for-production"
export PROOF_STORAGE_DRIVER=local

# server.pg.js applies the base schema and idempotent migrations before it
# reports ready; the browser test waits for that readiness before seeding data.
echo "=== VERIFY ISOLATED DATABASE ==="
ACTUAL_DB="$(psql "$DATABASE_URL" -XAtc 'SELECT current_database()')"
[ "$ACTUAL_DB" = "mmgs_csp_browser_test" ] || {
  echo "STOP: browser test DATABASE_URL selected unexpected database: $ACTUAL_DB" >&2
  exit 1
}
echo "DATABASE_URL target: $ACTUAL_DB"

echo "=== RUN REQUIRED BROWSER-LEVEL CSP VERIFICATION ==="
npm run test:csp-browser
echo "=== ARM64 CHROMIUM CSP VERIFICATION PASSED ==="
