-- Phase 4, Batch 4.5A: full attendance derivation (OPEN-DECISIONS §0i; ARCHITECTURE §5, §7;
-- DATA-MODEL §6). Additive only: no evidence table, Phase 2 or Phase 3 table changes.
--
-- * `attendance_days` gains the full-derivation measures (integer milliseconds from actual
--   instants, Q11), the derivation version, hash and state (FULL, PROVISIONAL, UNDERIVABLE), and
--   a CHECK that ties every derived value to its state: never a zero standing in for an
--   uncomputed value (4.3-Q5), never a FULL value next to a PHYSICAL_ONLY state.
-- * `attendance_allocations`: the derived allocation pieces of a Person's CLOSED sessions,
--   replaced as a set per owning day (the session's attribution date, S6) by the derivation only.
--   No foreign key to Phase 2/3 rows (assignments, occurrences, coverage, programs): a key-share
--   lock taken while the consumer holds the Person row would recreate the Person-to-duty lock
--   cycle of Batch 4.4 review F1. Ownership is enforced by a guard trigger (plain reads) and the
--   invariant view instead.
-- * `attendance_day_assignments`: the assignment-day projection (P4-D17 approval unit, per
--   assignment-day hash), upserted by the derivation only, never deleted.
-- * `attendance_exceptions`: the derivation step that raised an exception, and the record of a
--   controlled supersession (Q4): only OPEN exceptions of derivation-owned types, with a reason
--   and the causal derivation hash; PRESENCE_NOT_CONFIRMED only for a published cancellation or
--   release; never capture-time, security or SCHEDULE_CHANGED_AFTER_CAPTURE exceptions.
-- * `attendance_recompute_requests`: a request is acknowledged as fully derived (`processed_at`)
--   only together with its newest physical generation (4.3B-D7, 4.3-Q5).
-- * Invariant view: every earlier row plus D1–D3.

-- ---------------------------------------------------------------------------------------------
-- attendance_days: full measures (null until derived)
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "attendance_days"
  ADD COLUMN "derivation_version" SMALLINT,
  ADD COLUMN "derivation_hash" BYTEA,
  ADD COLUMN "derived_at" TIMESTAMPTZ(3),
  ADD COLUMN "underivable_code" VARCHAR(64),
  ADD COLUMN "physical_ms" BIGINT,
  ADD COLUMN "net_unique_ms" BIGINT,
  ADD COLUMN "unique_scheduled_ms" BIGINT,
  ADD COLUMN "unscheduled_ms" BIGINT,
  ADD COLUMN "ambiguous_ms" BIGINT,
  ADD COLUMN "break_paid_ms" BIGINT,
  ADD COLUMN "break_unpaid_ms" BIGINT,
  ADD COLUMN "break_mixed_ms" BIGINT,
  ADD COLUMN "break_unclassified_ms" BIGINT,
  ADD COLUMN "presence_expected_count" INTEGER,
  ADD COLUMN "presence_confirmed_count" INTEGER,
  ADD COLUMN "presence_flagged_count" INTEGER;

-- Job status counts UNDERIVABLE days (aggregate only) without scanning the table.
CREATE INDEX "attendance_days_underivable_idx" ON "attendance_days"("local_date")
  WHERE "derivation_state" = 'UNDERIVABLE';

ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_derivation_check" CHECK (
  (
    "derivation_state" = 'PHYSICAL_ONLY'
    AND "derivation_version" IS NULL AND "derivation_hash" IS NULL AND "derived_at" IS NULL
    AND "underivable_code" IS NULL
    AND num_nulls("physical_ms", "net_unique_ms", "unique_scheduled_ms", "unscheduled_ms",
                  "ambiguous_ms", "break_paid_ms", "break_unpaid_ms", "break_mixed_ms",
                  "break_unclassified_ms", "presence_expected_count", "presence_confirmed_count",
                  "presence_flagged_count") = 12
  ) OR (
    "derivation_state" = 'UNDERIVABLE'
    AND "derivation_version" >= 1 AND "derivation_hash" IS NULL AND "derived_at" IS NOT NULL
    AND "underivable_code" ~ '^[A-Z0-9_]{1,64}$'
    AND num_nulls("physical_ms", "net_unique_ms", "unique_scheduled_ms", "unscheduled_ms",
                  "ambiguous_ms", "break_paid_ms", "break_unpaid_ms", "break_mixed_ms",
                  "break_unclassified_ms", "presence_expected_count", "presence_confirmed_count",
                  "presence_flagged_count") = 12
  ) OR (
    "derivation_state" IN ('FULL', 'PROVISIONAL')
    AND "derivation_version" >= 1 AND octet_length("derivation_hash") = 32
    AND "derived_at" IS NOT NULL AND "underivable_code" IS NULL
    AND num_nonnulls("physical_ms", "net_unique_ms", "unique_scheduled_ms", "unscheduled_ms",
                     "ambiguous_ms", "break_paid_ms", "break_unpaid_ms", "break_mixed_ms",
                     "break_unclassified_ms", "presence_expected_count", "presence_confirmed_count",
                     "presence_flagged_count") = 12
    -- The physical projection and the full one describe the same closed sessions.
    AND "physical_minutes" = "physical_ms" / 60000
    -- AI15: unique time never exceeds physical time; unscheduled and ambiguous time are parts of
    -- the physical time; break buckets are non-negative; counts are of expected responsibilities.
    AND "net_unique_ms" BETWEEN 0 AND "physical_ms"
    AND "unscheduled_ms" BETWEEN 0 AND "physical_ms"
    AND "ambiguous_ms" BETWEEN 0 AND "unscheduled_ms"
    AND "unique_scheduled_ms" >= 0
    AND least("break_paid_ms", "break_unpaid_ms", "break_mixed_ms", "break_unclassified_ms") >= 0
    AND "net_unique_ms" = "physical_ms" - "break_unpaid_ms"
    AND "presence_confirmed_count" >= 0 AND "presence_flagged_count" >= 0
    AND "presence_confirmed_count" + "presence_flagged_count" <= "presence_expected_count"
  ));

