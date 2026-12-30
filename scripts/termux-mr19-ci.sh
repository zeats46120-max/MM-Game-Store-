#!/bin/sh
# Re-run exact-head CI after the shared pre-fetch transport hook was rebased onto the target.
# Git transport is bounded in .gitlab-ci.yml; keep test execution deterministic/offline after checkout.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

# The GitLab Runner is launched by Termux:Boot inside Debian Proot.
# Keep this guard fail-closed: do not try to nest another Proot session.
[ "$(id -u)" -eq 0 ] || {
  echo "STOP: GitLab Runner must execute this job inside Debian Proot as root." >&2
  exit 1
}
AUDIT_DIR="$ROOT/test-results/mmgs-audit"
AUDIT_FILE="$AUDIT_DIR/run-summary.txt"
mkdir -p "$AUDIT_DIR"

[ "$(node -p "require('./package.json').name")" = "mm-game-store-android" ] || {
  echo "STOP: unexpected project directory" >&2
  exit 1
}
node -e 'if(Number(process.versions.node.split(".")[0])<20) process.exit(1)'
for command in initdb pg_ctl createdb psql npm node runuser chown timeout; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "STOP: required command missing: $command" >&2
    exit 1
  }
done

[ "$(id -u)" -eq 0 ] || {
  echo "STOP: expected the Debian proot shell runner root user" >&2
  exit 1
}

PG_OS_USER=nobody
DB_USER=overflowuid
TMP="$(mktemp -d /tmp/.mmgs-mr19-ci.XXXXXX)"
PGDATA="$TMP/pgdata"
PGPORT="$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();});')"
chown "$PG_OS_USER":"$(id -gn "$PG_OS_USER")" "$TMP"

# GNU timeout sends TERM first; escalate to KILL after five seconds so a stuck Node/browser child cannot pin the Termux runner.

cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  cleanup_db_ok=1
  if [ -d "$PGDATA" ]; then
    # First request a bounded fast shutdown. PRoot can leave the postmaster
    # sleeping after its worker exits, so verify the exact PGDATA identity
    # before escalating against this disposable postmaster only.
    if ! timeout -k 5s 20s runuser -u "$PG_OS_USER" -- pg_ctl -D "$PGDATA" -m fast -w -t 10 stop >/dev/null 2>&1; then
      postmaster_pid=""
      if [ -s "$PGDATA/postmaster.pid" ]; then
        postmaster_pid="$(sed -n '1p' "$PGDATA/postmaster.pid" | tr -cd '0-9')"
      fi
      postmaster_cmd=""
      if [ -n "$postmaster_pid" ] && [ -r "/proc/$postmaster_pid/cmdline" ]; then
        postmaster_cmd="$(tr '\\0' ' ' < "/proc/$postmaster_pid/cmdline" 2>/dev/null || true)"
      fi
      case "$postmaster_cmd" in
        *"postgres -D $PGDATA"*)
          echo "WARNING: bounded pg_ctl shutdown failed; terminating only verified disposable postmaster PID $postmaster_pid" >&2
          kill -TERM "$postmaster_pid" 2>/dev/null || true
          waited=0
          while [ "$waited" -lt 5 ] && kill -0 "$postmaster_pid" 2>/dev/null; do
            sleep 1
            waited=$((waited + 1))
          done
          if kill -0 "$postmaster_pid" 2>/dev/null; then
            current_cmd="$(tr '\\0' ' ' < "/proc/$postmaster_pid/cmdline" 2>/dev/null || true)"
            case "$current_cmd" in
              *"postgres -D $PGDATA"*)
                echo "WARNING: verified disposable postmaster did not exit after TERM; sending KILL to PID $postmaster_pid" >&2
                kill -KILL "$postmaster_pid" 2>/dev/null || true
                ;;
              *)
                echo "STOP: postmaster PID identity changed; refusing forced termination" >&2
                cleanup_db_ok=0
                ;;
            esac
          fi
          waited=0
          while [ "$cleanup_db_ok" -eq 1 ] && [ "$waited" -lt 5 ] && kill -0 "$postmaster_pid" 2>/dev/null; do
            sleep 1
            waited=$((waited + 1))
          done
          if [ "$cleanup_db_ok" -eq 1 ] && kill -0 "$postmaster_pid" 2>/dev/null; then
            echo "STOP: disposable PostgreSQL PID $postmaster_pid remains alive; preserving $TMP" >&2
            cleanup_db_ok=0
          fi
          ;;
        *)
          echo "STOP: could not verify disposable PostgreSQL PID/PGDATA; preserving $TMP" >&2
          cleanup_db_ok=0
          ;;
      esac
    fi
  fi
  {
    printf 'result=%s\n' "$([ "$status" -eq 0 ] && echo PASS || echo FAIL)"
    printf 'exit_status=%s\n' "$status"
    printf 'commit=%s\n' "$(git rev-parse HEAD 2>/dev/null || echo unknown)"
    printf 'finished_at=%s\n' "$(date -Is)"
  } > "$AUDIT_FILE" 2>/dev/null || true
  if ! timeout -k 5s 60s rm -rf -- "$ROOT/node_modules"; then
    echo "WARNING: timed out removing disposable node_modules; marking CI cleanup failed" >&2
    status=1
  fi
  if [ "$cleanup_db_ok" -eq 1 ]; then
    rm -rf -- "$TMP"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

