#!/usr/bin/env bash
# TF6-style SYNTHETIC migration timing rehearsal for the Phase 4 attendance migrations, on
# disposable local databases only (docs/BACKUP-RECOVERY.md; MVP-ACCEPTANCE-AND-GATE-PLAN §5.1
# TF6 and E8).
#
#   scripts/attendance-migration-timing-rehearsal.sh <local-*_test-database-url>
#
# The URL names a local *_test database on the server to use; it is only used to reach that
# server: this script creates and drops its own two databases next to it and never changes the
# database the URL names.
#
# 1. Refuses anything but a local *_test target (scripts/backup-restore-rehearsal.sh rules).
# 2. Creates a source database migrated only up to the last pre-attendance migration, and
#    seeds it with synthetic S31-scale data (scripts/fixtures/tf6-synthetic-s31-pre-attendance.sql).
# 3. Dumps it and restores the dump into a second new database ("a restored backup").
# 4. Times `prisma migrate deploy` of every later migration (the attendance migrations) on the
#    restored database, and reports each migration's own duration from _prisma_migrations.
# 5. Checks the migrated database: no drift, migrate status up to date, row counts preserved,
#    every assignment has its context history and every linked account its link history, and
#    the attendance and schedule invariant views empty.
# 6. Drops both databases and deletes the dump and the temporary migrations folder.
#
# This is diagnostic evidence for a FIRST deployment (E8), measured on whatever machine runs
# it. It is not a formal performance acceptance, and it is not TF6 on a restored real backup,
# which stays required before every later migration on real data.
set -euo pipefail
umask 077

BASE_URL="${1:?usage: $0 <local-*_test-database-url>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CUTOFF="20261124120000_notifications"
SEED="$ROOT/scripts/fixtures/tf6-synthetic-s31-pre-attendance.sql"

refuse() { echo "Refusing: $*" >&2; exit 2; }
fail() { echo "FAIL: $*" >&2; exit 1; }
db_name() { local path="${1#*://}"; path="${path#*/}"; echo "${path%%\?*}"; }
db_host() { local rest="${1#*://}"; rest="${rest#*@}"; echo "${rest%%[:/]*}"; }
with_db() { echo "${1%/*}/$2"; }

for variable in PGHOSTADDR PGSERVICE PGSERVICEFILE; do
  [[ -z "${!variable:-}" ]] || refuse "$variable is set; it can redirect the connection. Unset it."
done
for tool in node psql pg_dump pg_restore pnpm; do
  command -v "$tool" >/dev/null || refuse "$tool is not on PATH."
done
require_safe_url() { # <label> <url>
  local label="$1" url="$2" host name
  [[ "$url" =~ ^postgres(ql)?:// ]] || refuse "$label is not a postgresql:// URL."
  host="$(db_host "$url")"
  name="$(db_name "$url")"
  case "$host" in localhost|127.0.0.1|::1) ;; *) refuse "$label host $host is not local.";; esac
  [[ "$name" =~ ^[a-z][a-z0-9_]*_test$ ]] || refuse "$label database $name is not a *_test database."
  env -u TEST_DATABASE_ALLOWED_HOSTS -u SHADOW_DATABASE_URL DATABASE_URL="$url" \
    node "$ROOT/apps/api/scripts/test-database-guard.ts" >/dev/null 2>&1 \
    || refuse "$label failed apps/api/scripts/test-database-guard.ts (run it for the reasons)."
}

require_safe_url "target" "$BASE_URL"
[[ -d "$ROOT/apps/api/prisma/migrations/$CUTOFF" ]] || refuse "the cutoff migration $CUTOFF is missing."
SUFFIX="$(date +%s)_$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
SRC_DB="iok_tf6_src_${SUFFIX}_test"
RST_DB="iok_tf6_restored_${SUFFIX}_test"
SRC_URL="$(with_db "$BASE_URL" "$SRC_DB")"
RST_URL="$(with_db "$BASE_URL" "$RST_DB")"
ADMIN_URL="$(with_db "$BASE_URL" postgres)"
require_safe_url "source" "$SRC_URL"
require_safe_url "restore target" "$RST_URL"

