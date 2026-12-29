#!/usr/bin/env bash
# Fails if Swift enters Sysmate. sources/ holds reference clones and is never built.
set -euo pipefail
cd "$(dirname "$0")/.."

failed=0
report() { echo "FAIL: $1"; printf '%s\n' "$2"; failed=1; }

files=$( { git ls-files; git ls-files --others --exclude-standard; } | grep -v '^sources/' || true)

found=$(printf '%s\n' "$files" | grep -iE '\.swift$|(^|/)Package\.(swift|resolved)$|\.xcodeproj|\.xcworkspace|\.swiftpm' || true)
[ -z "$found" ] || report "Swift project files" "$found"

found=$(printf '%s\n' "$files" | grep -vE '^(scripts/check-no-swift\.sh|docs/|pnpm-lock\.yaml$|NOTICE$)' \
  | tr '\n' '\0' | xargs -0 grep -HIiE '\b(swift|swiftc|ottod|otto-server|xcodebuild|xcrun)\b' 2>/dev/null \
  | grep -v 'check-no-swift' | cut -d: -f1 | sort -u || true)
[ -z "$found" ] || report "Swift references in code or config" "$found"

found=$(grep -iE "(^|[^a-z])swift" pnpm-lock.yaml | grep -vi 'swiftshader' || true)
[ -z "$found" ] || report "Swift packages in the lockfile" "$found"

for output in apps/server/dist apps/web/dist packages/contracts/dist; do
  [ -d "$output" ] || continue
  found=$(find "$output" -type f \( -name '*.swift' -o -name '*.swiftmodule' -o -name '*.dylib' \) || true)
  [ -z "$found" ] || report "Swift artifacts in $output" "$found"
done

[ "$failed" = 0 ] && echo "PASS: no Swift in Sysmate"
exit "$failed"