-- ---------------------------------------------------------------------------------------------
-- attendance_allocations
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_allocations" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    -- The attribution date of the session that produced it (S6): the unit replaced as a set.
    "owner_date" DATE NOT NULL,
    -- The date the allocation counts for: the segment's own attribution date (ARCHITECTURE §4.4),
    -- the owner date for UNSCHEDULED time.
    "local_date" DATE NOT NULL,
    "session_id" UUID NOT NULL,
    "role" "attendance_allocation_role" NOT NULL,
    "assignment_id" UUID,
    -- The occurrence's frozen published program (who reviews it), not a current value.
    "program_id" UUID,
    "occurrence_id" UUID,
    "occurrence_revision" INTEGER,
    "coverage_assignment_id" UUID,
    "coverage_revision" INTEGER,
    "release_requests" JSONB NOT NULL DEFAULT '[]',
    "segment_start_at" TIMESTAMPTZ(3),
    "segment_end_at" TIMESTAMPTZ(3),
    "segment_fingerprint" BYTEA,
    "fingerprint_version" SMALLINT,
    "policy_revision_id" UUID,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    -- (end − start) − unpaid_break_ms: attributed time for ORIGINAL/COVERAGE; the net physical
    -- time of an UNSCHEDULED piece under the session's organization classification.
    "net_ms" BIGINT NOT NULL,
    "paid_break_ms" BIGINT NOT NULL,
    "unpaid_break_ms" BIGINT NOT NULL,
    "unclassified_break_ms" BIGINT NOT NULL,
    "overlap_status" "attendance_overlap_status" NOT NULL DEFAULT 'NONE',
    "overlap_authorization_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "ambiguous" BOOLEAN NOT NULL DEFAULT false,
    -- P4-D15: the employee's declaration, a hint for review only; never applied.
    "declared_assignment_id" UUID,
    "derivation_version" SMALLINT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_allocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_allocations_interval_check" CHECK ("end_at" > "start_at"),
    CONSTRAINT "attendance_allocations_ms_check" CHECK (
      least("paid_break_ms", "unpaid_break_ms", "unclassified_break_ms") >= 0
      AND "paid_break_ms" + "unpaid_break_ms" + "unclassified_break_ms"
          <= (extract(epoch FROM "end_at" - "start_at") * 1000)::bigint
      AND "net_ms" = (extract(epoch FROM "end_at" - "start_at") * 1000)::bigint - "unpaid_break_ms"
      AND "derivation_version" >= 1),
    CONSTRAINT "attendance_allocations_role_check" CHECK (
      (
        "role" = 'UNSCHEDULED'
        AND num_nulls("assignment_id", "program_id", "occurrence_id", "occurrence_revision",
                      "coverage_assignment_id", "coverage_revision", "segment_start_at",
                      "segment_end_at", "segment_fingerprint", "fingerprint_version",
                      "policy_revision_id") = 11
        AND "overlap_status" = 'NONE' AND cardinality("overlap_authorization_ids") = 0
        AND "release_requests" = '[]'::jsonb
      ) OR (
        "role" IN ('ORIGINAL', 'COVERAGE')
        AND num_nonnulls("assignment_id", "program_id", "occurrence_id", "occurrence_revision",
                         "segment_start_at", "segment_end_at", "segment_fingerprint",
                         "fingerprint_version", "policy_revision_id") = 9
        AND ("role" = 'COVERAGE') = ("coverage_assignment_id" IS NOT NULL)
        AND ("coverage_assignment_id" IS NULL) = ("coverage_revision" IS NULL)
        AND "segment_end_at" > "segment_start_at"
        AND "start_at" >= "segment_start_at" AND "end_at" <= "segment_end_at"
        AND octet_length("segment_fingerprint") = 32
        AND NOT "ambiguous" AND "declared_assignment_id" IS NULL
        AND "unclassified_break_ms" = 0
        AND ("overlap_status" = 'AUTHORIZED') = (cardinality("overlap_authorization_ids") > 0)
        AND jsonb_typeof("release_requests") = 'array'
      ))
);

