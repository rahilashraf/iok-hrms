#!/usr/bin/env bash
# Backup/restore rehearsal on DISPOSABLE local databases only (docs/BACKUP-RECOVERY.md).
#
#   scripts/backup-restore-rehearsal.sh [--allow-empty-attendance] <source-database-url>
#   scripts/backup-restore-rehearsal.sh [--allow-empty-attendance] --verify-only <source-url> <restored-url>
#
# 1. Refuses anything but a local *_test database, before any database is touched: the URL
#    is checked here and by apps/api/scripts/test-database-guard.ts, libpq variables that can
#    redirect a connection are refused, and the connected database name is confirmed.
# 2. Fingerprints the source: migrations, row counts, permission catalogue, role grants,
#    audit events, people, engagements, assignments, supervision, oversight, documents and
#    qualifications metadata, schedules, idempotency keys, constraints and triggers; and
#    (PR-2) attendance, kiosk and PIN records without any secret column, the schema catalogue
#    (tables, columns, constraints, foreign keys, indexes, triggers, views, functions, enums,
#    sequences), and an unprinted digest of every row of every table.
# 3. pg_dump (custom format) to a private temporary file, then pg_restore into a new
#    *_test database that this run creates, exactly as a production restore would (but
#    without encryption, which the production procedure adds around the dump file).
# 4. Fingerprints the restore and compares; checks the audit log, people, schedules,
#    attendance, kiosk and PIN tables are still append-only or undeletable (attendance probes
#    run in a transaction that is always rolled back), that the required guards are present
#    and enabled, that both invariant views are empty, and that the restored schema matches
#    prisma/schema.prisma (no drift).
# 5. Drops the restored database (only if this run created it) and deletes the dump.
#
# --verify-only compares two existing local *_test databases (no dump, nothing created or
# dropped); scripts/backup-restore-rehearsal-selftest.sh uses it to prove that a missing,
# corrupted or inconsistent restore fails. The restored database must be a disposable copy:
# the legacy probes below change it if a guard is missing.
#
# Nothing secret is printed: PIN hashes, peppers, enrollment and rotation code hashes, device
# keys, nonces, token hashes, number HMACs, source addresses and security-event details are
# excluded from the printed fingerprint and compared only through the unprinted row digest.
set -euo pipefail
umask 077

usage() {
  echo "usage: $0 [--allow-empty-attendance] <source-database-url>" >&2
  echo "       $0 [--allow-empty-attendance] --verify-only <source-url> <restored-url>" >&2
  exit 2
}

MODE=full
ALLOW_EMPTY=0
ARGS=()
while (($#)); do
  case "$1" in
    --verify-only) MODE=verify; shift ;;
    --allow-empty-attendance) ALLOW_EMPTY=1; shift ;;
    --) shift; ARGS+=("$@"); break ;;
    -*) usage ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
