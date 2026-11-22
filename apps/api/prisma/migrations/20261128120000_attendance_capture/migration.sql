-- Phase 4, Batch 4.3A: attendance capture core
-- (docs/phase-4/ARCHITECTURE.md §3–§5 and §8, DATA-MODEL.md §3, §5–§7, CONCURRENCY-AND-INVARIANTS.md
-- §2–§5, OPEN-DECISIONS §0f; BATCH-4.3A-NOTES.md).
--
-- * `attendance_events`: raw evidence, append-only (UPDATE, DELETE and TRUNCATE refused). A KIOSK
--   event is stamped with the server receipt time (`occurred_at = received_at`); a SYSTEM event is
--   only ever SESSION_UNRESOLVED; MANUAL, CORRECTION and VOID shapes are reserved for 4.3B/4.6;
--   the Phase 5 VOLUNTEER_MANUAL source is reserved and cannot be inserted yet. The local date is
--   always the organization-local date of `occurred_at` (trigger).
-- * `timed_sessions`: one Person's physical timed work (single clock-in, AI2), non-overlapping with
--   every other non-void session of the Person through `horizon_at` (AI3, review F1). Session-wide
--   rules come from the ORGANIZATION policy revision in force at the start (P4-D29) and are never
--   changed afterwards. Transitions are enforced by trigger; no end time is ever invented.
-- * `session_breaks`: the physical breaks of a session (AI4); paid or unpaid is decided per
--   allocation in Batch 4.5, never stored here.
-- * `attendance_exceptions`: the review-item model with deduplication across OPEN, RESOLVED and
--   DISMISSED (AI9). Lifecycle actions are Batch 4.6.
-- * `attendance_recompute_requests`: durable Person-day requests written in the same transaction
--   as the evidence (AI19, review F5); not drained in 4.3A (4.3-Q9).
-- * `attendance_request_keys`: device-scoped kiosk idempotency (P4-D24: 24 hours; 4.3-Q2).
-- * `attendance_invariant_violations`: every earlier row plus the Batch 4.3A checks (T1–T5).

-- ---------------------------------------------------------------------------------------------
-- Enums.
-- ---------------------------------------------------------------------------------------------
CREATE TYPE "attendance_event_type" AS ENUM (
  'CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END', 'PRESENCE_CONFIRM', 'CORRECTION', 'VOID',
  'SESSION_ABANDONED', 'SESSION_UNRESOLVED');
CREATE TYPE "attendance_event_source" AS ENUM ('KIOSK', 'MANUAL', 'SYSTEM', 'VOLUNTEER_MANUAL');
CREATE TYPE "attendance_void_scope" AS ENUM ('EVENT', 'LAST_CORRECTION');
CREATE TYPE "timed_session_status" AS ENUM ('OPEN', 'CLOSED', 'UNRESOLVED', 'VOID');
CREATE TYPE "attendance_exception_type" AS ENUM (
  'MISSING_CLOCK_IN', 'MISSING_CLOCK_OUT', 'DUPLICATE_ATTEMPT', 'UNSCHEDULED_ATTENDANCE',
  'LATE_START', 'EARLY_DEPARTURE', 'LONG_SESSION', 'REQUIRED_BREAK_NOT_TAKEN', 'BREAK_END_MISSING',
  'PRESENCE_NOT_CONFIRMED', 'PRESENCE_OUTSIDE_WINDOW', 'UNSCHEDULED_PRESENCE',
  'AMBIGUOUS_ALLOCATION', 'UNAUTHORIZED_OVERLAP', 'SCHEDULE_CHANGED_AFTER_CAPTURE',
  'LOCATION_MISMATCH', 'NETWORK_UNEXPECTED', 'INCONSISTENT_EVIDENCE');
CREATE TYPE "attendance_exception_severity" AS ENUM ('INFO', 'REVIEW', 'BLOCKS_APPROVAL');
CREATE TYPE "attendance_exception_status" AS ENUM ('OPEN', 'RESOLVED', 'DISMISSED', 'SUPERSEDED');
CREATE TYPE "attendance_recompute_reason" AS ENUM (
  'EVENT', 'PUBLICATION', 'OVERLAP_REVOKED', 'ASSIGNMENT_CHANGED', 'RECALCULATION');

-- The organization-local date of an instant (America/Toronto unless configured otherwise).
CREATE FUNCTION "attendance_local_date"(at TIMESTAMPTZ) RETURNS DATE
LANGUAGE sql STABLE AS $$
  SELECT (at AT TIME ZONE coalesce((SELECT "timezone" FROM "organizations" LIMIT 1),
                                   'America/Toronto'))::date
$$;

