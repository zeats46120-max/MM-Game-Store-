#!/bin/sh
set -eu
LOG_FILE="$(mktemp)"
cleanup() { rm -f "$LOG_FILE"; }
trap cleanup EXIT

set +e
timeout 15s node server.pg.js >"$LOG_FILE" 2>&1
STATUS=$?
set -e

cat "$LOG_FILE"
if grep -q "MM GAME STORE PostgreSQL server ready" "$LOG_FILE"; then
  echo "FULL APPLICATION DATABASE STARTUP: PASS"
  exit 0
fi

echo "Full application startup did not reach the ready message (exit $STATUS)." >&2
exit 1
