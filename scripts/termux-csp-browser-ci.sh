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
  echo "STOP: cloud browser job expects the root user in its disposable container" >&2
  exit 1
}
for command in apt-get dpkg npm node runuser chown; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "STOP: required command missing: $command" >&2
    exit 1
  }
done

. /etc/os-release
[ "${ID:-}" = "debian" ] || {
  echo "STOP: expected Debian runner image, got ${ID:-unknown}" >&2
  exit 1
}
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in
  amd64|arm64) ;;
  *) echo "STOP: unsupported Debian architecture: $ARCH" >&2; exit 1 ;;
esac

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

echo "=== PROVISION CHROMIUM + POSTGRESQL IN DISPOSABLE CLOUD CONTAINER ==="
echo "Debian: ${VERSION_CODENAME:-unknown}"
echo "Architecture: $ARCH"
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
  install -y --no-install-recommends chromium postgresql

PG_BIN="$(find /usr/lib/postgresql -mindepth 2 -maxdepth 2 -type d -name bin | sort -V | tail -n 1)"
[ -n "$PG_BIN" ] || { echo "STOP: PostgreSQL binaries not found" >&2; exit 1; }
PATH="$PG_BIN:$PATH"
export PATH
for command in initdb pg_ctl createdb psql; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "STOP: required PostgreSQL command missing: $command" >&2
    exit 1
  }
done

CHROMIUM_PATH="$(command -v chromium || command -v chromium-browser || true)"
[ -n "$CHROMIUM_PATH" ] && [ -x "$CHROMIUM_PATH" ] || {
  echo "STOP: Chromium executable not found after package installation" >&2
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

echo "=== VERIFY ISOLATED DATABASE ==="
ACTUAL_DB="$(psql "$DATABASE_URL" -XAtc 'SELECT current_database()')"
[ "$ACTUAL_DB" = "mmgs_csp_browser_test" ] || {
  echo "STOP: browser test DATABASE_URL selected unexpected database: $ACTUAL_DB" >&2
  exit 1
}
echo "DATABASE_URL target: $ACTUAL_DB"

echo "=== RUN REQUIRED BROWSER-LEVEL CSP VERIFICATION ==="
npm run test:csp-browser
echo "=== CLOUD CHROMIUM CSP VERIFICATION PASSED ==="