if [[ "$MODE" == full ]]; then
  ((${#ARGS[@]} == 1)) || usage
else
  ((${#ARGS[@]} == 2)) || usage
fi
SOURCE_URL="${ARGS[0]}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

refuse() { echo "Refusing: $*" >&2; exit 2; }

db_name() { local path="${1#*://}"; path="${path#*/}"; echo "${path%%\?*}"; }
db_host() { local rest="${1#*://}"; rest="${rest#*@}"; echo "${rest%%[:/]*}"; }
with_db() { echo "${1%/*}/$2"; }

# --- Fail-closed target validation: nothing below this block runs for an unsafe target. ---
# libpq reads these before the URL's host: each can send a connection somewhere else.
for variable in PGHOSTADDR PGSERVICE PGSERVICEFILE; do
  [[ -z "${!variable:-}" ]] || refuse "$variable is set; it can redirect the connection. Unset it."
done
command -v node >/dev/null || refuse "node is required for the test-database guard."
for tool in psql pg_dump pg_restore; do
  command -v "$tool" >/dev/null || refuse "$tool is not on PATH."
done

require_safe_url() { # <label> <url>
  local label="$1" url="$2" host name
  [[ "$url" =~ ^postgres(ql)?:// ]] || refuse "$label is not a postgresql:// URL."
  host="$(db_host "$url")"
  name="$(db_name "$url")"
  case "$host" in localhost|127.0.0.1|::1) ;; *) refuse "$label host $host is not local.";; esac
  [[ "$name" =~ ^[a-z][a-z0-9_]*_test$ ]] || refuse "$label database $name is not a *_test database."
  # The project-wide guard: local hosts only (no extra allowed hosts), Railway hosts denied,
  # redirecting URL parameters rejected, production-like environment refused.
  env -u TEST_DATABASE_ALLOWED_HOSTS -u SHADOW_DATABASE_URL DATABASE_URL="$url" \
    node "$ROOT/apps/api/scripts/test-database-guard.ts" >/dev/null 2>&1 \
    || refuse "$label failed apps/api/scripts/test-database-guard.ts (run it for the reasons)."
}
# Confirms the server answered for the database the URL names (no pooler or rewrite surprise).
require_connected() { # <label> <url>
  local expected actual
  expected="$(db_name "$2")"
  actual="$(psql "$2" -qAtX -v ON_ERROR_STOP=1 -c "SELECT current_database()")" \
    || refuse "$1 could not be reached."
  [[ "$actual" == "$expected" ]] || refuse "$1 connected to $actual, not $expected."
}

require_safe_url "source" "$SOURCE_URL"
SOURCE_DB="$(db_name "$SOURCE_URL")"
HOST="$(db_host "$SOURCE_URL")"
WORK=""
CREATED_TARGET=0
if [[ "$MODE" == full ]]; then
  TARGET_DB="iok_restore_$(date +%s)_$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')_test"
  TARGET_URL="$(with_db "$SOURCE_URL" "$TARGET_DB")"
else
  TARGET_URL="${ARGS[1]}"
  TARGET_DB="$(db_name "$TARGET_URL")"
  [[ "$(db_host "$TARGET_URL")" == "$HOST" ]] || refuse "the restored database is on another host."
fi
require_safe_url "restore target" "$TARGET_URL"
[[ "$TARGET_DB" != "$SOURCE_DB" ]] || refuse "the source and the restore target are the same database."
ADMIN_URL="$(with_db "$SOURCE_URL" postgres)"

cleanup() {
  if ((CREATED_TARGET)); then
    psql "$ADMIN_URL" -qXc "DROP DATABASE IF EXISTS \"$TARGET_DB\" WITH (FORCE)" >/dev/null 2>&1 || true
  fi
  [[ -z "$WORK" ]] || rm -rf "$WORK"
}
trap cleanup EXIT

require_connected "source" "$SOURCE_URL"
if [[ "$MODE" == full ]]; then
  SERVER_MAJOR="$(psql "$SOURCE_URL" -qAtX -c "SHOW server_version_num")"
  SERVER_MAJOR=$((SERVER_MAJOR / 10000))
  DUMP_MAJOR="$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
  ((DUMP_MAJOR >= SERVER_MAJOR)) \
    || refuse "pg_dump $DUMP_MAJOR is older than server $SERVER_MAJOR; put a matching client on PATH."
  [[ "$(psql "$ADMIN_URL" -qAtX -c "SELECT count(*) FROM pg_database WHERE datname = '$TARGET_DB'")" == "0" ]] \
    || refuse "$TARGET_DB already exists; this run only drops a database it created."
  WORK="$(mktemp -d)"; chmod 700 "$WORK"
  DUMP="$WORK/iok-hrms.dump"
else
  require_connected "restored" "$TARGET_URL"
fi

# Deterministic output for every fingerprint session.
SESSION_SETTINGS="SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres';
SET extra_float_digits = 1; SET bytea_output = 'hex'; SET search_path TO public;"

fingerprint() {
  psql "$1" -qAtX -v ON_ERROR_STOP=1 <<'SQL'
SELECT 'migrations=' || count(*) || ' last=' || max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL;
SELECT 'users=' || count(*) FROM users;
SELECT 'sessions=' || count(*) FROM sessions;
SELECT 'invitations=' || count(*) FROM invitations;
SELECT 'role_grants=' || count(*) || ' active=' || count(*) FILTER (WHERE revoked_at IS NULL) FROM user_role_grants;
SELECT 'roles=' || count(*) || ' custom=' || count(*) FILTER (WHERE kind = 'CUSTOM') FROM roles;
SELECT 'audit_events=' || count(*) || ' max_id=' || coalesce(max(id::text), '-') FROM audit_events;
SELECT 'totp_credentials=' || count(*) FROM totp_credentials;
SELECT 'recovery_codes=' || count(*) FROM recovery_codes;
SELECT 'organization=' || count(*) || ' ' || md5(string_agg(legal_name || display_name || coalesce(short_name, '-') || timezone || version, '|')) FROM organizations;
SELECT 'legal_employers=' || count(*) || ' ' || md5(string_agg(legal_name::text || status || version, '|' ORDER BY id)) FROM legal_employers;
SELECT 'programs=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') FROM programs;
SELECT 'positions=' || count(*) FROM positions;
SELECT 'work_locations=' || count(*) FROM work_locations;
SELECT 'program_work_locations=' || count(*) || ' open=' || count(*) FILTER (WHERE end_date IS NULL) FROM program_work_locations;
SELECT 'persons=' || count(*) || ' adults=' || count(*) FILTER (WHERE age_category = 'KNOWN_ADULT') || ' ' || coalesce(md5(string_agg(id::text || age_category || status || version, '|' ORDER BY id)), '-') FROM persons;
SELECT 'person_protected_details=' || count(*) || ' ' || coalesce(md5(string_agg(person_id::text || coalesce(date_of_birth::text, '-') || age_verification_status || version, '|' ORDER BY person_id)), '-') FROM person_protected_details;
SELECT 'person_contact_points=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') FROM person_contact_points;
SELECT 'person_emergency_contacts=' || count(*) FROM person_emergency_contacts;
SELECT 'person_duplicate_reviews=' || count(*) FROM person_duplicate_reviews;
SELECT 'engagements=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') || ' ' || coalesce(md5(string_agg(id::text || person_id || kind || start_date || coalesce(end_date::text, '-') || status || version, '|' ORDER BY id)), '-') FROM engagements;
SELECT 'assignments=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') || ' ' || coalesce(md5(string_agg(id::text || engagement_id || program_id || position_id || kind || start_date || coalesce(end_date::text, '-') || status || version, '|' ORDER BY id)), '-') FROM assignments;
SELECT 'supervision=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') || ' ' || coalesce(md5(string_agg(id::text || supervisor_person_id || coalesce(assignment_id::text, '-') || coalesce(supervisee_person_id::text, '-') || kind || start_date || coalesce(end_date::text, '-') || status || version, '|' ORDER BY id)), '-') FROM supervision_relationships;
SELECT 'oversight=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') || ' ' || coalesce(md5(string_agg(id::text || program_id || person_id || role || start_date || coalesce(end_date::text, '-') || status || version, '|' ORDER BY id)), '-') FROM program_oversight;
SELECT 'workforce_revisions=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || revision || change_kind, '|' ORDER BY id)), '-') FROM workforce_revisions;
SELECT 'catalogue_md5=' || md5(string_agg(key || status || delegable || sensitivity || array_to_string(allowed_scopes, ','), '|' ORDER BY key)) FROM permissions;
SELECT 'role_permissions_md5=' || md5(string_agg(role_id::text || permission_key, '|' ORDER BY role_id, permission_key)) FROM role_permissions;
SELECT 'grants_md5=' || md5(string_agg(id::text || coalesce(revoked_at::text, '-'), '|' ORDER BY id)) FROM user_role_grants;
SELECT 'grant_revocations=' || coalesce(md5(string_agg(id::text || coalesce(revocation_reason::text, '-') || coalesce(scope_id::text, '-'), '|' ORDER BY id)), '-') FROM user_role_grants;
SELECT 'account_links=' || count(*) FILTER (WHERE person_id IS NOT NULL) || ' ' || coalesce(md5(string_agg(id::text || coalesce(person_id::text, '-') || version, '|' ORDER BY id)), '-') FROM users;
SELECT 'document_categories=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || name || restricted || self_service_visibility || program_visible || requires_expiry || status || version, '|' ORDER BY id)), '-') FROM document_categories;
SELECT 'qualification_types=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || name || coalesce(default_validity_months::text, '-') || requires_expiry || status || version, '|' ORDER BY id)), '-') FROM qualification_types;
SELECT 'eligibility_requirements=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || qualification_type_id || coalesce(program_id::text, '-') || coalesce(position_id::text, '-') || start_date || coalesce(end_date::text, '-') || version, '|' ORDER BY id)), '-') FROM eligibility_requirements;
SELECT 'document_storage_objects=' || count(*) || ' committed=' || count(*) FILTER (WHERE state = 'COMMITTED') || ' ' || coalesce(md5(string_agg(id::text || provider || object_key || coalesce(provider_ref, '-') || sha256 || size_bytes || state, '|' ORDER BY id)), '-') FROM document_storage_objects;
SELECT 'workforce_documents=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') || ' ' || coalesce(md5(string_agg(id::text || person_id || category_id || coalesce(assignment_id::text, '-') || status || version_count || version, '|' ORDER BY id)), '-') FROM workforce_documents;
SELECT 'workforce_document_versions=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || document_id || version_number || storage_object_id || sha256 || size_bytes || coalesce(expires_on::text, '-') || scan_status, '|' ORDER BY id)), '-') FROM workforce_document_versions;
SELECT 'document_verifications=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || version_id || decision || method, '|' ORDER BY id)), '-') FROM document_verifications;
SELECT 'person_qualifications=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || person_id || qualification_type_id || coalesce(expires_on::text, '-') || status || version, '|' ORDER BY id)), '-') FROM person_qualifications;
SELECT 'person_qualification_revisions=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || qualification_id || version || change_kind, '|' ORDER BY id)), '-') FROM person_qualification_revisions;
SELECT 'qualification_verifications=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || qualification_id || qualification_version || decision, '|' ORDER BY id)), '-') FROM qualification_verifications;
SELECT 'qualification_evidence=' || count(*) FROM qualification_evidence;
SELECT 'idempotency_keys=' || count(*) FROM idempotency_keys;
SELECT 'schedule_templates=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || assignment_id || status || revision || version || coalesce(materialized_through::text, '-'), '|' ORDER BY id)), '-') FROM schedule_templates;
SELECT 'schedule_template_revisions=' || count(*) FROM schedule_template_revisions;
SELECT 'shift_occurrences=' || count(*) || ' live=' || count(*) FILTER (WHERE status <> 'CANCELLED') || ' ' || coalesce(md5(string_agg(id::text || assignment_id || start_at || end_at || status || revision || coalesce(published_revision::text, '-') || version, '|' ORDER BY id)), '-') FROM shift_occurrences;
SELECT 'shift_occurrence_revisions=' || count(*) FROM shift_occurrence_revisions;
SELECT 'schedule_exceptions=' || count(*) FROM schedule_exceptions;
SELECT 'responsibility_slots=' || count(*) || ' live=' || count(*) FILTER (WHERE status <> 'CANCELLED') || ' ' || coalesce(md5(string_agg(id::text || program_id || series_key || congregation_key || local_date || start_at || holder_mode || status || revision || version, '|' ORDER BY id)), '-') FROM responsibility_slots;
SELECT 'responsibility_slot_revisions=' || count(*) FROM responsibility_slot_revisions;
SELECT 'schedule_publications=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || kind || coalesce(program_id::text, '-') || item_count || published_by_id, '|' ORDER BY id)), '-') FROM schedule_publications;
SELECT 'schedule_publication_items=' || count(*) || ' ' || coalesce(md5(string_agg(publication_id::text || subject_type || subject_id || subject_revision || change, '|' ORDER BY publication_id, subject_type, subject_id)), '-') FROM schedule_publication_items;
SELECT 'schedule_impact_resolutions=' || count(*) FROM schedule_impact_resolutions;
SELECT 'overlap_authorizations=' || count(*) || ' active=' || count(*) FILTER (WHERE status = 'ACTIVE') || ' ' || coalesce(md5(string_agg(id::text || person_id || assignment_a_id || assignment_b_id || kind || status || version, '|' ORDER BY id)), '-') FROM overlap_authorizations;
SELECT 'overlap_authorization_occurrences=' || count(*) FROM overlap_authorization_occurrences;
SELECT 'eligibility_requirements=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || enforcement || version, '|' ORDER BY id)), '-') FROM eligibility_requirements;
SELECT 'scheduling_settings=' || count(*) || ' active=' || count(*) FILTER (WHERE eligibility_enforcement_active_at IS NOT NULL) FROM scheduling_settings;
SELECT 'publication_snapshots=' || count(*) FILTER (WHERE eligibility_snapshot IS NOT NULL) FROM schedule_publication_items;
SELECT 'coverage_requirements=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || occurrence_id || start_at || end_at || release_state || revision || coalesce(published_revision::text, '-') || coalesce(published_release_state::text, '-') || version, '|' ORDER BY id)), '-') FROM coverage_requirements;
SELECT 'coverage_requirement_revisions=' || count(*) FROM coverage_requirement_revisions;
SELECT 'coverage_assignments=' || count(*) || ' ' || coalesce(md5(string_agg(id::text || requirement_id || substitute_assignment_id || start_at || end_at || status || coalesce(published_status::text, '-') || revision || coalesce(published_revision::text, '-') || version, '|' ORDER BY id)), '-') FROM coverage_assignments;
SELECT 'coverage_assignment_revisions=' || count(*) FROM coverage_assignment_revisions;
SELECT 'notifications=' || count(*) || ' unread=' || count(*) FILTER (WHERE read_at IS NULL) || ' ' || coalesce(md5(string_agg(id::text || recipient_person_id || kind || delivery_state || publication_id || coalesce(read_at::text, '-'), '|' ORDER BY id)), '-') FROM notifications;
SELECT 'published_duties_md5=' || coalesce(md5(string_agg(id::text || coalesce(published_revision::text, '-') || coalesce(published_start_at::text, '-') || published_live, '|' ORDER BY id)), '-') FROM shift_occurrences;
SELECT 'slot_duties=' || count(*) FILTER (WHERE slot_id IS NOT NULL) || ' successors=' || count(*) FILTER (WHERE succeeds_occurrence_id IS NOT NULL) FROM shift_occurrences;
SELECT 'constraints=' || count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public';
SELECT 'triggers=' || string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger WHERE NOT tgisinternal;
SQL
}

