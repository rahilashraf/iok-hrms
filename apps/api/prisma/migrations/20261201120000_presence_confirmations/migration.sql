-- Phase 4, Batch 4.4: generic responsibility check-ins (presence confirmations). Owner decisions
-- 4.4-Q1..Q8 (OPEN-DECISIONS §0h); P4-D11, P4-D25; ARCHITECTURE §6. Additive only: no 4.3A/4.3B
-- evidence, session, break, request or job row is changed, and no append-only, deletion or
-- transition guard is weakened. Two guards are REPLACED by stricter versions (every earlier rule
-- kept): the attendance-event insert guard and the attendance-exception guard.
--
-- * `presence_confirmations`: one row per PRESENCE_CONFIRM event (ARCHITECTURE §6). A scheduled
--   confirmation stores the exact published responsibility context it was matched to (4.4-Q2):
--   occurrence and published revision, assignment, ORIGINAL or COVERAGE role, the anchor segment
--   (the Person's earliest eligible published segment of that occurrence, 4.4-Q4), the coverage
--   assignment and its published revision, every segment and published release request it was
--   derived from (`segment_context`), and a SHA-256 fingerprint (version 1). An unscheduled
--   confirmation (4.4-Q6) has none of these: it is FLAGGED with reason UNSCHEDULED and keeps the
--   list of PRESENCE policy revisions in force instead of a single one. AI5: one live
--   (CONFIRMED or FLAGGED) scheduled confirmation per (Person, occurrence).
-- * `attendance_events`: a PRESENCE_CONFIRM that names an occurrence must name the Person's own
--   (holder, or substitute of published coverage) at a published revision.
-- * `attendance_exceptions.confirmation_id`: the confirmation subject (DATA-MODEL §7); the guard
--   now also checks that a confirmation or occurrence subject belongs to the exception's Person.
-- * `attendance_job_runs`: the PRESENCE_NOT_CONFIRMED_DETECTION job.
-- * `attendance_job_watermarks`: durable detection progress (4.4-Q5): the activation boundary
--   (this migration's instant) and the window-close instant up to which detection is complete.
-- * `attendance_invariant_violations`: adds P1 (confirmation and event disagree) and P2 (a
--   PRESENCE_CONFIRM event without its confirmation).

-- ---------------------------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------------------------
CREATE TYPE "presence_segment_role" AS ENUM ('ORIGINAL', 'COVERAGE');
CREATE TYPE "presence_confirmation_status" AS ENUM ('CONFIRMED', 'FLAGGED', 'REJECTED', 'SUPERSEDED');
CREATE TYPE "presence_flag_reason" AS ENUM ('OUTSIDE_WINDOW', 'UNSCHEDULED');

-- ---------------------------------------------------------------------------------------------
-- Presence confirmations
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "presence_confirmations" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    -- The authoritative instant (the event's occurred_at, server receipt time for KIOSK).
    "confirmed_at" TIMESTAMPTZ(3) NOT NULL,
    -- Scheduled confirmations only (all null when unscheduled).
    "occurrence_id" UUID,
    "occurrence_revision" INTEGER,
    -- The occurrence's attribution date (S6), America/Toronto.
    "occurrence_local_date" DATE,
    "assignment_id" UUID,
    "segment_role" "presence_segment_role",
    "coverage_assignment_id" UUID,
    "coverage_revision" INTEGER,
    -- The anchor segment: the Person's earliest eligible published segment of the occurrence.
    "segment_start_at" TIMESTAMPTZ(3),
    "segment_end_at" TIMESTAMPTZ(3),
    -- Every segment and published release request the expectation was derived from (4.4-Q2).
    "segment_context" JSONB,
    "segment_fingerprint" BYTEA,
    "fingerprint_version" SMALLINT,
    -- The confirmation window of the anchor segment under the policy revision (P4-D11).
    "window_opens_at" TIMESTAMPTZ(3),
    "window_closes_at" TIMESTAMPTZ(3),
    "within_window" BOOLEAN,
    -- The program whose reviewers own it: the assignment's program at the anchor instant.
    "owner_program_id" UUID,
    -- The PRESENCE policy revision of the assignment (scheduled), or the revisions in force
    -- (unscheduled, where no single revision applies; 4.4-Q6).
    "policy_revision_id" UUID,
    "policy_revision_ids" UUID[] NOT NULL DEFAULT '{}',
    "status" "presence_confirmation_status" NOT NULL,
    "flag_reason" "presence_flag_reason",
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "presence_confirmations_pkey" PRIMARY KEY ("id"),
    -- Scheduled: every identity field present; unscheduled: none of them.
    CONSTRAINT "presence_confirmations_scheduled_check" CHECK (
      ("occurrence_id" IS NULL) = ("occurrence_revision" IS NULL)
      AND ("occurrence_id" IS NULL) = ("occurrence_local_date" IS NULL)
      AND ("occurrence_id" IS NULL) = ("assignment_id" IS NULL)
      AND ("occurrence_id" IS NULL) = ("segment_role" IS NULL)
      AND ("occurrence_id" IS NULL) = ("segment_start_at" IS NULL)
      AND ("occurrence_id" IS NULL) = ("segment_end_at" IS NULL)
      AND ("occurrence_id" IS NULL) = ("segment_context" IS NULL)
      AND ("occurrence_id" IS NULL) = ("segment_fingerprint" IS NULL)
      AND ("occurrence_id" IS NULL) = ("fingerprint_version" IS NULL)
      AND ("occurrence_id" IS NULL) = ("window_opens_at" IS NULL)
      AND ("occurrence_id" IS NULL) = ("window_closes_at" IS NULL)
      AND ("occurrence_id" IS NULL) = ("within_window" IS NULL)
      AND ("occurrence_id" IS NULL) = ("policy_revision_id" IS NULL)
      AND ("occurrence_id" IS NULL OR "policy_revision_ids" = '{}')
      AND ("occurrence_id" IS NOT NULL OR cardinality("policy_revision_ids") >= 1)),
    CONSTRAINT "presence_confirmations_segment_check" CHECK (
      ("segment_role" = 'COVERAGE') = ("coverage_assignment_id" IS NOT NULL)
      AND ("coverage_assignment_id" IS NULL) = ("coverage_revision" IS NULL)
      AND ("occurrence_revision" IS NULL OR "occurrence_revision" >= 1)
      AND ("coverage_revision" IS NULL OR "coverage_revision" >= 1)
      AND ("segment_end_at" IS NULL OR "segment_end_at" > "segment_start_at")
      AND ("segment_fingerprint" IS NULL OR octet_length("segment_fingerprint") = 32)
      AND ("fingerprint_version" IS NULL OR "fingerprint_version" = 1)
      AND ("segment_context" IS NULL
           OR (jsonb_typeof("segment_context") = 'object' AND octet_length("segment_context"::text) <= 4096))),
    -- P4-D11: inside the window (both ends inclusive) CONFIRMED; outside FLAGGED, never refused.
    CONSTRAINT "presence_confirmations_window_check" CHECK (
      "window_opens_at" IS NULL
      OR ("window_closes_at" >= "window_opens_at"
          AND "within_window" = ("confirmed_at" >= "window_opens_at" AND "confirmed_at" <= "window_closes_at"))),
    CONSTRAINT "presence_confirmations_status_check" CHECK (
      ("status" <> 'CONFIRMED' OR "flag_reason" IS NULL)
      AND ("status" <> 'FLAGGED' OR "flag_reason" IS NOT NULL)
      AND (("occurrence_id" IS NULL) = ("flag_reason" IS NOT DISTINCT FROM 'UNSCHEDULED'))
      AND ("occurrence_id" IS NULL OR "flag_reason" IS NULL OR "within_window" = false)
      AND ("occurrence_id" IS NULL OR "status" NOT IN ('CONFIRMED', 'FLAGGED')
           OR ("status" = 'CONFIRMED') = "within_window")),
    CONSTRAINT "presence_confirmations_version_check" CHECK ("version" >= 1)
);
-- AI5: one live scheduled confirmation per (Person, occurrence).
CREATE UNIQUE INDEX "presence_confirmations_live_key" ON "presence_confirmations"("person_id", "occurrence_id")
  WHERE "status" IN ('CONFIRMED', 'FLAGGED') AND "occurrence_id" IS NOT NULL;
CREATE UNIQUE INDEX "presence_confirmations_event_key" ON "presence_confirmations"("event_id");
CREATE INDEX "presence_confirmations_person_idx" ON "presence_confirmations"("person_id", "occurrence_local_date");
CREATE INDEX "presence_confirmations_occurrence_idx" ON "presence_confirmations"("occurrence_id")
  WHERE "occurrence_id" IS NOT NULL;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_assignment_id_fkey"
  FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_coverage_assignment_id_fkey"
  FOREIGN KEY ("coverage_assignment_id") REFERENCES "coverage_assignments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_owner_program_id_fkey"
  FOREIGN KEY ("owner_program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "presence_confirmations" ADD CONSTRAINT "presence_confirmations_policy_revision_id_fkey"
  FOREIGN KEY ("policy_revision_id") REFERENCES "attendance_policy_revisions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A confirmation is its event's own record of the Person's own published responsibility; only
-- the review statuses reserved for Batch 4.6 may follow, and nothing else ever changes.
CREATE FUNCTION "presence_confirmation_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ev RECORD;
  occ RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" NOT IN ('CONFIRMED', 'FLAGGED') OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'a presence confirmation is recorded CONFIRMED or FLAGGED'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id", "occurrence_id", "occurrence_revision", "occurred_at" INTO ev
      FROM "attendance_events" WHERE "id" = NEW."event_id";
    IF NOT FOUND OR ev."type" <> 'PRESENCE_CONFIRM' OR ev."person_id" <> NEW."person_id"
       OR ev."occurrence_id" IS DISTINCT FROM NEW."occurrence_id"
       OR ev."occurrence_revision" IS DISTINCT FROM NEW."occurrence_revision"
       OR ev."occurred_at" <> NEW."confirmed_at" THEN
      RAISE EXCEPTION 'a presence confirmation records its Person''s own PRESENCE_CONFIRM event'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."occurrence_id" IS NOT NULL THEN
      SELECT o."person_id", o."published_revision", r."assignment_id", r."local_date",
             r."status" AS revision_status INTO occ
        FROM "shift_occurrences" o
        JOIN "shift_occurrence_revisions" r
          ON r."occurrence_id" = o."id" AND r."revision" = NEW."occurrence_revision"
        WHERE o."id" = NEW."occurrence_id";
      IF NOT FOUND OR occ."published_revision" IS NULL OR occ.revision_status = 'CANCELLED'
         OR NEW."occurrence_revision" > occ."published_revision"
         OR occ."local_date" <> NEW."occurrence_local_date" THEN
        RAISE EXCEPTION 'a presence confirmation references a published occurrence revision'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."segment_role" = 'ORIGINAL' THEN
        IF occ."person_id" <> NEW."person_id" OR occ."assignment_id" <> NEW."assignment_id" THEN
          RAISE EXCEPTION 'an ORIGINAL confirmation is the holder''s own, under the duty''s assignment'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSIF NOT EXISTS (
          SELECT 1 FROM "coverage_assignments" c
          JOIN "coverage_assignment_revisions" cr
            ON cr."coverage_id" = c."id" AND cr."revision" = NEW."coverage_revision"
          WHERE c."id" = NEW."coverage_assignment_id" AND c."occurrence_id" = NEW."occurrence_id"
            AND c."substitute_person_id" = NEW."person_id"
            AND c."substitute_assignment_id" = NEW."assignment_id"
            AND c."published_revision" IS NOT NULL AND NEW."coverage_revision" <= c."published_revision"
            AND cr."status" = 'CONFIRMED' AND cr."substitute_person_id" = NEW."person_id"
            AND cr."substitute_assignment_id" = NEW."assignment_id") THEN
        RAISE EXCEPTION 'a COVERAGE confirmation is the substitute''s own published coverage'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."event_id" <> OLD."event_id"
     OR NEW."confirmed_at" <> OLD."confirmed_at"
     OR NEW."occurrence_id" IS DISTINCT FROM OLD."occurrence_id"
     OR NEW."occurrence_revision" IS DISTINCT FROM OLD."occurrence_revision"
     OR NEW."occurrence_local_date" IS DISTINCT FROM OLD."occurrence_local_date"
     OR NEW."assignment_id" IS DISTINCT FROM OLD."assignment_id"
     OR NEW."segment_role" IS DISTINCT FROM OLD."segment_role"
     OR NEW."coverage_assignment_id" IS DISTINCT FROM OLD."coverage_assignment_id"
     OR NEW."coverage_revision" IS DISTINCT FROM OLD."coverage_revision"
     OR NEW."segment_start_at" IS DISTINCT FROM OLD."segment_start_at"
     OR NEW."segment_end_at" IS DISTINCT FROM OLD."segment_end_at"
     OR NEW."segment_context" IS DISTINCT FROM OLD."segment_context"
     OR NEW."segment_fingerprint" IS DISTINCT FROM OLD."segment_fingerprint"
     OR NEW."fingerprint_version" IS DISTINCT FROM OLD."fingerprint_version"
     OR NEW."window_opens_at" IS DISTINCT FROM OLD."window_opens_at"
     OR NEW."window_closes_at" IS DISTINCT FROM OLD."window_closes_at"
     OR NEW."within_window" IS DISTINCT FROM OLD."within_window"
     OR NEW."owner_program_id" IS DISTINCT FROM OLD."owner_program_id"
     OR NEW."policy_revision_id" IS DISTINCT FROM OLD."policy_revision_id"
     OR NEW."policy_revision_ids" <> OLD."policy_revision_ids"
     OR NEW."flag_reason" IS DISTINCT FROM OLD."flag_reason"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'a presence confirmation''s evidence never changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Batch 4.6 review outcomes only: a live confirmation may be REJECTED or SUPERSEDED, once.
  IF NEW."status" <> OLD."status" THEN
    IF NOT (OLD."status" IN ('CONFIRMED', 'FLAGGED') AND NEW."status" IN ('REJECTED', 'SUPERSEDED'))
       OR NEW."version" <> OLD."version" + 1 THEN
      RAISE EXCEPTION 'presence confirmation transition % -> % is not allowed', OLD."status", NEW."status"
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a presence confirmation changes only through a review outcome'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "presence_confirmations_guard" BEFORE INSERT OR UPDATE ON "presence_confirmations"
  FOR EACH ROW EXECUTE FUNCTION "presence_confirmation_guard"();
CREATE TRIGGER "presence_confirmations_no_delete" BEFORE DELETE ON "presence_confirmations"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "presence_confirmations_no_truncate" BEFORE TRUNCATE ON "presence_confirmations"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Attendance events: the 4.3A insert guard, plus the PRESENCE_CONFIRM occurrence rule (AI13)
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "attendance_event_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."local_date" <> "attendance_local_date"(NEW."occurred_at") THEN
    RAISE EXCEPTION 'an attendance event''s local date is the organization date of its instant'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."declared_assignment_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "assignments" a
       WHERE a."id" = NEW."declared_assignment_id" AND a."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'a declared assignment belongs to the event''s Person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."supersedes_event_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "attendance_events" e
       WHERE e."id" = NEW."supersedes_event_id" AND e."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'a correction or void supersedes an event of the same Person'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 4.4: a presence confirmation names the Person's own occurrence (the holder, or the
  -- substitute of published coverage) at a published revision; a responsibility confirmation
  -- never carries an employee assignment declaration (4.4-Q7).
  IF NEW."type" = 'PRESENCE_CONFIRM' THEN
    IF NEW."declared_assignment_id" IS NOT NULL THEN
      RAISE EXCEPTION 'a presence confirmation carries no assignment declaration'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."occurrence_id" IS NOT NULL AND (
         NEW."occurrence_revision" IS NULL OR NOT EXISTS (
           SELECT 1 FROM "shift_occurrences" o
           WHERE o."id" = NEW."occurrence_id" AND o."published_revision" >= NEW."occurrence_revision"
             AND (o."person_id" = NEW."person_id" OR EXISTS (
                   SELECT 1 FROM "coverage_assignments" c
                   WHERE c."occurrence_id" = o."id" AND c."substitute_person_id" = NEW."person_id"
                     AND c."published_revision" IS NOT NULL)))) THEN
      RAISE EXCEPTION 'a presence confirmation names the Person''s own published occurrence'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Attendance exceptions: the confirmation subject, and subjects owned by the Person
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "attendance_exceptions" ADD COLUMN "confirmation_id" UUID;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_confirmation_id_fkey"
  FOREIGN KEY ("confirmation_id") REFERENCES "presence_confirmations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "attendance_exceptions_confirmation_idx" ON "attendance_exceptions"("confirmation_id")
  WHERE "confirmation_id" IS NOT NULL;
ALTER TABLE "attendance_exceptions" DROP CONSTRAINT "attendance_exceptions_subject_check";
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_subject_check" CHECK (
  "event_id" IS NOT NULL OR "session_id" IS NOT NULL OR "break_id" IS NOT NULL
  OR "occurrence_id" IS NOT NULL OR "confirmation_id" IS NOT NULL);

CREATE OR REPLACE FUNCTION "attendance_exception_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'an attendance exception is raised OPEN' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW."event_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "attendance_events" e
          WHERE e."id" = NEW."event_id" AND e."person_id" = NEW."person_id"))
       OR (NEW."session_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "timed_sessions" s
          WHERE s."id" = NEW."session_id" AND s."person_id" = NEW."person_id"))
       OR (NEW."break_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "session_breaks" b
          WHERE b."id" = NEW."break_id" AND b."person_id" = NEW."person_id"))
       -- Batch 4.4: a confirmation subject is the Person's own; an occurrence subject is one the
       -- Person holds or covers (never another Person's responsibility).
       OR (NEW."confirmation_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "presence_confirmations" p
          WHERE p."id" = NEW."confirmation_id" AND p."person_id" = NEW."person_id"))
       OR (NEW."occurrence_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "shift_occurrences" o
          WHERE o."id" = NEW."occurrence_id" AND (o."person_id" = NEW."person_id" OR EXISTS (
            SELECT 1 FROM "coverage_assignments" c
            WHERE c."occurrence_id" = o."id" AND c."substitute_person_id" = NEW."person_id")))) THEN
      RAISE EXCEPTION 'an attendance exception concerns its own Person''s evidence'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."type" <> OLD."type" OR NEW."severity" <> OLD."severity"
     OR NEW."owner_program_id" IS DISTINCT FROM OLD."owner_program_id"
     OR NEW."event_id" IS DISTINCT FROM OLD."event_id" OR NEW."session_id" IS DISTINCT FROM OLD."session_id"
     OR NEW."break_id" IS DISTINCT FROM OLD."break_id"
     OR NEW."occurrence_id" IS DISTINCT FROM OLD."occurrence_id"
     OR NEW."confirmation_id" IS DISTINCT FROM OLD."confirmation_id"
     OR NEW."dedupe_key" <> OLD."dedupe_key" OR NEW."details" <> OLD."details"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'an attendance exception''s cause never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'OPEN' AND NEW."status" IN ('RESOLVED', 'DISMISSED', 'SUPERSEDED'))
       OR (OLD."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" = 'OPEN')) THEN
    RAISE EXCEPTION 'attendance exception transition % -> % is not allowed', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Jobs: the presence detection job and its durable progress (4.4-Q5)
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "attendance_job_runs" DROP CONSTRAINT "attendance_job_runs_job_check";
ALTER TABLE "attendance_job_runs" ADD CONSTRAINT "attendance_job_runs_job_check" CHECK (
  "job" IN ('MISSING_CLOCK_OUT_DETECTION', 'PHYSICAL_RECOMPUTE', 'SHORT_LIVED_CLEANUP',
            'PRESENCE_NOT_CONFIRMED_DETECTION'));

