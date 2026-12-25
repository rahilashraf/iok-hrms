#!/usr/bin/env bash
# B13-5 database role separation rehearsal (TF3 a; SECURITY-OPERATIONS.md "Database roles";
# DEPLOYMENT.md checklist D-14), on DISPOSABLE local databases only.
#
#   REHEARSAL_BASE_URL=<local-*_test-database-url> scripts/database-roles-rehearsal.sh
#   scripts/database-roles-rehearsal.sh <local-*_test-url-without-password>
#
# The URL names a local *_test database; it is only used to reach the server, as a SUPERUSER
# (the role script requires one, as Railway's `postgres` is). This script creates and drops its
# own two databases and two roles next to it and never changes the database the URL names. A URL
# with a password is accepted only in REHEARSAL_BASE_URL. Exit 0 passed, 1 failed, 2 refused.
#
# 1. Refuses anything but a local *_test target (scripts/lib/rehearsal-common.sh: the same strict
#    URL grammar, guard and environment refusals as the other rehearsal scripts).
# 2. Creates an owner role and a runtime role named after this run's token (standing in for
#    iok_owner and iok_app), and a database iok_<tag>_<token>_test (tag: REHEARSAL_NAME_TAG,
#    default `roles`) owned by the administrator, as on Railway.
# 3. Fresh-database path: applies apps/api/prisma/roles/database-roles.sql, runs
#    `prisma migrate deploy` and then the runtime narrowing (prisma/roles/runtime-narrowing.sql,
#    `prisma db execute`) as the owner role, exactly as the `migrate` job does, checks that
#    `_prisma_migrations` and `audit_events` are already narrowed before any administrator step,
#    then applies the role script twice more and checks that the second and third runs leave the
#    same privileges (idempotent).
# 4. As the runtime role: D-15 and D-16 (apps/api/prisma/checks, unchanged) give the expected
#    values; DDL, TRUNCATE, DISABLE TRIGGER, DROP, ownership and privilege changes, guard-bypass
#    settings and the migration history are refused with SQLSTATE 42501 (insufficient
#    privilege); deletes that the runtime role may issue are refused by the tables' own guards;
#    the migration-only guard flags (R-TF3-1 option B), temporary tables (R-TF3-2) and `iok.*`
#    role presets are refused; the application's own statement kinds and runtime flags succeed
#    (rolled back); the attendance job leader's session advisory lock is acquired and released.
#    As the owner role, the migration-only flags still work (rolled back). N8: CONNECT is revoked
#    from PUBLIC (a third, ungranted role cannot connect; both roles can). S4 (committed, then
#    recovered): the runtime role presets its own isolation level and changes its own password;
#    the role script and the D-14 queries detect the preset, the API's pinned startup option
#    (apps/api/src/prisma/session-options.ts) keeps READ COMMITTED, the old password stops working
#    for new connections, and the administrator's reset and new password restore service.
# 5. Backup path: pg_dump as the runtime role is refused (no access to _prisma_migrations), so
#    the manual backup uses the owner role; the owner's dump is restored by the administrator into
#    a second new database (objects then owned by the administrator, the runtime role has no
#    access), the role script is re-applied (ownership transfer path), and the restored copy must
#    match the original's ownership and privileges, be up to date for Prisma, pass D-15/D-16 and
#    refuse DISABLE TRIGGER and TRUNCATE as the runtime role.
# 6. Owner login window (R-TF3-3, apps/api/prisma/roles/owner-login.sql) on the first database:
#    the owner role is NOLOGIN without a password; the runtime role cannot open it and the owner
#    cannot extend it; the administrator sets a fresh password and opens it; the pre-release
#    backup, `prisma migrate deploy`, a synthetic next migration (a new table) and the runtime
#    narrowing run as the owner; the administrator closes it (NOLOGIN, no password, sessions
#    ended) and the window's password no longer works; the role script then converges, and
#    refuses (D-14) an owner left able to sign in or a window that only expired. The runtime role
#    is checked at every step.
# 7. Drops only the databases and roles this run created (registry, OID and marker), and its
#    private directory.
#
# Passwords: the operator's is offered (PGPASSFILE) for the maintenance database and the two new
# databases only; the two roles get a fresh random password only while one of their commands
# runs (rs_role_open / rs_role_close). Nothing secret is printed.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/rehearsal-common.sh
. "$ROOT/scripts/lib/rehearsal-common.sh"
ROLES_SQL="$ROOT/apps/api/prisma/roles/database-roles.sql"
WINDOW_SQL="$ROOT/apps/api/prisma/roles/owner-login.sql"
# The startup options the API sends (one source: the API's own constant; `\\` is one backslash).
API_PGOPTIONS="$(sed -n "s/^export const DATABASE_SESSION_OPTIONS = '\(.*\)';\$/\1/p" "$ROOT/apps/api/src/prisma/session-options.ts")"
API_PGOPTIONS="${API_PGOPTIONS//\\\\/\\}"
CHECKS="$ROOT/apps/api/prisma/checks"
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
[[ -f "$ROLES_SQL" && -f "$WINDOW_SQL" ]] || rs_refuse "$ROLES_SQL or $WINDOW_SQL is missing."
[[ "$API_PGOPTIONS" == "-c default_transaction_isolation=read\\ committed" ]] \
  || rs_refuse "could not read the API's session options from apps/api/src/prisma/session-options.ts."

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
# REHEARSAL_NAME_TAG (optional) changes the databases' name prefix, e.g. to keep runs apart.
TAG="${REHEARSAL_NAME_TAG:-roles}"
[[ "$TAG" =~ ^[a-z][a-z0-9_]{0,11}$ ]] || rs_refuse "REHEARSAL_NAME_TAG must match ^[a-z][a-z0-9_]{0,11}$."
DB1="iok_${TAG}_${RS_TOKEN}_test"
DB2="iok_${TAG}_rst_${RS_TOKEN}_test"
for name in postgres "$BASE_DB" "$DB1" "$DB2"; do rs_passfile_add BASE "$name"; done
rs_connected "$(rs_url BASE "$BASE_DB")" "$BASE_DB" || rs_refuse "the target could not be reached, or the server answered for another database than $BASE_DB."
[[ "$(psql "$ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user;")" == t ]] \
  || rs_refuse "the rehearsal login must be a superuser (the role script requires one)."