# --- PR-2: attendance, kiosk and PIN records (printed; secret columns excluded). ---
# Every table of Phase 4 attendance capture, presence, derivation, review, approvals,
# recalculation, kiosks and PIN identities. Each line: row count and an order-independent
# checksum of each row's non-secret columns (jsonb text, so the column order cannot matter).
ATTENDANCE_TABLES=(
  attendance_policies attendance_policy_revisions attendance_policy_bindings
  assignment_context_history
  kiosk_devices kiosk_device_health kiosk_location_networks kiosk_nonces
  attendance_number_reservations attendance_identities kiosk_person_device_locks
  kiosk_interaction_tokens kiosk_auth_attempts kiosk_security_events
  attendance_events timed_sessions session_breaks attendance_exceptions
  attendance_recompute_requests attendance_request_keys
  attendance_days attendance_allocations attendance_day_assignments
  attendance_job_runs attendance_job_watermarks presence_confirmations
  attendance_correction_requests user_person_link_history
  attendance_approvals attendance_approval_revisions
  attendance_recalculations attendance_recalculation_days attendance_allocation_decisions
)
# Never printed, not even inside a checksum: PIN and code hashes, device credentials, nonces,
# token hashes, the attendance-number HMAC, source addresses and security-event details.
SECRET_COLUMNS="'pin_hash','enrollment_code_hash','rotation_code_hash','public_key','nonce_hash','token_hash','number_hmac','source_ip','last_source_ip','details'"

