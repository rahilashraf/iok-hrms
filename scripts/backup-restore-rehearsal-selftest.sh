#!/usr/bin/env bash
# Self-test of scripts/backup-restore-rehearsal.sh on DISPOSABLE local databases only (PR-2).
#
#   REHEARSAL_SOURCE_URLS="<populated-local-*_test-url> [<more-urls>...]" scripts/backup-restore-rehearsal-selftest.sh
#   scripts/backup-restore-rehearsal-selftest.sh <url-without-password> [<more>...]
#
# The first source is a local *_test database holding SYNTHETIC attendance, kiosk and PIN data
# (docs/BACKUP-RECOVERY.md explains how to produce one); more sources are further synthetic
# data sets on the same server. Sources are only read (and the first used as a template); the
# first source is checked unchanged at the end. Every database this script creates carries its
# run token in its name, is registered only after its own CREATE succeeded, is marked with a
# comment naming the token, and only such databases are dropped (scripts/lib/rehearsal-common.sh).
#
# Proves, with the rehearsal script itself:
#   G. unsafe targets are refused (exit 2) before any database tool runs (spy wrappers record
#      every psql, pg_dump and pg_restore call): remote and Railway hosts, non-test names,
#      query strings and fragments (including the application_name redirection, review M4),
#      paths, encoded slashes, libpq overrides, a password in an argument, and more;
#   P. real dumps and restores of every data set pass; every probe is exercised on some data
#      set; the restore target is dropped and the private directory removed; verify-only on an
#      untouched copy passes twice;
#   O. ownership (review M3): a pre-existing name, a forged registry entry, an unregistered
#      database carrying the marker and a failed CREATE are never used or dropped; registration
#      survives a subshell; unrelated databases are unchanged;
#   K. concurrency and interrupts: two rehearsals in parallel with unrelated database churn;
#      SIGTERM, SIGINT and a second SIGTERM during cleanup still drop the target;
#   M. attribution (review M1): same-named no-op TRUNCATE triggers, a WHEN (false) guard and a
#      no-op parent guard behind a cascade fail, both by the pins and by the probes alone;
#      catalogue comparison (review M2): every demonstrated normalisation collision and a
#      weakened CHECK constraint fail, and an identical extra constraint passes;
#   N. a missing, corrupted or inconsistent restore fails (exit 1), also with the SAME defect
#      in the source and the restore;
#   X. no password appears in any process's arguments or in any output (review L1);
#   S. no output contains a PIN hash, code hash, device key, nonce, token hash, number HMAC,
#      source address, audit address or security-event detail from the source (review I4).
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/rehearsal-common.sh
. "$ROOT/scripts/lib/rehearsal-common.sh"
REHEARSAL="$ROOT/scripts/backup-restore-rehearsal.sh"