rs_require_dump_version "$ADMIN_URL"

OWNER_ROLE="iok_dr_${RS_TOKEN}_owner"
APP_ROLE="iok_dr_${RS_TOKEN}_app"
OTHER_ROLE="iok_dr_${RS_TOKEN}_other" # a role with no grant (N8)
rs_create_role "$OWNER_ROLE"
rs_create_role "$APP_ROLE"
rs_create_role "$OTHER_ROLE"
for db in "$DB1" "$DB2"; do
  rs_role_uses_db "$OWNER_ROLE" "$db"; rs_role_uses_db "$APP_ROLE" "$db"; rs_role_uses_db "$OTHER_ROLE" "$db"
done

admin_url() { rs_url BASE "$1"; }
role_url() { echo "postgresql://$1@${BASE_URLHOST}${BASE_PORT:+:$BASE_PORT}/$2"; } # no password: pgpass
# Administrator sessions on a database whose objects belong to a less trusted role resolve names
# in the catalogue only.
CATALOGUE_ONLY="SET search_path = pg_catalog, pg_temp;"
aq() { psql "$(admin_url "$1")" -qAtX -v ON_ERROR_STOP=1 <<<"$CATALOGUE_ONLY $2"; } # <db> <sql>
apply_roles() { # <db>: outside a release window (owner_window=closed, the default)
  psql "$(admin_url "$1")" -qAtX -v ON_ERROR_STOP=1 -v owner_role="$OWNER_ROLE" -v app_role="$APP_ROLE" \
    -f "$ROLES_SQL" >"$WORK/roles.out" 2>&1 || { cat "$WORK/roles.out" >&2; fail "the role script failed on $1"; }
}
apply_roles_refused() { # <db> <label> <regex>: the role script must stop (detection) and change nothing
  if psql "$(admin_url "$1")" -qAtX -v ON_ERROR_STOP=1 -v owner_role="$OWNER_ROLE" -v app_role="$APP_ROLE" \
       -f "$ROLES_SQL" >"$WORK/roles.out" 2>&1; then
    fail "the role script accepted: $2"
  fi
  grep -Eq "$3" "$WORK/roles.out" || { cat "$WORK/roles.out" >&2; fail "the role script stopped for another reason: $2"; }
  printf '   detected %-61s %s\n' "$2" "$(grep -m1 -Eo "$3" "$WORK/roles.out")"
}
# D-14 state queries (as the administrator, no secrets): presets for either role or the
# database, the owner's login state, and whether PUBLIC can connect.
d14_state() { # <db>
  aq "$1" "SELECT 'presets=' || coalesce((SELECT string_agg(coalesce(r.rolname, '(all)') || ':' || array_to_string(s.setconfig, ','), ' ')
       FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
      WHERE s.setrole IN (0, '$OWNER_ROLE'::regrole, '$APP_ROLE'::regrole)
        AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))), '-')
   || ' owner_login=' || (SELECT rolcanlogin FROM pg_authid WHERE rolname = '$OWNER_ROLE')
   || ' owner_password=' || (SELECT rolpassword IS NOT NULL FROM pg_authid WHERE rolname = '$OWNER_ROLE')
   || ' public_connect=' || EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) a
                                     WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type = 'CONNECT');"
}
as_role() { # <role> <db> <command...>: one command while the role is open for that database
  local role="$1" db="$2" code=0
  shift 2
  rs_role_open BASE "$role" "$db"
  "$@" || code=$?
  rs_role_close "$role"
  return "$code"
}
role_prisma() { # <role> <db> <prisma arguments>
  local role="$1" db="$2" code=0
  shift 2
  rs_role_open BASE "$role" "$db"
  (cd "$ROOT/apps/api" && DATABASE_URL="$(rs_role_url BASE "$role" "$db")" pnpm exec prisma "$@") || code=$?
  rs_role_close "$role"
  return "$code"
}

# Ownership and privileges of every object in public, relative to the two roles (no names of
# databases, so two databases compare equal when their state is equal).
SNAPSHOT_SQL="WITH o AS (SELECT oid FROM pg_roles WHERE rolname = '$OWNER_ROLE'), a AS (SELECT oid FROM pg_roles WHERE rolname = '$APP_ROLE')
SELECT 'schema public owner=' || (n.nspowner = (SELECT oid FROM o)) || ' app=' || has_schema_privilege((SELECT oid FROM a), n.oid, 'USAGE') || '/' || has_schema_privilege((SELECT oid FROM a), n.oid, 'CREATE')
  FROM pg_namespace n WHERE n.nspname = 'public'
UNION ALL
SELECT 'database app connect=' || has_database_privilege((SELECT oid FROM a), current_database(), 'CONNECT') || ' create=' || has_database_privilege((SELECT oid FROM a), current_database(), 'CREATE')
       || ' owner connect=' || has_database_privilege((SELECT oid FROM o), current_database(), 'CONNECT')
       || ' public connect=' || EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) x WHERE d.datname = current_database() AND x.grantee = 0 AND x.privilege_type = 'CONNECT')
