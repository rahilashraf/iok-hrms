#!/usr/bin/env bash
# Backup/restore rehearsal on DISPOSABLE local databases only (docs/BACKUP-RECOVERY.md).
#
#   scripts/backup-restore-rehearsal.sh <source-database-url>
#
# 1. Refuses anything but a local *_test database (source and the restore target).
# 2. Fingerprints the source: migrations, row counts, permission catalogue, role grants,
#    audit events, people, engagements, assignments, supervision, oversight, documents and
#    qualifications metadata, schedules, idempotency keys, constraints and triggers.
# 3. pg_dump (custom format) to a private temporary file, then pg_restore into a new
#    *_test database, exactly as a production restore would (but without encryption, which
#    the production procedure adds around the dump file).
# 4. Fingerprints the restore and compares; checks the audit log is still append-only and
#    that the restored schema matches prisma/schema.prisma (no drift).
# 5. Drops the restored database and deletes the dump.
set -euo pipefail

SOURCE_URL="${1:?usage: $0 <source-database-url>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

db_name() { local path="${1#*://}"; path="${path#*/}"; echo "${path%%\?*}"; }
db_host() { local rest="${1#*://}"; rest="${rest#*@}"; echo "${rest%%[:/]*}"; }
with_db() { echo "${1%/*}/$2"; }

SOURCE_DB="$(db_name "$SOURCE_URL")"
HOST="$(db_host "$SOURCE_URL")"
case "$HOST" in localhost|127.0.0.1|::1) ;; *) echo "Refusing: host $HOST is not local." >&2; exit 2;; esac
[[ "$SOURCE_DB" == *_test ]] || { echo "Refusing: $SOURCE_DB is not a *_test database." >&2; exit 2; }

TARGET_DB="iok_restore_$(date +%s)_test"
TARGET_URL="$(with_db "$SOURCE_URL" "$TARGET_DB")"
ADMIN_URL="$(with_db "$SOURCE_URL" postgres)"
WORK="$(mktemp -d)"; chmod 700 "$WORK"
DUMP="$WORK/iok-hrms.dump"
cleanup() {
  psql "$ADMIN_URL" -qXc "DROP DATABASE IF EXISTS \"$TARGET_DB\" WITH (FORCE)" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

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

echo "Source:  $SOURCE_DB (local)"
BEFORE="$(fingerprint "$SOURCE_URL")"
START=$(date +%s%N)
pg_dump --format=custom --no-owner --no-privileges --file="$DUMP" "$SOURCE_URL"
chmod 600 "$DUMP"
DUMPED=$(date +%s%N)
psql "$ADMIN_URL" -qXc "CREATE DATABASE \"$TARGET_DB\"" >/dev/null
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$TARGET_URL" "$DUMP"
RESTORED=$(date +%s%N)
AFTER="$(fingerprint "$TARGET_URL")"

echo "Dump:    $(du -h "$DUMP" | cut -f1) in $(( (DUMPED - START) / 1000000 )) ms; restore in $(( (RESTORED - DUMPED) / 1000000 )) ms"
echo "--- fingerprint (source = restored) ---"
echo "$BEFORE"
if [[ "$BEFORE" != "$AFTER" ]]; then
  echo "FAIL: the restored database differs from the source:" >&2
  diff <(echo "$BEFORE") <(echo "$AFTER") >&2 || true
  exit 1
fi
echo "PASS: fingerprints match"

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

# The restored schema matches the Prisma schema (no drift).
(cd "$ROOT/apps/api" && DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate diff \
  --from-config-datasource --to-schema prisma/schema.prisma --exit-code >/dev/null)
echo "PASS: no schema drift on the restored database"
(cd "$ROOT/apps/api" && DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate status >/dev/null)
echo "PASS: prisma migrate status reports the restored database up to date"
echo "Rehearsal complete; the restored database and the dump file are being removed."
