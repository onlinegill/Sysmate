#!/usr/bin/env bash
# First start: makes private folders and a sign-in password, which the owner reads once.
set -euo pipefail
umask 077
mkdir -p "$SYSMATE_DATA_DIR" "$SYSMATE_CONFIG_DIR"

if [ ! -f "$SYSMATE_CONFIG_DIR/password" ] && [ ! -f "$SYSMATE_CONFIG_DIR/password.verifier.json" ]; then
  if [ -n "${SYSMATE_INITIAL_PASSWORD:-}" ]; then
    printf '%s' "$SYSMATE_INITIAL_PASSWORD" > "$SYSMATE_CONFIG_DIR/password"
  else
    head -c 32 /dev/urandom | base64 > "$SYSMATE_CONFIG_DIR/password"
  fi
  chmod 600 "$SYSMATE_CONFIG_DIR/password"
fi
unset SYSMATE_INITIAL_PASSWORD

exec node /opt/sysmate/dist/index.js