UNION ALL
SELECT e FROM (SELECT 'relation ' || c.relname || ' ' || c.relkind::text || ' owner=' || (c.relowner = (SELECT oid FROM o)) || ' app='
       || coalesce((SELECT string_agg(x.privilege_type, ',' ORDER BY x.privilege_type) FROM aclexplode(c.relacl) x WHERE x.grantee = (SELECT oid FROM a)), '-') AS e, c.relname
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')) r
UNION ALL
SELECT 'functions ' || count(*) || ' owned=' || count(*) FILTER (WHERE p.proowner = (SELECT oid FROM o)) || ' app_execute=' || count(*) FILTER (WHERE has_function_privilege((SELECT oid FROM a), p.oid, 'EXECUTE'))
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
UNION ALL
SELECT e FROM (SELECT 'default ' || d.defaclobjtype::text || ' ' || x.privilege_type AS e FROM pg_default_acl d, aclexplode(d.defaclacl) x
  WHERE d.defaclrole = (SELECT oid FROM o) AND x.grantee = (SELECT oid FROM a)) dd;"

# --- Expected check results (DEPLOYMENT.md D-15 and D-16, through 20261216130000) ---------------
D15_EXPECTED="t|0"
D16_EXPECTED="148|0|{}|0|{}|{}|btree_gist 1.7: 188 functions, 264 members; citext 1.6: 47 functions, 89 members; plpgsql 1.0: 3 functions, 4 members"
run_checks() { # <db>: D-15 and D-16 as the runtime role, files unchanged
  local d15 d16
  d15="$(psql "$(role_url "$APP_ROLE" "$1")" -qAtX -v ON_ERROR_STOP=1 -f "$CHECKS/attendance-exception-id-guard.sql")" || return 1
  d16="$(psql "$(role_url "$APP_ROLE" "$1")" -qAtX -v ON_ERROR_STOP=1 -f "$CHECKS/function-search-path.sql")" || return 1
  [[ "$d15" == "$D15_EXPECTED" ]] || { echo "D-15 on $1: $d15" >&2; return 1; }
  [[ "$d16" == "$D16_EXPECTED" ]] || { echo "D-16 on $1: $d16" >&2; return 1; }
}

# --- Probes as the runtime role --------------------------------------------------------------
# expect_refused <db> <label> <sqlstate> <message regex> <sql>: the statement, inside a
# transaction that is rolled back, must fail with that SQLSTATE and a message matching the regex.
PROBES=0
expect_refused() {
  local db="$1" label="$2" state="$3" pattern="$4" sql="$5" out
  if out="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 -v VERBOSITY=verbose 2>&1 \
              <<<"\\set VERBOSITY verbose
BEGIN;
$sql;
ROLLBACK;")"; then
    fail "accepted as the runtime role: $label"
  fi
  out="$(grep -m1 '^ERROR:' <<<"$out" || true)"
  [[ "$out" =~ ^ERROR:\ \ $state:\  && "$out" =~ $pattern ]] || fail "$label: unexpected refusal: $out"
  PROBES=$((PROBES + 1))
  printf '   refused %-62s %s\n' "$label" "${out#ERROR:  }"
}
expect_ok() { # <db> <label> <sql>: must succeed (in a transaction that is rolled back)
  local out
  out="$(psql "$(role_url "$APP_ROLE" "$1")" -qAtX -v ON_ERROR_STOP=1 2>&1 <<<"BEGIN;
$3;
ROLLBACK;")" || fail "refused as the runtime role: $2: $(grep -m1 '^ERROR:' <<<"$out")"
  printf '   ok      %s\n' "$2"
}

negative_probes() { # <db>
  local db="$1" guard_fn
  guard_fn="$(aq "$db" "SELECT p.oid::regprocedure FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = 'public.audit_events'::regclass AND t.tgname = 'audit_events_no_update_delete';")"
  [[ -n "$guard_fn" ]] || fail "audit_events guard trigger not found"
  local denied="permission denied|must be owner|must be superuser"
  expect_refused "$db" "CREATE TABLE in public" 42501 "$denied" "CREATE TABLE public.iok_role_probe (x int)"
  expect_refused "$db" "CREATE FUNCTION in public" 42501 "$denied" "CREATE FUNCTION public.iok_role_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'"
  expect_refused "$db" "CREATE OPERATOR in public (residual M-1)" 42501 "$denied" "CREATE OPERATOR public.=== (LEFTARG = int, RIGHTARG = int, FUNCTION = pg_catalog.int4eq)"
  expect_refused "$db" "CREATE SCHEMA" 42501 "$denied" "CREATE SCHEMA iok_role_probe"
  expect_refused "$db" "CREATE TRIGGER on audit_events" 42501 "$denied" "CREATE TRIGGER iok_role_probe BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION $guard_fn"
  expect_refused "$db" "TRUNCATE audit_events" 42501 "permission denied for table audit_events" "TRUNCATE public.audit_events"
  expect_refused "$db" "TRUNCATE attendance_events" 42501 "permission denied for table attendance_events" "TRUNCATE public.attendance_events"
  expect_refused "$db" "TRUNCATE persons" 42501 "permission denied for table persons" "TRUNCATE public.persons"
  expect_refused "$db" "ALTER TABLE audit_events DISABLE TRIGGER ALL" 42501 "must be owner of table audit_events" "ALTER TABLE public.audit_events DISABLE TRIGGER ALL"
  expect_refused "$db" "ALTER TABLE attendance_events DISABLE TRIGGER USER" 42501 "must be owner of table attendance_events" "ALTER TABLE public.attendance_events DISABLE TRIGGER USER"
  expect_refused "$db" "ALTER TABLE audit_events ADD COLUMN" 42501 "must be owner" "ALTER TABLE public.audit_events ADD COLUMN iok_role_probe int"
  expect_refused "$db" "ALTER TABLE audit_events OWNER TO runtime role" 42501 "must be owner" "ALTER TABLE public.audit_events OWNER TO $APP_ROLE"
  expect_refused "$db" "DROP TABLE audit_events" 42501 "must be owner of table audit_events" "DROP TABLE public.audit_events"
  expect_refused "$db" "DROP TRIGGER on audit_events" 42501 "must be owner of (table|relation) audit_events" "DROP TRIGGER audit_events_no_update_delete ON public.audit_events"
  expect_refused "$db" "DROP guard function" 42501 "must be owner of function" "DROP FUNCTION $guard_fn CASCADE"
  expect_refused "$db" "ALTER guard function RESET search_path" 42501 "must be owner of function" "ALTER FUNCTION $guard_fn RESET search_path"
  expect_refused "$db" "CREATE OR REPLACE guard function" 42501 "permission denied for schema public|must be owner of function" "CREATE OR REPLACE FUNCTION $guard_fn RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'"
  expect_refused "$db" "UPDATE audit_events (privilege)" 42501 "permission denied for table audit_events" "UPDATE public.audit_events SET reason = reason"
  expect_refused "$db" "DELETE FROM audit_events (privilege)" 42501 "permission denied for table audit_events" "DELETE FROM public.audit_events"
  expect_refused "$db" "GRANT UPDATE ON audit_events to itself" 42501 "permission denied|no privileges" "GRANT UPDATE ON public.audit_events TO $APP_ROLE; DO 'BEGIN IF NOT has_table_privilege(''public.audit_events'', ''UPDATE'') THEN RAISE EXCEPTION ''no privileges were granted'' USING ERRCODE = ''42501''; END IF; END'"
  expect_refused "$db" "SELECT _prisma_migrations" 42501 "permission denied for table _prisma_migrations" "SELECT count(*) FROM public._prisma_migrations"
  expect_refused "$db" "INSERT INTO _prisma_migrations" 42501 "permission denied for table _prisma_migrations" "INSERT INTO public._prisma_migrations (id, checksum, migration_name) VALUES ('x', 'x', 'x')"
  expect_refused "$db" "SET session_replication_role = replica" 42501 "permission denied to set parameter" "SET session_replication_role = replica"
  expect_refused "$db" "ALTER ROLE itself SET session_replication_role" 42501 "permission denied to set parameter|permission denied" "ALTER ROLE $APP_ROLE SET session_replication_role = replica"
  expect_refused "$db" "ALTER DATABASE SET" 42501 "must be owner of database" "ALTER DATABASE $db SET jit = off"
  expect_refused "$db" "LOCK TABLE audit_events ACCESS EXCLUSIVE" 42501 "permission denied for table audit_events" "LOCK TABLE public.audit_events IN ACCESS EXCLUSIVE MODE"
  # Privileged statements the runtime role may issue, refused by the tables' own guards.
  expect_refused "$db" "DELETE FROM roles (guard)" 42501 "roles are never deleted" "DELETE FROM public.roles"
  expect_refused "$db" "DELETE FROM organizations (guard)" 42501 "rows are created and removed only by a reviewed migration" "DELETE FROM public.organizations"
  expect_refused "$db" "UPDATE built-in role (guard)" 42501 "can only be changed by a migration" "UPDATE public.roles SET key = key WHERE kind = 'SYSTEM'"
  # R-TF3-1 option B: the migration-only flags count only for the migration owner.
  expect_refused "$db" "UPDATE built-in role with iok.allow_system_role_change (R-TF3-1)" 42501 "can only be changed by a migration" \
    "SELECT set_config('iok.allow_system_role_change', 'on', true); UPDATE public.roles SET key = key WHERE kind = 'SYSTEM'"
  expect_refused "$db" "built-in role permission with the flag (R-TF3-1)" 42501 "permissions of built-in roles can only be changed by a migration" \
    "SELECT set_config('iok.allow_system_role_change', 'on', true); DELETE FROM public.role_permissions WHERE role_id IN (SELECT id FROM public.roles WHERE kind = 'SYSTEM')"
  expect_refused "$db" "organization time zone with iok.allow_organization_settings_change" 42501 "change only by a reviewed migration" \
    "SELECT set_config('iok.allow_organization_settings_change', 'on', true); UPDATE public.organizations SET timezone = 'Europe/London'"
  expect_refused "$db" "DELETE legal employers with iok.allow_organization_settings_change" 42501 "created and removed only by a reviewed migration" \
    "SELECT set_config('iok.allow_organization_settings_change', 'on', true); DELETE FROM public.legal_employers"
  # Trigger-set flags: honoured only inside their trigger chain (the approval invalidation needs an
  # approval row; apps/api/test/guard-flag-hardening.int-spec.ts covers it).
  expect_refused "$db" "INSERT assignment_context_history with iok.assignment_context_writer" 42501 "written only by assignment changes" \
    "SET LOCAL iok.assignment_context_writer = 'on'; INSERT INTO public.assignment_context_history (assignment_id, person_id, reliable, provenance) VALUES (gen_random_uuid(), gen_random_uuid(), true, 'RECONSTRUCTED')"
  # R-TF3-2: no temporary tables.
  expect_refused "$db" "CREATE TEMP TABLE (R-TF3-2)" 42501 "permission denied to create temporary tables" "CREATE TEMP TABLE iok_role_probe (x int)"
  # Review S4: persistent presets of the guard flags on the runtime role itself.
  expect_refused "$db" "ALTER ROLE itself SET iok.allow_system_role_change" 42501 "permission denied to set parameter" "ALTER ROLE $APP_ROLE SET iok.allow_system_role_change = 'on'"
  expect_refused "$db" "ALTER ROLE itself SET iok.attendance_derivation" 42501 "permission denied to set parameter" "ALTER ROLE $APP_ROLE SET iok.attendance_derivation = 'on'"
}

positive_probes() { # <db>
  local db="$1"
  expect_ok "$db" "SELECT from every application table and view" "DO \$\$ DECLARE r record; BEGIN
    FOR r IN SELECT c.oid::regclass AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relname <> '_prisma_migrations' LOOP
      EXECUTE format('SELECT 1 FROM %s LIMIT 1', r.t); END LOOP; END \$\$"
  expect_ok "$db" "INSERT INTO audit_events (append-only, guarded)" "INSERT INTO public.audit_events (id, actor_type, actor_label, action, outcome, source)
    VALUES (gen_random_uuid(), 'SYSTEM', 'role rehearsal', 'rehearsal.roles.probe', (enum_range(NULL::public.audit_outcome))[1], (enum_range(NULL::public.audit_source))[1])"
  expect_ok "$db" "UPDATE an application table" "UPDATE public.organizations SET display_name = display_name"
  expect_ok "$db" "SET LOCAL jit, lock_timeout; transaction advisory locks; iok flags the API sets" "SET LOCAL jit = off; SET LOCAL lock_timeout = '5s';
    SELECT pg_advisory_xact_lock(1, 2), pg_advisory_xact_lock_shared(1, 3), pg_try_advisory_xact_lock(1, 4);
    SELECT set_config('iok.allow_legal_identity_change', 'on', true), set_config('iok.attendance_derivation', 'on', true);
    SELECT set_config('iok.allow_legal_identity_change', 'on', true); UPDATE public.organizations SET legal_name = legal_name || ' (probe)'"
  local leader
  leader="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 <<<"SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3;
SELECT pg_try_advisory_lock(7420, 1);
SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 7420 AND objid = 1 AND pid = pg_backend_pid() AND granted;
SELECT pg_advisory_unlock(7420, 1);")" || fail "the job leader lock could not be taken as the runtime role"
  [[ "$(tr '\n' ' ' <<<"$leader")" == "t 1 t " ]] || fail "job leader lock: $leader"
  printf '   ok      %s\n' "attendance job leader: session advisory lock (7420, 1) acquired, held, released"
}

owner_probes() { # <db>: the migration owner keeps the migration-only flags (rolled back)
  local out
  out="$(psql "$(role_url "$OWNER_ROLE" "$1")" -qAtX -v ON_ERROR_STOP=1 2>&1 <<<"BEGIN;
SELECT set_config('iok.allow_system_role_change', 'on', true);
UPDATE public.roles SET key = key WHERE kind = 'SYSTEM';
SELECT set_config('iok.allow_organization_settings_change', 'on', true);
UPDATE public.organizations SET timezone = 'Europe/London';
UPDATE public.legal_employers SET status = 'INACTIVE';
ROLLBACK;")" || fail "the migration owner could not use the migration-only flags: $(grep -m1 '^ERROR:' <<<"$out")"
  printf '   ok      %s\n' "owner role: built-in role and organization settings changes with the migration flags (rolled back)"
  out="$(psql "$(role_url "$OWNER_ROLE" "$1")" -qAtX -v ON_ERROR_STOP=1 2>&1 <<<"BEGIN;
CREATE TEMP TABLE iok_role_probe (x int);
ROLLBACK;")" && fail "the owner role can create temporary tables (R-TF3-2)"
  [[ "$out" == *"permission denied to create temporary tables"* ]] || fail "owner TEMP probe: $out"
  printf '   refused %-62s %s\n' "CREATE TEMP TABLE as the owner role (R-TF3-2)" "permission denied"
}

s4_residuals() { # <db>: review S4, Owner decision of 2026-12-25: committed, detected, recovered
  local db="$1" out state
  # (a) The runtime role presets its own isolation level (PostgreSQL allows it for every role).
  out="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 2>&1 \
           <<<"ALTER ROLE $APP_ROLE SET default_transaction_isolation = 'serializable';")" \
    || fail "the runtime role could not preset its isolation (the S4 residual changed): $out"
  echo "   residual: the runtime role preset its own default_transaction_isolation = serializable (committed)"
  state="$(d14_state "$db")"
  [[ "$state" == *"presets=$APP_ROLE:default_transaction_isolation=serializable "* ]] || fail "D-14 does not show the preset: $state"
  echo "   detected D-14 pg_db_role_setting: ${state%% owner_login=*}"
  apply_roles_refused "$db" "the runtime role's isolation preset (role script)" "a preset setting \\(default_transaction_isolation\\) applies to $APP_ROLE"
  out="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 <<<"SHOW default_transaction_isolation;")" || fail "runtime connection failed"
  [[ "$out" == serializable ]] || fail "control connection without the pin: $out"
  out="$(PGOPTIONS="$API_PGOPTIONS" psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 \
           <<<"SHOW default_transaction_isolation; BEGIN; SHOW transaction_isolation; ROLLBACK;")" || fail "pinned connection failed"
  [[ "$(tr '\n' ' ' <<<"$out")" == "read committed read committed " ]] || fail "the API's pinned option did not override the preset: $out"
  echo "   ok      with the API's startup option ($API_PGOPTIONS): READ COMMITTED despite the preset (without it: serializable)"
  aq "$db" "ALTER ROLE \"$APP_ROLE\" RESET ALL;" >/dev/null || fail "the administrator could not reset the preset"
  apply_roles "$db"
  state="$(d14_state "$db")"
  [[ "$state" == "presets=- "* ]] || fail "preset still present after the reset: $state"
  echo "   recovered: administrator ALTER ROLE … RESET ALL; the role script passes; D-14 presets=-"
  # (b) The runtime role changes its own password: new connections with the configured one fail.
  out="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 2>&1 \
           <<<"ALTER ROLE $APP_ROLE PASSWORD '$(RS_PW="$(rs_token)" rs_scram_verifier)';")" \
    || fail "the runtime role could not change its own password (the S4 residual changed): $out"
  echo "   residual: the runtime role changed its own password (committed)"
  out="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT 1;" 2>&1)" \
    && fail "the configured runtime password still works after the change"
  [[ "$out" == *"password authentication failed"* ]] || fail "unexpected failure after the password change: $out"
  echo "   detected new connections with the configured password fail (password authentication failed): the API's readiness check fails (guard-flag-hardening.int-spec.ts)"
  rs_role_open BASE "$APP_ROLE" "$db" # the administrator sets a new password; the operator updates DATABASE_URL
  out="$(psql "$(role_url "$APP_ROLE" "$db")" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT 1;")" || fail "the runtime role does not connect after the reset"
  echo "   recovered: administrator sets a new password (\\password), DATABASE_URL updated: connections work again"
}

