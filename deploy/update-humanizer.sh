#!/usr/bin/env bash
# Fetches the latest blader/humanizer skill and shows what changed. The skill is instructions a
# bot follows, so nothing is installed until you have read the diff and run this with --apply SHA256.
# Usage: update-humanizer.sh [--apply SHA256]
set -euo pipefail
cd "$(dirname "$0")/.."
addon="apps/server/addons/humanizer/skill/SKILL.md"
url="https://raw.githubusercontent.com/blader/humanizer/main/SKILL.md"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
curl -fsSL -o "$tmp" "$url"
if [ ! -s "$tmp" ]; then
  echo "humanizer fetch returned an empty file; aborting" >&2
  exit 1
fi
if cmp -s "$tmp" "$addon"; then
  echo "humanizer already up to date"
  exit 0
fi
sum=$(openssl dgst -sha256 -r "$tmp" | cut -d' ' -f1)
if [ "${1:-}" != "--apply" ]; then
  diff -u "$addon" "$tmp" || true
  printf '\nNothing was changed. If that looks right, install exactly this version with:\n  %s --apply %s\n' "$0" "$sum"
  exit 0
fi
if [ "${2:-}" != "$sum" ]; then
  echo "The upstream file is not the one you reviewed. Run this without --apply and read it again." >&2
  exit 1
fi
cp "$tmp" "$addon"
echo "humanizer SKILL.md updated; rebuilding"
if docker compose version >/dev/null 2>&1; then
  docker compose build --build-arg OPENCODE_VERSION= sysmate
  docker compose up -d sysmate
else
  docker-compose build --build-arg OPENCODE_VERSION= sysmate
  docker-compose up -d sysmate
fi