attendance_fingerprint() {
  local sql="$SESSION_SETTINGS" table
  for table in "${ATTENDANCE_TABLES[@]}"; do
    sql+="
SELECT 'att.$table=' || count(*) || ' ' || coalesce(md5(string_agg(h, '' ORDER BY h)), '-')
  FROM (SELECT md5((to_jsonb(x) - ARRAY[$SECRET_COLUMNS])::text) AS h FROM \"$table\" x) r;"
  done
  sql+="
SELECT 'pin.identities=' || count(*) || ' with_pin=' || count(*) FILTER (WHERE pin_hash IS NOT NULL)
       || ' suspended=' || count(*) FILTER (WHERE suspended_at IS NOT NULL)
       || ' pepper_versions=' || coalesce(string_agg(DISTINCT pin_pepper_version::text, ','), '-')
       || ' max_pin_version=' || coalesce(max(pin_version)::text, '-') FROM attendance_identities;
SELECT 'pin.reservations=' || count(*) || ' retired=' || count(*) FILTER (WHERE retired_at IS NOT NULL) FROM attendance_number_reservations;
SELECT 'kiosk.devices=' || count(*) || ' ' || coalesce(string_agg(s, ',' ORDER BY s), '-')
  FROM (SELECT status || ':' || count(*) AS s FROM kiosk_devices GROUP BY status) d;
SELECT 'kiosk.with_credentials=' || count(*) FILTER (WHERE public_key IS NOT NULL)
       || ' pending_codes=' || count(*) FILTER (WHERE enrollment_code_hash IS NOT NULL OR rotation_code_hash IS NOT NULL) FROM kiosk_devices;
SELECT 'att.events_by_type=' || coalesce(string_agg(s, ',' ORDER BY s), '-')
  FROM (SELECT type || '/' || source || ':' || count(*) AS s FROM attendance_events GROUP BY type, source) e;
SELECT 'att.sessions_by_status=' || coalesce(string_agg(s, ',' ORDER BY s), '-')
  FROM (SELECT status || ':' || count(*) AS s FROM timed_sessions GROUP BY status) t;
SELECT 'audit_events_md5=' || coalesce(md5(string_agg(h, '' ORDER BY h)), '-')
  FROM (SELECT md5((to_jsonb(a) - ARRAY['details','ip_address','user_agent'])::text) AS h FROM audit_events a) r;"
  psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"$sql"
}

# --- PR-2: schema catalogue (printed; definitions only, no data). ---
# pg_dump and pg_restore can re-deparse an expression differently with the same meaning (for
# example an IN list over varchar gains per-element casts), so definitions are compared after
# removing casts, parentheses and white space. Names, types, flags and every operand still count.
NORM="regexp_replace(regexp_replace(%s, '::[a-z_ ]+(\\[\\])?', '', 'g'), '[()[:space:]]', '', 'g')"
norm() { printf "$NORM" "$1"; }
catalogue_fingerprint() {
  psql "$1" -qAtX -v ON_ERROR_STOP=1 <<SQL
$SESSION_SETTINGS
SELECT 'cat.relations=' || count(*) || ' ' || md5(string_agg(c.relname || ':' || c.relkind::text || ':' || c.relpersistence::text || ':' || c.relrowsecurity, '|' ORDER BY c.relname))
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f');
SELECT 'cat.columns=' || count(*) || ' ' || md5(string_agg(c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || coalesce($(norm 'pg_get_expr(d.adbin, d.adrelid)'), '-') || ':' || a.attgenerated::text || ':' || a.attidentity::text, '|' ORDER BY c.relname, a.attnum))
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v') AND a.attnum > 0 AND NOT a.attisdropped;
SELECT 'cat.constraints=' || count(*) || ' ' || md5(string_agg(coalesce(c.conrelid::regclass::text, '-') || ':' || coalesce(c.contypid::regtype::text, '-') || ':' || c.conname || ':' || c.contype::text || ':' || c.condeferrable || c.condeferred || c.convalidated || ':' || $(norm 'pg_get_constraintdef(c.oid)'), '|' ORDER BY c.conrelid::regclass::text, c.conname))
  FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public';
SELECT 'cat.foreign_keys=' || count(*) || ' ' || md5(string_agg(c.conrelid::regclass::text || '->' || c.confrelid::regclass::text || ':' || c.conname || ':' || c.confupdtype::text || c.confdeltype::text || ':' || $(norm 'pg_get_constraintdef(c.oid)'), '|' ORDER BY c.conrelid::regclass::text, c.conname))
  FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'f';
SELECT 'cat.indexes=' || count(*) || ' invalid=' || count(*) FILTER (WHERE NOT x.indisvalid) || ' ' || md5(string_agg(i.relname || ':' || $(norm 'pg_get_indexdef(x.indexrelid)'), '|' ORDER BY i.relname))
  FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_namespace n ON n.oid = i.relnamespace WHERE n.nspname = 'public';
SELECT 'cat.triggers=' || count(*) || ' enabled=' || count(*) FILTER (WHERE t.tgenabled = 'O') || ' ' || md5(string_agg(t.tgrelid::regclass::text || ':' || t.tgname || ':' || t.tgenabled::text || ':' || $(norm 'pg_get_triggerdef(t.oid)'), '|' ORDER BY t.tgrelid::regclass::text, t.tgname))
  FROM pg_trigger t WHERE NOT t.tgisinternal;
SELECT 'cat.views=' || count(*) || ' ' || md5(string_agg(viewname || ':' || $(norm 'definition'), '|' ORDER BY viewname)) FROM pg_views WHERE schemaname = 'public';
SELECT 'cat.functions=' || count(*) || ' ' || md5(string_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || p.prosecdef || p.provolatile::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' || md5(p.prosrc), '|' ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)))
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public';
SELECT 'cat.enums=' || count(*) || ' ' || md5(string_agg(t.typname || ':' || e.enumlabel, '|' ORDER BY t.typname, e.enumsortorder))
  FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public';
SELECT 'cat.policies=' || count(*) || ' ' || coalesce(md5(string_agg(tablename || ':' || policyname || ':' || coalesce($(norm 'qual'), '-') || ':' || coalesce($(norm 'with_check'), '-'), '|' ORDER BY tablename, policyname)), '-') FROM pg_policies WHERE schemaname = 'public';
SELECT 'cat.extensions=' || string_agg(extname || '@' || extversion, ',' ORDER BY extname) FROM pg_extension;
SELECT 'cat.sequences=' || count(*) || ' ' || coalesce(string_agg(sequencename || ':' || coalesce(last_value::text, '-'), ',' ORDER BY sequencename), '-') FROM pg_sequences WHERE schemaname = 'public';
SQL
}

# --- PR-2: an unprinted digest of every row of every table (secrets included, never shown). ---
# Detects a missing, extra or changed row anywhere, including in secret columns. Only the
# names of tables that differ are ever printed.
TABLE_LIST=""
row_digests() {
  local sql="$SESSION_SETTINGS" table
  for table in $TABLE_LIST; do
    sql+="
SELECT '$table=' || count(*) || ':' || coalesce(md5(string_agg(h, '' ORDER BY h)), '-') FROM (SELECT md5(x::text) AS h FROM \"$table\" x) r;"
  done
  psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"$sql"
}

fail() { echo "FAIL: $*" >&2; exit 1; }

echo "Source:  $SOURCE_DB (local)"
BEFORE="$(fingerprint "$SOURCE_URL")"
BEFORE_ATT="$(attendance_fingerprint "$SOURCE_URL")"
BEFORE_CAT="$(catalogue_fingerprint "$SOURCE_URL")"
TABLE_LIST="$(psql "$SOURCE_URL" -qAtX -v ON_ERROR_STOP=1 -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")"
BEFORE_ROWS="$(row_digests "$SOURCE_URL")"

if [[ "$MODE" == full ]]; then
  START=$(date +%s%N)
  pg_dump --format=custom --no-owner --no-privileges --file="$DUMP" "$SOURCE_URL"
  chmod 600 "$DUMP"
  DUMPED=$(date +%s%N)
  # The source must not change while the rehearsal runs: a write between the fingerprint and
  # the dump would otherwise be reported as a restore defect.
  [[ "$(row_digests "$SOURCE_URL")" == "$BEFORE_ROWS" ]] \
    || fail "the source changed during the rehearsal; stop writers and run it again"
  psql "$ADMIN_URL" -qXc "CREATE DATABASE \"$TARGET_DB\"" >/dev/null
  CREATED_TARGET=1
  require_connected "restored" "$TARGET_URL"
  pg_restore --no-owner --no-privileges --exit-on-error --dbname="$TARGET_URL" "$DUMP"
  RESTORED=$(date +%s%N)
  echo "Dump:    $(du -h "$DUMP" | cut -f1) in $(( (DUMPED - START) / 1000000 )) ms; restore in $(( (RESTORED - DUMPED) / 1000000 )) ms"
else
  echo "Restored: $TARGET_DB (local, verify-only)"
fi

# Any psql failure here (for example a table missing from the restore) is a failed rehearsal.
AFTER="$(fingerprint "$TARGET_URL")" || fail "the restored database could not be fingerprinted (missing table or column?)"
AFTER_ATT="$(attendance_fingerprint "$TARGET_URL")" || fail "the restored attendance, kiosk or PIN tables could not be fingerprinted"
AFTER_CAT="$(catalogue_fingerprint "$TARGET_URL")" || fail "the restored catalogue could not be fingerprinted"
AFTER_ROWS="$(row_digests "$TARGET_URL" 2>/dev/null)" || fail "the restored database is missing at least one source table"
AFTER_TABLES="$(psql "$TARGET_URL" -qAtX -v ON_ERROR_STOP=1 -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")"

echo "--- fingerprint (source = restored) ---"
echo "$BEFORE"
if [[ "$BEFORE" != "$AFTER" ]]; then
  echo "FAIL: the restored database differs from the source:" >&2
  diff <(echo "$BEFORE") <(echo "$AFTER") >&2 || true
  exit 1
fi
echo "PASS: fingerprints match"

echo "--- attendance, kiosk and PIN fingerprint (secret columns excluded) ---"
echo "$BEFORE_ATT"
if [[ "$BEFORE_ATT" != "$AFTER_ATT" ]]; then
  echo "FAIL: restored attendance, kiosk or PIN records differ from the source:" >&2
  diff <(echo "$BEFORE_ATT") <(echo "$AFTER_ATT") >&2 || true
  exit 1
fi
echo "PASS: attendance, kiosk and PIN fingerprints match"

echo "--- schema catalogue fingerprint ---"
echo "$BEFORE_CAT"
if [[ "$BEFORE_CAT" != "$AFTER_CAT" ]]; then
  echo "FAIL: the restored schema catalogue differs from the source:" >&2
  diff <(echo "$BEFORE_CAT") <(echo "$AFTER_CAT") >&2 || true
  exit 1
fi
echo "PASS: tables, columns, constraints, foreign keys, indexes, triggers, views, functions, enums, policies, extensions and sequences match"

[[ "$TABLE_LIST" == "$AFTER_TABLES" ]] \
  || fail "the restored database has a different set of tables: $(diff <(echo "$TABLE_LIST") <(echo "$AFTER_TABLES") | grep -E '^[<>]' | tr '\n' ' ')"
if [[ "$BEFORE_ROWS" != "$AFTER_ROWS" ]]; then
  # Table names only: the digests themselves are never printed.
  DIFFERING="$(diff <(echo "$BEFORE_ROWS") <(echo "$AFTER_ROWS") | sed -nE 's/^[<>] ([a-z0-9_]+)=.*/\1/p' | sort -u | tr '\n' ' ' || true)"
  fail "row contents differ after restore in: $DIFFERING"
fi
echo "PASS: every row of all $(wc -w <<<"$TABLE_LIST") tables matches (unprinted digest, secret columns included)"

# The audit trail must still be append-only after a restore.
if psql "$TARGET_URL" -qXc "DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events LIMIT 1)" >/dev/null 2>&1; then
  echo "FAIL: audit_events accepted a DELETE after restore" >&2; exit 1
fi
if psql "$TARGET_URL" -qXc "UPDATE audit_events SET reason = 'x' WHERE id IN (SELECT id FROM audit_events LIMIT 1)" >/dev/null 2>&1; then
  echo "FAIL: audit_events accepted an UPDATE after restore" >&2; exit 1
fi
echo "PASS: audit_events still rejects UPDATE and DELETE"
# Protected legal identity must still be enforced after a restore (Phase 2, Batch 2.1).
if psql "$TARGET_URL" -qXc "UPDATE organizations SET legal_name = legal_name || ' x'" >/dev/null 2>&1; then
  echo "FAIL: organizations accepted a direct legal-name change after restore" >&2; exit 1
fi
if psql "$TARGET_URL" -qXc "DELETE FROM legal_employers" >/dev/null 2>&1; then
  echo "FAIL: legal_employers accepted a DELETE after restore" >&2; exit 1
fi
echo "PASS: protected legal identity still enforced"
# Person history and people records stay protected after a restore (Phase 2, Batch 2.3).
if psql "$TARGET_URL" -qXc "TRUNCATE workforce_revisions" >/dev/null 2>&1; then
  echo "FAIL: workforce_revisions accepted a TRUNCATE after restore" >&2; exit 1
fi
if psql "$TARGET_URL" -qXc "TRUNCATE person_duplicate_reviews" >/dev/null 2>&1; then
  echo "FAIL: person_duplicate_reviews accepted a TRUNCATE after restore" >&2; exit 1
fi
if psql "$TARGET_URL" -qXc "TRUNCATE persons CASCADE" >/dev/null 2>&1; then
  echo "FAIL: persons accepted a TRUNCATE after restore" >&2; exit 1
fi
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT person_age_protected('UNKNOWN', NULL, DATE '2026-01-01')")" != "t" ]]; then
  echo "FAIL: the age-protection function is missing or wrong after restore" >&2; exit 1