n8_probes() { # <db>: PUBLIC cannot connect; the two roles can
  local db="$1" out
  rs_role_open BASE "$OTHER_ROLE" "$db"
  out="$(psql "postgresql://$OTHER_ROLE@${BASE_URLHOST}${BASE_PORT:+:$BASE_PORT}/$db" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT 1;" 2>&1)" \
    && fail "a role without a CONNECT grant connected to $db (N8)"
  [[ "$out" == *"permission denied for database"* ]] || fail "N8 probe: unexpected failure: $out"
  rs_role_close "$OTHER_ROLE"
  printf '   refused %-62s %s\n' "CONNECT by a role without a grant (N8)" "permission denied for database $db"
  [[ "$(d14_state "$db")" == *" public_connect=false" ]] || fail "PUBLIC can still connect to $db"
}

echo "1. Roles $OWNER_ROLE (owner) and $APP_ROLE (runtime); database $DB1 owned by the administrator"
rs_create_db "$DB1"
apply_roles "$DB1"
echo "   PASS: role script applied before the first migration"
role_prisma "$OWNER_ROLE" "$DB1" migrate deploy >"$WORK/deploy.log" 2>&1 \
  || { tail -20 "$WORK/deploy.log" >&2; fail "migrate deploy as the owner role failed"; }