ALTER TABLE "attendance_allocations" ADD CONSTRAINT "attendance_allocations_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_allocations" ADD CONSTRAINT "attendance_allocations_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "timed_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_allocations" ADD CONSTRAINT "attendance_allocations_policy_revision_id_fkey"
  FOREIGN KEY ("policy_revision_id") REFERENCES "attendance_policy_revisions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE INDEX "attendance_allocations_owner_idx" ON "attendance_allocations"("person_id", "owner_date");
CREATE INDEX "attendance_allocations_date_idx" ON "attendance_allocations"("person_id", "local_date");
CREATE INDEX "attendance_allocations_assignment_idx" ON "attendance_allocations"("assignment_id", "local_date")
  WHERE "assignment_id" IS NOT NULL;
CREATE INDEX "attendance_allocations_session_idx" ON "attendance_allocations"("session_id");

-- Written only by the derivation (transaction-local `iok.attendance_derivation = on`), never
-- updated (replaced as a set per owning day), every reference the Person's own.
CREATE FUNCTION "attendance_allocation_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'attendance allocations are never truncated' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(current_setting('iok.attendance_derivation', true), '') <> 'on' THEN
    RAISE EXCEPTION 'attendance allocations are written only by the derivation'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'an attendance allocation is replaced, never updated'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  -- The piece lies inside a CLOSED session of the same Person, attributed to the owner date.
  IF NOT EXISTS (SELECT 1 FROM "timed_sessions" s
                 WHERE s."id" = NEW."session_id" AND s."person_id" = NEW."person_id"
                   AND s."status" = 'CLOSED' AND s."local_date" = NEW."owner_date"
                   AND NEW."start_at" >= s."start_at" AND NEW."end_at" <= s."end_at") THEN
    RAISE EXCEPTION 'an allocation lies inside a closed session of its own Person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."role" = 'UNSCHEDULED' THEN
    IF NEW."local_date" <> NEW."owner_date" THEN
      RAISE EXCEPTION 'unscheduled time counts for its session''s date' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- AI14: never another Person's assignment or occurrence, never an UNCOVERED interval (an
  -- ORIGINAL allocation needs the published holder; a COVERAGE one the published substitute).
  IF NOT EXISTS (SELECT 1 FROM "assignments" a
                 WHERE a."id" = NEW."assignment_id" AND a."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'an allocation targets the Person''s own assignment' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."role" = 'ORIGINAL' AND NOT EXISTS (
       SELECT 1 FROM "shift_occurrences" o
       JOIN "shift_occurrence_revisions" r ON r."occurrence_id" = o."id" AND r."revision" = NEW."occurrence_revision"
       WHERE o."id" = NEW."occurrence_id" AND o."person_id" = NEW."person_id"
         AND r."assignment_id" = NEW."assignment_id" AND r."local_date" = NEW."local_date"
         AND r."program_id" = NEW."program_id") THEN
    RAISE EXCEPTION 'an ORIGINAL allocation targets the Person''s own published duty'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."role" = 'COVERAGE' AND NOT EXISTS (
       SELECT 1 FROM "coverage_assignments" c
       JOIN "shift_occurrence_revisions" r ON r."occurrence_id" = c."occurrence_id" AND r."revision" = NEW."occurrence_revision"
       WHERE c."id" = NEW."coverage_assignment_id" AND c."occurrence_id" = NEW."occurrence_id"
         AND c."substitute_person_id" = NEW."person_id"
         AND c."substitute_assignment_id" = NEW."assignment_id"
         AND r."local_date" = NEW."local_date" AND r."program_id" = NEW."program_id") THEN
    RAISE EXCEPTION 'a COVERAGE allocation targets the Person''s own coverage'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_allocations_guard" BEFORE INSERT OR UPDATE OR DELETE ON "attendance_allocations"
  FOR EACH ROW EXECUTE FUNCTION "attendance_allocation_guard"();
