-- Synthetic S31-scale data for the TF6-style attendance migration timing rehearsal
-- (scripts/attendance-migration-timing-rehearsal.sh; docs/BACKUP-RECOVERY.md).
--
-- Runs on a disposable local *_test database migrated only up to the last migration BEFORE
-- the attendance migrations (20261124120000_notifications), i.e. the state a database would
-- be in before Phase 4 is deployed onto it. SYNTHETIC DATA ONLY: generated names, example.test
-- addresses, no credentials.
--
-- PARTIAL S31 workload (review finding M5). It represents these S31 volumes
-- (TEST-AND-ACCEPTANCE-PLAN §5, as seeded by apps/api/test/s31-acceptance.perf-spec.ts):
-- 400 Persons, 20 programs, 800 assignments, 1,500 templates, about 995,000 duties with their
-- revisions, and 2,000 overlap authorizations. It does NOT seed S31's 10,000 coverage
-- requests, 12,000 coverage assignments, four published weeks per program (publications and
-- their items) or their notifications. It ADDS what S31 does not have, because the attendance
-- migrations touch it: 401 accounts (400 linked, for the account-link history backfill) and
-- 200,000 audit events (for the audit_events column and foreign key those migrations add).
-- Timings measured on it are diagnostic only; the full S31 workload is its own roadmap batch.
--
-- As in the S31 performance spec, the schedule and overlap guards are disabled only while the
-- bulk rows are inserted (they validate one interactive change at a time) and re-enabled before
-- the script ends; the migration under test then runs with every guard enabled.
\set ON_ERROR_STOP on
SET TimeZone = 'UTC';
BEGIN;

INSERT INTO programs (id, name, updated_at)
SELECT gen_random_uuid(), 'S31 Program ' || lpad(n::text, 2, '0'), now() FROM generate_series(1, 20) n;
INSERT INTO positions (id, title, updated_at)
SELECT gen_random_uuid(), 'S31 Position ' || n, now() FROM generate_series(1, 10) n;
INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
SELECT gen_random_uuid(), 'Given' || n, 'Family' || n, 'given' || n || '|family' || n,
       (CASE WHEN n % 20 = 0 THEN 'KNOWN_MINOR' ELSE 'KNOWN_ADULT' END)::age_category, now()
FROM generate_series(1, 400) n;
INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM persons;
INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
SELECT gen_random_uuid(), p.id, 'VOLUNTEER', current_date - 1072, now() FROM persons p;
WITH e AS (SELECT id, person_id, row_number() OVER (ORDER BY id) AS n FROM engagements),
pr AS (SELECT id, row_number() OVER (ORDER BY name) - 1 AS k FROM programs),
po AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM positions)
INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
SELECT gen_random_uuid(), e.id, e.person_id, (SELECT id FROM po WHERE k = (e.n + s) % 10),
       (SELECT id FROM pr WHERE k = (e.n * 2 + s) % 20), current_date - 1072, now()
FROM e, generate_series(0, 1) s;

-- Accounts: one approver and 400 accounts linked to the adult and minor Persons.
INSERT INTO users (id, email, display_name, updated_at)
VALUES ('00000000-0000-4000-8000-000000000001', 'approver@s31.example.test', 'S31 Approver', now());
INSERT INTO users (id, email, display_name, person_id, updated_at)
SELECT gen_random_uuid(), 'person' || row_number() OVER (ORDER BY p.id) || '@s31.example.test',
       'S31 Account ' || row_number() OVER (ORDER BY p.id), p.id, now()
FROM persons p;

ALTER TABLE schedule_templates DISABLE TRIGGER USER;
ALTER TABLE shift_occurrences DISABLE TRIGGER USER;
WITH a AS (SELECT id, person_id, program_id, row_number() OVER (ORDER BY id) AS n FROM assignments)
INSERT INTO schedule_templates (id, assignment_id, person_id, program_id, weekdays,
  interval_weeks, anchor_date, start_date, local_start_time, local_end_time, status,
  materialized_through, updated_at)