fi
echo "PASS: person history append-only, people undeletable, age predicate present"
# Engagements and assignments stay undeletable and contained after a restore (Phase 2, Batch 2.4).
for table in engagements assignments; do
  if psql "$TARGET_URL" -qXc "TRUNCATE $table CASCADE" >/dev/null 2>&1; then
    echo "FAIL: $table accepted a TRUNCATE after restore" >&2; exit 1
  fi
done
for trigger in assignments_containment_guard engagements_containment_guard \
  engagements_lifecycle_guard assignments_lifecycle_guard positions_deactivation_guard; do
  if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_trigger WHERE tgname = '$trigger' AND NOT tgisinternal")" != "1" ]]; then
    echo "FAIL: trigger $trigger is missing after restore" >&2; exit 1
  fi
done
echo "PASS: engagements and assignments undeletable; containment and lifecycle guards present"
# Account links stay one-to-one and guarded after a restore (Phase 2, Batch 2.5).
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_trigger WHERE tgname = 'users_person_link_guard' AND NOT tgisinternal")" != "1" ]]; then
  echo "FAIL: trigger users_person_link_guard is missing after restore" >&2; exit 1
fi
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_indexes WHERE indexname = 'users_person_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX%'")" != "1" ]]; then
  echo "FAIL: the unique account-link index is missing after restore" >&2; exit 1
fi
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_enum WHERE enumtypid = 'grant_revocation_reason'::regtype AND enumlabel = 'ACCOUNT_UNLINKED'")" != "1" ]]; then
  echo "FAIL: the ACCOUNT_UNLINKED revocation reason is missing after restore" >&2; exit 1
fi
echo "PASS: account links unique and guarded; ACCOUNT_UNLINKED present"
# Supervision and oversight stay undeletable and guarded after a restore (Phase 2, Batch 2.7).
for table in supervision_relationships program_oversight; do
  if psql "$TARGET_URL" -qXc "TRUNCATE $table CASCADE" >/dev/null 2>&1; then
    echo "FAIL: $table accepted a TRUNCATE after restore" >&2; exit 1
  fi
done
for trigger in supervision_relationships_guard program_oversight_guard assignments_supervision_guard; do
  if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_trigger WHERE tgname = '$trigger' AND NOT tgisinternal")" != "1" ]]; then
    echo "FAIL: trigger $trigger is missing after restore" >&2; exit 1
  fi
done
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_constraint WHERE conname IN ('supervision_target_check', 'supervision_not_self_check')")" != "2" ]]; then
  echo "FAIL: a supervision constraint is missing after restore" >&2; exit 1
fi
echo "PASS: supervision and oversight undeletable; self, cycle and containment guards present"
# Documents and qualifications (Phase 2, Batch 2.10; TRUNCATE guards Batch 2.13): undeletable,
# append-only history, guards present, and the metadata consistent after a restore.
for table in document_categories qualification_types eligibility_requirements \
  document_storage_objects workforce_documents workforce_document_versions document_verifications \
  person_qualifications person_qualification_revisions qualification_verifications qualification_evidence; do
  # Refused by the guard itself (its message), not by any other error such as a lost connection.
  OUT="$(psql "$TARGET_URL" -qXc "TRUNCATE $table CASCADE" 2>&1 || true)"
  if ! grep -qE "never deleted|append-only" <<<"$OUT"; then
    echo "FAIL: $table TRUNCATE was not refused by its guard after restore: $OUT" >&2; exit 1
  fi
done
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM document_verifications")" == "0" ]]; then
  echo "NOTE: document_verifications is empty; its UPDATE guard was not exercised (presence checked below)"
else
  OUT="$(psql "$TARGET_URL" -qXc "UPDATE document_verifications SET note = 'x' WHERE id IN (SELECT id FROM document_verifications LIMIT 1)" 2>&1 || true)"
  if ! grep -q "append-only" <<<"$OUT"; then
    echo "FAIL: document_verifications accepted an UPDATE after restore: $OUT" >&2; exit 1
  fi
fi
for trigger in workforce_document_versions_insert_guard workforce_document_versions_update_guard \
  document_verifications_guard qualification_verifications_guard qualification_evidence_guard \
  workforce_documents_versions_counted person_qualifications_revision_recorded document_storage_objects_guard; do
  if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_trigger WHERE tgname = '$trigger' AND NOT tgisinternal")" != "1" ]]; then
    echo "FAIL: trigger $trigger is missing after restore" >&2; exit 1
  fi
done
INCONSISTENT="$(psql "$TARGET_URL" -qAtX <<'SQL'
SELECT
  (SELECT count(*) FROM workforce_documents d
     WHERE d.version_count <> (SELECT coalesce(max(v.version_number), 0) FROM workforce_document_versions v WHERE v.document_id = d.id))
+ (SELECT count(*) FROM workforce_document_versions v JOIN document_storage_objects o ON o.id = v.storage_object_id
     WHERE o.state <> 'COMMITTED' OR o.sha256 <> v.sha256 OR o.size_bytes <> v.size_bytes)
+ (SELECT count(*) FROM workforce_document_versions v JOIN workforce_documents d ON d.id = v.document_id
     WHERE d.person_id <> v.person_id)
+ (SELECT count(*) FROM person_qualifications q
     WHERE NOT EXISTS (SELECT 1 FROM person_qualification_revisions r WHERE r.qualification_id = q.id AND r.version = q.version));
SQL
)"
if [[ "$INCONSISTENT" != "0" ]]; then
  echo "FAIL: $INCONSISTENT inconsistent document or qualification metadata rows after restore" >&2; exit 1
fi
echo "PASS: documents and qualifications undeletable, history append-only, guards present, metadata consistent"
echo "NOTE: this dump holds document METADATA only. File contents live in the configured document"
echo "      store (Google Drive in production) and need their own backup; after a real restore run"
echo "      the documents reconciliation (docs/BACKUP-RECOVERY.md) against that store."

# Core scheduling (Phase 3, Batch 3.1A; R10.6 T9 restore audit): undeletable, history
# append-only, the deferrable exclusion constraints and commit checks present, and the
# invariant audit view empty on the restored data.
for table in schedule_templates shift_occurrences schedule_template_revisions \
  shift_occurrence_revisions schedule_exceptions responsibility_slots responsibility_slot_revisions \
  schedule_publications schedule_publication_items schedule_impact_resolutions \
  overlap_authorizations overlap_authorization_occurrences; do
  OUT="$(psql "$TARGET_URL" -qXc "TRUNCATE $table CASCADE" 2>&1 || true)"
  if ! grep -qE "never deleted|append-only" <<<"$OUT"; then
    echo "FAIL: $table TRUNCATE was not refused by its guard after restore: $OUT" >&2; exit 1
  fi