echo "=== MMGS ISOLATED CI ==="
echo "Node: $(node --version)"
echo "PostgreSQL: $(psql --version)"
echo "Runner architecture: $(uname -m)"
echo "Commit: $(git rev-parse HEAD)"

echo "=== INSTALL LOCKFILE DEPENDENCIES ==="
npm ci --no-audit --no-fund

echo "=== VERIFY POSTGRESQL SSL MODE NORMALIZATION ==="
timeout -k 5s 60s node --test tests/db-connection-config.test.js

export PROOF_STORAGE_DRIVER=local PROOF_RETENTION_CLEANUP_ENABLED=false
echo "=== RUN PRIVATE PROOF STORAGE + ROUTE REGRESSION TESTS ==="
timeout -k 5s 120s node --test tests/termux-mr19-summary.test.js
timeout -k 5s 180s node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-01-private-proof.xml" tests/proof-storage.test.js tests/proof-storage-runtime.test.js tests/proof-upload-compensation.test.js tests/proof-storage-fixes.test.js tests/proof-http.test.js tests/proof-route-integration.test.js tests/proof-retention-config.test.js tests/multer-v2-compat.test.js tests/proof-retention-schedule.test.js

echo "=== START ISOLATED DISPOSABLE POSTGRESQL ==="
runuser -u "$PG_OS_USER" -- initdb -D "$PGDATA" -U "$DB_USER" --no-locale -E UTF8
runuser -u "$PG_OS_USER" -- pg_ctl -D "$PGDATA" \
  -o "-h 127.0.0.1 -p $PGPORT -k $TMP -c shared_buffers=64MB -c max_connections=20" \
  -l "$TMP/postgres.log" -w start
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_privacy_test
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_bootstrap_test
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_existing_schema_test
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_outbox_test
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_migration_test
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_migration_legacy_test
createdb --host=127.0.0.1 --port="$PGPORT" --username="$DB_USER" customer_order_legacy_preflight_test

echo "=== RUN VERSIONED MIGRATION RUNNER AGAINST FRESH DISPOSABLE POSTGRESQL ==="
timeout -k 5s 120s env MIGRATION_TEST_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_migration_test" npm run test:migrations:postgres

echo "=== RUN VERSIONED MIGRATION RUNNER AGAINST SYNTHETIC LEGACY SCHEMA ==="
timeout -k 5s 120s env MIGRATION_LEGACY_TEST_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_migration_legacy_test" npm run test:migrations:legacy-postgres

echo "=== RUN FAIL-CLOSED LEGACY SCHEMA PREFLIGHT POSTGRES TESTS ==="
timeout -k 5s 120s env LEGACY_PREFLIGHT_TEST_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_legacy_preflight_test" node scripts/ci-legacy-schema-preflight-postgres.js

echo "=== RUN LEGACY-COMPATIBLE PROOF DELETION OUTBOX POSTGRES TESTS ==="
timeout -k 5s 180s env DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_outbox_test" node --test --test-concurrency=1 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-02-proof-outbox.xml" tests/proof-deletion-outbox.test.js