CREATE FUNCTION "attendance_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE FUNCTION "attendance_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are kept for history and never deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Raw evidence (AI1, AI11).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_events" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "type" "attendance_event_type" NOT NULL,
    "source" "attendance_event_source" NOT NULL,
    -- Authoritative instant: the server receipt time for KIOSK, the asserted time for MANUAL.
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    -- Untrusted, diagnostic only; never used for working time.
    "client_reported_at" TIMESTAMPTZ(3),
    "local_date" DATE NOT NULL,
    "device_id" UUID,
    "actor_user_id" UUID,
    "idempotency_scope" VARCHAR(80),
    "idempotency_key" UUID,
    "request_hash" BYTEA,
    "occurrence_id" UUID,
    "occurrence_revision" INTEGER,
    -- The employee's optional declaration (P4-D15); never applied automatically.
    "declared_assignment_id" UUID,
    "supersedes_event_id" UUID,
    "corrected_occurred_at" TIMESTAMPTZ(3),
    "void_scope" "attendance_void_scope",
    "reason" VARCHAR(500),
    -- P4-D29: the ORGANIZATION revision whose session rules applied (session-starting events).
    "session_rules_revision_id" UUID,
    -- The policy revisions resolved for the Person's assignments at capture (reproducibility).
    "policy_revision_ids" UUID[] NOT NULL DEFAULT '{}',
    "correlation_id" VARCHAR(128),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_events_pkey" PRIMARY KEY ("id"),
    -- No evidence in the future; a kiosk event is stamped with the server receipt time.
    CONSTRAINT "attendance_events_time_check" CHECK ("occurred_at" <= "received_at"),
    CONSTRAINT "attendance_events_source_check" CHECK (
      ("source" = 'KIOSK' AND "device_id" IS NOT NULL AND "actor_user_id" IS NULL
        AND "occurred_at" = "received_at" AND "idempotency_key" IS NOT NULL
        AND "idempotency_scope" = 'device:' || "device_id"::text
        AND "request_hash" IS NOT NULL AND octet_length("request_hash") = 32
        AND "type" IN ('CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END', 'PRESENCE_CONFIRM',
                       'SESSION_ABANDONED'))
      OR ("source" = 'MANUAL' AND "device_id" IS NULL AND "actor_user_id" IS NOT NULL
        AND "reason" IS NOT NULL AND "client_reported_at" IS NULL
        AND "type" <> 'SESSION_UNRESOLVED')
      OR ("source" = 'SYSTEM' AND "device_id" IS NULL AND "actor_user_id" IS NULL
        AND "client_reported_at" IS NULL AND "idempotency_key" IS NULL
        AND "type" = 'SESSION_UNRESOLVED')),
    CONSTRAINT "attendance_events_idempotency_check" CHECK (
      ("idempotency_key" IS NULL) = ("idempotency_scope" IS NULL)),
    CONSTRAINT "attendance_events_chain_check" CHECK (
      ("type" IN ('CORRECTION', 'VOID')) = ("supersedes_event_id" IS NOT NULL)
      AND ("type" IN ('CORRECTION', 'VOID')) <= ("source" = 'MANUAL')
      AND ("type" = 'VOID') = ("void_scope" IS NOT NULL)
      AND ("type" = 'CORRECTION' OR "corrected_occurred_at" IS NULL)),
    CONSTRAINT "attendance_events_occurrence_check" CHECK (
      ("type" IN ('PRESENCE_CONFIRM', 'CORRECTION') OR "occurrence_id" IS NULL)
      AND ("occurrence_id" IS NOT NULL OR "occurrence_revision" IS NULL)),
    CONSTRAINT "attendance_events_reason_check" CHECK (
      "reason" IS NULL OR length(btrim("reason")) BETWEEN 1 AND 500)
);
CREATE INDEX "attendance_events_person_idx" ON "attendance_events"("person_id", "occurred_at");
CREATE INDEX "attendance_events_date_idx" ON "attendance_events"("local_date", "person_id");
CREATE INDEX "attendance_events_device_idx" ON "attendance_events"("device_id", "occurred_at");
CREATE INDEX "attendance_events_occurrence_idx" ON "attendance_events"("occurrence_id")
  WHERE "occurrence_id" IS NOT NULL;
-- One event per (scope, key, type): a START_NEW_AFTER_STALE action appends two kinds under one key.
CREATE UNIQUE INDEX "attendance_events_idempotency_key" ON "attendance_events"(
  "idempotency_scope", "idempotency_key", "type") WHERE "idempotency_key" IS NOT NULL;