echo "   PASS: prisma migrate deploy as the owner role"
role_prisma "$OWNER_ROLE" "$DB1" db execute --file prisma/roles/runtime-narrowing.sql >"$WORK/narrow.log" 2>&1 \
  || { tail -20 "$WORK/narrow.log" >&2; fail "the runtime narrowing as the owner role failed"; }
{ aq "$DB1" "$SNAPSHOT_SQL" | LC_ALL=C sort >"$WORK/snap0"; } || fail "snapshot failed"
grep -q "^relation audit_events r owner=true app=INSERT,SELECT$" "$WORK/snap0" || fail "audit_events not narrowed by the migration job: $(grep ' audit_events ' "$WORK/snap0")"
grep -q "^relation _prisma_migrations r owner=true app=-$" "$WORK/snap0" || fail "_prisma_migrations not narrowed by the migration job: $(grep _prisma_migrations "$WORK/snap0")"
echo "   PASS: runtime narrowing as the owner role (migration job step): audit_events SELECT, INSERT and _prisma_migrations nothing before any administrator step"
apply_roles "$DB1"
{ aq "$DB1" "$SNAPSHOT_SQL" | LC_ALL=C sort >"$WORK/snap1"; } || fail "snapshot failed"
apply_roles "$DB1"
{ aq "$DB1" "$SNAPSHOT_SQL" | LC_ALL=C sort >"$WORK/snap2"; } || fail "snapshot failed"
cmp -s "$WORK/snap1" "$WORK/snap2" || { diff "$WORK/snap1" "$WORK/snap2" >&2 || true; fail "the role script is not idempotent"; }
echo "   PASS: role script re-applied twice after migration, identical result"
grep -q "^relation audit_events r owner=true app=INSERT,SELECT$" "$WORK/snap1" || fail "audit_events privileges: $(grep ' audit_events ' "$WORK/snap1")"
grep -q "^relation _prisma_migrations r owner=true app=-$" "$WORK/snap1" || fail "_prisma_migrations privileges: $(grep _prisma_migrations "$WORK/snap1")"
! grep -E "^relation .* owner=false" "$WORK/snap1" >&2 || fail "a relation is not owned by the owner role"
! grep -E "^relation .*app=.*(TRUNCATE|TRIGGER|REFERENCES|MAINTAIN)" "$WORK/snap1" >&2 || fail "the runtime role holds TRUNCATE, TRIGGER, REFERENCES or MAINTAIN"
TABLES="$(grep -c "^relation .* [rp] owner=true app=DELETE,INSERT,SELECT,UPDATE$" "$WORK/snap1" || true)"
VIEWS="$(grep -c "^relation .* [vm] owner=true app=SELECT$" "$WORK/snap1" || true)"
echo "   runtime privileges: $TABLES tables SELECT, INSERT, UPDATE, DELETE; audit_events SELECT, INSERT; _prisma_migrations none; $VIEWS views SELECT"
grep -E "^(schema|database|functions|default)" "$WORK/snap1" | sed 's/^/   /'

