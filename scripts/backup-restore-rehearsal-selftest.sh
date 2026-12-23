#!/usr/bin/env bash
# Self-test of scripts/backup-restore-rehearsal.sh on DISPOSABLE local databases only (PR-2).
#
#   scripts/backup-restore-rehearsal-selftest.sh <populated-local-*_test-source-url> [<more-source-urls>...]
#
# More sources (optional): further synthetic data sets. Each gets a full rehearsal (with
# --allow-empty-attendance, as one data set rarely uses every feature), and together with the
# first source every attendance, kiosk and PIN probe must have been refused at least once.
#
# The source is a local *_test database holding SYNTHETIC attendance, kiosk and PIN data
# (docs/BACKUP-RECOVERY.md explains how to produce one). It is only read and used as a
# template; every copy this script makes is a new *_test database that it drops at the end.
#
# Proves, with the rehearsal script itself:
#   G. the target guard refuses unsafe targets (exit 2) before any database is created;
#   P. a real dump and restore passes and leaves no database or file behind; a verify-only
#      run on an untouched copy passes twice (the probes change nothing);
#   N. a missing, corrupted or inconsistent restore fails (exit 1): lost or changed rows
#      (attendance, sessions, kiosk events, PIN hashes, device credentials), a lost table,
#      trigger, index or foreign key, a disabled trigger, an empty restore; and, with the SAME
#      defect in both the source and the restore (so that every comparison matches), a
#      missing or disabled guard, a guard function emptied of its checks, and a non-empty
#      attendance invariant view;
#   S. no output of any run contains a PIN hash, code hash, device key, nonce, token hash or
#      number HMAC from the source (checked against the actual values, which are never printed).
set -euo pipefail
umask 077

SOURCE_URL="${1:?usage: $0 <populated-local-*_test-source-url> [<more-source-urls>...]}"
shift
MORE_SOURCES=("$@")
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REHEARSAL="$ROOT/scripts/backup-restore-rehearsal.sh"

db_name() { local path="${1#*://}"; path="${path#*/}"; echo "${path%%\?*}"; }
with_db() { echo "${1%/*}/$2"; }
SOURCE_DB="$(db_name "$SOURCE_URL")"
ADMIN_URL="$(with_db "$SOURCE_URL" postgres)"

# The rehearsal script's own guard decides whether the source is safe: run a guard-only probe
# first (an unreachable verify-only pair would still pass through the guard before connecting).
[[ "$SOURCE_DB" =~ ^[a-z][a-z0-9_]*_test$ ]] || { echo "Refusing: $SOURCE_DB is not a *_test database." >&2; exit 2; }
case "$(echo "${SOURCE_URL#*://}" | sed -E 's/^[^@]*@//; s/[:/].*$//')" in
  localhost|127.0.0.1|::1) ;; *) echo "Refusing: the source is not local." >&2; exit 2;;
esac
env -u TEST_DATABASE_ALLOWED_HOSTS DATABASE_URL="$SOURCE_URL" node "$ROOT/apps/api/scripts/test-database-guard.ts" >/dev/null \
  || { echo "Refusing: the source failed the test-database guard." >&2; exit 2; }

RUN="st$(date +%s)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
# Every database this run creates is named iok_<RUN>_<tag>_test, and RUN is unique to this run,
# so cleanup drops exactly those (copy_of runs in a subshell, so a list could not be kept).
own_copies() {
  psql "$ADMIN_URL" -qAtX -c "SELECT datname FROM pg_database WHERE starts_with(datname, 'iok_${RUN}_') AND datname LIKE '%\_test'"
}
drop_copies() {
  local name
  for name in $(own_copies 2>/dev/null); do
    psql "$ADMIN_URL" -qXc "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE)" >/dev/null 2>&1 || true
  done
}
cleanup() {
  drop_copies
  rm -rf "$WORK"
}
trap cleanup EXIT

PASSED=0
FAILED=0
ok() { PASSED=$((PASSED + 1)); echo "  ok   $*"; }
bad() { FAILED=$((FAILED + 1)); echo "  FAIL $*"; }
databases() { psql "$ADMIN_URL" -qAtX -c "SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database"; }