done
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_constraint WHERE contype = 'x' AND condeferrable AND condeferred AND conname IN ('shift_occurrences_assignment_no_overlap', 'shift_occurrences_published_no_overlap')")" != "2" ]]; then
  echo "FAIL: a deferrable schedule exclusion constraint is missing after restore" >&2; exit 1
fi
# Batch 3.1B: I8 (one live slot per key) and I9 (one live duty per assignment per slot).
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_constraint WHERE contype = 'x' AND conname IN ('responsibility_slots_key', 'shift_occurrences_slot_assignment_key')")" != "2" ]]; then
  echo "FAIL: a responsibility-slot constraint (I8/I9) is missing after restore" >&2; exit 1
fi
for trigger in shift_occurrences_guard schedule_templates_guard shift_occurrences_commit_check \
  schedule_templates_commit_check assignments_schedule_guard responsibility_slots_guard \
  responsibility_slots_commit_check shift_occurrences_slot_check \
  schedule_publications_append_only schedule_publication_items_append_only \
  schedule_impact_resolutions_append_only overlap_authorizations_guard \
  overlap_authorizations_no_delete overlap_authorizations_commit_check \
  overlap_authorization_occurrences_guard overlap_authorization_occurrences_append_only \
  eligibility_requirements_enforcement_guard scheduling_settings_guard \
  scheduling_settings_no_delete scheduling_settings_no_truncate; do
  if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_trigger WHERE tgname = '$trigger' AND NOT tgisinternal")" != "1" ]]; then
    echo "FAIL: trigger $trigger is missing after restore" >&2; exit 1
  fi
done
VIOLATIONS="$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM schedule_invariant_violations")"
if [[ "$VIOLATIONS" != "0" ]]; then
  echo "FAIL: schedule_invariant_violations reports $VIOLATIONS row(s) after restore" >&2; exit 1
fi
# Batch 3.3: one ACTIVE STANDING per pair (O4) and non-overlapping ACTIVE TEMPORARY ranges.
if [[ "$(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_constraint WHERE conname = 'overlap_authorizations_temporary_key'") + $(psql "$TARGET_URL" -qAtXc "SELECT count(*) FROM pg_indexes WHERE indexname = 'overlap_authorizations_standing_key'")" != "1 + 1" ]]; then
  echo "FAIL: an overlap authorization duplicate guard (O4) is missing after restore" >&2; exit 1
fi
# Batch 3.4A: the one-way eligibility setting survives and is still guarded.
OUT="$(psql "$TARGET_URL" -qXc "DELETE FROM scheduling_settings" 2>&1 || true)"
if ! grep -q "never deleted" <<<"$OUT"; then
  echo "FAIL: scheduling_settings DELETE was not refused after restore: $OUT" >&2; exit 1
fi
echo "PASS: schedules, slots, publications and overlap authorizations undeletable, history append-only, I1/I2/I8/I9 present, invariant view empty (T9)"

# --- PR-2: attendance, kiosk and PIN guards (Phase 4). ---
# Every guard trigger of the attendance, kiosk and PIN tables must exist on its own table and
# be enabled. This list is explicit (not derived from the source), so a source that had
# already lost a guard cannot pass either.
REQUIRED_TRIGGERS="
attendance_policies:attendance_policies_no_delete attendance_policies:attendance_policies_no_truncate
attendance_policies:attendance_policies_guard
attendance_policy_revisions:attendance_policy_revisions_no_delete attendance_policy_revisions:attendance_policy_revisions_no_truncate
attendance_policy_revisions:attendance_policy_revisions_guard attendance_policy_revisions:attendance_policy_revisions_insert_guard
attendance_policy_revisions:attendance_policy_revisions_commit_check attendance_policy_revisions:attendance_policy_revisions_evidence_check
attendance_policy_bindings:attendance_policy_bindings_no_delete attendance_policy_bindings:attendance_policy_bindings_no_truncate
attendance_policy_bindings:attendance_policy_bindings_guard attendance_policy_bindings:attendance_policy_bindings_insert_guard
attendance_policy_bindings:attendance_policy_bindings_commit_check
assignment_context_history:assignment_context_history_no_delete assignment_context_history:assignment_context_history_no_truncate
assignment_context_history:assignment_context_history_insert_guard assignment_context_history:assignment_context_history_update_guard
assignment_context_history:assignment_context_history_commit_check
assignments:assignments_context_created assignments:assignments_context_transition
assignments:assignments_context_commit_check assignments:assignments_position_revision_guard
kiosk_devices:kiosk_devices_guard kiosk_devices:kiosk_devices_no_delete kiosk_devices:kiosk_devices_no_truncate
kiosk_nonces:kiosk_nonces_no_update
attendance_number_reservations:attendance_number_reservations_guard
attendance_number_reservations:attendance_number_reservations_no_delete
attendance_number_reservations:attendance_number_reservations_no_truncate
attendance_identities:attendance_identities_guard attendance_identities:attendance_identities_no_delete
attendance_identities:attendance_identities_no_truncate
kiosk_interaction_tokens:kiosk_interaction_tokens_guard
kiosk_auth_attempts:kiosk_auth_attempts_guard kiosk_auth_attempts:kiosk_auth_attempts_no_truncate
kiosk_security_events:kiosk_security_events_append_only kiosk_security_events:kiosk_security_events_no_truncate
attendance_events:attendance_events_insert_guard attendance_events:attendance_events_append_only
attendance_events:attendance_events_no_truncate attendance_events:attendance_events_b_manual_self_entry
attendance_events:attendance_events_a_chain_lock attendance_events:attendance_events_reconstruction_check
timed_sessions:timed_sessions_guard timed_sessions:timed_sessions_no_delete timed_sessions:timed_sessions_no_truncate
timed_sessions:timed_sessions_a_person_lock timed_sessions:timed_sessions_reconstruction_check
session_breaks:session_breaks_guard session_breaks:session_breaks_no_delete session_breaks:session_breaks_no_truncate
session_breaks:session_breaks_a_person_lock session_breaks:session_breaks_reconstruction_check
session_breaks:session_breaks_auto_close_check
attendance_exceptions:attendance_exceptions_guard attendance_exceptions:attendance_exceptions_no_delete
attendance_exceptions:attendance_exceptions_no_truncate attendance_exceptions:attendance_exceptions_a_person_lock
attendance_exceptions:attendance_exceptions_reconstruction_check
attendance_exceptions:attendance_exceptions_approval_invalidation_insert
attendance_exceptions:attendance_exceptions_approval_invalidation_update
attendance_recompute_requests:attendance_recompute_requests_guard
attendance_recompute_requests:attendance_recompute_requests_no_delete
attendance_recompute_requests:attendance_recompute_requests_no_truncate
attendance_request_keys:attendance_request_keys_guard attendance_request_keys:attendance_request_keys_no_truncate
attendance_days:attendance_days_no_delete attendance_days:attendance_days_no_truncate
presence_confirmations:presence_confirmations_guard presence_confirmations:presence_confirmations_no_delete
presence_confirmations:presence_confirmations_no_truncate
attendance_job_watermarks:attendance_job_watermarks_guard attendance_job_watermarks:attendance_job_watermarks_no_delete
attendance_job_watermarks:attendance_job_watermarks_no_truncate
attendance_allocations:attendance_allocations_guard attendance_allocations:attendance_allocations_no_truncate
attendance_allocations:attendance_allocations_decided_overlap_check
attendance_day_assignments:attendance_day_assignments_guard attendance_day_assignments:attendance_day_assignments_no_truncate
attendance_day_assignments:attendance_day_assignments_approval_invalidation
attendance_correction_requests:attendance_correction_requests_guard
attendance_correction_requests:attendance_correction_requests_no_delete
attendance_correction_requests:attendance_correction_requests_no_truncate
attendance_correction_requests:attendance_correction_requests_reconstruction_check
user_person_link_history:user_person_link_history_append_only user_person_link_history:user_person_link_history_no_truncate
users:users_person_link_history users:users_id_immutable persons:persons_id_immutable
audit_events:audit_events_xid_stamp
attendance_approvals:attendance_approvals_guard attendance_approvals:attendance_approvals_no_truncate
attendance_approvals:attendance_approvals_history
attendance_approval_revisions:attendance_approval_revisions_guard
attendance_approval_revisions:attendance_approval_revisions_no_truncate
attendance_recalculations:attendance_recalculations_immutable attendance_recalculations:attendance_recalculations_no_truncate
attendance_recalculations:attendance_recalculations_insert_guard attendance_recalculations:attendance_recalculations_commit_check
attendance_recalculation_days:attendance_recalculation_days_immutable
attendance_recalculation_days:attendance_recalculation_days_no_truncate
attendance_recalculation_days:attendance_recalculation_days_insert_guard
attendance_allocation_decisions:attendance_allocation_decisions_immutable
attendance_allocation_decisions:attendance_allocation_decisions_no_truncate
attendance_allocation_decisions:attendance_allocation_decisions_guard
"
REQUIRED_CONSTRAINTS="
timed_sessions:timed_sessions_no_overlap:x session_breaks:session_breaks_no_overlap:x
attendance_policy_revisions:attendance_policy_revisions_no_overlap:x
attendance_policy_bindings:attendance_policy_bindings_no_overlap:x
assignment_context_history:assignment_context_history_no_overlap:x
attendance_events:attendance_events_chain_time_check:c attendance_days:attendance_days_derivation_check:c
attendance_events:attendance_events_person_id_fkey:f attendance_events:attendance_events_device_id_fkey:f
attendance_events:attendance_events_supersedes_event_id_fkey:f attendance_events:attendance_events_occurrence_id_fkey:f
attendance_identities:attendance_identities_number_fkey:f attendance_identities:attendance_identities_person_id_fkey:f
attendance_allocations:attendance_allocations_session_id_fkey:f attendance_allocations:attendance_allocations_decision_fkey:f
attendance_approvals:attendance_approvals_day_fkey:f attendance_approval_revisions:attendance_approval_revisions_approval_id_fkey:f
attendance_correction_requests:attendance_correction_requests_result_event_id_fkey:f
attendance_allocation_decisions:attendance_allocation_decisions_session_id_fkey:f
audit_events:audit_events_actor_device_id_fkey:f
"
REQUIRED_INDEXES="
attendance_identities:attendance_identities_number_key attendance_number_reservations:attendance_number_reservations_live_key
attendance_number_reservations:attendance_number_reservations_number_person_key
kiosk_devices:kiosk_devices_name_key kiosk_devices:kiosk_devices_enrollment_code_key
kiosk_devices:kiosk_devices_rotation_code_key kiosk_devices:kiosk_devices_public_key_key
timed_sessions:timed_sessions_start_event_key timed_sessions:timed_sessions_end_event_key
timed_sessions:timed_sessions_unresolved_event_key notifications:notifications_kiosk_event_recipient_key
"
MISSING="$(psql "$TARGET_URL" -qAtX -v ON_ERROR_STOP=1 <<SQL
SELECT string_agg(r.item, ' ' ORDER BY r.item) FROM (
  SELECT 'trigger:' || x AS item FROM unnest(string_to_array(trim(regexp_replace('$REQUIRED_TRIGGERS', '\s+', ' ', 'g')), ' ')) x
   WHERE NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
                       AND t.tgrelid = to_regclass('public.' || split_part(x, ':', 1))
                       AND t.tgname = split_part(x, ':', 2))
  UNION ALL
  SELECT 'constraint:' || x FROM unnest(string_to_array(trim(regexp_replace('$REQUIRED_CONSTRAINTS', '\s+', ' ', 'g')), ' ')) x
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('public.' || split_part(x, ':', 1))
                       AND c.conname = split_part(x, ':', 2) AND c.contype::text = split_part(x, ':', 3) AND c.convalidated)
  UNION ALL
  SELECT 'index:' || x FROM unnest(string_to_array(trim(regexp_replace('$REQUIRED_INDEXES', '\s+', ' ', 'g')), ' ')) x
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                      WHERE i.indrelid = to_regclass('public.' || split_part(x, ':', 1))
                        AND c.relname = split_part(x, ':', 2) AND i.indisunique AND i.indisvalid)
  UNION ALL
  SELECT 'view:attendance_invariant_violations' WHERE to_regclass('public.attendance_invariant_violations') IS NULL
) r;
SQL
)" || fail "the attendance guard inventory could not be read after restore"
[[ -z "$MISSING" ]] || fail "missing, disabled or invalid attendance/kiosk/PIN objects after restore: $MISSING"
echo "PASS: $(wc -w <<<"$REQUIRED_TRIGGERS") attendance, kiosk and PIN triggers present and enabled; exclusion, check and foreign-key constraints and unique indexes present"

