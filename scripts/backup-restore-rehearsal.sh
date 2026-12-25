#!/usr/bin/env bash
# Backup/restore rehearsal on DISPOSABLE local databases only (docs/BACKUP-RECOVERY.md).
#
#   REHEARSAL_SOURCE_URL=<url> scripts/backup-restore-rehearsal.sh [--allow-empty-attendance]
#   REHEARSAL_SOURCE_URL=<url> REHEARSAL_RESTORED_URL=<url> \
#     scripts/backup-restore-rehearsal.sh [--allow-empty-attendance] --verify-only
#   REHEARSAL_SOURCE_URL=<url> scripts/backup-restore-rehearsal.sh --print-guard-pins
#
# A URL may also be given as an argument if it carries NO password (process arguments are
# visible to every user of the machine); one with a password is refused there.
#
# Exit status: 0 the rehearsal passed and is evidence for this data set (EVIDENCE: COMPLETE),
# or, with --verify-only, the checks passed but no dump or restore took place (EVIDENCE:
# VERIFY-ONLY: NOT backup or restore evidence); 1 it failed, or cleanup could not remove
# something this run created; 2 it was refused before any database was changed; 3 it passed
# only as a diagnostic (core attendance probes had no row, --allow-empty-attendance, or pins
# overridden): NOT evidence. 130/143/129 on INT/TERM/HUP.
#
# 1. Refuses anything but a local *_test database, before any database is touched: one strict
#    URL grammar (scripts/lib/rehearsal-common.sh; no query string or fragment), the project
#    guard apps/api/scripts/test-database-guard.ts, refused libpq environment overrides, and
#    the connected database confirmed by name. Connection strings are rebuilt from the parsed
#    parts, so no parameter can redirect a connection.
# 2. Fingerprints the source: migrations, row counts, permission catalogue, role grants,
#    audit events, people, engagements, assignments, supervision, oversight, documents and
#    qualifications metadata, schedules, idempotency keys, constraints and triggers;
#    attendance, kiosk and PIN records without any secret column; the schema catalogue; and an
#    unprinted digest of every row of every table.
# 3. pg_dump (custom format) to a private temporary directory, then pg_restore into a NEW
#    database iok_restore_<run token>_test that this run creates, exactly as a production
#    restore would (but without encryption, which the production procedure adds).
# 4. Fingerprints the restore and compares; checks every pinned trigger and trigger function
#    (scripts/lib/rehearsal-guard-pins.tsv) is present, enabled and unchanged; probes the
#    append-only and undeletable guards inside one transaction that is always rolled back,
#    accepting a refusal only from a guard of the probed table itself; checks both invariant
#    views are empty and that the restored schema matches prisma/schema.prisma.
# 5. Drops only the database this run created (registered and marked with the run token) and
#    deletes the private directory. The source is checked unchanged at the end.
#
# --verify-only compares two existing local *_test databases on one server (no dump, nothing
# created or dropped); scripts/backup-restore-rehearsal-selftest.sh uses it to prove that a
# missing, corrupted or inconsistent restore fails. All probes are rolled back.
#
# Nothing secret is printed: PIN hashes, peppers, enrollment and rotation code hashes, device
# keys, nonces, token hashes, number HMACs, source addresses and security-event details are
# excluded from the printed fingerprint and compared only through the unprinted row digest.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/rehearsal-common.sh
. "$ROOT/scripts/lib/rehearsal-common.sh"

usage() {
  echo "usage: REHEARSAL_SOURCE_URL=<url> $0 [--allow-empty-attendance]" >&2
  echo "       REHEARSAL_SOURCE_URL=<url> REHEARSAL_RESTORED_URL=<url> $0 [--allow-empty-attendance] --verify-only" >&2
  echo "       REHEARSAL_SOURCE_URL=<url> $0 --print-guard-pins" >&2
  exit 2
}

MODE=full
ALLOW_EMPTY=0
ARGS=()
while (($#)); do
  case "$1" in
    --verify-only) MODE=verify; shift ;;
    --print-guard-pins) MODE=pins; shift ;;
    --allow-empty-attendance) ALLOW_EMPTY=1; shift ;;
    --) shift; ARGS+=("$@"); break ;;
    -*) usage ;;
    *) ARGS+=("$1"); shift ;;
  esac
done

# --- Fail-closed target validation: nothing below this block runs for an unsafe target. ---
SOURCE_INPUT="${REHEARSAL_SOURCE_URL:-}"
RESTORED_INPUT="${REHEARSAL_RESTORED_URL:-}"
unset REHEARSAL_SOURCE_URL REHEARSAL_RESTORED_URL
has_password() { local auth="${1#*://}"; auth="${auth%%/*}"; [[ "$auth" == *@* && "${auth%@*}" == *:* ]]; }
for arg in "${ARGS[@]}"; do
  ! has_password "$arg" || rs_refuse "a URL with a password was given as an argument, where every user of this machine can read it; pass it in REHEARSAL_SOURCE_URL / REHEARSAL_RESTORED_URL."