-- Chains never branch (ARCHITECTURE §3.2a; reserved for Batch 4.6).
CREATE UNIQUE INDEX "attendance_events_supersedes_key" ON "attendance_events"("supersedes_event_id")
  WHERE "type" IN ('CORRECTION', 'VOID');
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_actor_user_id_fkey"
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_declared_assignment_id_fkey"
  FOREIGN KEY ("declared_assignment_id") REFERENCES "assignments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_supersedes_event_id_fkey"
  FOREIGN KEY ("supersedes_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_session_rules_revision_id_fkey"
  FOREIGN KEY ("session_rules_revision_id") REFERENCES "attendance_policy_revisions"("id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "attendance_event_insert_guard"() RETURNS trigger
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
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_events_insert_guard" BEFORE INSERT ON "attendance_events"
  FOR EACH ROW EXECUTE FUNCTION "attendance_event_insert_guard"();
CREATE TRIGGER "attendance_events_append_only" BEFORE UPDATE OR DELETE ON "attendance_events"
  FOR EACH ROW EXECUTE FUNCTION "attendance_append_only"();
CREATE TRIGGER "attendance_events_no_truncate" BEFORE TRUNCATE ON "attendance_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_append_only"();

-- ---------------------------------------------------------------------------------------------
-- Timed sessions (AI2, AI3; P4-D12, P4-D29, review F1, 4.3-Q7).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "timed_sessions" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    -- The attribution date: the organization-local date of the start (S6).
    "local_date" DATE NOT NULL,
    "start_event_id" UUID NOT NULL,
    "end_event_id" UUID,
    -- SESSION_ABANDONED (start new after stale) or SESSION_UNRESOLVED (maximum exceeded).
    "unresolved_event_id" UUID,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3),
    -- The latest instant the session can cover while it has no end (review F1, 4.3-Q7).
    "horizon_at" TIMESTAMPTZ(3) NOT NULL,
    -- P4-D29: the ORGANIZATION revision in force at the start, and its maximum length (snapshot).
    "session_rules_revision_id" UUID NOT NULL,
    "max_session_minutes" INTEGER NOT NULL,
    "long_session_minutes" INTEGER,
    "policy_revision_ids" UUID[] NOT NULL DEFAULT '{}',
    "status" "timed_session_status" NOT NULL DEFAULT 'OPEN',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "timed_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "timed_sessions_rules_check" CHECK (
      "max_session_minutes" BETWEEN 60 AND 1440
      AND ("long_session_minutes" IS NULL
           OR ("long_session_minutes" >= 1 AND "long_session_minutes" < "max_session_minutes"))),
    CONSTRAINT "timed_sessions_interval_check" CHECK (
      "horizon_at" > "start_at"
      AND "horizon_at" <= "start_at" + make_interval(mins => "max_session_minutes")
      AND ("end_at" IS NULL OR ("end_at" > "start_at" AND "end_at" <= "horizon_at"))),
    CONSTRAINT "timed_sessions_status_check" CHECK (
      ("status" = 'OPEN' AND "end_at" IS NULL AND "end_event_id" IS NULL AND "unresolved_event_id" IS NULL)
      OR ("status" = 'CLOSED' AND "end_at" IS NOT NULL AND "end_event_id" IS NOT NULL)
      OR ("status" = 'UNRESOLVED' AND "end_at" IS NULL AND "end_event_id" IS NULL
          AND "unresolved_event_id" IS NOT NULL)
      OR "status" = 'VOID'),
    CONSTRAINT "timed_sessions_version_check" CHECK ("version" >= 1),
    -- AI3: a Person's non-void sessions never overlap; an open or unresolved session extends to
    -- its horizon.
    CONSTRAINT "timed_sessions_no_overlap" EXCLUDE USING gist (
      "person_id" WITH =,
      tstzrange("start_at", coalesce("end_at", "horizon_at"), '[)') WITH &&)
      WHERE ("status" <> 'VOID')
);
-- AI2: the single clock-in.
CREATE UNIQUE INDEX "timed_sessions_one_open_key" ON "timed_sessions"("person_id")
  WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "timed_sessions_start_event_key" ON "timed_sessions"("start_event_id");