export EXISTING_SCHEMA_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_existing_schema_test"
echo "=== VERIFY EXISTING STAGING-SHAPED SCHEMA COMPATIBILITY (SYNTHETIC ONLY) ==="
node --check scripts/ci-existing-schema-compat.js
timeout -k 5s 120s node scripts/ci-existing-schema-compat.js

export FRESH_BOOTSTRAP_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_bootstrap_test"
echo "=== VERIFY FRESH DATABASE BOOTSTRAP (NO PRE-CREATED TABLES) ==="
timeout -k 5s 120s timeout -k 5s 90s node scripts/ci-fresh-db-bootstrap.js

export TEST_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_privacy_test"
ACTUAL_DB="$(psql "$TEST_DATABASE_URL" -XAtc 'SELECT current_database()')"
[ "$ACTUAL_DB" = "customer_order_privacy_test" ] || {
  echo "STOP: test selected unexpected database: $ACTUAL_DB" >&2
  exit 1
}
echo "Disposable test database: $ACTUAL_DB"

echo "=== RUN ADMIN PAGE ROUTER REGRESSION TESTS ==="
node --check public/js/admin-page.js
timeout -k 5s 120s node --test tests/admin-page-router.test.js

echo "=== RUN EXISTING API + DATABASE REGRESSION TESTS (HARD PROCESS LIMITS) ==="
timeout -k 5s 120s node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-04-order-privacy.xml" tests/customer-order-privacy.test.js
timeout -k 5s 180s env DATABASE_URL="$TEST_DATABASE_URL" node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-05-wallet.xml" tests/wallet-finance.test.js tests/wallet-ui-syntax.test.js tests/wallet-finance-postgres.test.js tests/wallet-order-idempotency.test.js tests/wallet-deposit-proof-hash.test.js
echo "=== RUN WALLET HTTP E2E (180s HARD LIMIT; REQUEST + SQL PROGRESS LOGS) ==="
timeout -k 5s 180s env DATABASE_URL="$TEST_DATABASE_URL" node scripts/ci-wallet-http-e2e.js

echo "=== PREPARE ISOLATED STOREFRONT SCHEMA FOR BROWSER AUDIT ==="
# Earlier API privacy tests create deliberately minimal games/packages tables.
# Add only the catalog columns required by the real application; this database is disposable.
psql "$TEST_DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
ALTER TABLE games
  ADD COLUMN IF NOT EXISTS active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE packages
  ADD COLUMN IF NOT EXISTS game_id INTEGER,
  ADD COLUMN IF NOT EXISTS title TEXT,
  ADD COLUMN IF NOT EXISTS active INTEGER NOT NULL DEFAULT 1;
SQL

echo "=== PREPARE PERSISTENT HEADLESS PLAYWRIGHT CACHE ==="
# /runner is the Termux host bind mount; preserve only browser binaries between jobs.
export PLAYWRIGHT_BROWSERS_PATH="/runner/.cache/ms-playwright"
mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"
# The browser test uses headless:true, so the full headed Chromium build is unnecessary.
export PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=debian13-arm64
echo "=== PREPARE PERSISTENT PLAYWRIGHT NODE RUNTIME ==="
# Keep the test-only package separate from application node_modules. This avoids
# npm reifying the entire application dependency tree a second time, and keeps
# the pinned package available across Termux CI jobs on the host bind mount.
export PLAYWRIGHT_RUNTIME="/runner/.cache/mmgs-playwright-runtime"
export PLAYWRIGHT_NPM_CACHE="/runner/.cache/npm"
mkdir -p "$PLAYWRIGHT_RUNTIME" "$PLAYWRIGHT_NPM_CACHE"
export NODE_PATH="$PLAYWRIGHT_RUNTIME/node_modules${NODE_PATH:+:$NODE_PATH}"
if ! node -e 'require.resolve("playwright")' >/dev/null 2>&1; then
  echo "=== INSTALL PINNED PLAYWRIGHT PACKAGE (BOUNDED NETWORK) ==="
  if ! timeout -k 5s 180s env npm_config_cache="$PLAYWRIGHT_NPM_CACHE" npm_config_fetch_timeout=30000 npm_config_fetch_retries=1 npm_config_fetch_retry_mintimeout=1000 npm_config_fetch_retry_maxtimeout=3000 npm_config_maxsockets=1 npm install --prefix "$PLAYWRIGHT_RUNTIME" --no-save --package-lock=false --ignore-scripts --no-audit --no-fund --loglevel=verbose playwright@1.58.2; then
    echo "STOP: Playwright install failed or exceeded 180 seconds; inspect npm fetch/resolver logs." >&2
    exit 1
  fi