echo "2. As the runtime role on $DB1"
rs_role_open BASE "$APP_ROLE" "$DB1"
run_checks "$DB1" || fail "D-15 or D-16 failed as the runtime role"
echo "   PASS: D-15 (constraint_ok = t, non_v4_rows = 0) and D-16 (148 pinned functions, none unpinned) as the runtime role"
negative_probes "$DB1"
echo "   PASS: $PROBES statements refused"
positive_probes "$DB1"
rs_role_open BASE "$OWNER_ROLE" "$DB1"
owner_probes "$DB1"
rs_role_close "$OWNER_ROLE"
n8_probes "$DB1"
s4_residuals "$DB1"
DUMP_OUT="$(pg_dump --format=custom --no-owner --no-privileges --file="$WORK/app.dump" "$(role_url "$APP_ROLE" "$DB1")" 2>&1)" \
  && fail "pg_dump as the runtime role succeeded; the manual backup procedure assumes it cannot read _prisma_migrations"
[[ "$DUMP_OUT" == *"permission denied for table _prisma_migrations"* ]] || fail "pg_dump as the runtime role failed unexpectedly: $DUMP_OUT"
rm -f -- "$WORK/app.dump"
echo "   PASS: pg_dump as the runtime role is refused (permission denied for table _prisma_migrations): back up as the owner"
rs_role_close "$APP_ROLE"

echo "3. Backup as the owner role, restore as the administrator, re-apply the roles"
as_role "$OWNER_ROLE" "$DB1" pg_dump --format=custom --no-owner --no-privileges --file="$WORK/owner.dump" "$(role_url "$OWNER_ROLE" "$DB1")" \
  || fail "pg_dump as the owner role failed"
