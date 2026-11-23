-- Phase 4, Batch 4.3B: physical-day processing and background jobs (Owner decisions 4.3B-D1..D7,
-- OPEN-DECISIONS §0g; 4.3-Q5, Q8, Q9; P4-D22, P4-D24). Additive only: no 4.3A evidence, session,
-- break, exception or request row is changed, and no append-only or deletion guard is weakened.
--
-- * `attendance_recompute_requests`: a monotonic PHYSICAL generation and the minimum claiming
--   and retry metadata (4.3B-D7). `processed_at` keeps its reserved meaning (full derivation,
--   Batch 4.5) and is never set by physical processing. The guard is replaced by one that allows
--   only: the generation to increase; the processed generation to advance up to the generation
--   (with its timestamp); the attempt counter, backoff, lease and error code; and, as before,
--   `processed_at` to be set once.
-- * `attendance_days`: the physical-only projection (4.3-Q5). Allocation-dependent, scheduled,
--   net, presence and approval measures are NOT columns here; Batch 4.5 adds them with the full
--   derivation. `derivation_state` has only PHYSICAL_ONLY until then.
-- * `attendance_job_runs`: durable, aggregate job status for diagnostics (4.3B-D5). No Person
--   data.

-- ---------------------------------------------------------------------------------------------
-- Recompute requests: physical generation, claiming and retry (4.3B-D7)
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "attendance_recompute_requests"
  ADD COLUMN "physical_generation" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "physical_processed_generation" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "physical_processed_at" TIMESTAMPTZ(3),
  ADD COLUMN "physical_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "physical_next_attempt_at" TIMESTAMPTZ(3),
  ADD COLUMN "physical_claimed_until" TIMESTAMPTZ(3),
  ADD COLUMN "physical_last_error" VARCHAR(64),
  ADD CONSTRAINT "attendance_recompute_requests_physical_check" CHECK (
    "physical_generation" >= 1
    AND "physical_processed_generation" BETWEEN 0 AND "physical_generation"
    AND ("physical_processed_generation" = 0) = ("physical_processed_at" IS NULL)
    AND "physical_attempts" >= 0
    AND ("physical_last_error" IS NULL OR "physical_last_error" ~ '^[A-Z0-9_]{1,64}$'));

-- The physical work queue: pending requests whose generation is not yet processed.
CREATE INDEX "attendance_recompute_requests_physical_queue_idx"
  ON "attendance_recompute_requests"("created_at")
  WHERE "processed_at" IS NULL AND "physical_generation" > "physical_processed_generation";

CREATE OR REPLACE FUNCTION "attendance_recompute_request_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."reason" <> OLD."reason" OR NEW."source_ref" IS DISTINCT FROM OLD."source_ref"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'a recompute request''s subject never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Full derivation (Batch 4.5): processed_at is set once, and a processed request is final.
  IF OLD."processed_at" IS NOT NULL THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'a processed recompute request never changes' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  -- Physical generation (4.3B-D7): never decreases; the processed generation only advances.
  IF NEW."physical_generation" < OLD."physical_generation"
     OR NEW."physical_processed_generation" < OLD."physical_processed_generation" THEN
    RAISE EXCEPTION 'a physical generation never decreases' USING ERRCODE = 'check_violation';
  END IF;
  -- One request (one statement) raises the generation by at most one.
  IF NEW."physical_generation" > OLD."physical_generation" + 1 THEN
    RAISE EXCEPTION 'a physical generation advances one request at a time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."physical_processed_at" IS NOT NULL AND NEW."physical_processed_at" < NEW."created_at" THEN
    RAISE EXCEPTION 'physical processing cannot precede its request' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."physical_processed_generation" = OLD."physical_processed_generation"
     AND NEW."physical_processed_at" IS DISTINCT FROM OLD."physical_processed_at" THEN
    RAISE EXCEPTION 'physical processing is recorded only with its generation'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The attempt counter only grows, except that acknowledging a generation resets it.
  IF NEW."physical_attempts" < OLD."physical_attempts"
     AND NOT (NEW."physical_attempts" = 0
              AND NEW."physical_processed_generation" > OLD."physical_processed_generation") THEN
    RAISE EXCEPTION 'a retry counter never decreases' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Physical attendance days (4.3-Q5): physical-only, derivation version 1