# A new *_test copy of the source (CREATE DATABASE ... TEMPLATE; the source must be idle).
copy_of() { # <tag> -> prints the copy's URL
  local name="iok_${RUN}_$1_test"
  psql "$ADMIN_URL" -qXc "CREATE DATABASE \"$name\" TEMPLATE \"$SOURCE_DB\"" >/dev/null
  with_db "$SOURCE_URL" "$name"
}
# Runs the rehearsal; keeps its combined output for the secret scan. Sets CODE and OUT.
rehearse() { # <log-name> <args...>
  local log="$WORK/$1.log"; shift
  set +e
  TMPDIR="$WORK/tmp" bash "$REHEARSAL" "$@" >"$log" 2>&1
  CODE=$?
  set -e
  OUT="$(cat "$log")"
}
expect() { # <name> <expected-exit> <expected-text> <log-name> <args...>
  local name="$1" want="$2" text="$3"; shift 3
  rehearse "$@"
  if [[ "$CODE" == "$want" ]] && grep -qF -- "$text" <<<"$OUT"; then
    ok "$name (exit $CODE: $(grep -F -m1 -- "$text" <<<"$OUT" | cut -c1-150))"
  else
    bad "$name: expected exit $want with \"$text\", got exit $CODE:"
    tail -5 <<<"$OUT" | sed 's/^/         /'
  fi
}
mkdir -p "$WORK/tmp"

echo "G. Target guard (exit 2, nothing created)"
BEFORE_DBS="$(databases)"
LOCAL_PREFIX="${SOURCE_URL%/*}"
expect "remote host" 2 "Refusing" g1 "postgresql://u:p@db.example.com:5432/iok_x_test"
expect "Railway host" 2 "Refusing" g2 "postgresql://u:p@postgres.railway.internal:5432/iok_x_test"
expect "Railway proxy host" 2 "Refusing" g3 "postgresql://u:p@roundhouse.proxy.rlwy.net:41234/iok_x_test"
expect "not a *_test name" 2 "not a *_test database" g4 "$LOCAL_PREFIX/iok_hrms"
expect "production-like name" 2 "not a *_test database" g5 "$LOCAL_PREFIX/railway"
expect "redirecting host= parameter" 2 "Refusing" g6 "$SOURCE_URL?host=db.example.com"
expect "userinfo host smuggling" 2 "Refusing" g7 "postgresql://u:p@localhost:5432@db.example.com/iok_x_test"
PGHOSTADDR=192.0.2.10 expect "PGHOSTADDR set" 2 "PGHOSTADDR" g8 "$SOURCE_URL"
PGSERVICE=prod expect "PGSERVICE set" 2 "PGSERVICE" g9 "$SOURCE_URL"
NODE_ENV=production expect "NODE_ENV=production" 2 "test-database-guard" g10 "$SOURCE_URL"
RAILWAY_PROJECT_ID=x expect "Railway runtime variable" 2 "test-database-guard" g11 "$SOURCE_URL"
expect "verify-only: same database twice" 2 "same database" g12 --verify-only "$SOURCE_URL" "$SOURCE_URL"
expect "verify-only: restored not *_test" 2 "not a *_test database" g13 --verify-only "$SOURCE_URL" "$LOCAL_PREFIX/postgres"
expect "verify-only: restored on another host" 2 "Refusing" g14 --verify-only "$SOURCE_URL" "postgresql://u:p@db.example.com:5432/iok_x_test"
expect "no URL" 2 "usage" g15
[[ "$(databases)" == "$BEFORE_DBS" ]] && ok "no database was created or dropped by a refused run" \
  || bad "the set of databases changed during the guard tests"

echo "P. Positive runs"
rehearse p1 "$SOURCE_URL"
if [[ "$CODE" == 0 ]] && grep -q "PASS: attendance, kiosk and PIN fingerprints match" <<<"$OUT" \
  && grep -qE "PASS: [0-9]+ of [0-9]+ attendance, kiosk and PIN probes refused" <<<"$OUT" \
  && ! grep -q "NOTE: core attendance probes not exercised" <<<"$OUT"; then
  ok "full dump and restore passes; every core probe exercised ($(grep -oE '[0-9]+ of [0-9]+ attendance, kiosk and PIN probes refused' <<<"$OUT"))"