CREATE UNIQUE INDEX "timed_sessions_end_event_key" ON "timed_sessions"("end_event_id");
CREATE UNIQUE INDEX "timed_sessions_unresolved_event_key" ON "timed_sessions"("unresolved_event_id");
CREATE INDEX "timed_sessions_person_idx" ON "timed_sessions"("person_id", "start_at");
CREATE INDEX "timed_sessions_date_idx" ON "timed_sessions"("local_date", "person_id");
CREATE INDEX "timed_sessions_status_idx" ON "timed_sessions"("status", "horizon_at");
ALTER TABLE "timed_sessions" ADD CONSTRAINT "timed_sessions_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "timed_sessions" ADD CONSTRAINT "timed_sessions_start_event_id_fkey"
  FOREIGN KEY ("start_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "timed_sessions" ADD CONSTRAINT "timed_sessions_end_event_id_fkey"
  FOREIGN KEY ("end_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "timed_sessions" ADD CONSTRAINT "timed_sessions_unresolved_event_id_fkey"
  FOREIGN KEY ("unresolved_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "timed_sessions" ADD CONSTRAINT "timed_sessions_session_rules_revision_id_fkey"
  FOREIGN KEY ("session_rules_revision_id") REFERENCES "attendance_policy_revisions"("id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Every session column traces to its evidence; transitions follow ARCHITECTURE §4.2.
CREATE FUNCTION "timed_session_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ev RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'a timed session starts OPEN' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."horizon_at" <> NEW."start_at" + make_interval(mins => NEW."max_session_minutes") THEN
      RAISE EXCEPTION 'a new session''s horizon is its start plus its maximum length'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id", "occurred_at", "local_date" INTO ev
      FROM "attendance_events" WHERE "id" = NEW."start_event_id";
    IF NOT FOUND OR ev."type" <> 'CLOCK_IN' OR ev."person_id" <> NEW."person_id"
       OR ev."occurred_at" <> NEW."start_at" OR ev."local_date" <> NEW."local_date" THEN
      RAISE EXCEPTION 'a session starts at its Person''s CLOCK_IN event'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."start_event_id" <> OLD."start_event_id" OR NEW."start_at" <> OLD."start_at"
     OR NEW."session_rules_revision_id" <> OLD."session_rules_revision_id"
     OR NEW."max_session_minutes" <> OLD."max_session_minutes"
     OR NEW."long_session_minutes" IS DISTINCT FROM OLD."long_session_minutes"
     OR NEW."policy_revision_ids" <> OLD."policy_revision_ids"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'a session''s start and rules never change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."horizon_at" > OLD."horizon_at" THEN
    RAISE EXCEPTION 'a session horizon never extends' USING ERRCODE = 'check_violation';
  END IF;
  -- 4.3-Q7: the horizon is shortened only when an OPEN session becomes UNRESOLVED.
  IF NEW."horizon_at" <> OLD."horizon_at" AND NOT (OLD."status" = 'OPEN' AND NEW."status" = 'UNRESOLVED') THEN
    RAISE EXCEPTION 'a session horizon changes only when the session becomes UNRESOLVED'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'VOID' OR (OLD."status" = 'CLOSED' AND NEW."status" <> 'VOID') THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'a % session does not change', OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" = 'CLOSED' THEN
    SELECT "type", "person_id", "occurred_at" INTO ev
      FROM "attendance_events" WHERE "id" = NEW."end_event_id";
    IF NOT FOUND OR ev."type" <> 'CLOCK_OUT' OR ev."person_id" <> NEW."person_id"
       OR ev."occurred_at" <> NEW."end_at" THEN
      RAISE EXCEPTION 'a session closes at its Person''s CLOCK_OUT event'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "session_breaks" b WHERE b."session_id" = NEW."id" AND b."end_at" IS NULL) THEN
      RAISE EXCEPTION 'a session closes only after its open break is closed'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."status" = 'UNRESOLVED' THEN
    IF OLD."status" <> 'OPEN' AND NEW."unresolved_event_id" IS DISTINCT FROM OLD."unresolved_event_id" THEN
      RAISE EXCEPTION 'an unresolved session keeps its cause' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id", "occurred_at" INTO ev
      FROM "attendance_events" WHERE "id" = NEW."unresolved_event_id";
    IF NOT FOUND OR ev."type" NOT IN ('SESSION_ABANDONED', 'SESSION_UNRESOLVED')
       OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" < NEW."start_at" THEN
      RAISE EXCEPTION 'a session becomes UNRESOLVED only through its Person''s evidence'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."status" = 'OPEN' THEN
    IF OLD."status" <> 'OPEN' OR NEW."horizon_at" <> OLD."horizon_at" THEN
      RAISE EXCEPTION 'a session never reopens' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "timed_sessions_guard" BEFORE INSERT OR UPDATE ON "timed_sessions"
  FOR EACH ROW EXECUTE FUNCTION "timed_session_guard"();
CREATE TRIGGER "timed_sessions_no_delete" BEFORE DELETE ON "timed_sessions"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "timed_sessions_no_truncate" BEFORE TRUNCATE ON "timed_sessions"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Breaks (AI4; P4-D14; classification per allocation, review F2).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "session_breaks" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "start_event_id" UUID NOT NULL,
    -- BREAK_END, or the session's CLOCK_OUT when the break was closed by it (auto_closed).
    "end_event_id" UUID,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3),
    "auto_closed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_breaks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "session_breaks_check" CHECK (
      ("end_at" IS NULL) = ("end_event_id" IS NULL)
      AND ("end_at" IS NULL OR "end_at" >= "start_at")
      AND (NOT "auto_closed" OR "end_at" IS NOT NULL)),
    CONSTRAINT "session_breaks_no_overlap" EXCLUDE USING gist (
      "session_id" WITH =,
      tstzrange("start_at", coalesce("end_at", 'infinity'::timestamptz), '[)') WITH &&)
);
CREATE UNIQUE INDEX "session_breaks_one_open_key" ON "session_breaks"("session_id")
  WHERE "end_at" IS NULL;
