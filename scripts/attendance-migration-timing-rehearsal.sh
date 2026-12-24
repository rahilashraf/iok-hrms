#!/usr/bin/env bash
# TF6-style SYNTHETIC migration timing rehearsal for the Phase 4 attendance migrations, on
# disposable local databases only (docs/BACKUP-RECOVERY.md; MVP-ACCEPTANCE-AND-GATE-PLAN §5.1
# TF6 and E8).
#
#   REHEARSAL_BASE_URL=<local-*_test-database-url> scripts/attendance-migration-timing-rehearsal.sh
#   scripts/attendance-migration-timing-rehearsal.sh <local-*_test-url-without-password>
#
# The URL names a local *_test database on the server to use; it is only used to reach that
# server: this script creates and drops its own two databases next to it and never changes the
# database the URL names. A URL with a password is accepted only in REHEARSAL_BASE_URL (process
# arguments are visible to every user of the machine). Exit 0 passed, 1 failed, 2 refused.
#
# 1. Refuses anything but a local *_test target (scripts/lib/rehearsal-common.sh: the same
#    strict URL grammar, guard and environment refusals as scripts/backup-restore-rehearsal.sh).
# 2. Creates a source database iok_tf6_src_<run token>_test migrated only up to the last
#    pre-attendance migration, and seeds it with synthetic data at S31's person, assignment,
#    duty and account volumes (scripts/fixtures/tf6-synthetic-s31-pre-attendance.sql, whose
#    header lists which S31 volumes it represents and which it does not).
# 3. Dumps it and restores the dump into a second new database ("a restored backup").
# 4. Times `prisma migrate deploy` of every later migration (the attendance migrations) on the
#    restored database, and reports each migration's own duration from _prisma_migrations.
# 5. Checks the migrated database: no drift, every migration applied with its committed checksum, row counts preserved,
#    every assignment has its context history and every linked account its link history, and
#    the attendance and schedule invariant views empty.
# 6. Drops only the two databases this run created (registered and marked with the run token)
#    and deletes its private directory (dump and temporary migrations folder).
#
# This is diagnostic evidence for a FIRST deployment (E8), measured on whatever machine runs
# it, on a PARTIAL synthetic S31 workload. It is not a formal performance acceptance, not the
# full S31 workload (its own roadmap batch), and not TF6 on a restored real backup, which stays
# required before every later migration on real data.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/rehearsal-common.sh
. "$ROOT/scripts/lib/rehearsal-common.sh"
CUTOFF="20261124120000_notifications"
SEED="$ROOT/scripts/fixtures/tf6-synthetic-s31-pre-attendance.sql"
fail() { rs_fail "$@"; }