CREATE TRIGGER "attendance_allocations_no_truncate" BEFORE TRUNCATE ON "attendance_allocations"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_allocation_guard"();

-- ---------------------------------------------------------------------------------------------
-- attendance_day_assignments
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_day_assignments" (
    "person_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,
    "assignment_id" UUID NOT NULL,
    "derivation_state" "attendance_day_derivation_state" NOT NULL,
    "derivation_version" SMALLINT NOT NULL,
    "derivation_hash" BYTEA,
    "underivable_code" VARCHAR(64),
    "attributed_ms" BIGINT,
    "attributed_scheduled_ms" BIGINT,
    "paid_break_ms" BIGINT,
    "unpaid_break_ms" BIGINT,
    "presence_expected_count" INTEGER,
    "presence_confirmed_count" INTEGER,
    "presence_flagged_count" INTEGER,
    "derived_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_day_assignments_pkey" PRIMARY KEY ("person_id", "local_date", "assignment_id"),
    CONSTRAINT "attendance_day_assignments_state_check" CHECK (
      "derivation_version" >= 1 AND (
      (
        "derivation_state" IN ('FULL', 'PROVISIONAL') AND octet_length("derivation_hash") = 32
        AND "underivable_code" IS NULL
        AND num_nonnulls("attributed_ms", "attributed_scheduled_ms", "paid_break_ms",
                         "unpaid_break_ms", "presence_expected_count", "presence_confirmed_count",
                         "presence_flagged_count") = 7
        AND least("attributed_ms", "attributed_scheduled_ms", "paid_break_ms", "unpaid_break_ms") >= 0
        AND "presence_confirmed_count" >= 0 AND "presence_flagged_count" >= 0
        AND "presence_confirmed_count" + "presence_flagged_count" <= "presence_expected_count"
      ) OR (
        -- A full derivation failed transiently after this row was derived (physical-only fallback):
        -- no value may stand until a valid derivation replaces it.
        "derivation_state" = 'PHYSICAL_ONLY' AND "derivation_hash" IS NULL AND "underivable_code" IS NULL
        AND num_nulls("attributed_ms", "attributed_scheduled_ms", "paid_break_ms",
                      "unpaid_break_ms", "presence_expected_count", "presence_confirmed_count",
                      "presence_flagged_count") = 7
      ) OR (
        "derivation_state" = 'UNDERIVABLE' AND "derivation_hash" IS NULL
        AND "underivable_code" ~ '^[A-Z0-9_]{1,64}$'
        AND num_nulls("attributed_ms", "attributed_scheduled_ms", "paid_break_ms",
                      "unpaid_break_ms", "presence_expected_count", "presence_confirmed_count",
                      "presence_flagged_count") = 7
      )))
);

ALTER TABLE "attendance_day_assignments" ADD CONSTRAINT "attendance_day_assignments_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "attendance_day_assignments_assignment_idx" ON "attendance_day_assignments"("assignment_id", "local_date");