else
  echo "=== REUSING PERSISTENT PLAYWRIGHT NODE PACKAGE ==="
fi
echo "=== PLAYWRIGHT PACKAGE INSTALL COMPLETE ==="
echo "=== VERIFY OR INSTALL HEADLESS CHROMIUM ==="
# Launch directly: executablePath() points at the full Chromium build,
# while headless:true resolves the separate headless-shell executable.
if timeout -k 5s 45s node -e '
  const { chromium } = require("playwright");
  (async () => {
    const browser = await chromium.launch({
      headless: true,
      timeout: 30000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-gpu-sandbox", "--disable-crashpad-for-testing"]
    });
    const page = await browser.newPage();
    await page.setContent("<title>MMGS Playwright cache check</title><main>ready</main>");
    if (await page.title() !== "MMGS Playwright cache check") throw new Error("Headless page verification failed");
    await browser.close();
    console.log("Cached Playwright Chromium launch and page verification passed.");
  })().catch(error => { console.error(error); process.exit(1); });
'; then
  echo "=== REUSING VERIFIED CACHED HEADLESS CHROMIUM ==="
else
  echo "Cached Playwright Chromium is missing or failed its launch check; installing the pinned browser."
  echo "=== INSTALL HEADLESS CHROMIUM (600s HARD LIMIT) ==="
  if ! timeout -k 5s 600s npx playwright install --force --only-shell chromium; then
    echo "STOP: headless Chromium install failed or exceeded 600 seconds." >&2
    echo "Browser cache contents:" >&2
    find "$PLAYWRIGHT_BROWSERS_PATH" -maxdepth 3 -mindepth 1 -type d -print >&2 || true
    exit 1
  fi
  echo "=== HEADLESS CHROMIUM INSTALL COMPLETE ==="
fi

# These checks are independent: keep collecting evidence after one audit fails,
# while preserving a failing overall job so no regression is silently accepted.
CI_REQUIRED_CHECK_FAILED=0
run_required_check() {
  check_name="$1"
  shift
  echo "=== RUN $check_name ==="
  if "$@"; then
    echo "=== $check_name: PASS ==="
  else
    check_status=$?
    echo "=== $check_name: FAIL (exit $check_status) ===" >&2
    CI_REQUIRED_CHECK_FAILED=1
  fi
}

# Staging QA is intentionally excluded: CI must remain local and synthetic.
# Never contact Render Staging from this Termux CI job.

run_required_check "AUTOMATED CUSTOMER + ADMIN BROWSER QA (180s HARD LIMIT)" \
  timeout -k 5s 180s env DATABASE_URL="$TEST_DATABASE_URL" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" PLAYWRIGHT_HOST_PLATFORM_OVERRIDE="$PLAYWRIGHT_HOST_PLATFORM_OVERRIDE" node scripts/ci-browser-smoke.js

run_required_check "SYNTHETIC SUPPLIER CRUD + PRICING HTTP E2E" \
  timeout -k 5s 180s env DATABASE_URL="$TEST_DATABASE_URL" node scripts/ci-supplier-http-e2e.js

run_required_check "SERVER-LEVEL PRIVATE STORAGE CONFIGURATION TESTS" \
  timeout -k 5s 120s env DATABASE_URL="$TEST_DATABASE_URL" node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-06-storage-server.xml" tests/proof-storage-server-config.test.js

if [ "$CI_REQUIRED_CHECK_FAILED" -ne 0 ]; then
  echo "MMGS CI: one or more independent required checks failed; see per-check results above." >&2
  exit 1
fi

echo "=== ALL MMGS API + DATABASE + BROWSER TESTS PASSED ==="