CREATE TABLE "attendance_job_watermarks" (
    "job" VARCHAR(40) NOT NULL,
    -- The activation boundary: responsibilities starting earlier are never reported.
    "activated_at" TIMESTAMPTZ(3) NOT NULL,
    -- Every eligible responsibility whose confirmation window closed at or before this instant
    -- has been examined. Advanced only after a whole chunk succeeded; never moves back.
    "watermark" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_job_watermarks_pkey" PRIMARY KEY ("job"),
    CONSTRAINT "attendance_job_watermarks_check" CHECK (
      "job" IN ('PRESENCE_NOT_CONFIRMED_DETECTION') AND "watermark" >= "activated_at")
);

CREATE FUNCTION "attendance_job_watermark_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."job" <> OLD."job" OR NEW."activated_at" <> OLD."activated_at" THEN
    RAISE EXCEPTION 'a detection activation boundary never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."watermark" < OLD."watermark" THEN
    RAISE EXCEPTION 'a detection watermark never moves back' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_job_watermarks_guard" BEFORE UPDATE ON "attendance_job_watermarks"
  FOR EACH ROW EXECUTE FUNCTION "attendance_job_watermark_guard"();
CREATE TRIGGER "attendance_job_watermarks_no_delete" BEFORE DELETE ON "attendance_job_watermarks"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "attendance_job_watermarks_no_truncate" BEFORE TRUNCATE ON "attendance_job_watermarks"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- Detection candidates are published live duties by start instant (bounded chunks, 4.4-Q5).
CREATE INDEX "shift_occurrences_published_start_idx" ON "shift_occurrences"("published_start_at")
  WHERE "published_live";

