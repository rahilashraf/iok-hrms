-- Phase 4, Batch 4.6-min A: exception review and employee correction requests (OPEN-DECISIONS
-- §0o D1-D5; API-CONTRACTS §7, §8; DATA-MODEL §7; BATCH-4.6MIN-A-NOTES). Additive only: no
-- evidence, session, break, derivation or exception row is changed, and no existing guard is
-- weakened. One guard is REPLACED by a stricter version (every earlier rule kept verbatim):
--
-- * `attendance_exception_guard`: also refuses a resolution or dismissal recorded by a user
--   linked to the exception's own Person (D3).
-- * `attendance_correction_requests` (new): an employee's request; it never changes evidence by
--   itself. Content is immutable; transitions are SUBMITTED -> REJECTED or WITHDRAWN (and
--   ACCEPTED, which needs its correction event: Batch 4.6-min B). The requester is the account
--   linked to the Person at submission; a decider is never the requester's account or a user
--   linked to the Person (PERMISSIONS-AND-SCOPES §4, no override); at most 10 SUBMITTED requests
--   per Person (D5); never deleted.

-- ---------------------------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------------------------
CREATE TYPE "attendance_correction_kind" AS ENUM ('MISSING_PUNCH', 'WRONG_TIME', 'WRONG_ASSIGNMENT', 'OTHER');
CREATE TYPE "attendance_correction_status" AS ENUM ('SUBMITTED', 'ACCEPTED', 'REJECTED', 'WITHDRAWN');

-- ---------------------------------------------------------------------------------------------
-- attendance_exceptions: no self-review (D3)
-- ---------------------------------------------------------------------------------------------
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
    -- Batch 4.5A: only the derivation records a derivation owner, and only for its own types.
    IF NEW."derivation_owner_date" IS NOT NULL AND NEW."type" NOT IN (
         'UNSCHEDULED_ATTENDANCE', 'AMBIGUOUS_ALLOCATION', 'LATE_START', 'EARLY_DEPARTURE',
         'UNAUTHORIZED_OVERLAP', 'REQUIRED_BREAK_NOT_TAKEN', 'LOCATION_MISMATCH') THEN
      RAISE EXCEPTION 'only derivation exceptions record a derivation owner'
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
     OR NEW."derivation_owner_date" IS DISTINCT FROM OLD."derivation_owner_date"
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
  -- Batch 4.5A (Q4): a supersession is recorded once, with its transition, and never changes.
  IF (NEW."superseded_at" IS DISTINCT FROM OLD."superseded_at"
      OR NEW."superseded_reason" IS DISTINCT FROM OLD."superseded_reason"
      OR NEW."superseded_derivation_hash" IS DISTINCT FROM OLD."superseded_derivation_hash")
     AND NOT (OLD."status" = 'OPEN' AND NEW."status" = 'SUPERSEDED') THEN
    RAISE EXCEPTION 'a supersession is recorded only with its transition' USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 4.6-min A (D3): an exception is never resolved or dismissed by its own Person (no
  -- override). The reopening actor is not stored on the row; the API refuses self-reopening.
  IF NEW."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" IS DISTINCT FROM OLD."status"
     AND EXISTS (SELECT 1 FROM "users" u
                 WHERE u."id" = NEW."resolved_by_id" AND u."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'an attendance exception is never reviewed by its own Person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'OPEN' AND NEW."status" = 'SUPERSEDED' THEN
    -- Only the derivation supersedes, and only what it owns: derivation-raised exceptions, or a
    -- PRESENCE_NOT_CONFIRMED prompt whose responsibility a published cancellation or release
    -- removed. Never capture-time, security or SCHEDULE_CHANGED_AFTER_CAPTURE exceptions.
    IF coalesce(current_setting('iok.attendance_derivation', true), '') <> 'on' THEN
      RAISE EXCEPTION 'only the derivation supersedes an exception' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT (
         (OLD."derivation_owner_date" IS NOT NULL AND NEW."superseded_reason" = 'CAUSE_NO_LONGER_DERIVED')
         OR (OLD."type" = 'PRESENCE_NOT_CONFIRMED' AND NEW."superseded_reason" IN (
               'PUBLISHED_CANCELLATION', 'PUBLISHED_RELEASE', 'PUBLISHED_COVERAGE_WITHDRAWN'))) THEN
      RAISE EXCEPTION 'this exception cannot be superseded by derivation' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- attendance_correction_requests
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_correction_requests" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,
    "kind" "attendance_correction_kind" NOT NULL,
    -- Validated by the API per kind (ids and instants only; never free text).
    "proposed" JSONB NOT NULL DEFAULT '{}',
    "reason" VARCHAR(500) NOT NULL,
    "status" "attendance_correction_status" NOT NULL DEFAULT 'SUBMITTED',
    "decided_by_id" UUID,
    "decision_reason" VARCHAR(500),
    "decided_at" TIMESTAMPTZ(3),
    "withdrawn_at" TIMESTAMPTZ(3),
    -- Batch 4.6-min B: the correction event an acceptance appended.
    "result_event_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_correction_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_correction_requests_proposed_check" CHECK (
      jsonb_typeof("proposed") = 'object' AND octet_length("proposed"::text) <= 2048),
    CONSTRAINT "attendance_correction_requests_reason_check" CHECK (
      char_length(btrim("reason")) >= 5
      AND ("decision_reason" IS NULL OR char_length(btrim("decision_reason")) >= 5)),
    CONSTRAINT "attendance_correction_requests_state_check" CHECK (
      ("status" = 'SUBMITTED' AND "decided_by_id" IS NULL AND "decision_reason" IS NULL
         AND "decided_at" IS NULL AND "withdrawn_at" IS NULL AND "result_event_id" IS NULL)
      OR ("status" = 'WITHDRAWN' AND "withdrawn_at" IS NOT NULL AND "decided_by_id" IS NULL
         AND "decision_reason" IS NULL AND "decided_at" IS NULL AND "result_event_id" IS NULL)
      OR ("status" = 'REJECTED' AND "decided_by_id" IS NOT NULL AND "decision_reason" IS NOT NULL
         AND "decided_at" IS NOT NULL AND "withdrawn_at" IS NULL AND "result_event_id" IS NULL)
      OR ("status" = 'ACCEPTED' AND "decided_by_id" IS NOT NULL AND "decision_reason" IS NOT NULL
         AND "decided_at" IS NOT NULL AND "withdrawn_at" IS NULL AND "result_event_id" IS NOT NULL)),
    CONSTRAINT "attendance_correction_requests_version_check" CHECK ("version" >= 1)
);
CREATE INDEX "attendance_correction_requests_open_idx" ON "attendance_correction_requests"("person_id")
  WHERE "status" = 'SUBMITTED';