rs_create_db "$DB2"
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$(admin_url "$DB2")" "$WORK/owner.dump" || fail "pg_restore failed"
rm -f -- "$WORK/owner.dump"
rs_role_open BASE "$APP_ROLE" "$DB2"
expect_refused "$DB2" "runtime role before the roles are re-applied" 42501 "permission denied for table persons" "SELECT count(*) FROM public.persons"
rs_role_close "$APP_ROLE"
apply_roles "$DB2"
{ aq "$DB2" "$SNAPSHOT_SQL" | LC_ALL=C sort >"$WORK/snap3"; } || fail "snapshot failed"
cmp -s "$WORK/snap1" "$WORK/snap3" || { diff "$WORK/snap1" "$WORK/snap3" >&2 || true; fail "the restored copy's ownership or privileges differ"; }
echo "   PASS: ownership transferred to the owner role; ownership and privileges identical to the original"
as_role "$OWNER_ROLE" "$DB2" rs_migrations_current "$(role_url "$OWNER_ROLE" "$DB2")" "$ROOT/apps/api/prisma/migrations" \
  || fail "the restored copy is not up to date with prisma/migrations"
role_prisma "$OWNER_ROLE" "$DB2" migrate status >"$WORK/status.log" 2>&1 || { tail -5 "$WORK/status.log" >&2; fail "prisma migrate status as the owner role"; }
grep -q "Database schema is up to date" "$WORK/status.log" || fail "prisma migrate status did not report up to date"
echo "   PASS: prisma migrate status as the owner role: up to date"
rs_role_open BASE "$APP_ROLE" "$DB2"
run_checks "$DB2" || fail "D-15 or D-16 failed on the restored copy"
PROBES=0
expect_refused "$DB2" "ALTER TABLE audit_events DISABLE TRIGGER ALL (restored)" 42501 "must be owner of table audit_events" "ALTER TABLE public.audit_events DISABLE TRIGGER ALL"
expect_refused "$DB2" "TRUNCATE audit_events (restored)" 42501 "permission denied for table audit_events" "TRUNCATE public.audit_events"
expect_refused "$DB2" "CREATE TABLE in public (restored)" 42501 "permission denied" "CREATE TABLE public.iok_role_probe (x int)"
expect_refused "$DB2" "CREATE TEMP TABLE (restored, R-TF3-2)" 42501 "permission denied to create temporary tables" "CREATE TEMP TABLE iok_role_probe (x int)"
expect_refused "$DB2" "built-in role change with the migration flag (restored, R-TF3-1)" 42501 "can only be changed by a migration" \
  "SELECT set_config('iok.allow_system_role_change', 'on', true); UPDATE public.roles SET key = key WHERE kind = 'SYSTEM'"
rs_role_close "$APP_ROLE"
echo "   PASS: D-15 and D-16 on the restored copy as the runtime role; protections hold"

echo "4. Owner login window (R-TF3-3) on $DB1; the runtime role is checked at every step"
window() { # <open|close> [valid minutes]: the administrator runs prisma/roles/owner-login.sql
  psql "$(admin_url "$DB1")" -qAtX -v ON_ERROR_STOP=1 -v owner_role="$OWNER_ROLE" -v window="$1" \
    ${2:+-v valid_minutes="$2"} -f "$WINDOW_SQL" >"$WORK/window.out" 2>&1 \
    || { cat "$WORK/window.out" >&2; fail "owner-login.sql window=$1 failed"; }
  echo "   owner after window=$1: $(tail -1 "$WORK/window.out")"
}
owner_state() { aq "$DB1" "SELECT rolcanlogin || '/' || (rolpassword IS NOT NULL) FROM pg_authid WHERE rolname = '$OWNER_ROLE';"; }
# What `\password` does: the administrator sends a fresh SCRAM verifier (never the password); the
# password itself goes only to the owner's password-file line (on Railway: the migrate service's
# sealed MIGRATION_DATABASE_URL). LOGIN is not changed.
owner_new_password() {
  local verifier
  RS_ROLE_PASS="$(rs_token)"
  verifier="$(RS_PW="$RS_ROLE_PASS" rs_scram_verifier)" || fail "could not compute a password verifier"
  psql "$RS_ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"ALTER ROLE \"$OWNER_ROLE\" PASSWORD '$verifier';" \
    || fail "could not set the owner's password"
  rs_passfile_without "$OWNER_ROLE"
  printf '%s:*:%s:%s:%s\n' "$(rs_pgpass_escape "$BASE_HOST")" "$(rs_pgpass_escape "$DB1")" "$OWNER_ROLE" "$RS_ROLE_PASS" >>"$RS_PASSFILE"
  export PGPASSFILE="$RS_PASSFILE"
  RS_ROLE_OPEN_DBS="$DB1"
}
owner_refused() { # <label> <regex>: a new owner connection with the password it was given fails
  local out
  out="$(psql "$(role_url "$OWNER_ROLE" "$DB1")" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT 1;" 2>&1)" \
    && fail "the owner role connected: $1"
  [[ "$out" =~ $2 ]] || fail "$1: unexpected failure: $out"
  printf '   refused %-62s %s\n' "$1" "${BASH_REMATCH[0]}"
}
owner_prisma() { # <prisma arguments>: as the owner with the window's password, LOGIN untouched
  (cd "$ROOT/apps/api" && DATABASE_URL="$(rs_role_url BASE "$OWNER_ROLE" "$DB1")" pnpm exec prisma "$@")
}
runtime_ok() { # <step>: a new runtime connection reads and writes (rolled back)
  expect_ok "$DB1" "runtime role, $1: new connection, SELECT and UPDATE" "SELECT count(*) FROM public.persons; UPDATE public.organizations SET display_name = display_name"
}
rs_role_open BASE "$APP_ROLE" "$DB1"
[[ "$(owner_state)" == "false/false" ]] || fail "the owner role is not closed between releases: $(owner_state)"
echo "   closed between releases: owner NOLOGIN, no password ($(d14_state "$DB1"))"
runtime_ok "window closed"
expect_refused "$DB1" "runtime role opens the owner window (ALTER ROLE owner LOGIN)" 42501 "permission denied to alter role" "ALTER ROLE $OWNER_ROLE LOGIN"
expect_refused "$DB1" "runtime role sets the owner's password" 42501 "permission denied to alter role" "ALTER ROLE $OWNER_ROLE PASSWORD NULL"
out="$(psql "$(admin_url "$DB1")" -qAtX -v ON_ERROR_STOP=1 -v owner_role="$OWNER_ROLE" -v window=open -f "$WINDOW_SQL" 2>&1)" \
  && fail "the window opened without a fresh password"