CREATED=()
WORK=""
cleanup() {
  local name
  for name in "${CREATED[@]}"; do
    psql "$ADMIN_URL" -qXc "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE)" >/dev/null 2>&1 || true
  done
  [[ -z "$WORK" ]] || rm -rf "$WORK"
}
trap cleanup EXIT

SERVER_MAJOR=$(( $(psql "$ADMIN_URL" -qAtX -c "SHOW server_version_num") / 10000 ))
DUMP_MAJOR="$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
((DUMP_MAJOR >= SERVER_MAJOR)) || refuse "pg_dump $DUMP_MAJOR is older than server $SERVER_MAJOR."
create_db() {
  [[ "$(psql "$ADMIN_URL" -qAtX -c "SELECT count(*) FROM pg_database WHERE datname = '$1'")" == "0" ]] \
    || refuse "$1 already exists."
  psql "$ADMIN_URL" -qXc "CREATE DATABASE \"$1\"" >/dev/null
  CREATED+=("$1")
}
ms_since() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }

WORK="$(mktemp -d)"; chmod 700 "$WORK"
mkdir "$WORK/migrations"
for entry in "$ROOT"/apps/api/prisma/migrations/*/; do
  entry="$(basename "$entry")"
  [[ "$entry" > "$CUTOFF" ]] && continue
  cp -R "$ROOT/apps/api/prisma/migrations/$entry" "$WORK/migrations/"
done
cp "$ROOT/apps/api/prisma/migrations/migration_lock.toml" "$WORK/migrations/"
json() { P="$1" node -p 'JSON.stringify(process.env.P)'; }
cat >"$WORK/prisma.config.ts" <<TS
export default { schema: $(json "$ROOT/apps/api/prisma/schema.prisma"), migrations: { path: $(json "$WORK/migrations") }, datasource: { url: process.env.DATABASE_URL } };
TS
PRE_COUNT="$(find "$WORK/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l)"
ALL_COUNT="$(find "$ROOT/apps/api/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l)"

echo "Host: $(uname -srm); $(nproc) CPU; PostgreSQL server $SERVER_MAJOR; pg_dump $DUMP_MAJOR (local, diagnostic)"
echo "1. Source $SRC_DB: $PRE_COUNT migrations through $CUTOFF"
create_db "$SRC_DB"
(cd "$ROOT/apps/api" && DATABASE_URL="$SRC_URL" pnpm exec prisma migrate deploy --config "$WORK/prisma.config.ts" >/dev/null)
T=$(date +%s%N)
psql "$SRC_URL" -qX -f "$SEED" >/dev/null
echo "   seeded synthetic S31 data in $(ms_since "$T") ms"
COUNTS_SQL="SELECT 'persons=' || (SELECT count(*) FROM persons) || ' assignments=' || (SELECT count(*) FROM assignments)
  || ' duties=' || (SELECT count(*) FROM shift_occurrences) || ' duty_revisions=' || (SELECT count(*) FROM shift_occurrence_revisions)
  || ' templates=' || (SELECT count(*) FROM schedule_templates) || ' overlap_authorizations=' || (SELECT count(*) FROM overlap_authorizations)
  || ' users=' || (SELECT count(*) FROM users) || ' linked=' || (SELECT count(*) FROM users WHERE person_id IS NOT NULL)
  || ' audit_events=' || (SELECT count(*) FROM audit_events)"
BEFORE="$(psql "$SRC_URL" -qAtX -v ON_ERROR_STOP=1 -c "$COUNTS_SQL")"
echo "   $BEFORE"
echo "   database size $(psql "$SRC_URL" -qAtX -c "SELECT pg_size_pretty(pg_database_size(current_database()))")"

echo "2. Backup and restore"
T=$(date +%s%N)
pg_dump --format=custom --no-owner --no-privileges --file="$WORK/s31.dump" "$SRC_URL"
echo "   dump $(du -h "$WORK/s31.dump" | cut -f1) in $(ms_since "$T") ms"
create_db "$RST_DB"
T=$(date +%s%N)
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$RST_URL" "$WORK/s31.dump"
echo "   restore into $RST_DB in $(ms_since "$T") ms"
[[ "$(psql "$RST_URL" -qAtX -v ON_ERROR_STOP=1 -c "$COUNTS_SQL")" == "$BEFORE" ]] || fail "the restore lost rows"
psql "$RST_URL" -qX -c "ANALYZE" >/dev/null

echo "3. prisma migrate deploy of the attendance migrations on the restored database"
T=$(date +%s%N)
(cd "$ROOT/apps/api" && DATABASE_URL="$RST_URL" pnpm exec prisma migrate deploy >"$WORK/deploy.log" 2>&1) \
  || { tail -20 "$WORK/deploy.log" >&2; fail "migrate deploy failed on the restored synthetic database"; }
DEPLOY_MS="$(ms_since "$T")"
APPLIED="$(psql "$RST_URL" -qAtX -c "SELECT count(*) FROM _prisma_migrations WHERE migration_name > '$CUTOFF' AND finished_at IS NOT NULL AND rolled_back_at IS NULL")"
(( APPLIED == ALL_COUNT - PRE_COUNT )) || fail "$APPLIED of $((ALL_COUNT - PRE_COUNT)) migrations applied"
echo "   $APPLIED migrations applied; wall time including the Prisma CLI: $DEPLOY_MS ms"
echo "   per migration (finished_at - started_at, server-side):"
psql "$RST_URL" -qAtX -F ' ' -c "SELECT lpad(round(extract(epoch FROM finished_at - started_at) * 1000)::text, 8) || ' ms  ' || migration_name
  FROM _prisma_migrations WHERE migration_name > '$CUTOFF' ORDER BY migration_name" | sed 's/^/     /'
echo "   sum of migrations: $(psql "$RST_URL" -qAtX -c "SELECT round(sum(extract(epoch FROM finished_at - started_at)) * 1000) FROM _prisma_migrations WHERE migration_name > '$CUTOFF'") ms"

echo "4. Checks on the migrated database"
AFTER="$(psql "$RST_URL" -qAtX -v ON_ERROR_STOP=1 -c "$COUNTS_SQL")"
[[ "$AFTER" == "$BEFORE" ]] || fail "rows changed during migration: $BEFORE -> $AFTER"
echo "   PASS: row counts preserved ($AFTER)"
MISSING_CONTEXT="$(psql "$RST_URL" -qAtX -c "SELECT count(*) FROM assignments a WHERE NOT EXISTS (SELECT 1 FROM assignment_context_history h WHERE h.assignment_id = a.id)")"
[[ "$MISSING_CONTEXT" == "0" ]] || fail "$MISSING_CONTEXT assignment(s) without context history"
MISSING_LINK="$(psql "$RST_URL" -qAtX -c "SELECT count(*) FROM users u WHERE u.person_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_person_link_history l WHERE l.user_id = u.id AND l.person_id = u.person_id AND l.linked)")"
[[ "$MISSING_LINK" == "0" ]] || fail "$MISSING_LINK linked account(s) without link history"
echo "   PASS: every assignment has context history; every linked account has link history"
for view in attendance_invariant_violations schedule_invariant_violations; do
  N="$(psql "$RST_URL" -qAtX -c "SELECT count(*) FROM $view")"
  [[ "$N" == "0" ]] || fail "$view reports $N row(s) after migration"
done
echo "   PASS: attendance_invariant_violations and schedule_invariant_violations are empty"
(cd "$ROOT/apps/api" && DATABASE_URL="$RST_URL" pnpm exec prisma migrate diff \
  --from-config-datasource --to-schema prisma/schema.prisma --exit-code >/dev/null) \
  || fail "schema drift after migration"
(cd "$ROOT/apps/api" && DATABASE_URL="$RST_URL" pnpm exec prisma migrate status >/dev/null) \
  || fail "prisma migrate status does not report the database up to date"
echo "   PASS: no schema drift; migrate status up to date"
echo "Synthetic TF6-style rehearsal complete (diagnostic, local); both databases and the dump are being removed."