-- ---------------------------------------------------------------------------------------------
CREATE TYPE "attendance_day_derivation_state" AS ENUM ('PHYSICAL_ONLY');

CREATE TABLE "attendance_days" (
    "person_id" UUID NOT NULL,
    -- The organization-local date; sessions are attributed to their start date (S6).
    "local_date" DATE NOT NULL,
    "physical_version" SMALLINT NOT NULL,
    -- PHYSICAL_ONLY: never fully derived, approvable or payable (Batch 4.5 adds FULL).
    "derivation_state" "attendance_day_derivation_state" NOT NULL DEFAULT 'PHYSICAL_ONLY',
    -- Non-void sessions started on this date, and those CLOSED.
    "session_count" INTEGER NOT NULL,
    "closed_session_count" INTEGER NOT NULL,
    -- Elapsed minutes of the CLOSED sessions (actual instants, breaks not subtracted: net time
    -- depends on allocation and break classification, Batch 4.5).
    "physical_minutes" INTEGER NOT NULL,
    -- Breaks of those sessions: all, and the elapsed minutes of the closed ones (unclassified).
    "break_count" INTEGER NOT NULL,
    "break_minutes" INTEGER NOT NULL,
    "open_session" BOOLEAN NOT NULL,
    "unresolved_session" BOOLEAN NOT NULL,
    "open_break" BOOLEAN NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_days_pkey" PRIMARY KEY ("person_id", "local_date"),
    CONSTRAINT "attendance_days_counts_check" CHECK (
      "physical_version" >= 1
      AND "session_count" >= 0 AND "closed_session_count" BETWEEN 0 AND "session_count"
      AND "physical_minutes" >= 0 AND "break_count" >= 0 AND "break_minutes" >= 0
      AND ("closed_session_count" > 0 OR "physical_minutes" = 0))
);
CREATE INDEX "attendance_days_date_idx" ON "attendance_days"("local_date", "person_id");
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- A projection: recomputed in place, never deleted (evidence retention, P4-D24).
CREATE TRIGGER "attendance_days_no_delete" BEFORE DELETE ON "attendance_days"
  FOR EACH ROW EXECUTE FUNCTION "attendance_no_delete"();
CREATE TRIGGER "attendance_days_no_truncate" BEFORE TRUNCATE ON "attendance_days"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_no_delete"();

-- ---------------------------------------------------------------------------------------------
-- Job status (P4-D22, 4.3B-D5): aggregate operational state only
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_job_runs" (
    "job" VARCHAR(40) NOT NULL,
    -- The process that ran it last (random per process, not a host name).
    "instance_id" VARCHAR(64),
    "last_started_at" TIMESTAMPTZ(3),
    "last_succeeded_at" TIMESTAMPTZ(3),
    "last_failed_at" TIMESTAMPTZ(3),
    "last_error" VARCHAR(64),
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "last_processed" INTEGER NOT NULL DEFAULT 0,
    "last_failed" INTEGER NOT NULL DEFAULT 0,
    "total_processed" BIGINT NOT NULL DEFAULT 0,
    "total_failed" BIGINT NOT NULL DEFAULT 0,
    -- Aggregate counters only (for example cleanup counts per category).
    "last_details" JSONB NOT NULL DEFAULT '{}',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_job_runs_pkey" PRIMARY KEY ("job"),
    CONSTRAINT "attendance_job_runs_job_check" CHECK (
      "job" IN ('MISSING_CLOCK_OUT_DETECTION', 'PHYSICAL_RECOMPUTE', 'SHORT_LIVED_CLEANUP')),
    CONSTRAINT "attendance_job_runs_counts_check" CHECK (
      "consecutive_failures" >= 0 AND "last_processed" >= 0 AND "last_failed" >= 0
      AND "total_processed" >= 0 AND "total_failed" >= 0
      AND ("last_error" IS NULL OR "last_error" ~ '^[A-Z0-9_]{1,64}$')
      AND jsonb_typeof("last_details") = 'object' AND octet_length("last_details"::text) <= 1024)
);
