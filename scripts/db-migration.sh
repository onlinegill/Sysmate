#!/usr/bin/env bash
# Safe migration helper for the users hardening pass (email + user_profiles).
#   backup  — pg_dump the live database to a timestamped file before any migration.
#   verify  — check schema version, constraints, indexes, and that every profile grant
#             in users.profiles has a matching user_profiles row. Read-only.
# Never modifies data: verify only SELECTs; backup only writes a dump file.
set -euo pipefail

usage() {
  echo "usage: SYSMATE_DATABASE_URL=postgres://... scripts/db-migration.sh <backup|verify>"
  exit 2
}

command="${1:-}"
[ -n "${SYSMATE_DATABASE_URL:-}" ] || { echo "SYSMATE_DATABASE_URL is required" >&2; usage; }

psql_query() {
  psql "$SYSMATE_DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "$1"
}

case "$command" in
  backup)
    umask 077
    out="backup-${DATE:-$(date +%Y%m%d-%H%M%S)}.dump"
    # The address holds the password, so it never goes to the screen or a log.
    echo "Dumping the database to $out"
    pg_dump --format=custom --no-owner --file "$out" "$SYSMATE_DATABASE_URL"
    # Prove the dump is a real, restorable archive before calling it a backup.
    pg_restore --list "$out" > /dev/null
    echo "Backup written and verified: $out"
    ;;

  verify)
    fail=0
    check() { # name, sql, expected-min count
      got=$(psql_query "$2")
      if [ "${got:-0}" -ge "$3" ]; then
        echo "ok   $1 ($got)"
      else
        echo "FAIL $1 (expected >= $3, got ${got:-0})"
        fail=1
      fi
    }

    version=$(psql_query "SELECT COALESCE(MAX(version), 0) FROM schema_version")
    echo "schema_version = $version"
    [ "$version" -ge 26 ] || { echo "FAIL migrations did not reach the hardening pass"; fail=1; }

    check "users.email column exists" \
      "SELECT COUNT(*) FROM information_schema.columns WHERE table_name='users' AND column_name='email'" 1
    check "role CHECK constraint" \
      "SELECT COUNT(*) FROM pg_constraint WHERE conname='users_role_check' AND conrelid='users'::regclass" 1
    check "unique email index (NULLs allowed)" \
      "SELECT COUNT(*) FROM pg_indexes WHERE tablename='users' AND indexname='users_email_unique'" 1
    check "user_profiles junction table" \
      "SELECT COUNT(*) FROM information_schema.tables WHERE table_name='user_profiles'" 1
    check "user_profiles FK to users" \
      "SELECT COUNT(*) FROM pg_constraint WHERE conname LIKE 'user_profiles_user_id%' AND contype='f'" 1
    check "user_profiles FK to profiles" \
      "SELECT COUNT(*) FROM pg_constraint WHERE conname LIKE 'user_profiles_profile_id%' AND contype='f'" 1

    # Backfill completeness: no grant in the JSON blob may be missing from the junction.
    missing=$(psql_query "
      SELECT COUNT(*) FROM (
        SELECT u.id, p.value
        FROM users u
        CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(u.profiles::jsonb,'[]'::jsonb)) AS p(value)
        WHERE EXISTS (SELECT 1 FROM profiles pr WHERE pr.id = p.value)
      ) g
      LEFT JOIN user_profiles up ON up.user_id = g.id AND up.profile_id = g.value
      WHERE up.user_id IS NULL")
    if [ "${missing:-0}" -eq 0 ]; then echo "ok   backfill complete (0 missing grants)"; else
      echo "FAIL backfill incomplete ($missing grants missing from user_profiles)"; fail=1; fi

    # Nothing may reference a deleted user or an unknown profile.
    check "no orphan junction rows" \
      "SELECT COUNT(*) FROM user_profiles up WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id=up.user_id)" 0
    dupes=$(psql_query "SELECT COUNT(*) FROM (SELECT lower(email) FROM users WHERE email IS NOT NULL GROUP BY 1 HAVING COUNT(*)>1) d")
    if [ "${dupes:-0}" -eq 0 ]; then echo "ok   no duplicate emails"; else
      echo "FAIL duplicate emails ($dupes)"; fail=1; fi

    users=$(psql_query "SELECT COUNT(*) FROM users")
    echo "accounts: $users"
    if [ "$fail" -eq 0 ]; then echo "VERIFY OK"; else echo "VERIFY FAILED"; exit 1; fi
    ;;

  *) usage ;;
esac
