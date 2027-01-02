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

# Supplier runtime files must match the live baseline 590597b6.
test "$(git hash-object supplier-outbox-worker.js)" = "485dbb23b5a926da77dbb9322a027d2b18f07ff3" || { echo "Protected module differs: supplier-outbox-worker.js"; exit 1; }
test "$(git hash-object supplier-outbox.js)" = "4c43d551e21a1ef949f44876f2f40ae0d5bdf60d" || { echo "Protected module differs: supplier-outbox.js"; exit 1; }
test "$(git hash-object supplier-worker.pg.js)" = "8e57b6c4f926c873b54a06b3163fe3f14c1dbacc" || { echo "Protected module differs: supplier-worker.pg.js"; exit 1; }
test "$(git hash-object suppliers/packetup-client.js)" = "f9ba7c923fcdab5309a84d1cfb8aeebb6b3de90a" || { echo "Protected module differs: suppliers/packetup-client.js"; exit 1; }
test "$(git hash-object suppliers/packetup-webhook-inbox.js)" = "3df0318a69ded928ac1afe514aeb350e8a4b183a" || { echo "Protected module differs: suppliers/packetup-webhook-inbox.js"; exit 1; }
test "$(git hash-object suppliers/packetup-webhook-processor.js)" = "5ad47b7b0d3e025c05eec90e0d3f6ab2871319b6" || { echo "Protected module differs: suppliers/packetup-webhook-processor.js"; exit 1; }
test "$(git hash-object suppliers/packetup-webhook.js)" = "bd9140ada952b741c563bbe6b20c23aa6b674d36" || { echo "Protected module differs: suppliers/packetup-webhook.js"; exit 1; }
echo "Protected supplier modules match the production baseline"
echo "=== INSTALL LOCKFILE DEPENDENCIES ==="
npm ci --no-audit --no-fund

echo "=== START ISOLATED DISPOSABLE POSTGRESQL ==="
runuser -u "$PG_OS_USER" -- initdb -D "$PGDATA" -U "$DB_USER" --no-locale -E UTF8
runuser -u "$PG_OS_USER" -- pg_ctl -D "$PGDATA" \
  -o "-h 127.0.0.1 -p $PGPORT -k $TMP -c shared_buffers=64MB -c max_connections=20" \
  -l "$TMP/postgres.log" -w start
for name in customer_order_privacy_test mmgs_test customer_order_outbox_test; do
  createdb -h 127.0.0.1 -p "$PGPORT" -U "$DB_USER" "$name"
done
export DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_privacy_test"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/0001_base_schema.sql
export TEST_DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/mmgs_test"
export PLAYWRIGHT_BROWSERS_PATH=/runner/.cache/ms-playwright PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=debian13-arm64 NODE_PATH=/runner/.cache/mmgs-playwright-runtime/node_modules
node --check public/js/customer-page.js
node --check public/js/admin-page.js
result=0
export PROOF_STORAGE_DRIVER=local PROOF_RETENTION_CLEANUP_ENABLED=false
timeout -k 5s 180s node scripts/ci-web-release.js || result=1
timeout -k 5s 90s env TEST_DATABASE_URL="$DATABASE_URL" node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-privacy.xml" tests/customer-order-privacy.test.js || result=1
timeout -k 5s 120s node --test --test-concurrency=1 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-proof.xml" tests/proof-storage-server-config.test.js tests/wallet-deposit-proof-hash.test.js || result=1
export DATABASE_URL="postgresql://${DB_USER}@127.0.0.1:${PGPORT}/customer_order_outbox_test"
timeout -k 5s 180s node --test --test-concurrency=1 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-outbox.xml" tests/proof-deletion-outbox.test.js || result=1
unset DATABASE_URL
set --
for suite in tests/*.test.js; do
  case "$suite" in
    tests/customer-order-privacy.test.js|tests/proof-deletion-outbox.test.js|tests/proof-storage-server-config.test.js|tests/wallet-deposit-proof-hash.test.js) continue ;;
  esac
  set -- "$@" "$suite"
done
timeout -k 5s 240s node --test --test-concurrency=1 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="$AUDIT_DIR/junit-release.xml" "$@" || result=1
exit "$result"