SELECT gen_random_uuid(), a.id, a.person_id, a.program_id,
       ARRAY[1 + (a.n + t) % 7]::smallint[], 1, current_date - 1072, current_date - 1072,
       TIME '06:00', TIME '07:00', 'ACTIVE', current_date + 182, now()
FROM a, generate_series(0, 1) t WHERE (a.n - 1) * 2 + t < 1500;
INSERT INTO schedule_template_revisions (template_id, revision, snapshot, change_reason)
SELECT id, 1, '{}'::jsonb, 'CREATED' FROM schedule_templates;
INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
  origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
SELECT gen_random_uuid(), a.id, a.person_id, a.program_id, a.position_id, 'ONE_OFF', d::date,
       TIME '09:00', TIME '12:00',
       (d::date + TIME '09:00') AT TIME ZONE 'America/Toronto',
       (d::date + TIME '12:00') AT TIME ZONE 'America/Toronto', now()
FROM assignments a,
     generate_series(current_date - 1062, current_date + 181, INTERVAL '1 day') d;
INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
  program_id, position_id, origin, local_date, local_start_time, local_end_time,
  end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
SELECT id, 1, assignment_id, person_id, program_id, position_id, origin, local_date,
       local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
       detached, status, self_prepared, 'CREATED' FROM shift_occurrences;
ALTER TABLE schedule_templates ENABLE TRIGGER USER;
ALTER TABLE shift_occurrences ENABLE TRIGGER USER;

ALTER TABLE overlap_authorizations DISABLE TRIGGER USER;
WITH pairs AS (
  SELECT person_id, min(id::text)::uuid AS a, max(id::text)::uuid AS b FROM assignments GROUP BY person_id),
x AS (
  SELECT pairs.*, (SELECT program_id FROM assignments WHERE id = pairs.a) AS pa,
         (SELECT program_id FROM assignments WHERE id = pairs.b) AS pb FROM pairs)
INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
  program_a_id, program_b_id, kind, valid_from, valid_to, compatibility_statement, reason,
  approver_scope, approved_by_id, status, revoked_by_id, revoked_at, revoke_reason)
SELECT gen_random_uuid(), x.person_id, x.a, x.b, x.pa, x.pb,
       (CASE WHEN g = 0 THEN 'STANDING' ELSE 'TEMPORARY' END)::overlap_authorization_kind,
       CASE WHEN g = 0 THEN NULL ELSE current_date - 400 + g * 30 END,
       CASE WHEN g = 0 THEN NULL ELSE current_date - 400 + g * 30 + 20 END,
       'Synthetic compatible duties', 'Synthetic S31 authorization', 'ORGANIZATION',
       '00000000-0000-4000-8000-000000000001'::uuid,
       (CASE WHEN g = 0 THEN 'ACTIVE' ELSE 'REVOKED' END)::overlap_authorization_status,
       CASE WHEN g = 0 THEN NULL ELSE '00000000-0000-4000-8000-000000000001'::uuid END,
       CASE WHEN g = 0 THEN NULL ELSE now() END,
       CASE WHEN g = 0 THEN NULL ELSE 'Synthetic history' END
FROM x, generate_series(0, 4) g;
ALTER TABLE overlap_authorizations ENABLE TRIGGER USER;

-- 200,000 audit events over three years (synthetic actions; no addresses or user agents).
INSERT INTO audit_events (id, occurred_at, actor_type, actor_user_id, actor_label, action, outcome, source,
  subject_type, subject_id)
SELECT gen_random_uuid(), now() - (n || ' minutes')::interval * 7,
       (CASE WHEN n % 10 = 0 THEN 'SYSTEM' ELSE 'USER' END)::audit_actor_type,
       CASE WHEN n % 10 = 0 THEN NULL ELSE '00000000-0000-4000-8000-000000000001'::uuid END,
       CASE WHEN n % 10 = 0 THEN 'synthetic-system' ELSE NULL END,
       'synthetic.s31.event', 'SUCCESS', 'SEED', 'person', 'synthetic-' || (n % 400)
FROM generate_series(1, 200000) n;

COMMIT;
ANALYZE;