read -r -a SOURCES <<<"${REHEARSAL_SOURCE_URLS:-}"
unset REHEARSAL_SOURCE_URLS
if (($#)); then
  ((${#SOURCES[@]} == 0)) || rs_refuse "sources were given both as arguments and in REHEARSAL_SOURCE_URLS."
  for arg in "$@"; do
    auth="${arg#*://}"; auth="${auth%%/*}"
    [[ "$auth" != *@* || "${auth%@*}" != *:* ]] \
      || rs_refuse "a URL with a password was given as an argument; pass it in REHEARSAL_SOURCE_URLS."
  done
  SOURCES=("$@")
fi
((${#SOURCES[@]} >= 1)) || { echo "usage: REHEARSAL_SOURCE_URLS=\"<url> [<url>...]\" $0" >&2; exit 2; }
rs_check_env
rs_check_dotenv "$ROOT/apps/api/.env"
rs_require_tools node psql pg_dump pg_restore pnpm python3
rs_parse_url SRC "source" "${SOURCES[0]}"
SOURCE_DB="$SRC_DB"
MORE_DBS=()
for more in "${SOURCES[@]:1}"; do
  rs_parse_url MORE "source" "$more"
  rs_same_server SRC MORE || rs_refuse "every source must be on the first source's server."
  MORE_DBS+=("$MORE_DB")
done
# Every URL handed to the rehearsal carries the first source's credentials, in its environment.
secret_url() { rs_secret_url SRC "$1"; }

WORK=""
cleanup() {
  rs_drop_owned
  rs_drop_owned_roles
  drop_foreign
  [[ -z "$WORK" ]] || rm -rf -- "$WORK"
}
rs_install_traps cleanup
WORK="$(rs_private_dir)"
rs_passfile_init "$WORK"
rs_passfile_add SRC '*'
SOURCE_URL="$(rs_url SRC "$SOURCE_DB")"
ADMIN_URL="$(rs_url SRC postgres)"
rs_owner_init "$WORK" "$ADMIN_URL"
rs_connected "$SOURCE_URL" "$SOURCE_DB" || rs_refuse "the source could not be reached."
mkdir -p "$WORK/tmp" "$WORK/logs" "$WORK/spybin"

# "Foreign" databases: made here to stand for databases another process owns. Named with
# another token, marked with their own comment, and dropped only if they still carry it.
FOREIGN_TOKEN="$(rs_token)"
FOREIGN_LIST="$WORK/foreign-databases"
: >"$FOREIGN_LIST"
foreign_marker() { echo "iok-selftest-foreign:$RS_TOKEN"; }
make_foreign() { # <name> [<comment>]: a database this self-test made, NOT through the registry
  psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"CREATE DATABASE \"$1\";"
  echo "$1" >>"$FOREIGN_LIST"
  psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"COMMENT ON DATABASE \"$1\" IS '${2:-$(foreign_marker)}';"
  psql "$(rs_url SRC "$1")" -qX -v ON_ERROR_STOP=1 >/dev/null \
    <<<"CREATE TABLE sentinel (id int PRIMARY KEY, note text); INSERT INTO sentinel SELECT g, md5(g::text) FROM generate_series(1, 50) g;"
}
drop_foreign() {
  local name comment
  [[ -n "${FOREIGN_LIST:-}" && -f "$FOREIGN_LIST" ]] || return 0
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    comment="$(psql "$ADMIN_URL" -qAtX -v name="$name" 2>/dev/null <<<"SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = :'name';" || true)"
    # Marked by this self-test as foreign, or (O tests) with a forged marker naming FOREIGN_TOKEN.
    if [[ "$comment" == "$(foreign_marker)" || "$comment" == "iok-rehearsal-owner:$FOREIGN_TOKEN" ]]; then
      psql "$ADMIN_URL" -qX >/dev/null 2>&1 <<<"DROP DATABASE IF EXISTS \"$name\" WITH (FORCE);" || true
    fi
  done <"$FOREIGN_LIST"
  [[ -f "$FOREIGN_LIST.roles" ]] || return 0
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    comment="$(psql "$ADMIN_URL" -qAtX -v name="$name" 2>/dev/null <<<"SELECT coalesce(shobj_description(oid, 'pg_authid'), '') FROM pg_roles WHERE rolname = :'name';" || true)"
    if [[ "$comment" == "$(foreign_marker)" || "$comment" == "iok-rehearsal-owner:$FOREIGN_TOKEN" ]]; then
      psql "$ADMIN_URL" -qX >/dev/null 2>&1 <<<"DROP ROLE IF EXISTS \"$name\";" || true
    fi
  done <"$FOREIGN_LIST.roles"
}
role_exists() { [[ "$(rs_role_count "$1")" == 1 ]]; }
db_exists() { [[ "$(rs_db_count "$1")" == 1 ]]; }
db_digest() { # <name>: digest of a foreign database's sentinel rows and its comment
  psql "$(rs_url SRC "$1")" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT md5(string_agg(id || ':' || note, ',' ORDER BY id)) || ':' || coalesce(shobj_description((SELECT oid FROM pg_database WHERE datname = current_database()), 'pg_database'), '') FROM sentinel;"
}
# A digest of every row of the first source, to prove it is never changed.
# (pg_dump 17.6 and later write a random \restrict key into every plain dump: not data.)
source_digest() {
  pg_dump --data-only --no-owner --no-privileges "$SOURCE_URL" 2>"$WORK/source-digest.err" \
    | grep -vE '^(--|\\restrict |\\unrestrict )' | md5sum | cut -d' ' -f1
}
SOURCE_DIGEST_START="$(source_digest)"
# Every database and role on the server that carries a rehearsal ownership marker; at the end,
# nothing marked may remain that was not already there (whatever script or mode created it).
marked_objects() {
  psql "$ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v foreign="iok-rehearsal-owner:$FOREIGN_TOKEN" <<'SQL'
SELECT 'database ' || datname FROM pg_database
 WHERE shobj_description(oid, 'pg_database') LIKE 'iok-rehearsal-owner:%' AND shobj_description(oid, 'pg_database') <> :'foreign'
UNION ALL
SELECT 'role ' || rolname FROM pg_roles
 WHERE shobj_description(oid, 'pg_authid') LIKE 'iok-rehearsal-owner:%' AND shobj_description(oid, 'pg_authid') <> :'foreign'
ORDER BY 1;
SQL
}
MARKED_START="$(marked_objects)"

# Spy wrappers: every database tool the rehearsal runs is recorded (arguments included).
SPYLOG="$WORK/logs/spy.log"
NODE_SPYLOG="$WORK/logs/spy-node.log"
: >"$NODE_SPYLOG"
for tool in psql pg_dump pg_restore createdb dropdb node; do
  real="$(command -v "$tool" || true)"
  [[ -n "$real" ]] || continue
  log="$SPYLOG"; [[ "$tool" != node ]] || log="$NODE_SPYLOG"
  printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "%s" "$*" >>"%s"\nexec "%s" "$@"\n' "$tool" "$log" "$real" >"$WORK/spybin/$tool"
  chmod 700 "$WORK/spybin/$tool"
done
SPY_PATH="$WORK/spybin:$PATH"

PASSED=0
FAILED=0
ok() { PASSED=$((PASSED + 1)); echo "  ok   $*"; }
bad() { FAILED=$((FAILED + 1)); echo "  FAIL $*"; }
check() { # <description> <command...>
  local description="$1"; shift
  if "$@"; then ok "$description"; else bad "$description"; fi
}

N=0
next_tag() { N=$((N + 1)); TAG="t$N"; }
# copy_of <tag>: a new registered copy of the first source. Sets COPY_DB and COPY_URL.
copy_of() {
  COPY_DB="iok_st_${RS_TOKEN}_$1_test"
  rs_create_db "$COPY_DB" "$SOURCE_DB"
  COPY_URL="$(rs_url SRC "$COPY_DB")"
}
# rehearse <log> <source-url> <restored-url> <args...>: runs the rehearsal with the URLs in its
# environment and the spy wrappers first on PATH. Sets CODE, OUT and LOG.
rehearse() {
  LOG="$WORK/logs/$1.log"
  local src="$2" rst="$3"; shift 3
  set +e
  REHEARSAL_SOURCE_URL="$src" REHEARSAL_RESTORED_URL="$rst" TMPDIR="$WORK/tmp" PATH="$SPY_PATH" \
    bash "$REHEARSAL" "$@" >"$LOG" 2>&1
  CODE=$?
  set -e
  OUT="$(cat "$LOG")"
}
expect() { # <name> <expected-exit> <expected-text> <log> <source-url> <restored-url> <args...>
  local name="$1" want="$2" text="$3"; shift 3
  rehearse "$@"
  if [[ "$CODE" == "$want" ]] && grep -qF -- "$text" <<<"$OUT"; then
    ok "$name (exit $CODE: $(grep -F -m1 -- "$text" <<<"$OUT" | cut -c1-140))"
  else
    bad "$name: expected exit $want with \"$text\", got exit $CODE:"
    tail -6 <<<"$OUT" | sed 's/^/         /'
  fi
}
# A refused run must not have started any database tool.
refused() { # <name> <expected-text> <log> <source-url> <restored-url> <args...>
  local name="$1" text="$2"; shift 2
  : >"$SPYLOG"
  expect "$name" 2 "$text" "$@"
  if [[ -s "$SPYLOG" ]]; then
    bad "$name: a database tool ran before the refusal: $(cut -d' ' -f1 "$SPYLOG" | sort -u | tr '\n' ' ')"
  fi
}

SEC_URL="$(secret_url "$SOURCE_DB")"
LOCAL_PREFIX="${SEC_URL%/*}"
echo "G. Target guard (exit 2, no database tool started)"
refused "remote host" "Refusing" g1 "postgresql://u:p@db.example.com:5432/iok_x_test" ""
refused "Railway host" "Refusing" g2 "postgresql://u:p@postgres.railway.internal:5432/iok_x_test" ""
refused "Railway proxy host" "Refusing" g3 "postgresql://u:p@roundhouse.proxy.rlwy.net:41234/iok_x_test" ""
refused "not a *_test name" "not a *_test database" g4 "$LOCAL_PREFIX/iok_hrms" ""
refused "production-like name" "not a *_test database" g5 "$LOCAL_PREFIX/railway" ""
refused "redirecting host= parameter" "query string" g6 "$SEC_URL?host=db.example.com" ""
refused "userinfo host smuggling" "Refusing" g7 "postgresql://u:p@localhost:5432@db.example.com/iok_x_test" ""
PGHOSTADDR=192.0.2.10 refused "PGHOSTADDR set" "PGHOSTADDR" g8 "$SEC_URL" ""
PGSERVICE=prod refused "PGSERVICE set" "PGSERVICE" g9 "$SEC_URL" ""
NODE_ENV=production refused "NODE_ENV=production" "test-database-guard" g10 "$SEC_URL" ""
RAILWAY_PROJECT_ID=x refused "Railway runtime variable" "test-database-guard" g11 "$SEC_URL" ""
refused "verify-only: same database twice" "same database" g12 "$SEC_URL" "$SEC_URL" --verify-only
refused "verify-only: restored not *_test" "not a *_test database" g13 "$SEC_URL" "$LOCAL_PREFIX/postgres" --verify-only
refused "verify-only: restored on another host" "Refusing" g14 "$SEC_URL" "postgresql://u:p@db.example.com:5432/iok_x_test" --verify-only
refused "no URL" "usage" g15 "" ""
# Review M4: a parameter that changed the database the old URL surgery derived.
refused "application_name with a slash (the M4 redirection)" "query string" g16 "$SEC_URL?application_name=rv/$SOURCE_DB" ""
refused "verify-only: restored URL with a parameter" "query string" g17 "$SEC_URL" "$LOCAL_PREFIX/iok_x_test?dbname=$SOURCE_DB" --verify-only
refused "a fragment" "fragment" g18 "$SEC_URL#x" ""
refused "a second path segment" "not a *_test database" g19 "$LOCAL_PREFIX/iok_a_test/iok_b_test" ""
refused "an encoded slash in the name" "not a *_test database" g20 "$LOCAL_PREFIX/iok_a%2Fb_test" ""
refused "an empty host" "not local" g21 "postgresql://u:p@/iok_x_test" ""
refused "a non-local IPv6 host" "not local" g22 "postgresql://u:p@[::2]:5432/iok_x_test" ""
refused "verify-only: restored on another port" "not on the source's server" g23 "$SEC_URL" "${LOCAL_PREFIX%:*}:1/iok_x_test" --verify-only
refused "a password in a command-line argument" "argument" g24 "" "" "$SEC_URL"
refused "a URL both in the environment and as an argument" "both as an argument" g25 "$SEC_URL" "" "$(rs_url SRC "$SOURCE_DB")"
PGPORT=1 refused "PGPORT set" "PGPORT" g26 "$SEC_URL" ""
PGOPTIONS="-c search_path=x" refused "PGOPTIONS set" "PGOPTIONS" g27 "$SEC_URL" ""
PGDATABASE=postgres refused "PGDATABASE set" "PGDATABASE" g28 "$SEC_URL" ""
refused "a restored URL without --verify-only" "only used with --verify-only" g29 "$SEC_URL" "$SEC_URL"
refused "a password that decodes to a newline (would split the password file)" "control character" g29b "postgresql://u:a%0Ab@127.0.0.1:5432/iok_x_test" ""
# The other two scripts share the same validation.
run_other() { # <log> <env-name> <url> <script> [args]
  local log="$WORK/logs/$1.log" var="$2" url="$3" script="$4"; shift 4
  : >"$SPYLOG"
  set +e
  ( export "$var=$url" TMPDIR="$WORK/tmp" PATH="$SPY_PATH"; exec bash "$script" "$@" ) >"$log" 2>&1 </dev/null
  CODE=$?
  set -e
  [[ "$CODE" == 2 ]] && grep -q "query string" "$log" && [[ ! -s "$SPYLOG" ]]
}
check "the self-test refuses a URL with a query string (exit 2, no tool started)" \
  run_other g30 REHEARSAL_SOURCE_URLS "$SEC_URL?application_name=x" "$ROOT/scripts/backup-restore-rehearsal-selftest.sh"
check "the TF6 timing rehearsal refuses a URL with a query string (exit 2, no tool started)" \
  run_other g31 REHEARSAL_BASE_URL "$SEC_URL?application_name=x" "$ROOT/scripts/attendance-migration-timing-rehearsal.sh"
check "the source is unchanged after the refused runs" [ "$(source_digest)" == "$SOURCE_DIGEST_START" ]

echo "P. Positive runs"
target_of() { sed -nE 's/^Restore target: (iok_restore_[0-9a-f]{32}_test) .*/\1/p' "$1"; }
left_dirs() { find "$WORK/tmp" -maxdepth 1 -name 'iok-rehearsal.*' | head -3; }
: >"$SPYLOG"
rehearse p1 "$SEC_URL" ""
P1_TARGET="$(target_of "$LOG")"
if [[ "$CODE" == 0 ]] && grep -q "^EVIDENCE: COMPLETE" <<<"$OUT" && ! grep -q "NOTE: core attendance probes not exercised" <<<"$OUT"; then
  ok "full dump and restore passes with complete evidence ($(grep -oE '[0-9]+ of [0-9]+ attendance, kiosk and PIN probes refused' <<<"$OUT"))"
else
  bad "full rehearsal: exit $CODE"; grep -E 'FAIL|EVIDENCE|EMPTY' <<<"$OUT" | head -20 | sed 's/^/         /'
fi
check "its restore target $P1_TARGET was dropped" eval '[[ -n "$P1_TARGET" ]] && ! db_exists "$P1_TARGET"'
check "its private directory, dump and password file were removed" eval '[[ -z "$(left_dirs)" ]]'
check "no database tool received a password in its arguments" eval '[[ -z "$SRC_PASS" ]] || ! grep -qF -f <(printf "%s\n" "$SRC_PASS") "$SPYLOG"'
probe_labels() { sed -n "/^--- $2 ---/,/^NOTE\|^PASS/p" "$1" | grep ' => ' | sed -E 's/ => .*//' | sort -u; }
probe_labels "$WORK/logs/p1.log" "attendance, kiosk and PIN probes" >"$WORK/all-probes.txt"
probe_labels "$WORK/logs/p1.log" "Phase 2 and 3 guard probes" >"$WORK/all-legacy.txt"
grep -h '=> REFUSED by ' "$WORK/logs/p1.log" | sed -E 's/ => .*//' >"$WORK/refused.txt"
i=0
for more in "${MORE_DBS[@]}"; do
  i=$((i + 1))
  rehearse "more$i" "$(secret_url "$more")" "" --allow-empty-attendance
  if [[ "$CODE" == 0 ]] && grep -q '^EVIDENCE: COMPLETE' <<<"$OUT" || { [[ "$CODE" == 3 ]] && grep -q '^EVIDENCE: INCOMPLETE' <<<"$OUT"; }; then
    ok "full rehearsal of data set $i passes, exit $CODE consistent with its EVIDENCE line ($(grep -oE '[0-9]+ of [0-9]+ attendance, kiosk and PIN probes refused' <<<"$OUT"))"
    grep -h '=> REFUSED by ' "$LOG" | sed -E 's/ => .*//' >>"$WORK/refused.txt"
  else
    bad "full rehearsal of data set $i: exit $CODE"; grep -E '^FAIL|EVIDENCE' -A3 <<<"$OUT" | head -6 | sed 's/^/         /'
  fi
  T="$(target_of "$LOG")"
  [[ -n "$T" ]] && ! db_exists "$T" || bad "data set $i: its restore target was not dropped"
done
sort -u -o "$WORK/refused.txt" "$WORK/refused.txt"
UNEXERCISED="$(comm -13 "$WORK/refused.txt" "$WORK/all-probes.txt")"
if [[ -z "$UNEXERCISED" ]]; then
  ok "all $(wc -l <"$WORK/all-probes.txt") attendance, kiosk and PIN probes refused on at least one of ${#SOURCES[@]} data set(s)"
else
  bad "attendance probes never exercised on these data sets: $(tr '\n' ';' <<<"$UNEXERCISED")"
fi
# Every Phase 2/3 probe must be refused on some data set, except the document_verifications
# UPDATE probe, which needs a verification row that none of the synthetic data sets has. When
# it is not exercised, the line says so: its guard is then verified structurally only (pinned
# trigger, function, events, definition and enabled state), never counted as exercised.
LEGACY_TOTAL="$(wc -l <"$WORK/all-legacy.txt")"
LEGACY_MISSING="$(comm -13 "$WORK/refused.txt" "$WORK/all-legacy.txt")"
LEGACY_UNEXERCISED="$(grep -v '^document_verifications S ' <<<"$LEGACY_MISSING" || true)"
LEGACY_STRUCTURAL="$(grep -c '^document_verifications S ' <<<"$LEGACY_MISSING" || true)"
LEGACY_EXERCISED=$((LEGACY_TOTAL - $(grep -c . <<<"$LEGACY_MISSING" || true)))
if [[ -n "$LEGACY_UNEXERCISED" ]]; then
  bad "Phase 2/3 probes never exercised: $(tr '\n' ';' <<<"$LEGACY_UNEXERCISED")"
elif [[ "$LEGACY_STRUCTURAL" -gt 0 ]]; then
  ok "$LEGACY_EXERCISED of $LEGACY_TOTAL Phase 2/3 probes dynamically exercised (refused on at least one data set); the document_verifications UPDATE guard is verified structurally only (no data set has a verification)"
else
  ok "all $LEGACY_TOTAL of $LEGACY_TOTAL Phase 2/3 probes dynamically exercised (refused on at least one data set)"
fi
copy_of clean
CLEAN_URL="$(secret_url "$COPY_DB")"
expect "verify-only on an untouched copy passes, labelled not backup evidence" 0 "EVIDENCE: VERIFY-ONLY" p2 "$SEC_URL" "$CLEAN_URL" --verify-only
expect "verify-only again: the probes changed nothing" 0 "Verification complete" p3 "$SEC_URL" "$CLEAN_URL" --verify-only

echo "O. Database ownership (subshells sourcing scripts/lib/rehearsal-common.sh)"
owner_shell() { # <script>: runs in a fresh bash with the lib, its own token, registry and dir
  local dir; dir="$(mktemp -d "$WORK/tmp/owner.XXXXXX")"
  set +e
  OWNER_OUT="$(ROOT="$ROOT" RS_DIR="$dir" RS_ADMIN="$ADMIN_URL" T2="$FOREIGN_TOKEN" bash -c '
    set -euo pipefail
    . "$ROOT/scripts/lib/rehearsal-common.sh"
    RS_TOKEN="$T2"
    rs_owner_init "$RS_DIR" "$RS_ADMIN"
    '"$1" 2>&1)"
  OWNER_CODE=$?
  set -e
  OWNER_REGISTRY="$dir/owned-databases"
}
T1="$(rs_token)"; T2="$(rs_token)"
check "rs_token: 16 random bytes as 32 hex digits, different on every call" eval '[[ "$T1" =~ ^[0-9a-f]{32}$ && "$T2" =~ ^[0-9a-f]{32}$ && "$T1" != "$T2" ]]'
COLLIDE="iok_st_${FOREIGN_TOKEN}_collide_test"
make_foreign "$COLLIDE"
COLLIDE_DIGEST="$(db_digest "$COLLIDE")"
owner_shell "rs_create_db $COLLIDE; echo CREATED"
check "a pre-existing database of the same name is refused (exit 1, never registered)" \
  eval '[[ "$OWNER_CODE" == 1 && "$OWNER_OUT" == *"already exists"* && "$OWNER_OUT" != *CREATED* && ! -s "$OWNER_REGISTRY" ]]'
owner_shell "echo $COLLIDE >>\"\$RS_REGISTRY\"; rs_drop_owned"
check "a forged registry entry is not dropped (no ownership marker)" \
  eval '[[ "$OWNER_OUT" == *"does not carry this run"* ]] && db_exists "$COLLIDE" && [[ "$(db_digest "$COLLIDE")" == "$COLLIDE_DIGEST" ]]'
MARKED="iok_st_${FOREIGN_TOKEN}_marked_test"
make_foreign "$MARKED" "iok-rehearsal-owner:$FOREIGN_TOKEN"
MARKED_DIGEST="$(db_digest "$MARKED")"
owner_shell "rs_drop_owned"
check "a database carrying the marker but not registered by the run is not dropped" \
  eval 'db_exists "$MARKED" && [[ "$(db_digest "$MARKED")" == "$MARKED_DIGEST" ]]'
FAILED_NAME="iok_st_${FOREIGN_TOKEN}_failed_test"
owner_shell "rs_create_db $FAILED_NAME iok_st_missing_template_test; echo CREATED"
check "a failed CREATE (missing template) exits 1 and registers nothing" \
  eval '[[ "$OWNER_CODE" == 1 && "$OWNER_OUT" == *"could not create"* && "$OWNER_OUT" != *CREATED* && ! -s "$OWNER_REGISTRY" ]] && ! db_exists "$FAILED_NAME"'
SUB_NAME="iok_st_${FOREIGN_TOKEN}_sub_test"
owner_shell "( rs_create_db $SUB_NAME ); grep -qx $SUB_NAME \"\$RS_REGISTRY\" && echo REGISTERED; rs_drop_owned; echo DONE"
check "a database created in a subshell is registered and dropped by the run" \
  eval '[[ "$OWNER_CODE" == 0 && "$OWNER_OUT" == *REGISTERED*DONE* ]] && ! db_exists "$SUB_NAME"'
FOREIGN_ROLE="iok_st_${FOREIGN_TOKEN}_role"
echo "$FOREIGN_ROLE" >>"$FOREIGN_LIST.roles"
psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"CREATE ROLE \"$FOREIGN_ROLE\" NOLOGIN; COMMENT ON ROLE \"$FOREIGN_ROLE\" IS '$(foreign_marker)';"
owner_shell "rs_create_role $FOREIGN_ROLE; echo CREATED"
check "a pre-existing role of the same name is refused (exit 1, never registered)" \
  eval '[[ "$OWNER_CODE" == 1 && "$OWNER_OUT" == *"already exists"* && "$OWNER_OUT" != *CREATED* && ! -s "$OWNER_REGISTRY.roles" ]] && role_exists "$FOREIGN_ROLE"'
owner_shell "echo $FOREIGN_ROLE >>\"\$RS_REGISTRY.roles\"; rs_drop_owned_roles"
check "a forged role registry entry is not dropped (no ownership marker)" \
  eval '[[ "$OWNER_OUT" == *"not the role this run created"* ]] && role_exists "$FOREIGN_ROLE"'
OWN_ROLE="iok_st_${FOREIGN_TOKEN}_own"
echo "$OWN_ROLE" >>"$FOREIGN_LIST.roles" # dropped at the end if a role test failed half-way
# The role tests write their role's password lines into a copy of this self-test's password
# file (which also holds the admin login), as the scripts do with their own.
ROLE_HOST="SH_HOST=$SRC_HOST; SH_URLHOST=$SRC_URLHOST; SH_PORT=$SRC_PORT; RS_PASSFILE=\"\$RS_DIR/owner-pgpass\"; cp \"\$PGPASSFILE\" \"\$RS_PASSFILE\"; export PGPASSFILE=\"\$RS_PASSFILE\""
ROLE_LOGIN="postgresql://$OWN_ROLE@$SRC_URLHOST${SRC_PORT:+:$SRC_PORT}"
attrs() { echo "psql \"\$RS_ADMIN_URL\" -qAtX <<<\"SELECT rolcanlogin::text || ':' || (NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit)::text || ':' || coalesce((rolvaliduntil < now() + interval '20 minutes')::text, 'none') FROM pg_roles WHERE rolname = '$OWN_ROLE';\""; }
owner_shell "$ROLE_HOST
  rs_create_role $OWN_ROLE; echo \"CREATED=\$($(attrs))\"
  rs_role_open SH $OWN_ROLE postgres; echo \"OPEN=\$($(attrs))\"; old=\"\$RS_ROLE_PASS\"
  psql '$ROLE_LOGIN/postgres' -qAtX <<<'SELECT 1;' >/dev/null && echo LOGIN-OPEN
  rs_role_close $OWN_ROLE; echo \"CLOSED=\$($(attrs))\"
  PGPASSWORD=\"\$old\" psql '$ROLE_LOGIN/postgres' -qAtX <<<'SELECT 1;' >/dev/null 2>&1 || echo OLD-PASSWORD-REFUSED
  rs_drop_owned_roles; echo DONE"
check "a single-use role is created least-privileged with no login, then dropped by its run" \
  eval '[[ "$OWNER_CODE" == 0 && "$OWNER_OUT" == *CREATED=false:true:* && "$OWNER_OUT" == *DONE* ]] && ! role_exists "$OWN_ROLE"'
check "an opened role can log in for at most 20 minutes; once closed, its password no longer works" \
  eval '[[ "$OWNER_OUT" == *OPEN=true:true:true* && "$OWNER_OUT" == *LOGIN-OPEN* && "$OWNER_OUT" == *CLOSED=false:true:* && "$OWNER_OUT" == *OLD-PASSWORD-REFUSED* ]]'
owner_shell "$ROLE_HOST
  rs_create_role $OWN_ROLE; rs_role_open SH $OWN_ROLE $SOURCE_DB
  PGPASSWORD=\"\$RS_ROLE_PASS\" psql '$ROLE_LOGIN/postgres' -qAtX <<<'SELECT pg_sleep(4);' >/dev/null 2>&1 &
  sleep 1.5
  ( rs_role_close $OWN_ROLE ) && echo CLOSED-QUIETLY
  wait; rs_drop_owned_roles; echo DONE"
check "a single-use role used on another database while open fails the run" \
  eval '[[ "$OWNER_OUT" == *"was connected to another database (postgres)"* && "$OWNER_OUT" != *CLOSED-QUIETLY* && "$OWNER_OUT" == *DONE* ]] && ! role_exists "$OWN_ROLE"'
# Login checks do not end an established session; closing the role must end it, and wait.
owner_shell "$ROLE_HOST
  rs_create_role $OWN_ROLE; rs_role_open SH $OWN_ROLE postgres
  psql '$ROLE_LOGIN/postgres' -qAtX <<<'SELECT pg_sleep(30);' >/dev/null 2>&1 & bg=\$!
  for i in \$(seq 50); do [[ \"\$(psql \"\$RS_ADMIN_URL\" -qAtX <<<\"SELECT count(*) FROM pg_stat_activity WHERE usename = '$OWN_ROLE';\")\" == 1 ]] && break; sleep 0.1; done
  echo \"CONNECTED=\$(psql \"\$RS_ADMIN_URL\" -qAtX <<<\"SELECT count(*) FROM pg_stat_activity WHERE usename = '$OWN_ROLE';\")\"
  rs_role_close $OWN_ROLE && echo CLOSED
  echo \"LEFT=\$(psql \"\$RS_ADMIN_URL\" -qAtX <<<\"SELECT count(*) FROM pg_stat_activity WHERE usename = '$OWN_ROLE';\")\"
  wait \$bg || echo SESSION-ENDED
  rs_drop_owned_roles; echo DONE"
check "closing a single-use role ends its established sessions before returning" \
  eval '[[ "$OWNER_OUT" == *CONNECTED=1* && "$OWNER_OUT" == *CLOSED* && "$OWNER_OUT" == *LEFT=0* && "$OWNER_OUT" == *SESSION-ENDED* && "$OWNER_OUT" == *DONE* ]] && ! role_exists "$OWN_ROLE"'
# Something left behind in a database the role was not given (here a large object in postgres,
# reachable through PUBLIC CONNECT) fails the close, and the role then cannot be dropped: that
# also fails the run instead of a warning.
owner_shell "$ROLE_HOST
  rs_install_traps 'rs_drop_owned_roles'
  rs_create_role $OWN_ROLE; rs_role_open SH $OWN_ROLE postgres
  psql '$ROLE_LOGIN/postgres' -qAtX <<<'SELECT lo_create(0);' >/dev/null && echo PLANTED
  ( rs_role_close $OWN_ROLE ) && echo CLOSED-QUIETLY
  exit 0"
check "a single-use role that leaves an object in another database fails the close and the run (exit 1)" \
  eval '[[ "$OWNER_CODE" == 1 && "$OWNER_OUT" == *PLANTED* && "$OWNER_OUT" == *"owns or holds objects in a database it was not given (postgres)"* && "$OWNER_OUT" != *CLOSED-QUIETLY* && "$OWNER_OUT" == *"FAIL (cleanup): could not drop role $OWN_ROLE"* ]] && role_exists "$OWN_ROLE"'
psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"SELECT lo_unlink(l.oid) FROM pg_largeobject_metadata l JOIN pg_roles r ON r.oid = l.lomowner WHERE r.rolname = '$OWN_ROLE'; DROP ROLE \"$OWN_ROLE\";"
check "the self-test removed that large object and role" eval '! role_exists "$OWN_ROLE"'
OID_NAME="iok_st_${FOREIGN_TOKEN}_oid_test"
echo "$OID_NAME" >>"$FOREIGN_LIST"
owner_shell "rs_create_db $OID_NAME
  psql \"\$RS_ADMIN_URL\" -qX -v ON_ERROR_STOP=1 >/dev/null <<<'DROP DATABASE \"$OID_NAME\";'
  psql \"\$RS_ADMIN_URL\" -qX -v ON_ERROR_STOP=1 >/dev/null <<<\"CREATE DATABASE \\\"$OID_NAME\\\"; COMMENT ON DATABASE \\\"$OID_NAME\\\" IS '\$(rs_marker)';\"
  rs_drop_owned; echo DONE"
check "a database dropped and recreated under a registered name with the visible marker is not dropped (OID)" \
  eval '[[ "$OWNER_OUT" == *DONE* && "$OWNER_OUT" == *"does not carry this run"* ]] && db_exists "$OID_NAME"'
owner_shell "rs_install_traps true; RS_IN_CRITICAL=1; kill -TERM \$\$; echo HELD; RS_IN_CRITICAL=0; rs_signal_pending; echo NOT-REACHED"
check "a signal during database or role creation is held until registration, then ends the run (143)" \
  eval '[[ "$OWNER_CODE" == 143 && "$OWNER_OUT" == *HELD* && "$OWNER_OUT" != *NOT-REACHED* ]]'
# A signal held while CREATE DATABASE / CREATE ROLE runs is acted on as soon as the object is
# registered: the object must already carry its marker then, or cleanup refuses to drop it.
HELD_DB="iok_st_${FOREIGN_TOKEN}_held_test"; HELD_ROLE="iok_st_${FOREIGN_TOKEN}_held"
echo "$HELD_DB" >>"$FOREIGN_LIST"; echo "$HELD_ROLE" >>"$FOREIGN_LIST.roles"
owner_shell "rs_install_traps 'rs_drop_owned; rs_drop_owned_roles'; RS_PENDING_SIGNAL=TERM; rs_create_db $HELD_DB; echo NOT-REACHED"
check "a signal held during CREATE DATABASE ends the run (143) and its cleanup drops the new database" \
  eval '[[ "$OWNER_CODE" == 143 && "$OWNER_OUT" != *NOT-REACHED* && "$OWNER_OUT" != *"does not carry"* ]] && ! db_exists "$HELD_DB"'
owner_shell "rs_install_traps 'rs_drop_owned; rs_drop_owned_roles'; RS_PENDING_SIGNAL=INT; rs_create_role $HELD_ROLE; echo NOT-REACHED"
check "a signal held during CREATE ROLE ends the run (130) and its cleanup drops the new role" \
  eval '[[ "$OWNER_CODE" == 130 && "$OWNER_OUT" != *NOT-REACHED* && "$OWNER_OUT" != *"not the role this run created"* ]] && ! role_exists "$HELD_ROLE"'
owner_shell "printf 'NODE_ENV=test\\nexport PGHOST=db.example.com\\n' >\"\$RS_DIR/env\"; rs_check_dotenv \"\$RS_DIR/env\"; echo PASSED"
check "a libpq override in apps/api/.env (which Prisma loads) is refused" \
  eval '[[ "$OWNER_CODE" == 2 && "$OWNER_OUT" == *PGHOST* && "$OWNER_OUT" != *PASSED* ]]'
owner_shell "printf 'NODE_ENV=test\\n' >\"\$RS_DIR/env\"; rs_check_dotenv \"\$RS_DIR/env\"; echo PASSED"
check "an apps/api/.env without libpq overrides is accepted" eval '[[ "$OWNER_CODE" == 0 && "$OWNER_OUT" == *PASSED* ]]'
check "the foreign databases are unchanged after all ownership tests" \
  eval '[[ "$(db_digest "$COLLIDE")" == "$COLLIDE_DIGEST" && "$(db_digest "$MARKED")" == "$MARKED_DIGEST" ]]'

echo "K. Concurrency and interrupts"
SENTINEL="iok_st_${FOREIGN_TOKEN}_sentinel_test"
make_foreign "$SENTINEL"
SENTINEL_DIGEST="$(db_digest "$SENTINEL")"
CHURN_STOP="$WORK/churn.stop"
(
  k=0
  while [[ ! -e "$CHURN_STOP" ]]; do
    k=$((k + 1)); name="iok_st_${FOREIGN_TOKEN}_churn${k}_test"
    echo "$name" >>"$FOREIGN_LIST"
    psql "$ADMIN_URL" -qX >/dev/null 2>&1 <<<"CREATE DATABASE \"$name\"; COMMENT ON DATABASE \"$name\" IS '$(foreign_marker)';" || true
    psql "$ADMIN_URL" -qX >/dev/null 2>&1 <<<"DROP DATABASE IF EXISTS \"$name\";" || true
  done
  echo "$k" >"$WORK/churn.count"
) &
CHURN_PID=$!
REHEARSAL_SOURCE_URL="$SEC_URL" TMPDIR="$WORK/tmp" bash "$REHEARSAL" >"$WORK/logs/k1.log" 2>&1 & K1=$!
REHEARSAL_SOURCE_URL="$SEC_URL" TMPDIR="$WORK/tmp" bash "$REHEARSAL" >"$WORK/logs/k2.log" 2>&1 & K2=$!
set +e; wait "$K1"; K1_CODE=$?; wait "$K2"; K2_CODE=$?; set -e
touch "$CHURN_STOP"; wait "$CHURN_PID" || true
K1_T="$(target_of "$WORK/logs/k1.log")"; K2_T="$(target_of "$WORK/logs/k2.log")"
check "two rehearsals in parallel, with $(cat "$WORK/churn.count" 2>/dev/null || echo '?') unrelated databases created and dropped meanwhile, both pass" \
  eval '[[ "$K1_CODE" == 0 && "$K2_CODE" == 0 && -n "$K1_T" && -n "$K2_T" && "$K1_T" != "$K2_T" ]]'
check "both restore targets were dropped and nothing else" \
  eval '! db_exists "$K1_T" && ! db_exists "$K2_T" && [[ "$(db_digest "$SENTINEL")" == "$SENTINEL_DIGEST" ]]'
interrupt() { # <name> <signal> <second-signal-or-empty> <launcher...>
  local name="$1" signal="$2" second="$3"; shift 3
  local log="$WORK/logs/i-$signal-${second:-x}.log" pid target="" waited=0 code
  "$@" >"$log" 2>&1 &
  pid=$!
  # Wait until the target exists (the run is between CREATE DATABASE and the end).
  while ((waited < 600)); do
    target="$(target_of "$log")"
    if [[ -n "$target" ]] && db_exists "$target"; then break; fi
    sleep 0.1; waited=$((waited + 1))
  done
  kill "-$signal" "$pid" 2>/dev/null || true
  if [[ -n "$second" ]]; then sleep 0.05; kill "-$second" "$pid" 2>/dev/null || true; fi
  set +e; wait "$pid"; code=$?; set -e
  if [[ -n "$target" && "$code" != 0 ]] && ! db_exists "$target" && [[ -z "$(left_dirs)" ]]; then
    ok "$name: exit $code, restore target dropped, private directory removed"
  else
    bad "$name: exit $code, target '${target:-none}' $(db_exists "${target:-x}" && echo 'still exists' || echo 'gone'), left: $(left_dirs)"
  fi
}
run_rehearsal() { REHEARSAL_SOURCE_URL="$SEC_URL" TMPDIR="$WORK/tmp" exec bash "$REHEARSAL"; }
# A background job ignores SIGINT; python resets it to the default before exec.
run_rehearsal_int() {
  REHEARSAL_SOURCE_URL="$SEC_URL" TMPDIR="$WORK/tmp" exec python3 -I -c \
    'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' bash "$REHEARSAL"
}
interrupt "SIGTERM during the run" TERM "" run_rehearsal
interrupt "SIGINT during the run" INT "" run_rehearsal_int
interrupt "a second SIGTERM during cleanup" TERM TERM run_rehearsal
check "the sentinel database is unchanged" eval '[[ "$(db_digest "$SENTINEL")" == "$SENTINEL_DIGEST" ]]'

echo "M. Guard attribution (M1) and exact catalogue comparison (M2)"
tamper() { psql "$1" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"SET client_min_messages = warning; SET session_replication_role = replica; $2"; }
pins_of() { REHEARSAL_SOURCE_URL="$(secret_url "$1")" bash "$REHEARSAL" --print-guard-pins >"$2"; }
# both <name> <pins-text> <probe-text> <sql>: the same defect in source and restore; it must
# fail by the pins, and also by the probes alone (pins regenerated from the defective copy).
both() {
  local name="$1" pins_text="$2" probe_text="$3" sql="$4" a b
  next_tag; copy_of "${TAG}s"; a="$COPY_DB"; copy_of "${TAG}r"; b="$COPY_DB"
  { tamper "$(rs_url SRC "$a")" "$sql" && tamper "$(rs_url SRC "$b")" "$sql"; } || { bad "$name: the tamper statement itself failed"; return; }
  expect "$name (in source and restore): pins" 1 "$pins_text" "$TAG-pins" "$(secret_url "$a")" "$(secret_url "$b")" --verify-only
  if [[ -n "$probe_text" ]]; then
    pins_of "$b" "$WORK/$TAG.pins"
    REHEARSAL_GUARD_PINS_FILE="$WORK/$TAG.pins" expect "$name (in source and restore): probes alone" 1 "$probe_text" \
      "$TAG-probes" "$(secret_url "$a")" "$(secret_url "$b")" --verify-only
  fi
}
NOOP="CREATE FUNCTION pr76_noop() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN RETURN NULL; END \$f\$;"
both "a same-named no-op TRUNCATE trigger on kiosk_devices (cascade to kiosk children)" \
  "trigger:kiosk_devices.kiosk_devices_no_truncate" "kiosk_devices T  => ACCEPTED" \
  "$NOOP DROP TRIGGER kiosk_devices_no_truncate ON kiosk_devices;
   CREATE TRIGGER kiosk_devices_no_truncate BEFORE TRUNCATE ON kiosk_devices FOR EACH STATEMENT EXECUTE FUNCTION pr76_noop();"
both "a same-named no-op TRUNCATE trigger on attendance_policies (shared guard function on the cascade)" \
  "trigger:attendance_policies.attendance_policies_no_truncate" "attendance_policies T  => ACCEPTED" \
  "$NOOP DROP TRIGGER attendance_policies_no_truncate ON attendance_policies;
   CREATE TRIGGER attendance_policies_no_truncate BEFORE TRUNCATE ON attendance_policies FOR EACH STATEMENT EXECUTE FUNCTION pr76_noop();"
both "a same-named no-op TRUNCATE trigger on attendance_events" \
  "trigger:attendance_events.attendance_events_no_truncate" "attendance_events T  => ACCEPTED" \
  "$NOOP DROP TRIGGER attendance_events_no_truncate ON attendance_events;
   CREATE TRIGGER attendance_events_no_truncate BEFORE TRUNCATE ON attendance_events FOR EACH STATEMENT EXECUTE FUNCTION pr76_noop();"
both "a guard that never fires (WHEN (false))" \
  "trigger:kiosk_security_events.kiosk_security_events_append_only" "kiosk_security_events D  => ACCEPTED" \
  "CREATE TABLE pr76_def AS SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = 'kiosk_security_events_append_only';
   DROP TRIGGER kiosk_security_events_append_only ON kiosk_security_events;
   DO \$d\$ BEGIN EXECUTE regexp_replace((SELECT d FROM pr76_def), ' FOR EACH ROW ', ' FOR EACH ROW WHEN (false) '); END \$d\$;
   DROP TABLE pr76_def;"
both "a no-op parent guard behind a cascade (TRUNCATE persons, Phase 2)" \
  "trigger:persons.persons_no_truncate" "persons T  => ACCEPTED" \
  "$NOOP DROP TRIGGER persons_no_truncate ON persons;
   CREATE TRIGGER persons_no_truncate BEFORE TRUNCATE ON persons FOR EACH STATEMENT EXECUTE FUNCTION pr76_noop();"
both "a guard function emptied of its checks" "function:kiosk_append_only" "guards did not refuse" \
  "CREATE OR REPLACE FUNCTION kiosk_append_only() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN RETURN coalesce(NEW, OLD); END \$f\$"
both "a PIN guard that lets a PIN be removed" "function:attendance_identity_guard" "guards did not refuse" \
  "CREATE OR REPLACE FUNCTION attendance_identity_guard() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN RETURN NEW; END \$f\$"
both "triggers silenced by session_replication_role = replica" "session_replication_role" "" \
  "DO \$d\$ BEGIN EXECUTE format('ALTER DATABASE %I SET session_replication_role = replica', current_database()); END \$d\$"
# Re-review M-2: an extra trigger that fires after the guard (name order) and rewrites the row;
# the guard itself is still pinned and unchanged.
both "an unpinned extra trigger that rewrites a PIN after its guard" \
  "extra-trigger:attendance_identities.pr76_zz_rewrite" "" \
  "CREATE FUNCTION pr76_rewrite() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN NEW.pin_hash := NULL; RETURN NEW; END \$f\$;
   CREATE TRIGGER pr76_zz_rewrite BEFORE INSERT OR UPDATE ON attendance_identities FOR EACH ROW EXECUTE FUNCTION pr76_rewrite();"
both "an unpinned extra function" "extra-function:pr76_helper()" "" \
  "CREATE FUNCTION pr76_helper() RETURNS int LANGUAGE sql AS \$f\$ SELECT 1 \$f\$"
both "an invariant view that can never report a violation" "view:attendance_invariant_violations" "" \
  "DO \$d\$ BEGIN EXECUTE 'CREATE OR REPLACE VIEW attendance_invariant_violations AS SELECT * FROM ('
     || rtrim(pg_get_viewdef('attendance_invariant_violations'::regclass), '; ') || ') v WHERE false'; END \$d\$"
# Re-review M-3: guard-bypass switches preset for the database or for a role.
next_tag; copy_of "$TAG"
tamper "$COPY_URL" "DO \$d\$ BEGIN EXECUTE format('ALTER DATABASE %I SET iok.allow_age_reclassification = %L', current_database(), 'on'); END \$d\$"
expect "a guard-bypass switch preset on the restored database" 1 "setting:" "$TAG" "$SEC_URL" "$(secret_url "$COPY_DB")" --verify-only
next_tag
psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"ALTER ROLE \"$FOREIGN_ROLE\" SET iok.assignment_context_writer = 'on';"
expect "a guard-bypass switch preset for any role" 1 "setting:*/$FOREIGN_ROLE:iok.assignment_context_writer" "$TAG" "$SEC_URL" "$CLEAN_URL" --verify-only
psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"ALTER ROLE \"$FOREIGN_ROLE\" RESET ALL;"
# Re-review L3 (security): a crafted table name in the source is refused before it reaches SQL.
next_tag; copy_of "${TAG}s"; a="$COPY_DB"; copy_of "${TAG}r"; b="$COPY_DB"
tamper "$(rs_url SRC "$a")" 'CREATE TABLE "pr76""bad;name" (id int)'
expect "a source table name that could inject SQL" 1 "table name this script does not accept" "$TAG" "$(secret_url "$a")" "$(secret_url "$b")" --verify-only
# M2: a constraint that differs between the source and the restore only in a way the earlier
# normalisation erased.
differ() { # <name> <source-constraint> <restore-constraint> [<table>]
  local table="${4:-timed_sessions}" a b
  next_tag; copy_of "${TAG}s"; a="$COPY_DB"; copy_of "${TAG}r"; b="$COPY_DB"
  { tamper "$(rs_url SRC "$a")" "ALTER TABLE $table ADD CONSTRAINT pr76_probe_check CHECK ($2) NOT VALID" \
    && tamper "$(rs_url SRC "$b")" "ALTER TABLE $table ADD CONSTRAINT pr76_probe_check CHECK ($3) NOT VALID"; } \
    || { bad "$1: the tamper statement itself failed"; return; }
  expect "$1" 1 "constraints:$table.pr76_probe_check" "$TAG" "$(secret_url "$a")" "$(secret_url "$b")" --verify-only
}
differ "NOT precedence" "NOT (max_session_minutes > 60 AND max_session_minutes < 600)" "(NOT max_session_minutes > 60) AND max_session_minutes < 600"
differ "AND/OR precedence" "(max_session_minutes > 60 OR end_at IS NULL) AND start_at IS NOT NULL" "max_session_minutes > 60 OR (end_at IS NULL AND start_at IS NOT NULL)"
differ "a cast" "end_at::date > start_at::date" "end_at > start_at"
differ "white space inside a literal" "name <> 'NOT SET'" "name <> 'NOTSET'" attendance_policies
differ "a changed IN list" "name IN ('a', 'b')" "name IN ('a', 'c')" attendance_policies
# Re-review M-1: a list-shaped text inside a string literal is not rewritten.
differ "a list inside a string literal" "name <> 'ANY ((ARRAY[''''::character varying])::text[])'" \
  "name <> 'ANY (ARRAY[(''''::character varying)::text])'" attendance_policies
next_tag; copy_of "$TAG"; W="$COPY_DB"
WEAK="$(psql "$(rs_url SRC "$W")" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'timed_sessions_interval_check';")"
INTERVAL_CHECK='CHECK (((horizon_at > start_at) AND (horizon_at <= (start_at + make_interval(mins => max_session_minutes))) AND ((end_at IS NULL) OR ((end_at > start_at) AND (end_at <= horizon_at)))))'
# Moving one parenthesis turns "A AND B AND (C OR D)" into "(A AND B AND C) OR D", which every
# row still satisfies, so the weakened constraint is VALID and only its definition differs.
WEAKENED='CHECK ((((horizon_at > start_at) AND (horizon_at <= (start_at + make_interval(mins => max_session_minutes))) AND (end_at IS NULL)) OR ((end_at > start_at) AND (end_at <= horizon_at))))'
[[ "$WEAK" == "$INTERVAL_CHECK" ]] || bad "timed_sessions_interval_check is not the definition this case weakens: $WEAK"
if tamper "$(rs_url SRC "$W")" "ALTER TABLE timed_sessions DROP CONSTRAINT timed_sessions_interval_check, ADD CONSTRAINT timed_sessions_interval_check $WEAKENED"; then
  expect "a weakened timed_sessions_interval_check in the restore only" 1 "constraints:timed_sessions.timed_sessions_interval_check" \
    "$TAG" "$SEC_URL" "$(secret_url "$W")" --verify-only
else
  bad "the weakened interval check could not be applied: $WEAKENED"
fi
next_tag; copy_of "${TAG}s"; a="$COPY_DB"; copy_of "${TAG}r"; b="$COPY_DB"
for d in "$a" "$b"; do tamper "$(rs_url SRC "$d")" "ALTER TABLE timed_sessions ADD CONSTRAINT pr76_probe_check CHECK (NOT (max_session_minutes > 60 AND max_session_minutes < 600)) NOT VALID"; done
expect "an identical extra constraint on both sides passes (positive control)" 0 "Verification complete" "$TAG" "$(secret_url "$a")" "$(secret_url "$b")" --verify-only

echo "N. Negative runs: a defective restore never passes"
negative() { # <name> <expected-text> <sql>
  next_tag; copy_of "$TAG"
  tamper "$COPY_URL" "$3" || { bad "$1: the tamper statement itself failed"; return; }
  expect "$1" 1 "$2" "$TAG" "$SEC_URL" "$(secret_url "$COPY_DB")" --verify-only
}
negative "a lost attendance event" "attendance, kiosk or PIN records differ" \
  "DELETE FROM attendance_events WHERE ctid = (SELECT ctid FROM attendance_events LIMIT 1)"
negative "a changed timed session" "attendance, kiosk or PIN records differ" \
  "UPDATE timed_sessions SET max_session_minutes = max_session_minutes + 1 WHERE ctid = (SELECT ctid FROM timed_sessions LIMIT 1)"
negative "a lost kiosk security event" "attendance, kiosk or PIN records differ" \
  "DELETE FROM kiosk_security_events WHERE ctid = (SELECT ctid FROM kiosk_security_events LIMIT 1)"
negative "a corrupted PIN hash (secret column)" "row contents differ after restore in: attendance_identities" \
  "UPDATE attendance_identities SET pin_hash = pin_hash || 'x' WHERE ctid = (SELECT ctid FROM attendance_identities WHERE pin_hash IS NOT NULL LIMIT 1)"
negative "a corrupted device key (secret column)" "row contents differ after restore in: kiosk_devices" \
  "UPDATE kiosk_devices SET public_key = set_byte(public_key, 90, get_byte(public_key, 90) # 1) WHERE ctid = (SELECT ctid FROM kiosk_devices WHERE public_key IS NOT NULL LIMIT 1)"
negative "a changed attendance-number HMAC (secret column)" "row contents differ after restore in: kiosk_auth_attempts" \
  "UPDATE kiosk_auth_attempts SET number_hmac = set_byte(number_hmac, 31, get_byte(number_hmac, 31) # 1) WHERE ctid = (SELECT ctid FROM kiosk_auth_attempts WHERE number_hmac IS NOT NULL LIMIT 1)"
negative "a lost approval revision" "attendance, kiosk or PIN records differ" \
  "DELETE FROM attendance_approval_revisions WHERE ctid = (SELECT ctid FROM attendance_approval_revisions LIMIT 1)"
negative "a lost audit event" "differs from the source" \
  "DELETE FROM audit_events WHERE ctid = (SELECT ctid FROM audit_events LIMIT 1)"
negative "a lost table" "could not be fingerprinted" "DROP TABLE kiosk_nonces CASCADE"
negative "a lost guard trigger" "differs from the source" "DROP TRIGGER attendance_events_append_only ON attendance_events"
negative "a disabled guard trigger" "triggers:attendance_identities.attendance_identities_no_delete" "ALTER TABLE attendance_identities DISABLE TRIGGER attendance_identities_no_delete"
negative "a lost unique index" "indexes:attendance_number_reservations_live_key" "DROP INDEX attendance_number_reservations_live_key"
negative "a lost foreign key" "differs from the source" "ALTER TABLE attendance_events DROP CONSTRAINT attendance_events_person_id_fkey"
negative "a lost exclusion constraint" "differs from the source" "ALTER TABLE timed_sessions DROP CONSTRAINT timed_sessions_no_overlap"
negative "a lost invariant view" "views:attendance_invariant_violations" "DROP VIEW attendance_invariant_violations"
negative "a changed function definition" "functions:person_age_protected" \
  "ALTER FUNCTION person_age_protected(age_category, date, date) COST 7"
next_tag; EMPTY="iok_st_${RS_TOKEN}_${TAG}_test"; rs_create_db "$EMPTY"
pg_dump --format=custom --schema-only --no-owner --no-privileges --file="$WORK/schema.dump" "$SOURCE_URL"
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$(rs_url SRC "$EMPTY")" "$WORK/schema.dump"
expect "an empty (schema-only) restore" 1 "differs from the source" "$TAG" "$SEC_URL" "$(secret_url "$EMPTY")" --verify-only
both "a missing append-only trigger" "trigger:attendance_events.attendance_events_append_only" "" \
  "DROP TRIGGER attendance_events_append_only ON attendance_events"
both "a disabled kiosk guard" "trigger:kiosk_security_events.kiosk_security_events_append_only" "" \
  "ALTER TABLE kiosk_security_events DISABLE TRIGGER kiosk_security_events_append_only"
both "a missing PIN TRUNCATE guard" "trigger:attendance_identities.attendance_identities_no_truncate" "attendance_identities T  => ACCEPTED" \
  "DROP TRIGGER attendance_identities_no_truncate ON attendance_identities"
both "a missing exclusion constraint" "constraint:timed_sessions:timed_sessions_no_overlap:x" "" \
  "ALTER TABLE timed_sessions DROP CONSTRAINT timed_sessions_no_overlap"
both "an inconsistent PIN identity (K2)" "attendance_invariant_violations reports" "" \
  "UPDATE attendance_number_reservations SET retired_at = reserved_at WHERE ctid = (SELECT r.ctid FROM attendance_number_reservations r JOIN attendance_identities i USING (attendance_number, person_id) WHERE r.retired_at IS NULL LIMIT 1)"

echo "X. Credentials never in process arguments (review L1)"
if [[ -n "$SRC_PASS" ]]; then
  PWFILE="$WORK/password.txt"
  printf '%s\n' "$SRC_PASS" >"$PWFILE"
  [[ "$SRC_PASS_RAW" == "$SRC_PASS" ]] || printf '%s\n' "$SRC_PASS_RAW" >>"$PWFILE"
  : >"$SPYLOG"; : >"$NODE_SPYLOG"
  REHEARSAL_SOURCE_URL="$SEC_URL" TMPDIR="$WORK/tmp" PATH="$SPY_PATH" bash "$REHEARSAL" >"$WORK/logs/x1.log" 2>&1 & X1=$!
  SAMPLES=0; SEEN=0
  while kill -0 "$X1" 2>/dev/null; do
    SAMPLES=$((SAMPLES + 1))
    if grep -qF -f "$PWFILE" <<<"$(ps -eo args=)"; then SEEN=$((SEEN + 1)); fi
    sleep 0.02
  done
  set +e; wait "$X1"; X1_CODE=$?; set -e
  check "a full rehearsal passes while process arguments are sampled ($SAMPLES samples)" [ "$X1_CODE" == 0 ]
  check "the password appeared in no process's arguments" [ "$SEEN" == 0 ]
  check "the password appeared in no database tool's arguments ($(wc -l <"$SPYLOG") calls recorded)" eval '[[ -s "$SPYLOG" ]] && ! grep -qF -f "$PWFILE" "$SPYLOG"'
  check "the password appeared in no node process's arguments ($(wc -l <"$NODE_SPYLOG") calls recorded)" eval '[[ -s "$NODE_SPYLOG" ]] && ! grep -qF -f "$PWFILE" "$NODE_SPYLOG"'
  check "no password file is left behind" eval '[[ -z "$(find "$WORK/tmp" -name pgpass)" ]]'
else
  bad "the source URL carries no password, so the process-argument checks cannot be shown; use a password-authenticated server"
fi

echo "S. No secret in any output"
SECRETS="$WORK/secrets.txt"
psql "$SOURCE_URL" -qAtX -v ON_ERROR_STOP=1 >"$SECRETS" <<'SQL'
SELECT pin_hash FROM attendance_identities WHERE pin_hash IS NOT NULL
UNION ALL SELECT encode(enrollment_code_hash, 'hex') FROM kiosk_devices WHERE enrollment_code_hash IS NOT NULL
UNION ALL SELECT encode(rotation_code_hash, 'hex') FROM kiosk_devices WHERE rotation_code_hash IS NOT NULL
UNION ALL SELECT encode(public_key, 'hex') FROM kiosk_devices WHERE public_key IS NOT NULL
UNION ALL SELECT encode(public_key, 'base64') FROM kiosk_devices WHERE public_key IS NOT NULL
UNION ALL SELECT encode(nonce_hash, 'hex') FROM kiosk_nonces
UNION ALL SELECT encode(token_hash, 'hex') FROM kiosk_interaction_tokens
UNION ALL SELECT encode(number_hmac, 'hex') FROM kiosk_auth_attempts WHERE number_hmac IS NOT NULL;
SQL
# Review I4: source addresses, audit addresses and security-event details (leaf strings of at
# least 8 characters, so that common words such as a status cannot match ordinary output).
psql "$SOURCE_URL" -qAtX -v ON_ERROR_STOP=1 >"$WORK/addresses.txt" <<'SQL'
SELECT DISTINCT a FROM (
  SELECT host(source_ip) AS a FROM kiosk_auth_attempts WHERE source_ip IS NOT NULL
  UNION ALL SELECT host(source_ip) FROM kiosk_security_events WHERE source_ip IS NOT NULL
  UNION ALL SELECT host(last_source_ip) FROM kiosk_device_health WHERE last_source_ip IS NOT NULL
  UNION ALL SELECT host(ip_address) FROM audit_events WHERE ip_address IS NOT NULL
  UNION ALL SELECT v #>> '{}' FROM kiosk_security_events, jsonb_path_query(details, 'strict $.**') v
   WHERE jsonb_typeof(v) = 'string' AND length(v #>> '{}') >= 8
) s WHERE a IS NOT NULL;
SQL
sed -i '/^$/d' "$SECRETS" "$WORK/addresses.txt"
cat "$WORK/addresses.txt" >>"$SECRETS"
[[ -z "$SRC_PASS" ]] || printf '%s\n' "$SRC_PASS" >>"$SECRETS"
SECRET_COUNT="$(wc -l <"$SECRETS")"
ADDRESS_COUNT="$(wc -l <"$WORK/addresses.txt")"
# Rehearsal and refusal outputs (the spy log records tool arguments, which name the server
# address on purpose; it is checked for the password above).
LOGS=()
for log in "$WORK"/logs/*.log; do [[ "$log" == "$SPYLOG" ]] || LOGS+=("$log"); done
LEAKS="$(cat "${LOGS[@]}" | grep -cF -f "$SECRETS" || true)"
check "$SECRET_COUNT secret values collected from the source, $ADDRESS_COUNT of them addresses or security-event details (not printed)" [ "$SECRET_COUNT" -gt 0 ]
check "at least one address or security-event detail is among them" [ "$ADDRESS_COUNT" -gt 0 ]
if [[ "$LEAKS" == 0 ]]; then
  ok "none of them appears in any of ${#LOGS[@]} rehearsal outputs"
else
  bad "$LEAKS output line(s) contain a secret value"
fi
if grep -qE '\$argon2' "${LOGS[@]}"; then bad "an Argon2 hash prefix appears in an output"; else ok "no Argon2 hash in any output"; fi

echo "C. Cleanup and the source"
check "the first source is unchanged after every run" [ "$(source_digest)" == "$SOURCE_DIGEST_START" ]
REGISTERED="$(grep -c . "$RS_REGISTRY" || true)"
rs_drop_owned
LEFT=0
while IFS= read -r name; do [[ -z "$name" ]] || ! db_exists "$name" || LEFT=$((LEFT + 1)); done <"$RS_REGISTRY"
check "all $REGISTERED databases this self-test created (registry) were dropped" [ "$REGISTERED" -gt 0 -a "$LEFT" == 0 ]
check "the foreign and sentinel databases were never dropped by any run" \
  eval 'db_exists "$COLLIDE" && db_exists "$MARKED" && db_exists "$SENTINEL" && [[ "$(db_digest "$SENTINEL")" == "$SENTINEL_DIGEST" ]]'
check "no rehearsal left a private directory" eval '[[ -z "$(left_dirs)" ]]'
TOKENS="$(cat "$WORK"/logs/*.log | sed -nE 's/^Restore target: iok_restore_([0-9a-f]{32})_test.*/\1/p' | sort -u)"
LEFT_ROLES=0
for token in $TOKENS; do role_exists "iok_rs_${token}_drift" && LEFT_ROLES=$((LEFT_ROLES + 1)); done
check "no rehearsal left its single-use role ($(wc -w <<<"$TOKENS") full runs checked by name)" [ "$LEFT_ROLES" == 0 ]
MARKED_END="$(marked_objects)" || MARKED_END="query failed"
check "no database or role marked by any rehearsal remains, in any mode (server-wide, by marker)" \
  eval '[[ "$MARKED_END" == "$MARKED_START" ]]'
[[ "$MARKED_END" == "$MARKED_START" ]] || echo "         left: $(comm -13 <(echo "$MARKED_START") <(echo "$MARKED_END") | tr '\n' ' ')"
check "the foreign role was never dropped by any run" role_exists "$FOREIGN_ROLE"

echo "Self-test: $PASSED passed, $FAILED failed"
((FAILED == 0))
