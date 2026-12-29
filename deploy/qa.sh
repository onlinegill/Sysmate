#!/usr/bin/env bash
# Runs a separate copy of the pack with its own port, volumes and test password,
# so tests never touch the owner's data. Usage: qa.sh up | password | down
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME=sysmate-qa SYSMATE_IMAGE=sysmate:qa SYSMATE_HTTP_PORT=19790 SYSMATE_FORCE_PASSWORD_CHANGE=0
export SYSMATE_PROJECTS_PATH="${SYSMATE_QA_PROJECTS:-$PWD/.qa-projects}"
# Keep the QA secrets in a directory the invoking user owns, not a predictable /tmp path that
# another local user could pre-create or symlink. Parse the file instead of sourcing it.
state_dir="${SYSMATE_QA_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/sysmate-qa}"
mkdir -p "$state_dir"
state="${SYSMATE_QA_STATE:-$state_dir/qa.env}"
if [ -e "$state" ] && [ ! -O "$state" ]; then
  echo "Refusing to use $state: it is not owned by $(id -un)." >&2
  exit 1
fi
if [ ! -f "$state" ]; then
  ( umask 077; printf 'POSTGRES_PASSWORD=%s\nSYSMATE_PASSWORD=%s\n' "$(openssl rand -hex 16)" "qa-$(openssl rand -hex 16)" > "$state" )
fi
POSTGRES_PASSWORD=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$state" | tail -1)
SYSMATE_PASSWORD=$(sed -n 's/^SYSMATE_PASSWORD=//p' "$state" | tail -1)
export POSTGRES_PASSWORD SYSMATE_PASSWORD
export SYSMATE_MODEL_BASE_URL="${SYSMATE_QA_MODEL_URL:-http://host.docker.internal:8080/v1}"
case "${1:-}" in
  up) docker compose up -d --build ;;
  password) printf '%s' "$SYSMATE_PASSWORD" ;;
  down) docker compose down --volumes ;;
  *) echo "Usage: qa.sh up | password | down" >&2; exit 64 ;;
esac