[[ "$out" == *"has no password: set a new one first"* ]] || fail "window open without a password: $out"
printf '   refused %-62s %s\n' "opening the window without a fresh password" "has no password: set a new one first"
owner_new_password
[[ "$(owner_state)" == "false/true" ]] || fail "unexpected owner state before opening: $(owner_state)"
owner_refused "owner with a password but NOLOGIN (window not yet open)" "is not permitted to log in"
window open 15
[[ "$(owner_state)" == "true/true" ]] || fail "the window did not open: $(owner_state)"
runtime_ok "window open"
out="$(psql "$(role_url "$OWNER_ROLE" "$DB1")" -qAtX -v ON_ERROR_STOP=1 2>&1 <<<"ALTER ROLE $OWNER_ROLE VALID UNTIL 'infinity';")" \
  && fail "the owner role extended its own window"
[[ "$out" == *"permission denied to alter role"* ]] || fail "owner self-extension: $out"
printf '   refused %-62s %s\n' "owner role extends its own window (VALID UNTIL)" "permission denied to alter role"
out="$(psql "$(admin_url "$DB1")" -qAtX -v ON_ERROR_STOP=1 -v owner_role="$OWNER_ROLE" -v window=open -f "$WINDOW_SQL" 2>&1)" \
  && fail "the window reopened while open (no fresh password)"
[[ "$out" == *"can already log in"* ]] || fail "reopening an open window: $out"
printf '   refused %-62s %s\n' "opening the window again while it is open (reused password)" "can already log in"
pg_dump --format=custom --no-owner --no-privileges --file="$WORK/window.dump" "$(role_url "$OWNER_ROLE" "$DB1")" \
  || fail "the pre-release backup as the owner failed"
rm -f -- "$WORK/window.dump"
echo "   PASS: pre-release backup (pg_dump) as the owner inside the window"
owner_prisma migrate deploy >"$WORK/window-deploy.log" 2>&1 || { tail -20 "$WORK/window-deploy.log" >&2; fail "migrate deploy in the window"; }
printf 'CREATE TABLE public.iok_window_probe (id integer PRIMARY KEY, note text NOT NULL);\n' >"$WORK/next-migration.sql"
owner_prisma db execute --file "$WORK/next-migration.sql" >"$WORK/window-next.log" 2>&1 || { cat "$WORK/window-next.log" >&2; fail "the synthetic next migration failed"; }
owner_prisma db execute --file prisma/roles/runtime-narrowing.sql >"$WORK/window-narrow.log" 2>&1 \
  || { cat "$WORK/window-narrow.log" >&2; fail "the runtime narrowing in the window failed"; }
owner_prisma migrate status >"$WORK/window-status.log" 2>&1 || { tail -5 "$WORK/window-status.log" >&2; fail "migrate status in the window"; }
grep -q "Database schema is up to date" "$WORK/window-status.log" || fail "migrate status in the window did not report up to date"
echo "   PASS: as the owner in the window: migrate deploy, a synthetic next migration (new table), runtime narrowing, migrate status up to date"
expect_ok "$DB1" "runtime role uses the new table (owner's default privileges)" "INSERT INTO public.iok_window_probe VALUES (1, 'probe'); SELECT count(*) FROM public.iok_window_probe"
window close
[[ "$(owner_state)" == "false/false" ]] || fail "the window did not close: $(owner_state)"
[[ "$(aq "$DB1" "SELECT count(*) FROM pg_stat_activity WHERE usename = '$OWNER_ROLE';")" == 0 ]] || fail "owner sessions survived the close"
owner_refused "owner with the window's password after the close" "password authentication failed|is not permitted to log in"
runtime_ok "window closed again"
apply_roles "$DB1"
echo "   PASS: role script after the release (window closed): converges ($(d14_state "$DB1"))"
# D-14 detection of an owner that can still sign in.
aq "$DB1" "ALTER ROLE \"$OWNER_ROLE\" LOGIN;" >/dev/null
apply_roles_refused "$DB1" "owner left LOGIN after a release (D-14)" "$OWNER_ROLE can log in or has a password outside a release window"
[[ "$(d14_state "$DB1")" == *" owner_login=true "* ]] || fail "D-14 state does not show the owner's LOGIN"
window close
owner_new_password
window open 5
aq "$DB1" "ALTER ROLE \"$OWNER_ROLE\" VALID UNTIL '2000-01-01 00:00:00+00';" >/dev/null # the window's time ran out
owner_refused "owner after the window expired (VALID UNTIL)" "password authentication failed"
apply_roles_refused "$DB1" "an expired but unclosed window (D-14)" "$OWNER_ROLE can log in or has a password outside a release window"
window close
rs_role_close "$OWNER_ROLE"
runtime_ok "after the last close"
apply_roles "$DB1"
rs_role_close "$APP_ROLE"
echo "   PASS: owner window opened only by the administrator, used for the release, closed; runtime role unaffected throughout"
echo "Database role rehearsal complete (local, synthetic, empty schema); both databases and the three roles are being removed."