CREATE FUNCTION "attendance_day_assignment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'assignment-day projections are never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(current_setting('iok.attendance_derivation', true), '') <> 'on' THEN
    RAISE EXCEPTION 'assignment-day projections are written only by the derivation'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
       OR NEW."assignment_id" <> OLD."assignment_id" OR NEW."created_at" <> OLD."created_at") THEN
    RAISE EXCEPTION 'an assignment-day''s subject never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "assignments" a
                 WHERE a."id" = NEW."assignment_id" AND a."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'an assignment-day is the Person''s own assignment' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_day_assignments_guard" BEFORE INSERT OR UPDATE OR DELETE ON "attendance_day_assignments"
  FOR EACH ROW EXECUTE FUNCTION "attendance_day_assignment_guard"();
CREATE TRIGGER "attendance_day_assignments_no_truncate" BEFORE TRUNCATE ON "attendance_day_assignments"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_day_assignment_guard"();

-- ---------------------------------------------------------------------------------------------
-- attendance_exceptions: derivation ownership and controlled supersession (Q4)
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "attendance_exceptions"
  ADD COLUMN "derivation_owner_date" DATE,
  ADD COLUMN "superseded_at" TIMESTAMPTZ(3),
  ADD COLUMN "superseded_reason" VARCHAR(64),
  ADD COLUMN "superseded_derivation_hash" BYTEA;
ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_superseded_check" CHECK (
  ("status" = 'SUPERSEDED') = ("superseded_at" IS NOT NULL)
  AND ("superseded_at" IS NULL) = ("superseded_reason" IS NULL)
  AND ("superseded_reason" IS NULL OR "superseded_reason" IN (
        'CAUSE_NO_LONGER_DERIVED', 'PUBLISHED_CANCELLATION', 'PUBLISHED_RELEASE',
        'PUBLISHED_COVERAGE_WITHDRAWN'))
  AND ("superseded_derivation_hash" IS NULL OR octet_length("superseded_derivation_hash") = 32)
  AND ("superseded_derivation_hash" IS NULL OR "superseded_at" IS NOT NULL));
CREATE INDEX "attendance_exceptions_derivation_idx" ON "attendance_exceptions"("person_id", "derivation_owner_date")
  WHERE "derivation_owner_date" IS NOT NULL AND "status" = 'OPEN';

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
-- attendance_recompute_requests: full acknowledgement only with the newest physical generation
-- ---------------------------------------------------------------------------------------------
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
  -- Batch 4.5A: a request is fully derived only together with its newest physical generation, so
  -- an acknowledged request can never hide newer evidence (4.3-Q5; Owner safeguard §5).
  IF NEW."processed_at" IS NOT NULL
     AND (NEW."physical_processed_generation" <> NEW."physical_generation"
          OR NEW."processed_at" < NEW."created_at") THEN
    RAISE EXCEPTION 'a request is fully derived only with its newest physical generation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Invariant view: every earlier row plus D1–D3 (Batch 4.5A)
-- ---------------------------------------------------------------------------------------------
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
                  WHERE p.event_id = e.id))
        UNION ALL
         SELECT 'D1'::text,
            'attendance_allocation'::text,
            a.id,
            'allocation outside a closed session of its Person or owner date'::text
           FROM attendance_allocations a
             LEFT JOIN timed_sessions s ON s.id = a.session_id
          WHERE s.id IS NULL OR s.person_id <> a.person_id OR s.status <> 'CLOSED'::timed_session_status
             OR s.local_date <> a.owner_date OR a.start_at < s.start_at OR a.end_at > s.end_at
        UNION ALL
         SELECT 'D2'::text,
            'attendance_allocation'::text,
            a.id,
            'allocation of an owner day without a valid derivation'::text
           FROM attendance_allocations a
             LEFT JOIN attendance_days d ON d.person_id = a.person_id AND d.local_date = a.owner_date
          WHERE d.person_id IS NULL OR d.derivation_state NOT IN ('FULL'::attendance_day_derivation_state, 'PROVISIONAL'::attendance_day_derivation_state)
        UNION ALL
         SELECT 'D3'::text,
            'attendance_day_assignment'::text,
            x.person_id,
            ('attributed time exceeds its allocations on '::text || x.local_date) || (' for '::text || x.assignment_id)
           FROM attendance_day_assignments x
          WHERE x.attributed_ms > COALESCE(( SELECT sum((date_part('epoch'::text, a.end_at - a.start_at) * 1000::double precision)::bigint) AS sum
                   FROM attendance_allocations a
                  WHERE a.person_id = x.person_id AND a.local_date = x.local_date AND a.assignment_id = x.assignment_id), 0::numeric)) v;
