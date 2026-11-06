#!/usr/bin/env bash
# Backup/restore rehearsal on DISPOSABLE local databases only (docs/BACKUP-RECOVERY.md).
#
#   scripts/backup-restore-rehearsal.sh <source-database-url>
#
# 1. Refuses anything but a local *_test database (source and the restore target).
# 2. Fingerprints the source: migrations, row counts, permission catalogue, role grants,
#    audit events, people, engagements, assignments, supervision, oversight, constraints and
#    triggers.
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

# The restored schema matches the Prisma schema (no drift).
(cd "$ROOT/apps/api" && DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate diff \
  --from-config-datasource --to-schema prisma/schema.prisma --exit-code >/dev/null)
echo "PASS: no schema drift on the restored database"
(cd "$ROOT/apps/api" && DATABASE_URL="$TARGET_URL" pnpm exec prisma migrate status >/dev/null)
echo "PASS: prisma migrate status reports the restored database up to date"
echo "Rehearsal complete; the restored database and the dump file are being removed."