done
case "$MODE" in
  full|pins) ((${#ARGS[@]} <= 1)) || usage
     [[ -z "$RESTORED_INPUT" ]] || rs_refuse "REHEARSAL_RESTORED_URL is only used with --verify-only." ;;
  verify) ((${#ARGS[@]} <= 2)) || usage ;;
esac
if ((${#ARGS[@]} >= 1)); then
  [[ -z "$SOURCE_INPUT" ]] || rs_refuse "the source URL was given both as an argument and in REHEARSAL_SOURCE_URL."
  SOURCE_INPUT="${ARGS[0]}"
fi
if ((${#ARGS[@]} == 2)); then
  [[ -z "$RESTORED_INPUT" ]] || rs_refuse "the restored URL was given both as an argument and in REHEARSAL_RESTORED_URL."
  RESTORED_INPUT="${ARGS[1]}"
fi
[[ -n "$SOURCE_INPUT" ]] || usage
[[ "$MODE" != verify || -n "$RESTORED_INPUT" ]] || usage
((ALLOW_EMPTY == 0)) || [[ "$MODE" != pins ]] || usage

rs_check_env
rs_check_dotenv "$ROOT/apps/api/.env"
rs_require_tools node psql
[[ "$MODE" != full ]] || rs_require_tools pg_dump pg_restore
[[ "$MODE" == pins ]] || rs_require_tools pnpm
rs_parse_url SRC "source" "$SOURCE_INPUT"
SOURCE_DB="$SRC_DB"
if [[ "$MODE" == verify ]]; then
  rs_parse_url RST "restored" "$RESTORED_INPUT"
  rs_same_server SRC RST || rs_refuse "the restored database is not on the source's server (host, port and user must match)."
  TARGET_DB="$RST_DB"
  [[ "$TARGET_DB" != "$SOURCE_DB" ]] || rs_refuse "the source and the restored database are the same database."
fi
unset SOURCE_INPUT RESTORED_INPUT

WORK=""
cleanup() {
  rs_drop_owned
  rs_drop_owned_roles
  [[ -z "$WORK" ]] || rm -rf -- "$WORK"
}
rs_install_traps cleanup
WORK="$(rs_private_dir)"
rs_passfile_init "$WORK"
rs_passfile_add SRC "$SOURCE_DB"
rs_passfile_add SRC postgres
SOURCE_URL="$(rs_url SRC "$SOURCE_DB")"
ADMIN_URL="$(rs_url SRC postgres)"
rs_owner_init "$WORK" "$ADMIN_URL"
if [[ "$MODE" == full ]]; then
  TARGET_DB="iok_restore_${RS_TOKEN}_test"
  [[ "$TARGET_DB" != "$SOURCE_DB" ]] || rs_refuse "the source and the restore target are the same database."
  rs_passfile_add SRC "$TARGET_DB"
  TARGET_URL="$(rs_url SRC "$TARGET_DB")"
elif [[ "$MODE" == verify ]]; then
  rs_passfile_add RST "$TARGET_DB"
  TARGET_URL="$(rs_url RST "$TARGET_DB")"
fi

rs_connected "$SOURCE_URL" "$SOURCE_DB" || rs_refuse "the source could not be reached, or the server answered for another database than $SOURCE_DB."
if [[ "$MODE" == full ]]; then
  rs_require_dump_version "$SOURCE_URL"
  DUMP="$WORK/iok-hrms.dump"
elif [[ "$MODE" == verify ]]; then
  rs_connected "$TARGET_URL" "$TARGET_DB" || rs_refuse "the restored database could not be reached, or the server answered for another database than $TARGET_DB."
fi

# Deterministic output for every fingerprint session.
SESSION_SETTINGS="SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres';
SET extra_float_digits = 1; SET bytea_output = 'hex'; SET search_path TO public;"

# --- Pinned triggers and trigger functions (review finding M1). ---
# Every non-internal trigger of the migrated schema, with its table, trigger function, type bits
# (timing, events, level) and the md5 of pg_get_triggerdef (which also covers any WHEN clause);
# and the md5 of pg_get_functiondef of every trigger function. Explicit, not derived from the
# source, so a source that had already lost or weakened a guard cannot pass either.
PINS_FILE="$ROOT/scripts/lib/rehearsal-guard-pins.tsv"
# Self-test hook: REHEARSAL_GUARD_PINS_FILE replaces the pins (to prove the probes catch a
# defect on their own). A run that uses it is never evidence: it ends with exit 3 at best.
PINS_OVERRIDDEN=0
if [[ -n "${REHEARSAL_GUARD_PINS_FILE:-}" ]]; then
  PINS_FILE="$REHEARSAL_GUARD_PINS_FILE"; PINS_OVERRIDDEN=1
fi
PINS_SQL="$SESSION_SETTINGS
SELECT 'trigger' || E'\t' || c.relname || E'\t' || t.tgname || E'\t' || p.proname || E'\t' || t.tgtype || E'\t' || md5(pg_get_triggerdef(t.oid))
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace ORDER BY c.relname, t.tgname;
SELECT 'function' || E'\t' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' || E'\t' || md5(pg_get_functiondef(p.oid))
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
 ORDER BY p.proname, oidvectortypes(p.proargtypes);
SELECT 'view' || E'\t' || c.relname || E'\t' || md5(pg_get_viewdef(c.oid))
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm') ORDER BY c.relname;"
if [[ "$MODE" == pins ]]; then
  echo "# Generated by: REHEARSAL_SOURCE_URL=<migrated local *_test database> scripts/backup-restore-rehearsal.sh --print-guard-pins"
  echo "# Regenerate after a migration that adds or changes a trigger, a function or a view, and review the diff."
  echo "# trigger<TAB>table<TAB>name<TAB>function<TAB>tgtype<TAB>md5(pg_get_triggerdef)   function<TAB>name(argument types)<TAB>md5(pg_get_functiondef)   view<TAB>name<TAB>md5(pg_get_viewdef)"
  psql "$SOURCE_URL" -qAtX -v ON_ERROR_STOP=1 <<<"$PINS_SQL" || rs_fail "the guard pins could not be read"
  exit 0
fi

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
# Exact definitions, compared after scripts/lib/catalogue-canonical.mjs, which undoes only the
# two re-deparsings a same-version dump and restore is measured to produce (a varchar list in
# a CHECK constraint, and a nested conjunction); parentheses, white space, casts, operators and
# literals otherwise count exactly as printed. Definitions are escaped (\\ \n \t) onto one line.
CAT_CATEGORIES=(schemas relations types columns constraints foreign_keys indexes triggers views rules functions enums policies extensions sequences event_triggers)
CATALOGUE_SQL="$SESSION_SETTINGS
$(cat <<'SQL'
SELECT 'schemas' || E'\t' || nspname || E'\t' || '-' FROM pg_namespace
 WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema';
SELECT 'relations' || E'\t' || c.relname || E'\t' || c.relkind::text || ':' || c.relpersistence::text || ':' || c.relrowsecurity || ':' || c.relforcerowsecurity || ':' || c.relispartition
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind::text IN ('r', 'p', 'v', 'm', 'S', 'f', 'c');
SELECT 'types' || E'\t' || t.typname || E'\t' || t.typtype::text || ':' || format_type(t.oid, NULL) || ':' || coalesce(format_type(nullif(t.typbasetype, 0), t.typtypmod), '-') || ':' || t.typnotnull || ':' || coalesce(replace(replace(replace(t.typdefault, '\', '\\'), E'\n', '\n'), E'\t', '\t'), '-')
  FROM pg_type t LEFT JOIN pg_class c ON c.oid = t.typrelid
 WHERE t.typnamespace = 'public'::regnamespace AND t.typelem = 0 AND (t.typrelid = 0 OR c.relkind::text = 'c');
SELECT 'columns' || E'\t' || c.relname || '.' || a.attname || E'\t' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || a.attnum || ':'
       || coalesce(replace(replace(replace(pg_get_expr(d.adbin, d.adrelid), '\', '\\'), E'\n', '\n'), E'\t', '\t'), '-')
       || ':' || a.attgenerated::text || ':' || a.attidentity::text || ':' || coalesce(nullif(a.attcollation, 0)::regcollation::text, '-')
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind::text IN ('r', 'p', 'v', 'm', 'f', 'c') AND a.attnum > 0 AND NOT a.attisdropped;
SELECT 'constraints' || E'\t' || coalesce(c.conrelid::regclass::text, c.contypid::regtype::text) || '.' || c.conname || E'\t'
       || c.contype::text || ':' || c.condeferrable || c.condeferred || c.convalidated || ':' || c.conislocal || c.connoinherit || ':'
       || replace(replace(replace(pg_get_constraintdef(c.oid), '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_constraint c WHERE c.connamespace = 'public'::regnamespace;
SELECT 'foreign_keys' || E'\t' || c.conrelid::regclass::text || '.' || c.conname || E'\t' || c.confrelid::regclass::text || ':'
       || c.confupdtype::text || c.confdeltype::text || c.confmatchtype::text || ':' || replace(replace(replace(pg_get_constraintdef(c.oid), '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_constraint c WHERE c.connamespace = 'public'::regnamespace AND c.contype::text = 'f';
SELECT 'indexes' || E'\t' || i.relname || E'\t' || x.indisvalid || x.indisready || x.indislive || x.indisunique || x.indisprimary || x.indisexclusion || x.indimmediate || ':'
       || replace(replace(replace(pg_get_indexdef(x.indexrelid), '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid WHERE i.relnamespace = 'public'::regnamespace;
SELECT 'triggers' || E'\t' || t.tgrelid::regclass::text || '.' || t.tgname || E'\t' || t.tgenabled::text || ':'
       || replace(replace(replace(pg_get_triggerdef(t.oid), '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace;
SELECT 'views' || E'\t' || c.relname || E'\t' || c.relkind::text || ':' || replace(replace(replace(pg_get_viewdef(c.oid), '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind::text IN ('v', 'm');
SELECT 'rules' || E'\t' || tablename || '.' || rulename || E'\t' || replace(replace(replace(definition, '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_rules WHERE schemaname = 'public';
SELECT 'functions' || E'\t' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' || E'\t' || p.prokind::text || ':'
       || CASE WHEN p.prokind::text IN ('f', 'p') THEN md5(pg_get_functiondef(p.oid))
               ELSE pg_get_function_result(p.oid) || ':' || md5(coalesce(p.prosrc, '')) END
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace;
SELECT 'enums' || E'\t' || t.typname || '.' || row_number() OVER (PARTITION BY t.oid ORDER BY e.enumsortorder) || E'\t'
       || replace(replace(replace(e.enumlabel, '\', '\\'), E'\n', '\n'), E'\t', '\t')
  FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typnamespace = 'public'::regnamespace;
SELECT 'policies' || E'\t' || tablename || '.' || policyname || E'\t' || permissive || ':' || cmd || ':' || array_to_string(roles, ',') || ':'
       || coalesce(replace(replace(replace(qual, '\', '\\'), E'\n', '\n'), E'\t', '\t'), '-') || ':'
       || coalesce(replace(replace(replace(with_check, '\', '\\'), E'\n', '\n'), E'\t', '\t'), '-')
  FROM pg_policies WHERE schemaname = 'public';
SELECT 'extensions' || E'\t' || extname || E'\t' || extversion || ':' || extnamespace::regnamespace::text FROM pg_extension;
SELECT 'sequences' || E'\t' || sequencename || E'\t' || data_type::text || ':' || start_value || ':' || increment_by || ':' || min_value || ':' || max_value || ':' || cycle || ':' || coalesce(last_value::text, '-')
  FROM pg_sequences WHERE schemaname = 'public';
SELECT 'event_triggers' || E'\t' || evtname || E'\t' || evtevent || ':' || evtenabled::text || ':' || evtfoid::regproc::text || ':' || coalesce(array_to_string(evttags, ','), '-')
  FROM pg_event_trigger;
SQL
)"
# catalogue_fingerprint <url> <details-file>: prints the per-category lines; keeps the
# per-object digests in the details file, to name the objects that differ.
catalogue_fingerprint() {
  psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"$CATALOGUE_SQL" \
    | node "$ROOT/scripts/lib/catalogue-canonical.mjs" "${CAT_CATEGORIES[@]}" >"$2" || return 1
  sed '/^--details--$/,$d' "$2"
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
differing_tables() { # <before> <after>: names only
  diff <(echo "$1") <(echo "$2") | sed -nE 's/^[<>] ([a-z0-9_]+)=.*/\1/p' | sort -u | tr '\n' ' ' || true
}

fail() { rs_fail "$@"; }
q() { psql "$TARGET_URL" -qAtX -v ON_ERROR_STOP=1 <<<"$1"; } # one query on the restored database

echo "Source:  $SOURCE_DB (local)"
BEFORE="$(fingerprint "$SOURCE_URL")" || fail "the source could not be fingerprinted"
BEFORE_ATT="$(attendance_fingerprint "$SOURCE_URL")" || fail "the source attendance, kiosk or PIN tables could not be fingerprinted"
BEFORE_CAT="$(catalogue_fingerprint "$SOURCE_URL" "$WORK/catalogue-source")" || fail "the source catalogue could not be fingerprinted"
TABLE_LIST="$(psql "$SOURCE_URL" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;")"
[[ -n "$TABLE_LIST" ]] || fail "the source has no tables"
# Table names are pasted into SQL as quoted identifiers; anything but a plain lower-case name
# (which this schema always uses) is refused, so a crafted table name cannot inject SQL.
while IFS= read -r table; do
  [[ "$table" =~ ^[a-z_][a-z0-9_]*$ ]] || fail "the source has a table name this script does not accept: ${table//[^a-zA-Z0-9_]/?}"
done <<<"$TABLE_LIST"
BEFORE_ROWS="$(row_digests "$SOURCE_URL")" || fail "the source rows could not be digested"

if [[ "$MODE" == full ]]; then
  echo "Restore target: $TARGET_DB (created by this run; dropped at the end)"
  START=$(date +%s%N)
  pg_dump --format=custom --no-owner --no-privileges --file="$DUMP" "$SOURCE_URL"
  chmod 600 "$DUMP"
  DUMPED=$(date +%s%N)
  # The source must not change while the rehearsal runs: a write between the fingerprint and
  # the dump would otherwise be reported as a restore defect.
  [[ "$(row_digests "$SOURCE_URL")" == "$BEFORE_ROWS" ]] \
    || fail "the source changed during the rehearsal; stop writers and run it again"
  rs_create_db "$TARGET_DB"
  rs_connected "$TARGET_URL" "$TARGET_DB" || fail "the server did not answer for $TARGET_DB"
  pg_restore --no-owner --no-privileges --exit-on-error --dbname="$TARGET_URL" "$DUMP"
  RESTORED=$(date +%s%N)
  echo "Dump:    $(du -h "$DUMP" | cut -f1) in $(( (DUMPED - START) / 1000000 )) ms; restore in $(( (RESTORED - DUMPED) / 1000000 )) ms"
else
  echo "Restored: $TARGET_DB (local, verify-only)"
fi

# Any psql failure here (for example a table missing from the restore) is a failed rehearsal.
AFTER="$(fingerprint "$TARGET_URL")" || fail "the restored database could not be fingerprinted (missing table or column?)"
AFTER_ATT="$(attendance_fingerprint "$TARGET_URL")" || fail "the restored attendance, kiosk or PIN tables could not be fingerprinted"
AFTER_CAT="$(catalogue_fingerprint "$TARGET_URL" "$WORK/catalogue-restored")" || fail "the restored catalogue could not be fingerprinted"
AFTER_ROWS="$(row_digests "$TARGET_URL" 2>/dev/null)" || fail "the restored database is missing at least one source table"
AFTER_TABLES="$(q "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;")" || fail "the restored tables could not be listed"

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
  echo "      objects that differ (or exist on one side only):" >&2
  diff <(sed '1,/^--details--$/d' "$WORK/catalogue-source") <(sed '1,/^--details--$/d' "$WORK/catalogue-restored") \
    | sed -nE 's/^[<>] ([^ ]+) .*/        \1/p' | sort -u >&2 || true
  exit 1
fi
echo "PASS: schemas, relations, types, columns, constraints, foreign keys, indexes, triggers, views, rules, functions, enums, policies, extensions, sequences and event triggers match (exact definitions; two measured restore re-deparsings of constraints canonicalised)"

[[ "$TABLE_LIST" == "$AFTER_TABLES" ]] \
  || fail "the restored database has a different set of tables: $(diff <(echo "$TABLE_LIST") <(echo "$AFTER_TABLES") | grep -E '^[<>]' | tr '\n' ' ')"
[[ "$BEFORE_ROWS" == "$AFTER_ROWS" ]] || fail "row contents differ after restore in: $(differing_tables "$BEFORE_ROWS" "$AFTER_ROWS")"
echo "PASS: every row of all $(wc -w <<<"$TABLE_LIST") tables matches (unprinted digest, secret columns included)"

# --- Structural guards: pinned triggers and functions, constraints, indexes, views. ---
PIN_TRIGGERS=""
PIN_FUNCTIONS=""
PIN_VIEWS=""
PIN_TRIGGER_COUNT=0
PIN_FUNCTION_COUNT=0
PIN_VIEW_COUNT=0
FUNCTION_PIN_RE='^[a-z0-9_]+[(][][a-z0-9_ ,]*[)]$' # name(argument types), e.g. f(uuid, date) or g(smallint[])
[[ -r "$PINS_FILE" ]] || fail "the guard pins file $PINS_FILE is missing"
while IFS=$'\t' read -r kind a b c d e; do
  case "$kind" in
    ''|'#'*) continue ;;
    trigger)
      [[ "$a" =~ ^[a-z0-9_]+$ && "$b" =~ ^[a-z0-9_]+$ && "$c" =~ ^[a-z0-9_]+$ && "$d" =~ ^[0-9]+$ && "$e" =~ ^[0-9a-f]{32}$ ]] \
        || fail "malformed trigger pin: $a $b"
      PIN_TRIGGERS+="('$a','$b','$c',$d,'$e'),"; PIN_TRIGGER_COUNT=$((PIN_TRIGGER_COUNT + 1)) ;;
    function)
      [[ "$a" =~ $FUNCTION_PIN_RE && "$b" =~ ^[0-9a-f]{32}$ && -z "$c" ]] || fail "malformed function pin: $a"
      PIN_FUNCTIONS+="('$a','$b'),"; PIN_FUNCTION_COUNT=$((PIN_FUNCTION_COUNT + 1)) ;;
    view)
      [[ "$a" =~ ^[a-z0-9_]+$ && "$b" =~ ^[0-9a-f]{32}$ && -z "$c" ]] || fail "malformed view pin: $a"
      PIN_VIEWS+="('$a','$b'),"; PIN_VIEW_COUNT=$((PIN_VIEW_COUNT + 1)) ;;
    *) fail "malformed pins line: $kind" ;;
  esac
done <"$PINS_FILE"
((PIN_TRIGGER_COUNT > 0 && PIN_FUNCTION_COUNT > 0 && PIN_VIEW_COUNT > 0)) || fail "the guard pins file is empty or incomplete"
((PINS_OVERRIDDEN == 0)) || echo "NOTE: guard pins taken from REHEARSAL_GUARD_PINS_FILE (self-test override): this run is not evidence"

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
attendance_number_reservations:attendance_number_reservations_number_check:c
attendance_number_reservations:attendance_number_reservations_not_all_zero_check:c
attendance_identities:attendance_identities_number_check:c attendance_identities:attendance_identities_not_all_zero_check:c
"
REQUIRED_INDEXES="
attendance_identities:attendance_identities_number_key attendance_number_reservations:attendance_number_reservations_live_key
attendance_number_reservations:attendance_number_reservations_number_person_key
attendance_number_reservations:attendance_number_reservations_zero_key
kiosk_devices:kiosk_devices_name_key kiosk_devices:kiosk_devices_enrollment_code_key
kiosk_devices:kiosk_devices_rotation_code_key kiosk_devices:kiosk_devices_public_key_key
timed_sessions:timed_sessions_start_event_key timed_sessions:timed_sessions_end_event_key
timed_sessions:timed_sessions_unresolved_event_key notifications:notifications_kiosk_event_recipient_key
"
MISSING="$(q "$SESSION_SETTINGS
WITH tp(tbl, trg, fn, typ, def) AS (VALUES ${PIN_TRIGGERS%,}),
     fp(fn, def) AS (VALUES ${PIN_FUNCTIONS%,}),
     vp(name, def) AS (VALUES ${PIN_VIEWS%,}),
     fn AS (SELECT p.oid, p.proname || '(' || oidvectortypes(p.proargtypes) || ')' AS key, p.prokind
              FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
               AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                                AND d.objid = p.oid AND d.deptype = 'e'))
SELECT coalesce(string_agg(r.item, ' ' ORDER BY r.item), '') FROM (
  SELECT 'trigger:' || tp.tbl || '.' || tp.trg AS item FROM tp
   WHERE NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                      WHERE t.tgrelid = to_regclass('public.' || tp.tbl) AND t.tgname = tp.trg
                        AND NOT t.tgisinternal AND t.tgenabled = 'O'
                        AND p.proname = tp.fn AND p.pronamespace = 'public'::regnamespace
                        AND t.tgtype = tp.typ AND md5(pg_get_triggerdef(t.oid)) = tp.def)
  UNION ALL
  SELECT 'function:' || fp.fn FROM fp
   WHERE NOT EXISTS (SELECT 1 FROM fn WHERE fn.key = fp.fn AND md5(pg_get_functiondef(fn.oid)) = fp.def)
  UNION ALL
  -- Nothing unpinned may exist either: an extra trigger (for example one that fires after a
  -- guard and rewrites the row) or an extra function is a defect, even in both databases.
  SELECT 'extra-trigger:' || c.relname || '.' || t.tgname
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
   WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
     AND NOT EXISTS (SELECT 1 FROM tp WHERE tp.tbl = c.relname AND tp.trg = t.tgname)
  UNION ALL
  SELECT 'extra-function:' || fn.key FROM fn WHERE NOT EXISTS (SELECT 1 FROM fp WHERE fp.fn = fn.key)
  UNION ALL
  SELECT 'view:' || vp.name FROM vp
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')
                        AND c.relname = vp.name AND md5(pg_get_viewdef(c.oid)) = vp.def)
  UNION ALL
  SELECT 'extra-view:' || c.relname FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')
     AND NOT EXISTS (SELECT 1 FROM vp WHERE vp.name = c.relname)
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
  UNION ALL
  SELECT 'view:schedule_invariant_violations' WHERE to_regclass('public.schedule_invariant_violations') IS NULL
  UNION ALL
  -- Guards honour iok.* switches, and replica mode disables triggers: none may be preset for
  -- this database or for any role, nor be in effect in this session (review finding M-3).
  SELECT 'setting:' || coalesce(nullif(s.setdatabase, 0)::text, '*') || '/' || coalesce(nullif(s.setrole, 0)::regrole::text, '*') || ':' || split_part(x, '=', 1)
    FROM pg_db_role_setting s CROSS JOIN unnest(s.setconfig) x
   WHERE (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()))
     AND (x LIKE 'iok.%' OR x LIKE 'session\_replication\_role=%')
  UNION ALL
  SELECT 'setting:session:' || name FROM pg_settings WHERE name LIKE 'iok.%' AND coalesce(setting, '') <> ''
) r;")" || fail "the guard inventory could not be read after restore"
[[ -z "$MISSING" ]] || fail "missing, extra, disabled, changed or invalid guard objects or guard-bypass settings after restore: $MISSING"
echo "PASS: exactly the $PIN_TRIGGER_COUNT pinned triggers, present, enabled and unchanged (table, function, timing, events, level, WHEN clause); exactly the $PIN_FUNCTION_COUNT pinned functions and $PIN_VIEW_COUNT views, unchanged; no guard-bypass setting; attendance exclusion, check and foreign-key constraints and unique indexes present"

# Phase 2/3 structural checks (each query fails closed: an error or an empty answer fails).
[[ "$(q "SELECT person_age_protected('UNKNOWN', NULL, DATE '2026-01-01');")" == "t" ]] \
  || fail "the age-protection function is missing or wrong after restore"
[[ "$(q "SELECT count(*) FROM pg_indexes WHERE indexname = 'users_person_id_key' AND indexdef LIKE 'CREATE UNIQUE INDEX%';")" == "1" ]] \
  || fail "the unique account-link index is missing after restore"
[[ "$(q "SELECT count(*) FROM pg_enum WHERE enumtypid = 'grant_revocation_reason'::regtype AND enumlabel = 'ACCOUNT_UNLINKED';")" == "1" ]] \
  || fail "the ACCOUNT_UNLINKED revocation reason is missing after restore"
echo "PASS: account links unique and guarded; ACCOUNT_UNLINKED present"
[[ "$(q "SELECT count(*) FROM pg_constraint WHERE conname IN ('supervision_target_check', 'supervision_not_self_check');")" == "2" ]] \
  || fail "a supervision constraint is missing after restore"
INCONSISTENT="$(q "SELECT
  (SELECT count(*) FROM workforce_documents d
     WHERE d.version_count <> (SELECT coalesce(max(v.version_number), 0) FROM workforce_document_versions v WHERE v.document_id = d.id))
+ (SELECT count(*) FROM workforce_document_versions v JOIN document_storage_objects o ON o.id = v.storage_object_id
     WHERE o.state <> 'COMMITTED' OR o.sha256 <> v.sha256 OR o.size_bytes <> v.size_bytes)
+ (SELECT count(*) FROM workforce_document_versions v JOIN workforce_documents d ON d.id = v.document_id
     WHERE d.person_id <> v.person_id)
+ (SELECT count(*) FROM person_qualifications q
     WHERE NOT EXISTS (SELECT 1 FROM person_qualification_revisions r WHERE r.qualification_id = q.id AND r.version = q.version));")" \
  || fail "the document and qualification metadata could not be checked after restore"
[[ "$INCONSISTENT" == "0" ]] || fail "$INCONSISTENT inconsistent document or qualification metadata rows after restore"
[[ "$(q "SELECT count(*) FROM pg_constraint WHERE contype = 'x' AND condeferrable AND condeferred AND conname IN ('shift_occurrences_assignment_no_overlap', 'shift_occurrences_published_no_overlap');")" == "2" ]] \
  || fail "a deferrable schedule exclusion constraint is missing after restore"
# Batch 3.1B: I8 (one live slot per key) and I9 (one live duty per assignment per slot).
[[ "$(q "SELECT count(*) FROM pg_constraint WHERE contype = 'x' AND conname IN ('responsibility_slots_key', 'shift_occurrences_slot_assignment_key');")" == "2" ]] \
  || fail "a responsibility-slot constraint (I8/I9) is missing after restore"
# Batch 3.3: one ACTIVE STANDING per pair (O4) and non-overlapping ACTIVE TEMPORARY ranges.
[[ "$(q "SELECT (SELECT count(*) FROM pg_constraint WHERE conname = 'overlap_authorizations_temporary_key') || '+' || (SELECT count(*) FROM pg_indexes WHERE indexname = 'overlap_authorizations_standing_key');")" == "1+1" ]] \
  || fail "an overlap authorization duplicate guard (O4) is missing after restore"
VIOLATIONS="$(q "SELECT count(*) FROM schedule_invariant_violations;")" || fail "schedule_invariant_violations could not be read after restore"
[[ "$VIOLATIONS" == "0" ]] || fail "schedule_invariant_violations reports $VIOLATIONS row(s) after restore"
ATT_VIOLATIONS="$(q "SELECT count(*) || CASE WHEN count(*) > 0 THEN ' (' || string_agg(DISTINCT invariant, ',') || ')' ELSE '' END FROM attendance_invariant_violations;")" \
  || fail "attendance_invariant_violations could not be read after restore"
[[ "$ATT_VIOLATIONS" == "0" ]] || fail "attendance_invariant_violations reports $ATT_VIOLATIONS row(s) after restore"
echo "PASS: schedule_invariant_violations (T9) and attendance_invariant_violations (AI, ACX, K1-K5, T1-T5, P1-P2, D1-D3) are empty"

# --- Guard probes (review finding M1: attribution). ---
# Every probe runs in its own subtransaction inside one transaction that is always rolled back,
# so the restored data is never changed even if a guard is missing. Inside that subtransaction
# the user triggers of EVERY OTHER table are disabled (undone by the subtransaction's rollback),
# so a TRUNCATE ... CASCADE or a cascading DELETE cannot be refused by a child table's guard on
# the probed table's behalf. A probe passes only when the error was raised ("PL/pgSQL function
# <f>() ... at RAISE") by the function of an enabled, non-internal trigger ON THE PROBED TABLE
# whose events include the probed one. A statement that is accepted, an error raised by any
# other function (MISATTRIBUTED) and any other error (missing table, lost connection) fail.
#   T = TRUNCATE ... CASCADE (statement guard: runs on an empty table too)
#   D = DELETE one row; U = no-op UPDATE of one row (append-only tables); either may name the
#       rows it may pick with WHERE ... (an expired kiosk request key may be deleted, P4-D24,
#       so only an unexpired one is probed);
#   S = a forbidden change to one row, given as SET ... [WHERE ...]
# A row probe of a table with no (matching) row still runs (a statement guard may refuse); if
# it is accepted it is EMPTY: not exercised, which is reported and, where noted, fails.
# Groups: audit, legal, person, workforce, supervision, documents, schedule (Phases 2 and 3:
# every probe must be exercised, except the document_verifications UPDATE) and attendance.
PROBES="
audit|audit_events|D|
audit|audit_events|S|SET reason = 'x'
legal|organizations|S|SET legal_name = legal_name || ' x'
legal|legal_employers|D|
person|workforce_revisions|T|
person|person_duplicate_reviews|T|
person|persons|T|
workforce|engagements|T|
workforce|assignments|T|
supervision|supervision_relationships|T|
supervision|program_oversight|T|
documents|document_categories|T|
documents|qualification_types|T|
documents|eligibility_requirements|T|
documents|document_storage_objects|T|
documents|workforce_documents|T|
documents|workforce_document_versions|T|
documents|document_verifications|T|
documents|person_qualifications|T|
documents|person_qualification_revisions|T|
documents|qualification_verifications|T|
documents|qualification_evidence|T|
documents|document_verifications|S|SET note = 'x'
schedule|schedule_templates|T|
schedule|shift_occurrences|T|
schedule|schedule_template_revisions|T|
schedule|shift_occurrence_revisions|T|
schedule|schedule_exceptions|T|
schedule|responsibility_slots|T|
schedule|responsibility_slot_revisions|T|
schedule|schedule_publications|T|
schedule|schedule_publication_items|T|
schedule|schedule_impact_resolutions|T|
schedule|overlap_authorizations|T|
schedule|overlap_authorization_occurrences|T|
schedule|scheduling_settings|D|
attendance|attendance_events|T|
attendance|attendance_events|D|
attendance|attendance_events|U|
attendance|timed_sessions|T|
attendance|timed_sessions|D|
attendance|session_breaks|T|
attendance|session_breaks|D|
attendance|attendance_exceptions|T|
attendance|attendance_exceptions|D|
attendance|attendance_recompute_requests|T|
attendance|attendance_recompute_requests|D|
attendance|attendance_request_keys|T|
attendance|attendance_request_keys|D|WHERE expires_at > now()
attendance|attendance_request_keys|U|
attendance|attendance_days|T|
attendance|attendance_days|D|
attendance|attendance_allocations|T|
attendance|attendance_allocations|D|
attendance|attendance_allocations|U|
attendance|attendance_day_assignments|T|
attendance|attendance_day_assignments|D|
attendance|presence_confirmations|T|
attendance|presence_confirmations|D|
attendance|attendance_job_watermarks|T|
attendance|attendance_job_watermarks|D|
attendance|attendance_correction_requests|T|
attendance|attendance_correction_requests|D|
attendance|user_person_link_history|T|
attendance|user_person_link_history|D|
attendance|user_person_link_history|U|
attendance|attendance_approvals|T|
attendance|attendance_approvals|D|
attendance|attendance_approval_revisions|T|
attendance|attendance_approval_revisions|D|
attendance|attendance_approval_revisions|U|
attendance|attendance_recalculations|T|
attendance|attendance_recalculations|D|
attendance|attendance_recalculations|U|
attendance|attendance_recalculation_days|T|
attendance|attendance_recalculation_days|D|
attendance|attendance_recalculation_days|U|
attendance|attendance_allocation_decisions|T|
attendance|attendance_allocation_decisions|D|
attendance|attendance_allocation_decisions|U|
attendance|attendance_policies|T|
attendance|attendance_policies|D|
attendance|attendance_policy_revisions|T|
attendance|attendance_policy_revisions|D|
attendance|attendance_policy_bindings|T|
attendance|attendance_policy_bindings|D|
attendance|assignment_context_history|T|
attendance|assignment_context_history|D|
attendance|kiosk_devices|T|
attendance|kiosk_devices|D|
attendance|kiosk_nonces|U|
attendance|kiosk_auth_attempts|T|
attendance|kiosk_auth_attempts|D|
attendance|kiosk_auth_attempts|U|
attendance|kiosk_security_events|T|
attendance|kiosk_security_events|D|
attendance|kiosk_security_events|U|
attendance|attendance_number_reservations|T|
attendance|attendance_number_reservations|D|
attendance|attendance_number_reservations|S|SET reserved_at = reserved_at - interval '1 second'
attendance|attendance_identities|T|
attendance|attendance_identities|D|
attendance|attendance_identities|S|SET created_at = created_at - interval '1 second'
attendance|attendance_identities|S|SET pin_hash = NULL WHERE pin_hash IS NOT NULL
attendance|attendance_identities|S|SET pin_version = pin_version - 1 WHERE pin_version > 0
"
PROBE_ROWS=""
while IFS='|' read -r group table kind change; do
  [[ -n "$group" ]] || continue
  [[ "$group" =~ ^[a-z]+$ && "$table" =~ ^[a-z_0-9]+$ && "$kind" =~ ^[TDUS]$ && "$change" != *'$q$'* ]] || fail "internal: bad probe $group|$table|$kind"
  PROBE_ROWS+="$(printf "('%s','%s','%s',%s)," "$group" "$table" "$kind" "\$q\$${change}\$q\$")"
done <<<"$PROBES"
PROBE_RESULTS="$(q "BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL client_min_messages = warning;
CREATE TEMP TABLE pr2_probe_results (n int, grp text, label text, outcome text) ON COMMIT DROP;
DO \$probe\$
DECLARE
  p record; other record; i int := 0; rows bigint; filter text; stmt text; has_rows boolean;
  event_bit int; state text; msg text; ctx text; fn text; attributed boolean; outcome text;
BEGIN
  -- Under session_replication_role = replica, ordinary triggers do not fire at all.
  IF current_setting('session_replication_role') <> 'origin' THEN
    RAISE EXCEPTION 'session_replication_role is %, not origin', current_setting('session_replication_role');
  END IF;
  FOR p IN SELECT * FROM (VALUES ${PROBE_ROWS%,}) v(grp, tbl, kind, change) LOOP
    i := i + 1;
    IF to_regclass('public.' || p.tbl) IS NULL THEN
      INSERT INTO pr2_probe_results VALUES (i, p.grp, p.tbl || ' ' || p.kind || ' ' || p.change, 'ERROR: table missing');
      CONTINUE;
    END IF;
    filter := coalesce(nullif(substring(p.change FROM '(?i)(?:^|\s)where\s(.*)\$'), ''), 'true');
    event_bit := CASE p.kind WHEN 'T' THEN 32 WHEN 'D' THEN 8 ELSE 16 END;
    has_rows := true;
    IF p.kind <> 'T' THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE %s)', p.tbl, filter) INTO has_rows;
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
      FOR other IN SELECT DISTINCT t.tgrelid FROM pg_trigger t
                    WHERE NOT t.tgisinternal AND t.tgrelid <> to_regclass('public.' || p.tbl) LOOP
        EXECUTE format('ALTER TABLE %s DISABLE TRIGGER USER', other.tgrelid::regclass);
      END LOOP;
      EXECUTE stmt;
      GET DIAGNOSTICS rows = ROW_COUNT;
      RAISE EXCEPTION USING ERRCODE = 'PX001', MESSAGE = rows::text;
    EXCEPTION
      WHEN SQLSTATE 'PX001' THEN
        INSERT INTO pr2_probe_results VALUES (i, p.grp, p.tbl || ' ' || p.kind || ' ' || p.change,
          CASE WHEN NOT has_rows THEN 'EMPTY' ELSE 'ACCEPTED rows=' || SQLERRM END);
      WHEN OTHERS THEN
        -- The subtransaction is rolled back here: every trigger is enabled again.
        GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, msg = MESSAGE_TEXT, ctx = PG_EXCEPTION_CONTEXT;
        fn := substring(ctx FROM 'PL/pgSQL function (?:public\.)?([a-z_0-9]+)\(\) line [0-9]+ at RAISE');
        attributed := fn IS NOT NULL AND EXISTS (
          SELECT 1 FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
           WHERE t.tgrelid = to_regclass('public.' || p.tbl) AND NOT t.tgisinternal AND t.tgenabled = 'O'
             AND f.proname = fn AND f.pronamespace = 'public'::regnamespace AND (t.tgtype::int & event_bit) <> 0);
        outcome := CASE WHEN attributed THEN 'REFUSED by ' || fn
                        WHEN fn IS NOT NULL THEN 'MISATTRIBUTED: raised by ' || fn || ', not by a guard of ' || p.tbl || ' for this event'
                        ELSE 'ERROR ' || state || ': ' || left(msg, 160) END;
        INSERT INTO pr2_probe_results VALUES (i, p.grp, p.tbl || ' ' || p.kind || ' ' || p.change, outcome);
    END;
  END LOOP;
END
\$probe\$;
SELECT grp || '|' || label || ' => ' || outcome FROM pr2_probe_results ORDER BY n;
ROLLBACK;")" || fail "the guard probes could not run after restore"
PROBE_COUNT="$(grep -c ' => ' <<<"$PROBE_RESULTS" || true)"
EXPECTED_PROBES="$(grep -c '|' <<<"$PROBES")"
[[ "$PROBE_COUNT" == "$EXPECTED_PROBES" ]] || fail "only $PROBE_COUNT of $EXPECTED_PROBES guard probes reported"
if grep -qE ' => (ACCEPTED|MISATTRIBUTED|ERROR)' <<<"$PROBE_RESULTS"; then
  echo "FAIL: guards did not refuse (or another table's guard refused) after restore:" >&2
  grep -E ' => (ACCEPTED|MISATTRIBUTED|ERROR)' <<<"$PROBE_RESULTS" | sed 's/^[a-z]*|/      /' >&2
  exit 1
fi
LEGACY_RESULTS="$(grep -v '^attendance|' <<<"$PROBE_RESULTS" | sed 's/^[a-z]*|//' || true)"
ATT_RESULTS="$(grep '^attendance|' <<<"$PROBE_RESULTS" | sed 's/^attendance|//' || true)"

echo "--- Phase 2 and 3 guard probes ---"
echo "$LEGACY_RESULTS"
LEGACY_EMPTY="$(grep ' => EMPTY$' <<<"$LEGACY_RESULTS" | grep -v '^document_verifications S ' || true)"
[[ -z "$LEGACY_EMPTY" ]] || fail "Phase 2/3 guard probes had no row to probe: $(tr '\n' ';' <<<"$LEGACY_EMPTY")"
group_refused() { # <group>: every probe of the group was refused (or the allowed EMPTY)
  local lines
  lines="$(grep "^$1|" <<<"$PROBE_RESULTS" || true)"
  [[ -n "$lines" ]] && ! grep -vqE ' => (REFUSED by |EMPTY$)' <<<"$lines"
}
for group in audit legal person workforce supervision documents schedule; do
  group_refused "$group" || fail "internal: unclassified $group probe result"
done
echo "PASS: audit_events still rejects UPDATE and DELETE (probed)"
echo "PASS: protected legal identity still enforced (legal-name change and employer deletion probed)"
echo "PASS: Persons, record revisions and duplicate reviews refuse TRUNCATE (probed); age predicate present; their other guards pinned"
echo "PASS: engagements and assignments refuse TRUNCATE (probed); containment and lifecycle guards pinned"
echo "PASS: supervision and oversight refuse TRUNCATE (probed); self, cycle and containment guards pinned"
if grep -q '^document_verifications S .* => EMPTY$' <<<"$LEGACY_RESULTS"; then
  echo "NOTE: document_verifications is empty; its UPDATE guard was not exercised (pinned structurally above)"
fi
if grep -q '^document_verifications S .* => EMPTY$' <<<"$LEGACY_RESULTS"; then
  echo "PASS: the eleven documents and qualifications tables refuse TRUNCATE (probed); other guards pinned; metadata consistent"
else
  echo "PASS: the eleven documents and qualifications tables refuse TRUNCATE and verification history refuses UPDATE (probed); other guards pinned; metadata consistent"
fi
echo "NOTE: this dump holds document METADATA only. File contents live in the configured document"
echo "      store (Google Drive in production) and need their own backup; after a real restore run"
echo "      the documents reconciliation (docs/BACKUP-RECOVERY.md) against that store."
echo "PASS: the twelve schedule tables refuse TRUNCATE and scheduling settings refuse DELETE (probed); I1/I2/I8/I9 and other guards pinned; invariant view empty (T9)"

echo "--- attendance, kiosk and PIN probes ---"
echo "$ATT_RESULTS"
# Core evidence: the clock, session, exception, approval, kiosk and PIN tables every real
# attendance day produces. A row-level probe on one of these with no row fails the run unless
# --allow-empty-attendance is given (then the run is a diagnostic, exit 3, not evidence). Other
# tables (presence, corrections, recalculations, allocation decisions, outstanding nonces)
# exist only when those features were used; their unexercised probes are listed, never hidden.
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
done <<<"$ATT_RESULTS"
CORE_EMPTY_COUNT="$(grep -c 'EMPTY' <<<"$CORE_EMPTY" || true)"
OTHER_EMPTY_COUNT="$(grep -c 'EMPTY' <<<"$OTHER_EMPTY" || true)"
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
    echo "      or pass --allow-empty-attendance for a diagnostic run that is not attendance evidence." >&2
    exit 1
  fi
fi
ATT_COUNT="$(grep -c ' => ' <<<"$ATT_RESULTS" || true)"
REFUSED="$(grep -c ' => REFUSED by ' <<<"$ATT_RESULTS" || true)"
echo "PASS: $REFUSED of $ATT_COUNT attendance, kiosk and PIN probes refused by a guard of the probed table (TRUNCATE, DELETE, UPDATE, PIN and number changes); all rolled back"

# The probes left nothing behind (fail closed: an error or a malformed answer fails).
identity_digest() {
  local digest
  digest="$(psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT count(*) || ':' || coalesce(md5(string_agg(h, '' ORDER BY h)), '-') FROM (SELECT md5(x::text) AS h FROM attendance_identities x) r;")" || return 1
  [[ "$digest" =~ ^[0-9]+:([0-9a-f]{32}|-)$ ]] || return 1
  echo "$digest"
}
TARGET_IDENTITIES="$(identity_digest "$TARGET_URL")" || fail "the restored PIN identities could not be digested after the probes"
SOURCE_IDENTITIES="$(identity_digest "$SOURCE_URL")" || fail "the source PIN identities could not be digested"
[[ "$TARGET_IDENTITIES" == "$SOURCE_IDENTITIES" ]] || fail "the PIN identities changed during the probes"
AFTER_PROBE_ROWS="$(row_digests "$TARGET_URL")" || fail "the restored rows could not be digested after the probes"
[[ "$AFTER_PROBE_ROWS" == "$BEFORE_ROWS" ]] || fail "the probes changed rows of: $(differing_tables "$BEFORE_ROWS" "$AFTER_PROBE_ROWS")"
echo "PASS: the restored rows are unchanged after the probes (PIN identities and every table)"

# The restored schema matches the Prisma schema (no drift). Prisma never gets the caller's
# password (it would put it in its schema engine's arguments): it connects as a single-use role
# of this run that holds only REFERENCES on the restored tables (enough to read the catalogue,
# no row) and can log in only while this one command runs; its grants are revoked and the role
# is dropped right after. Like every role it can still connect to other databases that grant
# CONNECT to PUBLIC; rs_role_close fails the run if it did.
DRIFT_ROLE="iok_rs_${RS_TOKEN}_drift"
rs_create_role "$DRIFT_ROLE"
rs_role_uses_db "$DRIFT_ROLE" "$TARGET_DB"
q "GRANT REFERENCES ON ALL TABLES IN SCHEMA public TO \"$DRIFT_ROLE\";" >/dev/null || fail "could not grant the drift check its catalogue access"
DRIFT_PREFIX=SRC; [[ "$MODE" == full ]] || DRIFT_PREFIX=RST
DRIFT_CODE=0
rs_role_open "$DRIFT_PREFIX" "$DRIFT_ROLE" "$TARGET_DB"
(cd "$ROOT/apps/api" && DATABASE_URL="$(rs_role_url "$DRIFT_PREFIX" "$DRIFT_ROLE" "$TARGET_DB")" pnpm exec prisma migrate diff \
  --from-config-datasource --to-schema prisma/schema.prisma --exit-code >"$WORK/drift.log" 2>&1) || DRIFT_CODE=$?
rs_role_close "$DRIFT_ROLE"
rs_drop_role "$DRIFT_ROLE"
case "$DRIFT_CODE" in
  0) echo "PASS: no schema drift on the restored database" ;;
  2) fail "schema drift on the restored database: $(grep -E '^\[' "$WORK/drift.log" | head -5 | tr '\n' ' ')" ;;
  *) fail "the schema drift check could not run (prisma migrate diff exit $DRIFT_CODE)" ;;
esac
# What `prisma migrate status` calls up to date, checked directly (no password to Prisma).
rs_migrations_current "$TARGET_URL" "$ROOT/apps/api/prisma/migrations" \
  || fail "the restored database is not up to date with prisma/migrations (missing, extra, failed or changed migration)"
echo "PASS: every migration applied exactly as committed (checksums), none failed or extra (migrate status: up to date)"

# The source was only read (review finding M4).
[[ "$(row_digests "$SOURCE_URL")" == "$BEFORE_ROWS" ]] || fail "the source changed during the rehearsal"
echo "PASS: the source database is unchanged"

if [[ "$MODE" == full ]]; then
  echo "Rehearsal complete; the restored database $TARGET_DB and the dump file are being removed."
else
  echo "Verification complete (verify-only; nothing was created or dropped)."
fi
if [[ -n "$CORE_EMPTY" || "$PINS_OVERRIDDEN" == 1 ]]; then
  if [[ -n "$CORE_EMPTY" ]]; then
    echo "EVIDENCE: INCOMPLETE (diagnostic only): $CORE_EMPTY_COUNT core attendance probe(s) not exercised; exit 3"
  else
    echo "EVIDENCE: INCOMPLETE (diagnostic only): guard pins overridden; exit 3"
  fi
  exit 3
fi
if [[ "$MODE" != full ]]; then
  # Guards, pins and probes on an existing database: no dump or restore took place.
  echo "EVIDENCE: VERIFY-ONLY (guards, pins and probes checked; no dump or restore was performed, so this is not backup or restore evidence; $OTHER_EMPTY_COUNT non-core attendance probe(s) not exercised, listed above)"
  exit 0
fi
echo "EVIDENCE: COMPLETE for this data set ($OTHER_EMPTY_COUNT non-core attendance probe(s) not exercised, listed above)"
