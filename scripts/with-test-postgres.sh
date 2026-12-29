#!/usr/bin/env bash
# Runs a command beside a throwaway Postgres server, removed afterwards.
set -euo pipefail
[ -n "${SYSMATE_TEST_ADMIN_URL:-}" ] && exec "$@"

PORT=${SYSMATE_TEST_POSTGRES_PORT:-55432}
work=$(mktemp -d)
stop() {
  pg_ctl -D "$work/data" -m immediate stop > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap stop EXIT
export LC_ALL=C
initdb -D "$work/data" --encoding=UTF8 -U postgres -A trust --no-sync > /dev/null
pg_ctl -D "$work/data" -w -l "$work/log" -o "-p $PORT -h 127.0.0.1 -c unix_socket_directories='' -c fsync=off -c max_connections=300" start > /dev/null || { cat "$work/log"; exit 1; }
unset LC_ALL
SYSMATE_TEST_ADMIN_URL="postgres://postgres@127.0.0.1:$PORT/postgres" "$@"