ATT_VIOLATIONS="$(psql "$TARGET_URL" -qAtXc "SELECT count(*) || CASE WHEN count(*) > 0 THEN ' (' || string_agg(DISTINCT invariant, ',') || ')' ELSE '' END FROM attendance_invariant_violations")" \
  || fail "attendance_invariant_violations could not be read after restore"
[[ "$ATT_VIOLATIONS" == "0" ]] || fail "attendance_invariant_violations reports $ATT_VIOLATIONS row(s) after restore"
echo "PASS: attendance_invariant_violations is empty (AI, ACX, K1-K5, T1-T5, P1-P2, D1-D3)"

# Append-only probes. Each statement runs in its own subtransaction inside one transaction that
# is always rolled back, so the restored data is never changed even if a guard is missing.
# A probe passes only when a guard trigger function on the table raised the refusal
# ("PL/pgSQL function <guard>() ... at RAISE"); any other error (missing table, lost
# connection, syntax) or an accepted statement fails the rehearsal.
#   T = TRUNCATE ... CASCADE (statement guard: runs on an empty table too)
#   D = DELETE one row; U = no-op UPDATE of one row (append-only tables); either may name the
#       rows it may pick with WHERE ... (an expired kiosk request key may be deleted, P4-D24,
#       so only an unexpired one is probed);
#   S = a forbidden change to one row, given as SET ... [WHERE ...]
PROBES="
attendance_events|T|
attendance_events|D|
attendance_events|U|
timed_sessions|T|
timed_sessions|D|
session_breaks|T|
session_breaks|D|
attendance_exceptions|T|
attendance_exceptions|D|
attendance_recompute_requests|T|
attendance_recompute_requests|D|
attendance_request_keys|T|
attendance_request_keys|D|WHERE expires_at > now()
attendance_request_keys|U|
attendance_days|T|
attendance_days|D|
attendance_allocations|T|
attendance_allocations|D|
attendance_allocations|U|
attendance_day_assignments|T|
attendance_day_assignments|D|
presence_confirmations|T|
presence_confirmations|D|
attendance_job_watermarks|T|
attendance_job_watermarks|D|
attendance_correction_requests|T|
attendance_correction_requests|D|
user_person_link_history|T|
user_person_link_history|D|
user_person_link_history|U|
attendance_approvals|T|
attendance_approvals|D|
attendance_approval_revisions|T|
attendance_approval_revisions|D|
attendance_approval_revisions|U|
attendance_recalculations|T|
attendance_recalculations|D|
attendance_recalculations|U|
attendance_recalculation_days|T|
attendance_recalculation_days|D|
attendance_recalculation_days|U|
attendance_allocation_decisions|T|
attendance_allocation_decisions|D|
attendance_allocation_decisions|U|
attendance_policies|T|
attendance_policies|D|
attendance_policy_revisions|T|
attendance_policy_revisions|D|
attendance_policy_bindings|T|
attendance_policy_bindings|D|
assignment_context_history|T|
assignment_context_history|D|
kiosk_devices|T|
kiosk_devices|D|
kiosk_nonces|U|
kiosk_auth_attempts|T|
kiosk_auth_attempts|D|
kiosk_auth_attempts|U|
kiosk_security_events|T|
kiosk_security_events|D|
kiosk_security_events|U|
attendance_number_reservations|T|
attendance_number_reservations|D|
attendance_number_reservations|S|SET reserved_at = reserved_at - interval '1 second'
attendance_identities|T|
attendance_identities|D|
attendance_identities|S|SET created_at = created_at - interval '1 second'
attendance_identities|S|SET pin_hash = NULL WHERE pin_hash IS NOT NULL
attendance_identities|S|SET pin_version = pin_version - 1 WHERE pin_version > 0
"
PROBE_ROWS=""
while IFS='|' read -r table kind change; do
  [[ -n "$table" ]] || continue
  PROBE_ROWS+="$(printf "('%s','%s',%s)," "$table" "$kind" "\$q\$${change}\$q\$")"