CREATE UNIQUE INDEX "session_breaks_start_event_key" ON "session_breaks"("start_event_id");
CREATE INDEX "session_breaks_session_idx" ON "session_breaks"("session_id", "start_at");
CREATE INDEX "session_breaks_person_idx" ON "session_breaks"("person_id", "start_at");
ALTER TABLE "session_breaks" ADD CONSTRAINT "session_breaks_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "timed_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "session_breaks" ADD CONSTRAINT "session_breaks_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "session_breaks" ADD CONSTRAINT "session_breaks_start_event_id_fkey"
  FOREIGN KEY ("start_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "session_breaks" ADD CONSTRAINT "session_breaks_end_event_id_fkey"
  FOREIGN KEY ("end_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "session_break_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
  ev RECORD;
BEGIN
  SELECT "person_id", "status", "start_at", "end_at", "horizon_at" INTO s
    FROM "timed_sessions" WHERE "id" = NEW."session_id";
  IF TG_OP = 'INSERT' THEN
    IF s IS NULL OR s."person_id" <> NEW."person_id" OR s."status" <> 'OPEN'
       OR NEW."start_at" < s."start_at" OR NEW."start_at" >= s."horizon_at"
       OR NEW."end_at" IS NOT NULL THEN
      RAISE EXCEPTION 'a break starts inside its Person''s OPEN session' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id", "occurred_at" INTO ev
      FROM "attendance_events" WHERE "id" = NEW."start_event_id";
    IF NOT FOUND OR ev."type" <> 'BREAK_START' OR ev."person_id" <> NEW."person_id"
       OR ev."occurred_at" <> NEW."start_at" THEN
      RAISE EXCEPTION 'a break starts at its Person''s BREAK_START event' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."session_id" <> OLD."session_id" OR NEW."person_id" <> OLD."person_id"
     OR NEW."start_event_id" <> OLD."start_event_id" OR NEW."start_at" <> OLD."start_at"
     OR NEW."created_at" <> OLD."created_at" OR OLD."end_at" IS NOT NULL THEN
    RAISE EXCEPTION 'a break only closes, once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."end_at" IS NOT NULL THEN
    SELECT "type", "person_id", "occurred_at" INTO ev
      FROM "attendance_events" WHERE "id" = NEW."end_event_id";
    IF NOT FOUND OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" <> NEW."end_at"
       OR ev."type" <> (CASE WHEN NEW."auto_closed" THEN 'CLOCK_OUT' ELSE 'BREAK_END' END)::"attendance_event_type"
       OR NEW."end_at" > s."horizon_at" THEN
      RAISE EXCEPTION 'a break closes at its Person''s BREAK_END (or the CLOCK_OUT that closes it)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "session_breaks_guard" BEFORE INSERT OR UPDATE ON "session_breaks"
  FOR EACH ROW EXECUTE FUNCTION "session_break_guard"();
CREATE TRIGGER "session_breaks_no_delete" BEFORE DELETE ON "session_breaks"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "session_breaks_no_truncate" BEFORE TRUNCATE ON "session_breaks"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Exceptions (ARCHITECTURE §8; AI9; lifecycle actions are Batch 4.6).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_exceptions" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,
    "type" "attendance_exception_type" NOT NULL,
    "severity" "attendance_exception_severity" NOT NULL,
    "status" "attendance_exception_status" NOT NULL DEFAULT 'OPEN',
    -- The program whose reviewers own it; null: organization (Person-level evidence).
    "owner_program_id" UUID,
    "event_id" UUID,
    "session_id" UUID,
    "break_id" UUID,
    "occurrence_id" UUID,
    -- Cause plus a fingerprint of its inputs (review F10).
    "dedupe_key" VARCHAR(200) NOT NULL,
    -- Non-secret facts only.
    "details" JSONB NOT NULL DEFAULT '{}',
    "resolved_by_id" UUID,
    "resolution_reason" VARCHAR(500),
    "resolved_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_exceptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_exceptions_details_check" CHECK (
      jsonb_typeof("details") = 'object' AND octet_length("details"::text) <= 2048),
    CONSTRAINT "attendance_exceptions_resolution_check" CHECK (
      ("status" IN ('RESOLVED', 'DISMISSED'))
        = ("resolved_by_id" IS NOT NULL AND "resolution_reason" IS NOT NULL AND "resolved_at" IS NOT NULL)
      AND ("status" IN ('RESOLVED', 'DISMISSED') OR "resolution_reason" IS NULL)),
    CONSTRAINT "attendance_exceptions_subject_check" CHECK (
      "event_id" IS NOT NULL OR "session_id" IS NOT NULL OR "break_id" IS NOT NULL
      OR "occurrence_id" IS NOT NULL),
    CONSTRAINT "attendance_exceptions_version_check" CHECK ("version" >= 1)
);
-- AI9: one exception per dedupe key across OPEN, RESOLVED and DISMISSED.
CREATE UNIQUE INDEX "attendance_exceptions_dedupe_key" ON "attendance_exceptions"("dedupe_key")
  WHERE "status" IN ('OPEN', 'RESOLVED', 'DISMISSED');
CREATE INDEX "attendance_exceptions_person_idx" ON "attendance_exceptions"("person_id", "local_date");
CREATE INDEX "attendance_exceptions_owner_idx" ON "attendance_exceptions"(
  "owner_program_id", "status", "local_date");
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_owner_program_id_fkey"
  FOREIGN KEY ("owner_program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "timed_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_break_id_fkey"
  FOREIGN KEY ("break_id") REFERENCES "session_breaks"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_resolved_by_id_fkey"
  FOREIGN KEY ("resolved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The subject belongs to the exception's Person; only the lifecycle (Batch 4.6) changes a row.
CREATE FUNCTION "attendance_exception_guard"() RETURNS trigger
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
          WHERE b."id" = NEW."break_id" AND b."person_id" = NEW."person_id")) THEN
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
CREATE TRIGGER "attendance_exceptions_guard" BEFORE INSERT OR UPDATE ON "attendance_exceptions"
  FOR EACH ROW EXECUTE FUNCTION "attendance_exception_guard"();
CREATE TRIGGER "attendance_exceptions_no_delete" BEFORE DELETE ON "attendance_exceptions"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "attendance_exceptions_no_truncate" BEFORE TRUNCATE ON "attendance_exceptions"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Durable recompute requests (review F5; AI19; 4.3-Q9: written, not drained, in 4.3A).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_recompute_requests" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,
    "reason" "attendance_recompute_reason" NOT NULL,
    -- The input that caused it (an event id for EVENT).
    "source_ref" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "attendance_recompute_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_recompute_requests_check" CHECK (
      "processed_at" IS NULL OR "processed_at" >= "created_at")
);
-- One pending request per Person-day: later inputs of the same day join it (idempotent).
CREATE UNIQUE INDEX "attendance_recompute_requests_pending_key"
  ON "attendance_recompute_requests"("person_id", "local_date") WHERE "processed_at" IS NULL;