else
  bad "full rehearsal: exit $CODE"; grep -E 'FAIL|NOTE|EMPTY' <<<"$OUT" | head -20 | sed 's/^/         /'
fi
[[ "$(databases)" == "$BEFORE_DBS" ]] && ok "the restored database was dropped" || bad "a database was left behind"
# The rehearsal's private directory (mktemp -d: tmp.*) and its dump must be gone; tools it runs
# (pnpm, Prisma) may leave their own caches in TMPDIR, which are not the rehearsal's.
LEFT="$(find "$WORK/tmp" -maxdepth 2 \( -name 'tmp.*' -o -name '*.dump' \) | head -5)"
[[ -z "$LEFT" ]] && ok "the private dump directory and the dump were removed" || bad "left behind: $LEFT"
probe_labels() { sed -n '/^--- attendance, kiosk and PIN probes ---/,/^NOTE\|^PASS: [0-9]* of/p' "$1" | grep '=> ' | sed -E 's/ => .*//' | sort -u; }
probe_labels "$WORK/p1.log" >"$WORK/all-probes.txt"
grep -h '=> REFUSED by ' "$WORK/p1.log" | sed -E 's/ => .*//' >"$WORK/refused.txt"
i=0
for more in "${MORE_SOURCES[@]}"; do
  i=$((i + 1))
  rehearse "more$i" --allow-empty-attendance "$more"
  if [[ "$CODE" == 0 ]]; then
    ok "full rehearsal of data set $i passes ($(grep -oE '[0-9]+ of [0-9]+ attendance, kiosk and PIN probes refused' <<<"$OUT"))"
    grep -h '=> REFUSED by ' "$WORK/more$i.log" | sed -E 's/ => .*//' >>"$WORK/refused.txt"
  else
    bad "full rehearsal of data set $i: exit $CODE"; grep -E '^FAIL' -A3 <<<"$OUT" | head -6 | sed 's/^/         /'
  fi
done
sort -u -o "$WORK/refused.txt" "$WORK/refused.txt"
UNEXERCISED="$(comm -13 "$WORK/refused.txt" "$WORK/all-probes.txt")"
if [[ -z "$UNEXERCISED" ]]; then
  ok "all $(wc -l <"$WORK/all-probes.txt") attendance, kiosk and PIN probes refused on at least one of $((1 + ${#MORE_SOURCES[@]})) data set(s)"
else
  bad "probes never exercised on these data sets: $(tr '\n' ';' <<<"$UNEXERCISED")"
fi
CLEAN="$(copy_of clean)"
expect "verify-only on an untouched copy passes" 0 "Verification complete" p2 --verify-only "$SOURCE_URL" "$CLEAN"
expect "verify-only again: the probes changed nothing" 0 "Verification complete" p3 --verify-only "$SOURCE_URL" "$CLEAN"