-- Activation (4.4-Q5): responsibilities that started before this migration are never reported.
INSERT INTO "attendance_job_watermarks" ("job", "activated_at", "watermark", "updated_at")
VALUES ('PRESENCE_NOT_CONFIRMED_DETECTION', date_trunc('milliseconds', now()),
        date_trunc('milliseconds', now()), now());

-- ---------------------------------------------------------------------------------------------
-- Invariant view: every earlier row plus P1 and P2 (Batch 4.4)
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE VIEW "attendance_invariant_violations" AS
 SELECT invariant,
    entity_type,
    entity_id,
    detail
   FROM ( SELECT 'AI7'::text AS invariant,
            'attendance_policy_binding'::text AS entity_type,
            x.id AS entity_id,
            'overlaps '::text || y.id AS detail
           FROM attendance_policy_bindings x
             JOIN attendance_policy_bindings y ON y.level = x.level AND y.target_id = x.target_id AND y.id > x.id AND daterange(x.effective_from, x.effective_to, '[]'::text) && daterange(y.effective_from, y.effective_to, '[]'::text)
        UNION ALL
         SELECT 'AI8'::text,
            'attendance_policy'::text,
            c.policy_id,
            ('revision '::text || c.revision) || ' breaks the chain'::text
           FROM ( SELECT attendance_policy_revisions.policy_id,
                    attendance_policy_revisions.revision,
                    attendance_policy_revisions.effective_to,
                    lead(attendance_policy_revisions.effective_from) OVER w AS next_from,
                    row_number() OVER w AS n
                   FROM attendance_policy_revisions
                  WINDOW w AS (PARTITION BY attendance_policy_revisions.policy_id ORDER BY attendance_policy_revisions.revision)) c
          WHERE c.revision <> c.n OR c.next_from IS NULL AND c.effective_to IS NOT NULL OR c.next_from IS NOT NULL AND c.effective_to IS DISTINCT FROM (c.next_from - 1)
        UNION ALL
         SELECT 'AI8'::text,
            'attendance_policy'::text,
            p.id,
            'no revision'::text
           FROM attendance_policies p
          WHERE NOT (EXISTS ( SELECT 1
                   FROM attendance_policy_revisions r
                  WHERE r.policy_id = p.id))
        UNION ALL
         SELECT 'AI21'::text,
            'attendance_policy_binding'::text,
            c.id,
            'chain broken for target '::text || c.target_id
           FROM ( SELECT attendance_policy_bindings.id,
                    attendance_policy_bindings.target_id,
                    attendance_policy_bindings.effective_to,
                    attendance_policy_bindings.binding_key,
                    lead(attendance_policy_bindings.effective_from) OVER w AS next_from,
                    first_value(attendance_policy_bindings.binding_key) OVER w AS first_key
                   FROM attendance_policy_bindings
                  WINDOW w AS (PARTITION BY attendance_policy_bindings.level, attendance_policy_bindings.target_id ORDER BY attendance_policy_bindings.effective_from)) c
          WHERE c.binding_key <> c.first_key OR c.next_from IS NULL AND c.effective_to IS NOT NULL OR c.next_from IS NOT NULL AND c.effective_to IS DISTINCT FROM (c.next_from - 1)
        UNION ALL
         SELECT 'AI21'::text,
            'attendance_policy_binding'::text,
            b.id,
            ('invalid '::text || b.level) || ' target'::text
           FROM attendance_policy_bindings b
          WHERE NOT
                CASE b.level
                    WHEN 'ASSIGNMENT'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM assignments a
                      WHERE a.id = b.target_id))
                    WHEN 'POSITION'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM positions p
                      WHERE p.id = b.target_id))
                    WHEN 'PROGRAM'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM programs p
                      WHERE p.id = b.target_id))
                    WHEN 'ORGANIZATION'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM organizations o
                      WHERE o.id = b.target_id))
                    ELSE false
                END
        UNION ALL
         SELECT 'AI21'::text,
            'attendance_policy_binding'::text,
            b.id,
            'starts before policy '::text || b.policy_id
           FROM attendance_policy_bindings b
          WHERE NOT (EXISTS ( SELECT 1
                   FROM attendance_policy_revisions r
                  WHERE r.policy_id = b.policy_id AND r.effective_from <= b.effective_from))
        UNION ALL
         SELECT 'ACX'::text,
            'assignment'::text,
            a.id,
            'context history inconsistent'::text
           FROM assignments a
          WHERE NOT (EXISTS ( SELECT 1
                   FROM assignment_context_history h
                  WHERE h.assignment_id = a.id AND h.valid_to IS NULL AND h.reliable AND h.position_id = a.position_id AND h.program_id = a.program_id)) OR NOT (EXISTS ( SELECT 1
                   FROM assignment_context_history h
                  WHERE h.assignment_id = a.id AND h.valid_from IS NULL)) OR (EXISTS ( SELECT 1
                   FROM ( SELECT h.valid_from,
                            lag(h.valid_to) OVER w AS prev_to,
                            row_number() OVER w AS n
                           FROM assignment_context_history h
                          WHERE h.assignment_id = a.id
                          WINDOW w AS (ORDER BY h.valid_from NULLS FIRST)) c
                  WHERE c.n > 1 AND c.valid_from IS DISTINCT FROM c.prev_to)) OR (EXISTS ( SELECT 1
                   FROM assignment_context_history h
                  WHERE h.assignment_id = a.id AND h.provenance::text = 'TRANSITION'::text AND NOT (EXISTS ( SELECT 1
                           FROM workforce_revisions w
                          WHERE w.entity_type::text = 'assignment'::text AND w.entity_id = a.id AND w.recorded_at = h.valid_from))))
        UNION ALL
         SELECT 'K1'::text,
            'kiosk_device'::text,
            d.id,
            'credential or actions invalid'::text
           FROM kiosk_devices d
          WHERE (d.status = ANY (ARRAY['ACTIVE'::kiosk_device_status, 'SUSPENDED'::kiosk_device_status])) AND (d.public_key IS NULL OR octet_length(d.public_key) <> 91 OR d.credential_version < 1) OR (( SELECT count(DISTINCT x.x) AS count
                   FROM unnest(d.permitted_actions) x(x))) <> cardinality(d.permitted_actions)
        UNION ALL
         SELECT 'K2'::text,
            'attendance_identity'::text,
            i.person_id,
            ('number '::text || i.attendance_number::text) || ' not reserved'::text
           FROM attendance_identities i
          WHERE NOT (EXISTS ( SELECT 1
                   FROM attendance_number_reservations r
                  WHERE r.attendance_number = i.attendance_number AND r.person_id = i.person_id AND r.retired_at IS NULL))
        UNION ALL
         SELECT 'K3'::text,
            'attendance_number_reservation'::text,
            r.person_id,
            ('live number '::text || r.attendance_number::text) || ' unused'::text
           FROM attendance_number_reservations r
          WHERE r.retired_at IS NULL AND NOT (EXISTS ( SELECT 1
                   FROM attendance_identities i
                  WHERE i.person_id = r.person_id AND i.attendance_number = r.attendance_number))
        UNION ALL
         SELECT 'K4'::text,
            'kiosk_interaction_token'::text,
            t.person_id,
            'token versions ahead of their credentials'::text
           FROM kiosk_interaction_tokens t
             JOIN kiosk_devices d ON d.id = t.device_id
             LEFT JOIN attendance_identities i ON i.person_id = t.person_id
          WHERE t.credential_version > d.credential_version OR i.person_id IS NULL OR t.pin_version > i.pin_version
        UNION ALL
         SELECT 'K5'::text,
            'kiosk_nonce'::text,
            n.device_id,
            'nonce credential version invalid'::text
           FROM kiosk_nonces n
             JOIN kiosk_devices d ON d.id = n.device_id
          WHERE n.credential_version > d.credential_version
        UNION ALL
         SELECT 'T1'::text,
            'attendance_event'::text,
            e.id,
            'no recompute request for '::text || e.local_date
           FROM attendance_events e
          WHERE NOT (EXISTS ( SELECT 1
                   FROM attendance_recompute_requests q
                  WHERE q.person_id = e.person_id AND q.local_date = e.local_date))
        UNION ALL
         SELECT 'T2'::text,
            'session_break'::text,
            b.id,
            'break inconsistent with session '::text || s.id
           FROM session_breaks b
             JOIN timed_sessions s ON s.id = b.session_id
          WHERE b.end_at IS NULL AND (s.status <> ALL (ARRAY['OPEN'::timed_session_status, 'UNRESOLVED'::timed_session_status])) OR b.start_at < s.start_at OR COALESCE(b.end_at, b.start_at) > COALESCE(s.end_at, s.horizon_at)
        UNION ALL
         SELECT 'T3'::text,
            'timed_session'::text,
            s.id,
            'session rules do not match revision '::text || r.id
           FROM timed_sessions s
             JOIN attendance_policy_revisions r ON r.id = s.session_rules_revision_id
          WHERE (r.rules -> 'session'::text) IS NULL OR (((r.rules -> 'session'::text) ->> 'maxSessionMinutes'::text)::integer) <> s.max_session_minutes OR (((r.rules -> 'session'::text) ->> 'longSessionMinutes'::text)::integer) IS DISTINCT FROM s.long_session_minutes
        UNION ALL
         SELECT 'T4'::text,
            'attendance_event'::text,
            e.id,
            'orphan clock-out without MISSING_CLOCK_IN'::text
           FROM attendance_events e
          WHERE e.type = 'CLOCK_OUT'::attendance_event_type AND NOT (EXISTS ( SELECT 1
                   FROM timed_sessions s
                  WHERE s.end_event_id = e.id)) AND NOT (EXISTS ( SELECT 1
                   FROM session_breaks b
                  WHERE b.end_event_id = e.id AND NOT b.auto_closed)) AND NOT (EXISTS ( SELECT 1
                   FROM attendance_exceptions x
                  WHERE x.event_id = e.id AND x.type = 'MISSING_CLOCK_IN'::attendance_exception_type))
        UNION ALL
         SELECT 'T5'::text,
            'timed_session'::text,
            s.id,
            'unresolved without MISSING_CLOCK_OUT'::text
           FROM timed_sessions s
          WHERE s.status = 'UNRESOLVED'::timed_session_status AND NOT (EXISTS ( SELECT 1
                   FROM attendance_exceptions x
                  WHERE x.session_id = s.id AND x.type = 'MISSING_CLOCK_OUT'::attendance_exception_type))
        UNION ALL
         SELECT 'P1'::text,
            'presence_confirmation'::text,
            p.id,
            'confirmation and event disagree'::text
           FROM presence_confirmations p
             LEFT JOIN attendance_events e ON e.id = p.event_id
          WHERE e.id IS NULL OR e.type <> 'PRESENCE_CONFIRM'::attendance_event_type OR e.person_id <> p.person_id
             OR e.occurrence_id IS DISTINCT FROM p.occurrence_id OR e.occurrence_revision IS DISTINCT FROM p.occurrence_revision
             OR e.occurred_at <> p.confirmed_at
        UNION ALL
         SELECT 'P2'::text,
            'attendance_event'::text,
            e.id,
            'presence event without its confirmation'::text
           FROM attendance_events e
          WHERE e.type = 'PRESENCE_CONFIRM'::attendance_event_type AND e.source = 'KIOSK'::attendance_event_source
            AND NOT (EXISTS ( SELECT 1
                   FROM presence_confirmations p
                  WHERE p.event_id = e.id))) v;