done <<<"$PROBES"
PROBE_RESULTS="$(psql "$TARGET_URL" -qAtX -v ON_ERROR_STOP=1 <<SQL
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL client_min_messages = warning;
CREATE TEMP TABLE pr2_probe_results (n int, label text, outcome text) ON COMMIT DROP;
DO \$probe\$
DECLARE
  p record; i int := 0; rows bigint; filter text; stmt text; has_rows boolean;
  state text; msg text; ctx text; fn text;
BEGIN
  FOR p IN SELECT * FROM (VALUES ${PROBE_ROWS%,}) v(tbl, kind, change) LOOP
    i := i + 1;
    filter := coalesce(nullif(substring(p.change FROM '(?i)(?:^|\s)where\s(.*)\$'), ''), 'true');
    IF p.kind <> 'T' THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE %s)', p.tbl, filter) INTO has_rows;
      IF NOT has_rows THEN
        INSERT INTO pr2_probe_results VALUES (i, p.tbl || ' ' || p.kind || ' ' || p.change, 'EMPTY');
        CONTINUE;
      END IF;
    END IF;
    stmt := CASE p.kind
      WHEN 'T' THEN format('TRUNCATE %I CASCADE', p.tbl)
      WHEN 'D' THEN format('DELETE FROM %I WHERE ctid = (SELECT ctid FROM %I WHERE %s LIMIT 1)', p.tbl, p.tbl, filter)
      WHEN 'U' THEN format('UPDATE %I SET %I = %I WHERE ctid = (SELECT ctid FROM %I WHERE %s LIMIT 1)', p.tbl,
                           (SELECT attname FROM pg_attribute WHERE attrelid = to_regclass('public.' || p.tbl) AND attnum > 0 AND NOT attisdropped ORDER BY attnum LIMIT 1),
                           (SELECT attname FROM pg_attribute WHERE attrelid = to_regclass('public.' || p.tbl) AND attnum > 0 AND NOT attisdropped ORDER BY attnum LIMIT 1),
                           p.tbl, filter)
      WHEN 'S' THEN format('UPDATE %I %s AND ctid = (SELECT ctid FROM %I WHERE %s LIMIT 1)', p.tbl,
                           regexp_replace(p.change, '(?i)\swhere\s.*\$', '') || ' WHERE true', p.tbl, filter)
    END;
    BEGIN
      EXECUTE stmt;
      GET DIAGNOSTICS rows = ROW_COUNT;
      RAISE EXCEPTION USING ERRCODE = 'PX001', MESSAGE = rows::text;
    EXCEPTION
      WHEN SQLSTATE 'PX001' THEN
        INSERT INTO pr2_probe_results VALUES (i, p.tbl || ' ' || p.kind || ' ' || p.change, 'ACCEPTED rows=' || SQLERRM);
      WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, msg = MESSAGE_TEXT, ctx = PG_EXCEPTION_CONTEXT;
        fn := substring(ctx FROM 'PL/pgSQL function ([a-z_0-9]+)\(\) line [0-9]+ at RAISE');
        INSERT INTO pr2_probe_results VALUES (i, p.tbl || ' ' || p.kind || ' ' || p.change,
          CASE WHEN fn IS NOT NULL THEN 'REFUSED by ' || fn ELSE 'ERROR ' || state || ': ' || msg END);
    END;
  END LOOP;
END
\$probe\$;
SELECT label || ' => ' || outcome FROM pr2_probe_results ORDER BY n;
ROLLBACK;
SQL
)" || fail "the attendance append-only probes could not run after restore"
PROBE_COUNT="$(grep -c '=> ' <<<"$PROBE_RESULTS" || true)"
EXPECTED_PROBES="$(grep -c '|' <<<"$PROBES")"
[[ "$PROBE_COUNT" == "$EXPECTED_PROBES" ]] || fail "only $PROBE_COUNT of $EXPECTED_PROBES attendance probes reported"
if grep -qE '=> (ACCEPTED|ERROR)' <<<"$PROBE_RESULTS"; then
  echo "FAIL: attendance, kiosk or PIN guards did not refuse after restore:" >&2
  grep -E '=> (ACCEPTED|ERROR)' <<<"$PROBE_RESULTS" >&2
  exit 1
fi
echo "--- attendance, kiosk and PIN probes ---"
echo "$PROBE_RESULTS"
# Core evidence: the clock, session, exception, approval, kiosk and PIN tables every real
# attendance day produces. A row-level probe on one of these with no row fails the run unless
# --allow-empty-attendance is given (then the run is not attendance evidence). Other tables
# (presence, corrections, recalculations, allocation decisions, outstanding nonces) exist only
# when those features were used; their unexercised probes are listed, never hidden.
CORE_TABLES=" attendance_events timed_sessions attendance_exceptions attendance_recompute_requests
  attendance_days attendance_allocations attendance_day_assignments attendance_approvals
  attendance_approval_revisions user_person_link_history attendance_policies
  attendance_policy_revisions attendance_policy_bindings assignment_context_history kiosk_devices
  kiosk_auth_attempts kiosk_security_events attendance_number_reservations attendance_identities "
CORE_TABLES="$(tr -s ' \n' '  ' <<<"$CORE_TABLES") "
CORE_EMPTY=""
OTHER_EMPTY=""
while IFS= read -r line; do
  [[ "$line" == *"=> EMPTY" ]] || continue
  if [[ "$CORE_TABLES" == *" ${line%% *} "* ]]; then CORE_EMPTY+="      $line"$'\n'; else OTHER_EMPTY+="      $line"$'\n'; fi
done <<<"$PROBE_RESULTS"
if [[ -n "$OTHER_EMPTY" ]]; then
  echo "NOTE: not exercised here (the feature left no row in this data set; exercised on other data sets):"
  printf '%s' "$OTHER_EMPTY"
fi
if [[ -n "$CORE_EMPTY" ]]; then
  if ((ALLOW_EMPTY)); then
    echo "NOTE: core attendance probes not exercised (--allow-empty-attendance):"
    printf '%s' "$CORE_EMPTY"
    echo "      This run is NOT attendance backup evidence; use a database with synthetic attendance data."
  else
    echo "FAIL: core attendance probes had no row to probe:" >&2
    printf '%s' "$CORE_EMPTY" >&2
    echo "      Populate the source with synthetic attendance, kiosk and PIN data (docs/BACKUP-RECOVERY.md)," >&2
    echo "      or pass --allow-empty-attendance for a run that is not attendance evidence." >&2
    exit 1
  fi
fi
REFUSED="$(grep -c '=> REFUSED by ' <<<"$PROBE_RESULTS" || true)"
echo "PASS: $REFUSED of $PROBE_COUNT attendance, kiosk and PIN probes refused by their guards (TRUNCATE, DELETE, UPDATE, PIN and number changes); all rolled back"
[[ "$(psql "$TARGET_URL" -qAtX -c "SELECT md5(string_agg(h, '' ORDER BY h)) FROM (SELECT md5(x::text) AS h FROM attendance_identities x) r")" \
  == "$(psql "$SOURCE_URL" -qAtX -c "SELECT md5(string_agg(h, '' ORDER BY h)) FROM (SELECT md5(x::text) AS h FROM attendance_identities x) r")" ]] \
  || fail "the PIN identities changed during the probes"

# The restored schema matches the Prisma schema (no drift).
(cd "$ROOT/apps/api" && DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate diff \
  --from-config-datasource --to-schema prisma/schema.prisma --exit-code >/dev/null)
echo "PASS: no schema drift on the restored database"
(cd "$ROOT/apps/api" && DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate status >/dev/null)
echo "PASS: prisma migrate status reports the restored database up to date"
if [[ "$MODE" == full ]]; then
  echo "Rehearsal complete; the restored database and the dump file are being removed."
else
  echo "Verification complete (verify-only; nothing was created or dropped)."
fi