CREATE INDEX "attendance_correction_requests_status_idx" ON "attendance_correction_requests"(
  "status", "local_date", "id");
CREATE INDEX "attendance_correction_requests_person_idx" ON "attendance_correction_requests"(
  "person_id", "local_date");
ALTER TABLE "attendance_correction_requests" ADD CONSTRAINT "attendance_correction_requests_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_correction_requests" ADD CONSTRAINT "attendance_correction_requests_requested_by_user_id_fkey"
  FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_correction_requests" ADD CONSTRAINT "attendance_correction_requests_decided_by_id_fkey"
  FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_correction_requests" ADD CONSTRAINT "attendance_correction_requests_result_event_id_fkey"
  FOREIGN KEY ("result_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "attendance_correction_request_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'SUBMITTED' THEN
      RAISE EXCEPTION 'a correction request is submitted' USING ERRCODE = 'check_violation';
    END IF;
    -- Only the account linked to the Person requests for them.
    IF NOT EXISTS (SELECT 1 FROM "users" u
                   WHERE u."id" = NEW."requested_by_user_id" AND u."person_id" = NEW."person_id") THEN
      RAISE EXCEPTION 'a correction request is made by the Person''s own account'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- D5: at most 10 SUBMITTED requests per Person. The Person row lock (the one the API takes
    -- first, so no new lock order) serializes concurrent inserts even outside the API.
    PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM "attendance_correction_requests" r
        WHERE r."person_id" = NEW."person_id" AND r."status" = 'SUBMITTED') >= 10 THEN
      RAISE EXCEPTION 'too many open correction requests' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id"
     OR NEW."requested_by_user_id" <> OLD."requested_by_user_id"
     OR NEW."local_date" <> OLD."local_date" OR NEW."kind" <> OLD."kind"
     OR NEW."proposed" <> OLD."proposed" OR NEW."reason" <> OLD."reason"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'a correction request''s content never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" <> 'SUBMITTED' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'a % correction request does not change', OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" IN ('ACCEPTED', 'REJECTED') THEN
    -- No self-decision (PERMISSIONS-AND-SCOPES §4; no override).
    IF NEW."decided_by_id" = NEW."requested_by_user_id"
       OR EXISTS (SELECT 1 FROM "users" u
                  WHERE u."id" = NEW."decided_by_id" AND u."person_id" = NEW."person_id") THEN
      RAISE EXCEPTION 'a correction request is never decided by its requester'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF NEW."status" = 'ACCEPTED' AND NOT EXISTS (
       SELECT 1 FROM "attendance_events" e
       WHERE e."id" = NEW."result_event_id" AND e."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'an accepted correction request names its Person''s correction event'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "attendance_correction_requests_guard" BEFORE INSERT OR UPDATE ON "attendance_correction_requests"
  FOR EACH ROW EXECUTE FUNCTION "attendance_correction_request_guard"();
CREATE TRIGGER "attendance_correction_requests_no_delete" BEFORE DELETE ON "attendance_correction_requests"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "attendance_correction_requests_no_truncate" BEFORE TRUNCATE ON "attendance_correction_requests"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();