echo "N. Negative runs: a defective restore never passes"
# Tampering bypasses the guards the way corruption or a faulty restore would (superuser only).
tamper() { psql "$1" -qX -v ON_ERROR_STOP=1 -c "SET client_min_messages = warning; SET session_replication_role = replica; $2" >/dev/null; }
negative() { # <name> <expected-text> <sql>
  local url; url="$(copy_of "n$((PASSED + FAILED))")"
  tamper "$url" "$3" || { bad "$1: the tamper statement itself failed"; return; }
  expect "$1" 1 "$2" "n$((PASSED + FAILED))" --verify-only "$SOURCE_URL" "$url"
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
negative "a disabled guard trigger" "schema catalogue differs" "ALTER TABLE attendance_identities DISABLE TRIGGER attendance_identities_no_delete"
negative "a lost unique index" "schema catalogue differs" "DROP INDEX attendance_number_reservations_live_key"
negative "a lost foreign key" "differs from the source" "ALTER TABLE attendance_events DROP CONSTRAINT attendance_events_person_id_fkey"
negative "a lost exclusion constraint" "differs from the source" "ALTER TABLE timed_sessions DROP CONSTRAINT timed_sessions_no_overlap"
negative "a lost invariant view" "schema catalogue differs" "DROP VIEW attendance_invariant_violations"
EMPTY="iok_${RUN}_empty_test"
psql "$ADMIN_URL" -qXc "CREATE DATABASE \"$EMPTY\"" >/dev/null
(cd "$ROOT/apps/api" && DATABASE_URL="$(with_db "$SOURCE_URL" "$EMPTY")" pnpm exec prisma migrate deploy >/dev/null 2>&1)
expect "an empty (schema-only) restore" 1 "differs from the source" n-empty --verify-only "$SOURCE_URL" "$(with_db "$SOURCE_URL" "$EMPTY")"

# The same defect in both databases: every comparison matches, so only the absolute checks
# (required guards, behavioural probes, invariant view) can catch it.
both() { # <name> <expected-text> <sql>
  local a b; a="$(copy_of "b$((PASSED + FAILED))s")"; b="$(copy_of "b$((PASSED + FAILED))r")"
  { tamper "$a" "$3" && tamper "$b" "$3"; } || { bad "$1: the tamper statement itself failed"; return; }
  expect "$1 (in source and restore)" 1 "$2" "b$((PASSED + FAILED))" --verify-only "$a" "$b"
}
both "a missing append-only trigger" "trigger:attendance_events:attendance_events_append_only" \
  "DROP TRIGGER attendance_events_append_only ON attendance_events"
both "a disabled kiosk guard" "trigger:kiosk_security_events:kiosk_security_events_append_only" \
  "ALTER TABLE kiosk_security_events DISABLE TRIGGER kiosk_security_events_append_only"
both "a missing PIN TRUNCATE guard" "trigger:attendance_identities:attendance_identities_no_truncate" \
  "DROP TRIGGER attendance_identities_no_truncate ON attendance_identities"
both "a missing exclusion constraint" "constraint:timed_sessions:timed_sessions_no_overlap:x" \
  "ALTER TABLE timed_sessions DROP CONSTRAINT timed_sessions_no_overlap"
both "a guard function emptied of its checks" "guards did not refuse" \
  "CREATE OR REPLACE FUNCTION kiosk_append_only() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN RETURN coalesce(NEW, OLD); END \$f\$"
both "a PIN guard that lets a PIN be removed" "guards did not refuse" \
  "CREATE OR REPLACE FUNCTION attendance_identity_guard() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN RETURN NEW; END \$f\$"
both "an inconsistent PIN identity (K2)" "attendance_invariant_violations reports" \
  "UPDATE attendance_number_reservations SET retired_at = reserved_at WHERE ctid = (SELECT r.ctid FROM attendance_number_reservations r JOIN attendance_identities i USING (attendance_number, person_id) WHERE r.retired_at IS NULL LIMIT 1)"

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
sed -i '/^$/d' "$SECRETS"
SECRET_COUNT="$(wc -l <"$SECRETS")"
LEAKS="$(cat "$WORK"/*.log | grep -cF -f "$SECRETS" || true)"
[[ "$SECRET_COUNT" -gt 0 ]] && ok "$SECRET_COUNT secret values collected from the source (not printed)" || bad "no secret values found to check against"
[[ "$LEAKS" == 0 ]] && ok "none of them appears in any of $(ls "$WORK"/*.log | wc -l) run outputs" || bad "$LEAKS output line(s) contain a secret value"
grep -qE '\$argon2' "$WORK"/*.log && bad "an Argon2 hash prefix appears in an output" || ok "no Argon2 hash in any output"

echo "C. Cleanup"
COPY_COUNT="$(own_copies | grep -c . || true)"
drop_copies
LEFT="$(own_copies | grep -c . || true)"
[[ "$COPY_COUNT" -gt 0 && "$LEFT" == 0 ]] && ok "all $COPY_COUNT database copies made by this self-test were dropped" \
  || bad "$LEFT of $COPY_COUNT database copies made by this self-test remain"

echo "Self-test: $PASSED passed, $FAILED failed"
((FAILED == 0))
