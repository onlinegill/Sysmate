#!/usr/bin/env bash
# Starts Sysmate with throwaway data and runs one visual test against it.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -n "${SYSMATE_TEST_ADMIN_URL:-}" ] || exec bash scripts/with-test-postgres.sh bash tests/visual/run-sysmate.sh "$@"
work=$(mktemp -d)
trap 'kill $server 2>/dev/null || true; rm -rf "$work"' EXIT
password=$(openssl rand -base64 24)
printf '%s' "$password" > "$work/password"
chmod 600 "$work/password"
SYSMATE_DATABASE_URL="$SYSMATE_TEST_ADMIN_URL" SYSMATE_MODEL_BASE_URL="${SYSMATE_MODEL_BASE_URL:-http://host.docker.internal:8080/v1}" SYSMATE_PORT=19897 SYSMATE_DATA_DIR="$work/d" SYSMATE_CONFIG_DIR="$work/c" SYSMATE_PASSWORD_FILE="$work/password" \
  SYSMATE_WEB_DIR="$PWD/apps/web/dist" node apps/server/dist/index.js > "$work/log" 2>&1 &
server=$!
sleep 2
SYSMATE_TEST_PASSWORD="$password" node "tests/visual/$1"