CREATE INDEX "attendance_recompute_requests_person_idx"
  ON "attendance_recompute_requests"("person_id", "local_date");
CREATE INDEX "attendance_recompute_requests_queue_idx"
  ON "attendance_recompute_requests"("created_at") WHERE "processed_at" IS NULL;
ALTER TABLE "attendance_recompute_requests" ADD CONSTRAINT "attendance_recompute_requests_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "attendance_recompute_request_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."reason" <> OLD."reason" OR NEW."source_ref" IS DISTINCT FROM OLD."source_ref"
     OR NEW."created_at" <> OLD."created_at" OR OLD."processed_at" IS NOT NULL
     OR NEW."processed_at" IS NULL THEN
    RAISE EXCEPTION 'a recompute request is only marked processed, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_recompute_requests_guard" BEFORE UPDATE ON "attendance_recompute_requests"
  FOR EACH ROW EXECUTE FUNCTION "attendance_recompute_request_guard"();
CREATE TRIGGER "attendance_recompute_requests_no_delete" BEFORE DELETE ON "attendance_recompute_requests"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "attendance_recompute_requests_no_truncate" BEFORE TRUNCATE ON "attendance_recompute_requests"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Device-scoped kiosk idempotency (P4-D24: 24 hours; 4.3-Q2). Only successful responses.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_request_keys" (
    "scope" VARCHAR(80) NOT NULL,
    "key" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    -- SHA-256 of the canonical request, including the signed interaction token's digest.
    "request_hash" BYTEA NOT NULL,
    "response_status" SMALLINT NOT NULL,
    "response_body" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "attendance_request_keys_pkey" PRIMARY KEY ("scope", "key"),
    CONSTRAINT "attendance_request_keys_check" CHECK (
      "scope" = 'device:' || "device_id"::text AND octet_length("request_hash") = 32
      AND "response_status" BETWEEN 200 AND 299
      AND jsonb_typeof("response_body") = 'object' AND octet_length("response_body"::text) <= 4096
      AND "expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '24 hours')
);
CREATE INDEX "attendance_request_keys_expires_idx" ON "attendance_request_keys"("expires_at");
ALTER TABLE "attendance_request_keys" ADD CONSTRAINT "attendance_request_keys_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A stored response never changes; a key row is deleted only after it expires.
CREATE FUNCTION "attendance_request_key_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'a stored kiosk response never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."expires_at" > now() THEN
    RAISE EXCEPTION 'a kiosk request key is kept until it expires (P4-D24)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "attendance_request_keys_guard" BEFORE UPDATE OR DELETE ON "attendance_request_keys"
  FOR EACH ROW EXECUTE FUNCTION "attendance_request_key_guard"();