BASE_INPUT="${REHEARSAL_BASE_URL:-}"
unset REHEARSAL_BASE_URL
if (($#)); then
  (($# == 1)) || rs_refuse "usage: REHEARSAL_BASE_URL=<url> $0"
  [[ -z "$BASE_INPUT" ]] || rs_refuse "the URL was given both as an argument and in REHEARSAL_BASE_URL."
  auth="${1#*://}"; auth="${auth%%/*}"
  [[ "$auth" != *@* || "${auth%@*}" != *:* ]] \
    || rs_refuse "a URL with a password was given as an argument; pass it in REHEARSAL_BASE_URL."
  BASE_INPUT="$1"
fi
[[ -n "$BASE_INPUT" ]] || rs_refuse "usage: REHEARSAL_BASE_URL=<local-*_test-database-url> $0"
rs_check_env
rs_check_dotenv "$ROOT/apps/api/.env"
rs_require_tools node psql pg_dump pg_restore pnpm
rs_parse_url BASE "target" "$BASE_INPUT"
unset BASE_INPUT
[[ -d "$ROOT/apps/api/prisma/migrations/$CUTOFF" ]] || rs_refuse "the cutoff migration $CUTOFF is missing."

WORK=""
cleanup() {
  rs_drop_owned
  rs_drop_owned_roles
  [[ -z "$WORK" ]] || rm -rf -- "$WORK"
}
rs_install_traps cleanup
WORK="$(rs_private_dir)"
rs_passfile_init "$WORK"
ADMIN_URL="$(rs_url BASE postgres)"
rs_owner_init "$WORK" "$ADMIN_URL"
SRC_DB="iok_tf6_src_${RS_TOKEN}_test"
RST_DB="iok_tf6_rst_${RS_TOKEN}_test"
# The operator's password is offered for postgres and the target only, never for the two
# role-owned databases (review finding F1, below).
for name in postgres "$BASE_DB"; do rs_passfile_add BASE "$name"; done
rs_connected "$(rs_url BASE "$BASE_DB")" "$BASE_DB" || rs_refuse "the target could not be reached, or the server answered for another database than $BASE_DB."
rs_require_dump_version "$ADMIN_URL"
SERVER_MAJOR="$RS_SERVER_MAJOR"; DUMP_MAJOR="$RS_DUMP_MAJOR"
# Prisma never gets the caller's password (it would put it in its schema engine's arguments):
# the two databases are owned by a single-use role of this run, which migrates them. The role
# can log in only while one of its commands runs (rs_role_open / rs_role_close, each with a
# fresh password) and is dropped with the databases.
# Because that role's password is exposed while Prisma runs, anything it owns may have been
# planted (triggers, views, functions, database settings). So, once a database is handed to
# the role, EVERY connection to it (seed, counts, dump, restore, ANALYZE, checks) is made as
# the role itself, never as the operator: planted code can then only ever run with the role's
# own privileges, in its own two databases. The operator only creates, hands over and drops.
OWNER_ROLE="iok_tf6_${RS_TOKEN}_owner"
rs_create_role "$OWNER_ROLE"
owner_prisma() { # <db> <prisma arguments>: one Prisma command as the owner role
  local db="$1" code=0
  shift
  rs_role_open BASE "$OWNER_ROLE" "$db"
  (cd "$ROOT/apps/api" && DATABASE_URL="$(rs_role_url BASE "$OWNER_ROLE" "$db")" pnpm exec prisma "$@") || code=$?
  rs_role_close "$OWNER_ROLE"
  return "$code"
}
owner_url() { echo "postgresql://$OWNER_ROLE@${BASE_URLHOST}${BASE_PORT:+:$BASE_PORT}/$1"; } # no password: pgpass
as_owner() { # <db> <command...>: one libpq command as the owner role, during an open window
  local db="$1" code=0
  shift
  rs_role_open BASE "$OWNER_ROLE" "$db"
  "$@" || code=$?
  rs_role_close "$OWNER_ROLE"
  return "$code"
}
create_db() {
  rs_create_db "$1"
  psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"ALTER DATABASE \"$1\" OWNER TO \"$OWNER_ROLE\";" \
    || fail "could not hand $1 to the single-use role"
  rs_role_uses_db "$OWNER_ROLE" "$1"
  as_owner "$1" rs_connected "$(owner_url "$1")" "$1" || fail "the server did not answer for $1"
}
q() { psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"$2"; } # <url> <sql>: fails closed
oq() { as_owner "$1" q "$(owner_url "$1")" "$2"; } # <db> <sql>: as the owner role
timed() { local t0; t0=$(date +%s%N); "$@" || return; ELAPSED_MS="$(ms_since "$t0")"; } # sets ELAPSED_MS
ms_since() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }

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
owner_prisma "$SRC_DB" migrate deploy --config "$WORK/prisma.config.ts" >/dev/null \
  || fail "migrate deploy of the pre-attendance migrations failed"
as_owner "$SRC_DB" timed psql "$(owner_url "$SRC_DB")" -qX -v ON_ERROR_STOP=1 -f "$SEED" >/dev/null \
  || fail "the synthetic seed failed"
echo "   seeded synthetic S31 data in $ELAPSED_MS ms"
COUNTS_SQL="SELECT 'persons=' || (SELECT count(*) FROM persons) || ' assignments=' || (SELECT count(*) FROM assignments)
  || ' duties=' || (SELECT count(*) FROM shift_occurrences) || ' duty_revisions=' || (SELECT count(*) FROM shift_occurrence_revisions)
  || ' templates=' || (SELECT count(*) FROM schedule_templates) || ' overlap_authorizations=' || (SELECT count(*) FROM overlap_authorizations)
  || ' users=' || (SELECT count(*) FROM users) || ' linked=' || (SELECT count(*) FROM users WHERE person_id IS NOT NULL)
  || ' audit_events=' || (SELECT count(*) FROM audit_events);"
BEFORE="$(oq "$SRC_DB" "$COUNTS_SQL")" || fail "the source could not be counted"
echo "   $BEFORE"
SIZE="$(oq "$SRC_DB" "SELECT pg_size_pretty(pg_database_size(current_database()));")" || fail "the source size could not be read"
echo "   database size $SIZE"

echo "2. Backup and restore"
as_owner "$SRC_DB" timed pg_dump --format=custom --no-owner --no-privileges --file="$WORK/s31.dump" "$(owner_url "$SRC_DB")" \
  || fail "pg_dump failed"
echo "   dump $(du -h "$WORK/s31.dump" | cut -f1) in $ELAPSED_MS ms"
create_db "$RST_DB"
# Restored as the owner role, so that its migrations may alter every object.
as_owner "$RST_DB" timed pg_restore --no-owner --no-privileges --exit-on-error --dbname="$(owner_url "$RST_DB")" "$WORK/s31.dump" \
  || fail "pg_restore failed"
echo "   restore into $RST_DB in $ELAPSED_MS ms"
[[ "$(oq "$RST_DB" "$COUNTS_SQL")" == "$BEFORE" ]] || fail "the restore lost rows"
oq "$RST_DB" "ANALYZE;" >/dev/null || fail "ANALYZE failed"

echo "3. prisma migrate deploy of the attendance migrations on the restored database"
rs_role_open BASE "$OWNER_ROLE" "$RST_DB"
T=$(date +%s%N)
(cd "$ROOT/apps/api" && DATABASE_URL="$(rs_role_url BASE "$OWNER_ROLE" "$RST_DB")" pnpm exec prisma migrate deploy >"$WORK/deploy.log" 2>&1) \
  || { tail -20 "$WORK/deploy.log" >&2; fail "migrate deploy failed on the restored synthetic database"; }
DEPLOY_MS="$(ms_since "$T")"
rs_role_close "$OWNER_ROLE"
APPLIED="$(oq "$RST_DB" "SELECT count(*) FROM _prisma_migrations WHERE migration_name > '$CUTOFF' AND finished_at IS NOT NULL AND rolled_back_at IS NULL;")" || fail "the applied migrations could not be counted"
(( APPLIED == ALL_COUNT - PRE_COUNT )) || fail "$APPLIED of $((ALL_COUNT - PRE_COUNT)) migrations applied"
echo "   $APPLIED migrations applied; wall time including the Prisma CLI: $DEPLOY_MS ms"
echo "   per migration (finished_at - started_at, server-side):"
oq "$RST_DB" "SELECT lpad(round(extract(epoch FROM finished_at - started_at) * 1000)::text, 8) || ' ms  ' || migration_name
  FROM _prisma_migrations WHERE migration_name > '$CUTOFF' ORDER BY migration_name;" | sed 's/^/     /'
SUM_MS="$(oq "$RST_DB" "SELECT round(sum(extract(epoch FROM finished_at - started_at)) * 1000) FROM _prisma_migrations WHERE migration_name > '$CUTOFF';")" \
  || fail "the migration times could not be summed"
echo "   sum of migrations: $SUM_MS ms"

echo "4. Checks on the migrated database"
AFTER="$(oq "$RST_DB" "$COUNTS_SQL")" || fail "the migrated database could not be counted"
[[ "$AFTER" == "$BEFORE" ]] || fail "rows changed during migration: $BEFORE -> $AFTER"
echo "   PASS: row counts preserved ($AFTER)"
MISSING_CONTEXT="$(oq "$RST_DB" "SELECT count(*) FROM assignments a WHERE NOT EXISTS (SELECT 1 FROM assignment_context_history h WHERE h.assignment_id = a.id);")" || fail "context history could not be checked"
[[ "$MISSING_CONTEXT" == "0" ]] || fail "$MISSING_CONTEXT assignment(s) without context history"
MISSING_LINK="$(oq "$RST_DB" "SELECT count(*) FROM users u WHERE u.person_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_person_link_history l WHERE l.user_id = u.id AND l.person_id = u.person_id AND l.linked);")" || fail "link history could not be checked"
[[ "$MISSING_LINK" == "0" ]] || fail "$MISSING_LINK linked account(s) without link history"
echo "   PASS: every assignment has context history; every linked account has link history"
for view in attendance_invariant_violations schedule_invariant_violations; do
  N="$(oq "$RST_DB" "SELECT count(*) FROM $view;")" || fail "$view could not be read"
  [[ "$N" == "0" ]] || fail "$view reports $N row(s) after migration"
done
echo "   PASS: attendance_invariant_violations and schedule_invariant_violations are empty"
owner_prisma "$RST_DB" migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code >/dev/null \
  || fail "schema drift after migration"
as_owner "$RST_DB" rs_migrations_current "$(owner_url "$RST_DB")" "$ROOT/apps/api/prisma/migrations" \
  || fail "the migrated database is not up to date with prisma/migrations"
echo "   PASS: no schema drift; every migration applied with its committed checksum"
echo "Synthetic TF6-style rehearsal complete (diagnostic only, local, partial S31 workload); both databases and the dump are being removed."