CREATE TRIGGER "attendance_request_keys_no_truncate" BEFORE TRUNCATE ON "attendance_request_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Invariant view: every earlier row plus T1–T5 (Batch 4.3A).
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE VIEW "attendance_invariant_violations" AS
SELECT v."invariant", v."entity_type", v."entity_id", v."detail" FROM (
  SELECT 'AI7'::text AS "invariant", 'attendance_policy_binding'::text AS "entity_type",
         x."id" AS "entity_id", ('overlaps ' || y."id")::text AS "detail"
  FROM "attendance_policy_bindings" x JOIN "attendance_policy_bindings" y
    ON y."level" = x."level" AND y."target_id" = x."target_id" AND y."id" > x."id"
   AND daterange(x."effective_from", x."effective_to", '[]') && daterange(y."effective_from", y."effective_to", '[]')
  UNION ALL
  SELECT 'AI8', 'attendance_policy', c."policy_id", 'revision ' || c."revision" || ' breaks the chain'
  FROM (
    SELECT "policy_id", "revision", "effective_to",
           lead("effective_from") OVER w AS next_from, row_number() OVER w AS n
    FROM "attendance_policy_revisions" WINDOW w AS (PARTITION BY "policy_id" ORDER BY "revision")
  ) c
  WHERE c."revision" <> c.n
     OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
     OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
  UNION ALL
  SELECT 'AI8', 'attendance_policy', p."id", 'no revision'
  FROM "attendance_policies" p
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" r WHERE r."policy_id" = p."id")
  UNION ALL
  SELECT 'AI21', 'attendance_policy_binding', c."id", 'chain broken for target ' || c."target_id"
  FROM (
    SELECT "id", "target_id", "effective_to", "binding_key",
           lead("effective_from") OVER w AS next_from,
           first_value("binding_key") OVER w AS first_key
    FROM "attendance_policy_bindings"
    WINDOW w AS (PARTITION BY "level", "target_id" ORDER BY "effective_from")
  ) c
  WHERE c."binding_key" <> c.first_key
     OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
     OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
  UNION ALL
  SELECT 'AI21', 'attendance_policy_binding', b."id", 'invalid ' || b."level" || ' target'
  FROM "attendance_policy_bindings" b
  WHERE NOT CASE b."level"
      WHEN 'ASSIGNMENT' THEN EXISTS (SELECT 1 FROM "assignments" a WHERE a."id" = b."target_id")
      WHEN 'POSITION' THEN EXISTS (SELECT 1 FROM "positions" p WHERE p."id" = b."target_id")
      WHEN 'PROGRAM' THEN EXISTS (SELECT 1 FROM "programs" p WHERE p."id" = b."target_id")
      WHEN 'ORGANIZATION' THEN EXISTS (SELECT 1 FROM "organizations" o WHERE o."id" = b."target_id")
      ELSE FALSE
    END
  UNION ALL
  SELECT 'AI21', 'attendance_policy_binding', b."id", 'starts before policy ' || b."policy_id"
  FROM "attendance_policy_bindings" b
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" r
                    WHERE r."policy_id" = b."policy_id" AND r."effective_from" <= b."effective_from")
  UNION ALL
  SELECT 'ACX', 'assignment', a."id", 'context history inconsistent'
  FROM "assignments" a
  WHERE NOT EXISTS (
      SELECT 1 FROM "assignment_context_history" h
      WHERE h."assignment_id" = a."id" AND h."valid_to" IS NULL AND h."reliable"
        AND h."position_id" = a."position_id" AND h."program_id" = a."program_id")
     OR NOT EXISTS (SELECT 1 FROM "assignment_context_history" h
                    WHERE h."assignment_id" = a."id" AND h."valid_from" IS NULL)
     OR EXISTS (
      SELECT 1 FROM (
        SELECT h."valid_from", lag(h."valid_to") OVER w AS prev_to, row_number() OVER w AS n
        FROM "assignment_context_history" h WHERE h."assignment_id" = a."id"
        WINDOW w AS (ORDER BY h."valid_from" NULLS FIRST)) c
      WHERE c.n > 1 AND c."valid_from" IS DISTINCT FROM c.prev_to)
     OR EXISTS (
      SELECT 1 FROM "assignment_context_history" h
      WHERE h."assignment_id" = a."id" AND h."provenance" = 'TRANSITION'
        AND NOT EXISTS (SELECT 1 FROM "workforce_revisions" w
                        WHERE w."entity_type" = 'assignment' AND w."entity_id" = a."id"
                          AND w."recorded_at" = h."valid_from"))
  UNION ALL
  SELECT 'K1', 'kiosk_device', d."id", 'credential or actions invalid'
  FROM "kiosk_devices" d
  WHERE (d."status" IN ('ACTIVE', 'SUSPENDED')
         AND (d."public_key" IS NULL OR octet_length(d."public_key") <> 91 OR d."credential_version" < 1))
     OR (SELECT count(DISTINCT x) FROM unnest(d."permitted_actions") x) <> cardinality(d."permitted_actions")
  UNION ALL
  SELECT 'K2', 'attendance_identity', i."person_id", 'number ' || i."attendance_number" || ' not reserved'
  FROM "attendance_identities" i
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_number_reservations" r
                    WHERE r."attendance_number" = i."attendance_number"
                      AND r."person_id" = i."person_id" AND r."retired_at" IS NULL)
  UNION ALL
  SELECT 'K3', 'attendance_number_reservation', r."person_id", 'live number ' || r."attendance_number" || ' unused'
  FROM "attendance_number_reservations" r
  WHERE r."retired_at" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "attendance_identities" i
                    WHERE i."person_id" = r."person_id" AND i."attendance_number" = r."attendance_number")
  UNION ALL
  SELECT 'K4', 'kiosk_interaction_token', t."person_id", 'token versions ahead of their credentials'
  FROM "kiosk_interaction_tokens" t
  JOIN "kiosk_devices" d ON d."id" = t."device_id"
  LEFT JOIN "attendance_identities" i ON i."person_id" = t."person_id"
  WHERE t."credential_version" > d."credential_version"
     OR i."person_id" IS NULL OR t."pin_version" > i."pin_version"
  UNION ALL
  SELECT 'K5', 'kiosk_nonce', n."device_id", 'nonce credential version invalid'
  FROM "kiosk_nonces" n JOIN "kiosk_devices" d ON d."id" = n."device_id"
  WHERE n."credential_version" > d."credential_version"
  UNION ALL
  -- T1 (AI19): every attendance event has a recompute request for its Person-day.
  SELECT 'T1', 'attendance_event', e."id", 'no recompute request for ' || e."local_date"
  FROM "attendance_events" e
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_recompute_requests" q
                    WHERE q."person_id" = e."person_id" AND q."local_date" = e."local_date")
  UNION ALL
  -- T2 (AI4): an open break outside an OPEN or UNRESOLVED session, or a break outside its session.
  SELECT 'T2', 'session_break', b."id", 'break inconsistent with session ' || s."id"
  FROM "session_breaks" b JOIN "timed_sessions" s ON s."id" = b."session_id"
  WHERE (b."end_at" IS NULL AND s."status" NOT IN ('OPEN', 'UNRESOLVED'))
     OR b."start_at" < s."start_at"
     OR coalesce(b."end_at", b."start_at") > coalesce(s."end_at", s."horizon_at")
  UNION ALL
  -- T3: a session whose ORGANIZATION rules revision has no session rules or another maximum.
  SELECT 'T3', 'timed_session', s."id", 'session rules do not match revision ' || r."id"
  FROM "timed_sessions" s JOIN "attendance_policy_revisions" r ON r."id" = s."session_rules_revision_id"
  WHERE r."rules" -> 'session' IS NULL
     OR (r."rules" -> 'session' ->> 'maxSessionMinutes')::int <> s."max_session_minutes"
     OR (r."rules" -> 'session' ->> 'longSessionMinutes')::int IS DISTINCT FROM s."long_session_minutes"
  UNION ALL
  -- T4: a CLOCK_OUT recorded with no session is an orphan, which must carry MISSING_CLOCK_IN.
  SELECT 'T4', 'attendance_event', e."id", 'orphan clock-out without MISSING_CLOCK_IN'
  FROM "attendance_events" e
  WHERE e."type" = 'CLOCK_OUT'
    AND NOT EXISTS (SELECT 1 FROM "timed_sessions" s WHERE s."end_event_id" = e."id")
    AND NOT EXISTS (SELECT 1 FROM "session_breaks" b WHERE b."end_event_id" = e."id" AND NOT b."auto_closed")
    AND NOT EXISTS (SELECT 1 FROM "attendance_exceptions" x
                    WHERE x."event_id" = e."id" AND x."type" = 'MISSING_CLOCK_IN')
  UNION ALL
  -- T5: an UNRESOLVED session without its MISSING_CLOCK_OUT exception.
  SELECT 'T5', 'timed_session', s."id", 'unresolved without MISSING_CLOCK_OUT'
  FROM "timed_sessions" s
  WHERE s."status" = 'UNRESOLVED'
    AND NOT EXISTS (SELECT 1 FROM "attendance_exceptions" x
                    WHERE x."session_id" = s."id" AND x."type" = 'MISSING_CLOCK_OUT')
) v;
