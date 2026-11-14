-- Phase 3, Batch 3.4B: supply coverage (ARCHITECTURE §4.3–4.5, §6; refinements R2, R4, R6;
-- clarifications R10, R12; DATA-MODEL §2.6, §2.7, §5.1, §5.3, §6.1, §6.3; decisions S12–S15,
-- S22, S28, S42; owner decisions Q2–Q4). Design and reconciliation:
-- docs/phase-3/BATCH-3.4B-NOTES.md. Additive: new tables, new triggers on existing tables, one
-- replaced commit-check function (`overlap_authorization_commit_check`, Q3) and the replaced
-- invariant view. No existing migration is modified.
--
-- * `coverage_requirements` (requests, R12): working and published release state, immutable
--   interval, append-only revisions. I3: live (EXPLORING/RELEASED) requests of one duty never
--   overlap and lie within the duty (working and published).
-- * `coverage_assignments`: PROPOSED/DRAFT/CONFIRMED/RELEASED/CANCELLED/SUPERSEDED, immutable
--   interval, append-only revisions, the eligibility snapshot set once at confirmation (S28).
--   I4 (per request) and I5 (per substitute assignment, also against its own duties) in the
--   working state (DRAFT/CONFIRMED; PROPOSED excluded, R12.4) and the published state.
-- * `overlap_authorization_coverages` (Q3): a ONE_TIME authorization may name coverage with
--   its approved interval.
-- * `coverage_assignments.successor_occurrence_id`: the SUCCESSION duty an impact resolution
--   created from this coverage (R4.3 "linking to the successor occurrence").
-- * Permission `schedules.read_coverage_terms` (S15): OWNER and ADMIN.

-- Coverage requests ----------------------------------------------------------------------------
CREATE TABLE "coverage_requirements" (
    "id" UUID NOT NULL,
    "occurrence_id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "holder_assignment_id" UUID NOT NULL,
    "holder_person_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "reason_category" "coverage_reason_category" NOT NULL,
    "reason_note" VARCHAR(300),
    "release_state" "coverage_release_state" NOT NULL,
    "self_prepared" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "published_revision" INTEGER,
    "published_release_state" "coverage_release_state",
    "published_start_at" TIMESTAMPTZ(3),
    "published_end_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "coverage_requirements_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "coverage_requirements" ADD CONSTRAINT "coverage_requirements_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_requirements" ADD CONSTRAINT "coverage_requirements_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_requirements" ADD CONSTRAINT "coverage_requirements_holder_fkey"
  FOREIGN KEY ("holder_assignment_id", "holder_person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_requirements" ADD CONSTRAINT "coverage_requirements_check" CHECK (
  "end_at" > "start_at"
  AND ("reason_note" IS NULL OR (btrim("reason_note") <> '' AND char_length("reason_note") <= 300))
  AND "revision" >= 1 AND "version" >= 1
  AND ("published_revision" IS NULL OR ("published_revision" >= 1 AND "published_revision" <= "revision"))
  AND (("published_revision" IS NULL) = ("published_release_state" IS NULL))
  AND (("published_revision" IS NULL) = ("published_start_at" IS NULL))
  AND (("published_revision" IS NULL) = ("published_end_at" IS NULL))
  AND ("published_end_at" IS NULL OR "published_end_at" > "published_start_at")
  -- EXPLORING is never published (R12.2), and nothing publishes as EXPLORING.
  AND ("release_state" <> 'EXPLORING' OR "published_revision" IS NULL)
  AND ("published_release_state" IS DISTINCT FROM 'EXPLORING'));
-- I3 (working and published): live requests of one duty never overlap (R12.4).
ALTER TABLE "coverage_requirements" ADD CONSTRAINT "coverage_requirements_no_overlap"
  EXCLUDE USING gist ("occurrence_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("release_state" IN ('EXPLORING', 'RELEASED')) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "coverage_requirements" ADD CONSTRAINT "coverage_requirements_published_no_overlap"
  EXCLUDE USING gist ("occurrence_id" WITH =, tstzrange("published_start_at", "published_end_at", '[)') WITH &&)
  WHERE ("published_release_state" = 'RELEASED') DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX "coverage_requirements_occurrence_idx" ON "coverage_requirements"("occurrence_id");
CREATE INDEX "coverage_requirements_program_idx" ON "coverage_requirements"("program_id", "start_at");
CREATE INDEX "coverage_requirements_holder_idx" ON "coverage_requirements"("holder_assignment_id");
CREATE INDEX "coverage_requirements_pending_idx" ON "coverage_requirements"("occurrence_id")
  WHERE ("published_revision" IS DISTINCT FROM "revision");

CREATE TABLE "coverage_requirement_revisions" (
    "requirement_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "occurrence_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "reason_category" "coverage_reason_category" NOT NULL,
    "reason_note" VARCHAR(300),
    "release_state" "coverage_release_state" NOT NULL,
    "self_prepared" BOOLEAN NOT NULL,
    "change_reason" "coverage_change_reason" NOT NULL,
    "change_note" VARCHAR(500),
    "actor_user_id" UUID,
    "correlation_id" VARCHAR(128),
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coverage_requirement_revisions_pkey" PRIMARY KEY ("requirement_id", "revision"),
    CONSTRAINT "coverage_requirement_revisions_check" CHECK ("revision" >= 1 AND "end_at" > "start_at")
);
ALTER TABLE "coverage_requirement_revisions" ADD CONSTRAINT "coverage_requirement_revisions_requirement_id_fkey"
  FOREIGN KEY ("requirement_id") REFERENCES "coverage_requirements"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Coverage assignments -------------------------------------------------------------------------
CREATE TABLE "coverage_assignments" (
    "id" UUID NOT NULL,
    "requirement_id" UUID NOT NULL,
    "occurrence_id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "holder_person_id" UUID NOT NULL,
    "substitute_assignment_id" UUID NOT NULL,
    "substitute_person_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "pay_arrangement" "coverage_pay_arrangement" NOT NULL,
    "status" "coverage_assignment_status" NOT NULL,
    "published_status" "coverage_assignment_status",
    "revision" INTEGER NOT NULL DEFAULT 1,
    "published_revision" INTEGER,
    "eligibility_snapshot" JSONB,
    "acknowledged_warnings" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "acknowledgement_reason" VARCHAR(500),
    "released_reason_category" "coverage_reason_category",
    "released_note" VARCHAR(300),
    "successor_occurrence_id" UUID,
    "self_prepared" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "coverage_assignments_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_requirement_id_fkey"
  FOREIGN KEY ("requirement_id") REFERENCES "coverage_requirements"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_holder_person_id_fkey"
  FOREIGN KEY ("holder_person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The substitute works under an assignment of their OWN (DATA-MODEL §2.7: composite key).
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_substitute_fkey"
  FOREIGN KEY ("substitute_assignment_id", "substitute_person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_successor_occurrence_id_fkey"
  FOREIGN KEY ("successor_occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Not the original holder (DATA-MODEL §2.7; SA41).
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_not_holder"
  CHECK ("substitute_person_id" <> "holder_person_id");
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_check" CHECK (
  "end_at" > "start_at"
  AND "revision" >= 1 AND "version" >= 1
  AND ("published_revision" IS NULL OR ("published_revision" >= 1 AND "published_revision" <= "revision"))
  AND (("published_revision" IS NULL) = ("published_status" IS NULL))
  -- Only confirmed coverage is ever published; PROPOSED/DRAFT never are, CANCELLED only if never
  -- published (a published one is RELEASED instead, Q4).
  AND ("published_status" IS NULL OR "published_status" IN ('CONFIRMED', 'RELEASED', 'SUPERSEDED'))
  AND ("status" NOT IN ('PROPOSED', 'DRAFT', 'CANCELLED') OR "published_revision" IS NULL)
  AND ("status" <> 'CONFIRMED' OR "published_status" = 'CONFIRMED')
  -- S28: the snapshot exists exactly when the coverage was confirmed by a publication.
  AND (("eligibility_snapshot" IS NULL) = ("published_status" IS NULL))
  AND ("released_note" IS NULL OR (btrim("released_note") <> '' AND char_length("released_note") <= 300))
  AND ("successor_occurrence_id" IS NULL OR "status" = 'SUPERSEDED'));
-- I4: DRAFT/CONFIRMED coverage of one request never overlaps (PROPOSED excluded, R12.4).
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_requirement_no_overlap"
  EXCLUDE USING gist ("requirement_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("status" IN ('DRAFT', 'CONFIRMED')) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_published_requirement_no_overlap"
  EXCLUDE USING gist ("requirement_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("published_status" = 'CONFIRMED') DEFERRABLE INITIALLY DEFERRED;
-- I5 (part): one substitute assignment is never booked twice by coverage.
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_substitute_no_overlap"
  EXCLUDE USING gist ("substitute_assignment_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("status" IN ('DRAFT', 'CONFIRMED')) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "coverage_assignments" ADD CONSTRAINT "coverage_assignments_published_substitute_no_overlap"
  EXCLUDE USING gist ("substitute_assignment_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("published_status" = 'CONFIRMED') DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX "coverage_assignments_requirement_idx" ON "coverage_assignments"("requirement_id");
CREATE INDEX "coverage_assignments_occurrence_idx" ON "coverage_assignments"("occurrence_id");
CREATE INDEX "coverage_assignments_substitute_idx" ON "coverage_assignments"("substitute_assignment_id", "start_at");
-- Overlap detection by Person (I7), working and published (3.3 indexes on duties likewise).
CREATE INDEX "coverage_assignments_person_interval_idx" ON "coverage_assignments"
  USING gist ("substitute_person_id", tstzrange("start_at", "end_at", '[)'))
  WHERE ("status" IN ('PROPOSED', 'DRAFT', 'CONFIRMED'));
CREATE INDEX "coverage_assignments_person_published_idx" ON "coverage_assignments"
  USING gist ("substitute_person_id", tstzrange("start_at", "end_at", '[)'))
  WHERE ("published_status" = 'CONFIRMED');

CREATE TABLE "coverage_assignment_revisions" (
    "coverage_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "requirement_id" UUID NOT NULL,
    "substitute_assignment_id" UUID NOT NULL,
    "substitute_person_id" UUID NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "pay_arrangement" "coverage_pay_arrangement" NOT NULL,
    "status" "coverage_assignment_status" NOT NULL,
    "self_prepared" BOOLEAN NOT NULL,
    "released_reason_category" "coverage_reason_category",
    "change_reason" "coverage_change_reason" NOT NULL,
    "change_note" VARCHAR(500),
    "actor_user_id" UUID,
    "correlation_id" VARCHAR(128),
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coverage_assignment_revisions_pkey" PRIMARY KEY ("coverage_id", "revision"),
    CONSTRAINT "coverage_assignment_revisions_check" CHECK ("revision" >= 1 AND "end_at" > "start_at")
);
ALTER TABLE "coverage_assignment_revisions" ADD CONSTRAINT "coverage_assignment_revisions_coverage_id_fkey"
  FOREIGN KEY ("coverage_id") REFERENCES "coverage_assignments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Overlap authorizations naming coverage (Q3) --------------------------------------------------
CREATE TABLE "overlap_authorization_coverages" (
    "authorization_id" UUID NOT NULL,
    "coverage_id" UUID NOT NULL,
    "approved_start_at" TIMESTAMPTZ(3) NOT NULL,
    "approved_end_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "overlap_authorization_coverages_pkey" PRIMARY KEY ("authorization_id", "coverage_id"),
    CONSTRAINT "overlap_authorization_coverages_check" CHECK ("approved_end_at" > "approved_start_at")
);
ALTER TABLE "overlap_authorization_coverages" ADD CONSTRAINT "overlap_authorization_coverages_authorization_id_fkey"
  FOREIGN KEY ("authorization_id") REFERENCES "overlap_authorizations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorization_coverages" ADD CONSTRAINT "overlap_authorization_coverages_coverage_id_fkey"
  FOREIGN KEY ("coverage_id") REFERENCES "coverage_assignments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "overlap_authorization_coverages_coverage_idx" ON "overlap_authorization_coverages"("coverage_id");

-- History is append-only; records are never deleted (3.1A pattern) -----------------------------
CREATE TRIGGER "coverage_requirements_no_delete" BEFORE DELETE ON "coverage_requirements"
  FOR EACH ROW EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "coverage_requirements_no_truncate" BEFORE TRUNCATE ON "coverage_requirements"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "coverage_assignments_no_delete" BEFORE DELETE ON "coverage_assignments"
  FOR EACH ROW EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "coverage_assignments_no_truncate" BEFORE TRUNCATE ON "coverage_assignments"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "coverage_requirement_revisions_append_only" BEFORE UPDATE OR DELETE ON "coverage_requirement_revisions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "coverage_requirement_revisions_no_truncate" BEFORE TRUNCATE ON "coverage_requirement_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "coverage_assignment_revisions_append_only" BEFORE UPDATE OR DELETE ON "coverage_assignment_revisions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "coverage_assignment_revisions_no_truncate" BEFORE TRUNCATE ON "coverage_assignment_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "overlap_authorization_coverages_append_only" BEFORE UPDATE OR DELETE ON "overlap_authorization_coverages"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "overlap_authorization_coverages_no_truncate" BEFORE TRUNCATE ON "overlap_authorization_coverages"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();

-- Frozen fields and transitions (row triggers) -------------------------------------------------

-- A request belongs to its duty (program, holder frozen as the duty's); its interval, duty and
-- holder never change; the release state moves only along R12.2; terminal states are frozen
-- except for publishing their pending change.
CREATE FUNCTION "coverage_requirement_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "program_id", "assignment_id", "person_id" INTO o FROM "shift_occurrences"
    WHERE "id" = NEW."occurrence_id";
    IF o."program_id" IS DISTINCT FROM NEW."program_id"
       OR o."assignment_id" IS DISTINCT FROM NEW."holder_assignment_id"
       OR o."person_id" IS DISTINCT FROM NEW."holder_person_id" THEN
      RAISE EXCEPTION 'coverage_requirement: a request belongs to its duty''s program and holder'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."revision" <> 1 OR NEW."published_revision" IS NOT NULL OR NEW."version" <> 1
       OR NEW."release_state" NOT IN ('EXPLORING', 'RELEASED') THEN
      RAISE EXCEPTION 'coverage_requirement: a new request is an unpublished EXPLORING or RELEASED draft at revision 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."occurrence_id" IS DISTINCT FROM OLD."occurrence_id"
     OR NEW."program_id" IS DISTINCT FROM OLD."program_id"
     OR NEW."holder_assignment_id" IS DISTINCT FROM OLD."holder_assignment_id"
     OR NEW."holder_person_id" IS DISTINCT FROM OLD."holder_person_id"
     OR NEW."start_at" IS DISTINCT FROM OLD."start_at" OR NEW."end_at" IS DISTINCT FROM OLD."end_at"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" THEN
    RAISE EXCEPTION 'coverage_requirement: a request''s duty, holder and interval are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."revision" < OLD."revision" OR NEW."version" <= OLD."version"
     OR (OLD."published_revision" IS NOT NULL
         AND (NEW."published_revision" IS NULL OR NEW."published_revision" < OLD."published_revision")) THEN
    RAISE EXCEPTION 'coverage_requirement: revisions never decrease and every change increments the version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."release_state" IS DISTINCT FROM OLD."release_state" AND NOT (
       (OLD."release_state" = 'EXPLORING'
        AND NEW."release_state" IN ('RELEASED', 'WITHDRAWN', 'CANCELLED', 'SUPERSEDED'))
    OR (OLD."release_state" = 'RELEASED'
        AND NEW."release_state" IN ('WITHDRAWN', 'CANCELLED', 'SUPERSEDED'))) THEN
    RAISE EXCEPTION 'coverage_requirement: % cannot become %', OLD."release_state", NEW."release_state"
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."release_state" IN ('WITHDRAWN', 'CANCELLED', 'SUPERSEDED')
     AND (NEW."revision" <> OLD."revision" OR NEW."reason_category" IS DISTINCT FROM OLD."reason_category"
          OR NEW."reason_note" IS DISTINCT FROM OLD."reason_note"
          OR NEW."self_prepared" IS DISTINCT FROM OLD."self_prepared") THEN
    RAISE EXCEPTION 'coverage_requirement: a withdrawn, cancelled or superseded request is history'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."published_release_state" IS DISTINCT FROM OLD."published_release_state" AND NOT (
       (OLD."published_release_state" IS NULL AND NEW."published_release_state" = 'RELEASED')
    OR (OLD."published_release_state" = 'RELEASED'
        AND NEW."published_release_state" IN ('WITHDRAWN', 'CANCELLED', 'SUPERSEDED'))) THEN
    RAISE EXCEPTION 'coverage_requirement: the published state cannot move from % to %',
      OLD."published_release_state", NEW."published_release_state"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "coverage_requirements_guard" BEFORE INSERT OR UPDATE ON "coverage_requirements"
  FOR EACH ROW EXECUTE FUNCTION "coverage_requirement_guard"();

-- A coverage belongs to its request (duty, program, holder copied from it); the substitute,
-- interval and pay category never change; the status moves only along R12/Q2/Q4; the snapshot is
-- written once (S28); a volunteer never covers paid work (S14).
CREATE FUNCTION "coverage_assignment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  q RECORD;
  sub_kind TEXT;
  holder_kind TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "occurrence_id", "program_id", "holder_person_id", "holder_assignment_id" INTO q
    FROM "coverage_requirements" WHERE "id" = NEW."requirement_id";
    IF q."occurrence_id" IS DISTINCT FROM NEW."occurrence_id"
       OR q."program_id" IS DISTINCT FROM NEW."program_id"
       OR q."holder_person_id" IS DISTINCT FROM NEW."holder_person_id" THEN
      RAISE EXCEPTION 'coverage_assignment: a coverage belongs to its request''s duty, program and holder'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."revision" <> 1 OR NEW."published_revision" IS NOT NULL OR NEW."version" <> 1
       OR NEW."status" NOT IN ('PROPOSED', 'DRAFT') OR NEW."eligibility_snapshot" IS NOT NULL
       OR NEW."successor_occurrence_id" IS NOT NULL THEN
      RAISE EXCEPTION 'coverage_assignment: a new coverage is an unpublished PROPOSED or DRAFT at revision 1'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT e."kind"::text INTO sub_kind FROM "assignments" a JOIN "engagements" e ON e."id" = a."engagement_id"
    WHERE a."id" = NEW."substitute_assignment_id";
    SELECT e."kind"::text INTO holder_kind FROM "assignments" a JOIN "engagements" e ON e."id" = a."engagement_id"
    WHERE a."id" = q."holder_assignment_id";
    IF sub_kind = 'VOLUNTEER' AND holder_kind IS DISTINCT FROM 'VOLUNTEER' THEN
      RAISE EXCEPTION 'coverage_volunteer: a volunteer engagement covers only volunteer duties (S14)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."requirement_id" IS DISTINCT FROM OLD."requirement_id"
     OR NEW."occurrence_id" IS DISTINCT FROM OLD."occurrence_id"
     OR NEW."program_id" IS DISTINCT FROM OLD."program_id"
     OR NEW."holder_person_id" IS DISTINCT FROM OLD."holder_person_id"
     OR NEW."substitute_assignment_id" IS DISTINCT FROM OLD."substitute_assignment_id"
     OR NEW."substitute_person_id" IS DISTINCT FROM OLD."substitute_person_id"
     OR NEW."start_at" IS DISTINCT FROM OLD."start_at" OR NEW."end_at" IS DISTINCT FROM OLD."end_at"
     OR NEW."pay_arrangement" IS DISTINCT FROM OLD."pay_arrangement"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id"
     OR (OLD."eligibility_snapshot" IS NOT NULL
         AND NEW."eligibility_snapshot" IS DISTINCT FROM OLD."eligibility_snapshot")
     OR (OLD."successor_occurrence_id" IS NOT NULL
         AND NEW."successor_occurrence_id" IS DISTINCT FROM OLD."successor_occurrence_id") THEN
    RAISE EXCEPTION 'coverage_assignment: a coverage''s request, substitute, interval, pay category and snapshot are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."revision" < OLD."revision" OR NEW."version" <= OLD."version"
     OR (OLD."published_revision" IS NOT NULL
         AND (NEW."published_revision" IS NULL OR NEW."published_revision" < OLD."published_revision")) THEN
    RAISE EXCEPTION 'coverage_assignment: revisions never decrease and every change increments the version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
       (OLD."status" = 'PROPOSED' AND NEW."status" IN ('DRAFT', 'CANCELLED', 'SUPERSEDED'))
    OR (OLD."status" = 'DRAFT' AND NEW."status" IN ('CONFIRMED', 'CANCELLED', 'SUPERSEDED'))
    OR (OLD."status" = 'CONFIRMED' AND NEW."status" IN ('RELEASED', 'SUPERSEDED'))) THEN
    RAISE EXCEPTION 'coverage_assignment: % cannot become %', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" IN ('RELEASED', 'CANCELLED', 'SUPERSEDED')
     AND (NEW."revision" <> OLD."revision"
          OR NEW."acknowledged_warnings" IS DISTINCT FROM OLD."acknowledged_warnings"
          OR NEW."acknowledgement_reason" IS DISTINCT FROM OLD."acknowledgement_reason"
          OR NEW."released_reason_category" IS DISTINCT FROM OLD."released_reason_category"
          OR NEW."released_note" IS DISTINCT FROM OLD."released_note"
          OR NEW."self_prepared" IS DISTINCT FROM OLD."self_prepared"
          OR (NEW."successor_occurrence_id" IS DISTINCT FROM OLD."successor_occurrence_id"
              AND OLD."status" <> 'SUPERSEDED')) THEN
    RAISE EXCEPTION 'coverage_assignment: a released, cancelled or superseded coverage is history'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."published_status" IS DISTINCT FROM OLD."published_status" AND NOT (
       (OLD."published_status" IS NULL AND NEW."published_status" = 'CONFIRMED')
    OR (OLD."published_status" = 'CONFIRMED' AND NEW."published_status" IN ('RELEASED', 'SUPERSEDED'))) THEN
    RAISE EXCEPTION 'coverage_assignment: the published status cannot move from % to %',
      OLD."published_status", NEW."published_status"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "coverage_assignments_guard" BEFORE INSERT OR UPDATE ON "coverage_assignments"
  FOR EACH ROW EXECUTE FUNCTION "coverage_assignment_guard"();

-- Commit-time checks (deferred constraint triggers, R2.3, R10; VOLATILE, fresh snapshot per
-- statement; parent rows locked FOR SHARE) -----------------------------------------------------

-- I3 containment and duty liveness for the requests of one duty (working and published).
CREATE FUNCTION "coverage_requirements_fit_duty"(occ UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
BEGIN
  SELECT "status", "start_at", "end_at", "published_live", "published_start_at", "published_end_at"
  INTO o FROM "shift_occurrences" WHERE "id" = occ FOR SHARE;
  IF EXISTS (
    SELECT 1 FROM "coverage_requirements" q
    WHERE q."occurrence_id" = occ AND q."release_state" IN ('EXPLORING', 'RELEASED')
      AND (o."status" = 'CANCELLED' OR q."start_at" < o."start_at" OR q."end_at" > o."end_at"))
  OR EXISTS (
    SELECT 1 FROM "coverage_requirements" q
    WHERE q."occurrence_id" = occ AND q."published_release_state" = 'RELEASED'
      AND (NOT o."published_live" OR q."published_start_at" < o."published_start_at"
           OR q."published_end_at" > o."published_end_at")) THEN
    RAISE EXCEPTION 'coverage_outside_duty: a live coverage request must lie within its live duty (working and published)'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- I5 against the substitute assignment's own duties, one row at a time (each query matches the
-- predicate and expression of an exclusion index, so it is an index probe):
-- * a coverage: its DRAFT/CONFIRMED interval vs the substitute assignment's live duties, and its
--   published CONFIRMED interval vs that assignment's published live duties;
-- * a duty: its live interval vs its assignment's DRAFT/CONFIRMED coverage, and its published
--   live interval vs that assignment's published CONFIRMED coverage.
-- The assignment row is locked FOR SHARE first, so a concurrent writer of the other side
-- (which locks it too, or the Person before it) commits first and is seen here.
CREATE FUNCTION "coverage_free_of_duties"(cov UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
BEGIN
  SELECT "substitute_assignment_id", "start_at", "end_at", "status", "published_status" INTO c
  FROM "coverage_assignments" WHERE "id" = cov;
  PERFORM 1 FROM "assignments" WHERE "id" = c."substitute_assignment_id" FOR SHARE;
  IF (c."status" IN ('DRAFT', 'CONFIRMED') AND EXISTS (
        SELECT 1 FROM "shift_occurrences" o
        WHERE o."assignment_id" = c."substitute_assignment_id" AND o."status" <> 'CANCELLED'
          AND tstzrange(o."start_at", o."end_at", '[)') && tstzrange(c."start_at", c."end_at", '[)')))
  OR (c."published_status" = 'CONFIRMED' AND EXISTS (
        SELECT 1 FROM "shift_occurrences" o
        WHERE o."assignment_id" = c."substitute_assignment_id" AND o."published_live"
          AND tstzrange(o."published_start_at", o."published_end_at", '[)') && tstzrange(c."start_at", c."end_at", '[)'))) THEN
    RAISE EXCEPTION 'coverage_substitute_busy: a substitute assignment cannot cover while it has its own duty at that time (I5)'
      USING ERRCODE = 'exclusion_violation';
  END IF;
END;
$$;

CREATE FUNCTION "duty_free_of_coverage"(occ UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
BEGIN
  SELECT "assignment_id", "start_at", "end_at", "status", "published_live", "published_start_at",
         "published_end_at" INTO o
  FROM "shift_occurrences" WHERE "id" = occ;
  PERFORM 1 FROM "assignments" WHERE "id" = o."assignment_id" FOR SHARE;
  IF (o."status" <> 'CANCELLED' AND EXISTS (
        SELECT 1 FROM "coverage_assignments" c
        WHERE c."substitute_assignment_id" = o."assignment_id" AND c."status" IN ('DRAFT', 'CONFIRMED')
          AND tstzrange(c."start_at", c."end_at", '[)') && tstzrange(o."start_at", o."end_at", '[)')))
  OR (o."published_live" AND EXISTS (
        SELECT 1 FROM "coverage_assignments" c
        WHERE c."substitute_assignment_id" = o."assignment_id" AND c."published_status" = 'CONFIRMED'
          AND tstzrange(c."start_at", c."end_at", '[)') && tstzrange(o."published_start_at", o."published_end_at", '[)'))) THEN
    RAISE EXCEPTION 'coverage_substitute_busy: a substitute assignment cannot cover while it has its own duty at that time (I5)'
      USING ERRCODE = 'exclusion_violation';
  END IF;
END;
$$;

CREATE FUNCTION "coverage_requirement_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  q RECORD;
  r RECORD;
BEGIN
  SELECT * INTO q FROM "coverage_requirements" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO r FROM "coverage_requirement_revisions"
  WHERE "requirement_id" = q."id" AND "revision" = q."revision";
  IF NOT FOUND OR r."occurrence_id" <> q."occurrence_id" OR r."start_at" <> q."start_at"
     OR r."end_at" <> q."end_at" OR r."reason_category" <> q."reason_category"
     OR r."reason_note" IS DISTINCT FROM q."reason_note" OR r."release_state" <> q."release_state"
     OR r."self_prepared" <> q."self_prepared" THEN
    RAISE EXCEPTION 'schedule_revision: a coverage request must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  IF q."published_revision" IS NOT NULL THEN
    SELECT * INTO r FROM "coverage_requirement_revisions"
    WHERE "requirement_id" = q."id" AND "revision" = q."published_revision";
    IF NOT FOUND OR r."release_state" <> q."published_release_state"
       OR r."start_at" <> q."published_start_at" OR r."end_at" <> q."published_end_at" THEN
      RAISE EXCEPTION 'schedule_revision: a coverage request''s published columns must equal its published revision'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM "schedule_publication_items" i
         WHERE i."subject_type" = 'COVERAGE_REQUIREMENT' AND i."subject_id" = q."id"
           AND i."subject_revision" = q."published_revision") THEN
      RAISE EXCEPTION 'schedule_publication: a coverage request''s published revision must come from a publication'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  PERFORM "coverage_requirements_fit_duty"(q."occurrence_id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "coverage_requirements_commit_check"
  AFTER INSERT OR UPDATE ON "coverage_requirements"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "coverage_requirement_commit_check"();

CREATE FUNCTION "coverage_assignment_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
  q RECORD;
  r RECORD;
  a RECORD;
  d DATE;
BEGIN
  SELECT * INTO c FROM "coverage_assignments" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO r FROM "coverage_assignment_revisions"
  WHERE "coverage_id" = c."id" AND "revision" = c."revision";
  IF NOT FOUND OR r."requirement_id" <> c."requirement_id"
     OR r."substitute_assignment_id" <> c."substitute_assignment_id"
     OR r."substitute_person_id" <> c."substitute_person_id"
     OR r."start_at" <> c."start_at" OR r."end_at" <> c."end_at"
     OR r."pay_arrangement" <> c."pay_arrangement" OR r."status" <> c."status"
     OR r."self_prepared" <> c."self_prepared"
     OR r."released_reason_category" IS DISTINCT FROM c."released_reason_category" THEN
    RAISE EXCEPTION 'schedule_revision: a coverage must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  IF c."published_revision" IS NOT NULL THEN
    SELECT "status" INTO r FROM "coverage_assignment_revisions"
    WHERE "coverage_id" = c."id" AND "revision" = c."published_revision";
    IF NOT FOUND OR r."status" <> c."published_status" THEN
      RAISE EXCEPTION 'schedule_revision: a coverage''s published status must equal its published revision'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM "schedule_publication_items" i
         WHERE i."subject_type" = 'COVERAGE' AND i."subject_id" = c."id"
           AND i."subject_revision" = c."published_revision") THEN
      RAISE EXCEPTION 'schedule_publication: a coverage''s published revision must come from a publication'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- The request's state allows this coverage (R12.2, R12.4; DATA-MODEL §6.3).
  SELECT * INTO q FROM "coverage_requirements" WHERE "id" = c."requirement_id" FOR SHARE;
  IF (c."status" = 'PROPOSED' AND q."release_state" NOT IN ('EXPLORING', 'RELEASED'))
     OR (c."status" IN ('DRAFT', 'CONFIRMED') AND q."release_state" <> 'RELEASED')
     OR (c."published_status" = 'CONFIRMED' AND q."published_release_state" IS DISTINCT FROM 'RELEASED') THEN
    RAISE EXCEPTION 'coverage_not_released: coverage can be confirmed only for a released request (R12)'
      USING ERRCODE = 'check_violation';
  END IF;
  -- I4 containment (the request's interval is immutable).
  IF c."start_at" < q."start_at" OR c."end_at" > q."end_at" THEN
    RAISE EXCEPTION 'coverage_outside_duty: a coverage must lie within its request'
      USING ERRCODE = 'check_violation';
  END IF;
  -- I6 for coverage (S12): the substitute assignment is ACTIVE, current on the duty's date and,
  -- until the coverage has started, in the duty's program (the 3.2 transfer rule for duties).
  IF c."status" IN ('PROPOSED', 'DRAFT', 'CONFIRMED') OR c."published_status" = 'CONFIRMED' THEN
    SELECT "local_date" INTO d FROM "shift_occurrences" WHERE "id" = c."occurrence_id";
    SELECT "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
    WHERE "id" = c."substitute_assignment_id" FOR SHARE;
    IF a."status" <> 'ACTIVE' OR d < a."start_date"
       OR (a."end_date" IS NOT NULL AND d > a."end_date")
       OR (a."program_id" <> c."program_id" AND c."start_at" > now()) THEN
      RAISE EXCEPTION 'coverage_substitute_assignment: the substitute must work under an active assignment in the duty''s program on its date (S12)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  PERFORM "coverage_free_of_duties"(c."id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "coverage_assignments_commit_check"
  AFTER INSERT OR UPDATE ON "coverage_assignments"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "coverage_assignment_commit_check"();

-- A request's state change re-checks its coverage (e.g. a reinstatement while coverage remains).
CREATE FUNCTION "coverage_requirement_coverage_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "coverage_assignments" c JOIN "coverage_requirements" q ON q."id" = c."requirement_id"
    WHERE c."requirement_id" = NEW."id"
      AND ((c."status" = 'PROPOSED' AND q."release_state" NOT IN ('EXPLORING', 'RELEASED'))
           OR (c."status" IN ('DRAFT', 'CONFIRMED') AND q."release_state" <> 'RELEASED')
           OR (c."published_status" = 'CONFIRMED' AND q."published_release_state" IS DISTINCT FROM 'RELEASED'))) THEN
    RAISE EXCEPTION 'coverage_not_released: coverage can be confirmed only for a released request (R12)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "coverage_requirements_coverage_check"
  AFTER UPDATE OF "release_state", "published_release_state" ON "coverage_requirements"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "coverage_requirement_coverage_check"();

-- Duty side: a duty's change re-checks its requests (I3 containment, cancellation) and, as a
-- substitute assignment's own duty, I5 against that assignment's coverage.
CREATE FUNCTION "shift_occurrence_coverage_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "coverage_requirements" WHERE "occurrence_id" = NEW."id") THEN
    PERFORM "coverage_requirements_fit_duty"(NEW."id");
  END IF;
  PERFORM "duty_free_of_coverage"(NEW."id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "shift_occurrences_coverage_check"
  AFTER INSERT OR UPDATE OF "start_at", "end_at", "status", "published_start_at", "published_end_at", "published_live"
  ON "shift_occurrences"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "shift_occurrence_coverage_check"();

-- Assignment side: a Phase 2 change that would strand live coverage the assignment provides
-- (S1) is refused at commit; the API resolves S1 first (409 SCHEDULE_IMPACT, R4.3).
CREATE FUNCTION "assignment_coverage_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
BEGIN
  SELECT "id", "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
  WHERE "id" = NEW."id";
  IF EXISTS (
    SELECT 1 FROM "coverage_assignments" c JOIN "shift_occurrences" o ON o."id" = c."occurrence_id"
    WHERE c."substitute_assignment_id" = a."id"
      AND (c."status" IN ('PROPOSED', 'DRAFT', 'CONFIRMED') OR c."published_status" = 'CONFIRMED')
      AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
           OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
           OR (a."program_id" <> c."program_id" AND c."start_at" > now()))) THEN
    RAISE EXCEPTION 'schedule_impact: the assignment change would leave coverage it provides outside it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "assignments_coverage_guard"
  AFTER UPDATE OF "start_date", "end_date", "status", "program_id" ON "assignments"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assignment_coverage_guard"();

-- Q3: a ONE_TIME authorization may name coverage of its Person on one of its two assignments.
CREATE FUNCTION "overlap_authorization_coverage_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  auth RECORD;
  cov RECORD;
BEGIN
  SELECT "kind", "status", "person_id", "assignment_a_id", "assignment_b_id" INTO auth
  FROM "overlap_authorizations" WHERE "id" = NEW."authorization_id";
  SELECT "substitute_person_id", "substitute_assignment_id" INTO cov
  FROM "coverage_assignments" WHERE "id" = NEW."coverage_id";
  IF auth."kind" <> 'ONE_TIME' OR auth."status" <> 'ACTIVE'
     OR cov."substitute_person_id" IS DISTINCT FROM auth."person_id"
     OR cov."substitute_assignment_id" NOT IN (auth."assignment_a_id", auth."assignment_b_id") THEN
    RAISE EXCEPTION 'overlap_authorization: a one-time authorization names coverage of its own two assignments'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "overlap_authorization_coverages_guard" BEFORE INSERT ON "overlap_authorization_coverages"
  FOR EACH ROW EXECUTE FUNCTION "overlap_authorization_coverage_guard"();

-- Replaced (Q3): a ONE_TIME authorization names at least one duty OR coverage of EACH assignment.
CREATE OR REPLACE FUNCTION "overlap_authorization_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  auth RECORD;
BEGIN
  SELECT * INTO auth FROM "overlap_authorizations" WHERE "id" = NEW."id";
  IF auth."kind" = 'ONE_TIME' AND (
       (NOT EXISTS (SELECT 1 FROM "overlap_authorization_occurrences" x JOIN "shift_occurrences" o ON o."id" = x."occurrence_id"
                    WHERE x."authorization_id" = auth."id" AND o."assignment_id" = auth."assignment_a_id")
        AND NOT EXISTS (SELECT 1 FROM "overlap_authorization_coverages" x JOIN "coverage_assignments" c ON c."id" = x."coverage_id"
                        WHERE x."authorization_id" = auth."id" AND c."substitute_assignment_id" = auth."assignment_a_id"))
    OR (NOT EXISTS (SELECT 1 FROM "overlap_authorization_occurrences" x JOIN "shift_occurrences" o ON o."id" = x."occurrence_id"
                    WHERE x."authorization_id" = auth."id" AND o."assignment_id" = auth."assignment_b_id")
        AND NOT EXISTS (SELECT 1 FROM "overlap_authorization_coverages" x JOIN "coverage_assignments" c ON c."id" = x."coverage_id"
                        WHERE x."authorization_id" = auth."id" AND c."substitute_assignment_id" = auth."assignment_b_id"))) THEN
    RAISE EXCEPTION 'overlap_authorization: a one-time authorization names a duty of each assignment (or, Q3, coverage on it)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- Permission (S15) ----------------------------------------------------------------------------
INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('schedules.read_coverage_terms', 'schedules', 'read_coverage_terms', 'See the pay arrangement category of supply coverage (no rates)', ARRAY['ORGANIZATION', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", 'schedules.read_coverage_terms' FROM "roles" r WHERE r."key" IN ('OWNER', 'ADMIN')
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;

-- Invariant view (adds the coverage rows I3, I3C, I4, I4C, I5, I5D, I6C, CREV, CPUB, CPUBI; the
-- earlier rows are unchanged from 20261120130000_schedule_publication) ----------------------
CREATE OR REPLACE VIEW "schedule_invariant_violations" AS
SELECT 'I1'::text AS "invariant", 'shift_occurrence'::text AS "entity_type", x."id" AS "entity_id",
       ('overlaps ' || y."id")::text AS "detail"
FROM "shift_occurrences" x JOIN "shift_occurrences" y
  ON y."assignment_id" = x."assignment_id" AND y."id" > x."id"
 AND tstzrange(x."start_at", x."end_at", '[)') && tstzrange(y."start_at", y."end_at", '[)')
WHERE x."status" <> 'CANCELLED' AND y."status" <> 'CANCELLED'
UNION ALL
SELECT 'I2', 'shift_occurrence', x."id", 'published overlap with ' || y."id"
FROM "shift_occurrences" x JOIN "shift_occurrences" y
  ON y."assignment_id" = x."assignment_id" AND y."id" > x."id"
 AND tstzrange(x."published_start_at", x."published_end_at", '[)')
     && tstzrange(y."published_start_at", y."published_end_at", '[)')
WHERE x."published_live" AND y."published_live"
UNION ALL
SELECT 'I6', 'shift_occurrence', o."id", 'outside assignment ' || a."id"
FROM "shift_occurrences" o JOIN "assignments" a ON a."id" = o."assignment_id"
WHERE (o."status" <> 'CANCELLED' OR o."published_live")
  AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
       OR (o."program_id" <> a."program_id"
           AND least(o."start_at", coalesce(o."published_start_at", o."start_at")) > now())
       OR o."person_id" <> a."person_id")
UNION ALL
SELECT 'I6T', 'schedule_template', t."id", 'outside assignment ' || a."id"
FROM "schedule_templates" t JOIN "assignments" a ON a."id" = t."assignment_id"
WHERE t."status" IN ('DRAFT', 'ACTIVE')
  AND (a."status" <> 'ACTIVE' OR t."start_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND (t."end_date" IS NULL OR t."end_date" > a."end_date"))
       OR t."program_id" <> a."program_id")
UNION ALL
SELECT 'REV', 'shift_occurrence', o."id", 'revision ' || o."revision"
FROM "shift_occurrences" o
LEFT JOIN "shift_occurrence_revisions" r ON r."occurrence_id" = o."id" AND r."revision" = o."revision"
WHERE r."occurrence_id" IS NULL OR r."start_at" <> o."start_at" OR r."end_at" <> o."end_at"
   OR r."status" <> o."status" OR r."local_date" <> o."local_date"
   OR r."slot_id" IS DISTINCT FROM o."slot_id"
UNION ALL
SELECT 'PUB', 'shift_occurrence', o."id", 'published revision ' || o."published_revision"
FROM "shift_occurrences" o
LEFT JOIN "shift_occurrence_revisions" p ON p."occurrence_id" = o."id" AND p."revision" = o."published_revision"
WHERE o."published_revision" IS NOT NULL
  AND (p."occurrence_id" IS NULL OR p."start_at" <> o."published_start_at"
       OR p."end_at" <> o."published_end_at" OR (p."status" <> 'CANCELLED') <> o."published_live")
UNION ALL
SELECT 'TPL', 'shift_occurrence', o."id", 'template ' || t."id"
FROM "shift_occurrences" o JOIN "schedule_templates" t ON t."id" = o."template_id"
WHERE t."assignment_id" <> o."assignment_id"
UNION ALL
-- I8: two live slots with one key.
SELECT 'I8', 'responsibility_slot', x."id", 'same key as ' || y."id"
FROM "responsibility_slots" x JOIN "responsibility_slots" y
  ON y."program_id" = x."program_id" AND y."series_key" = x."series_key"
 AND y."congregation_key" = x."congregation_key" AND y."local_date" = x."local_date" AND y."id" > x."id"
WHERE x."status" <> 'CANCELLED' AND y."status" <> 'CANCELLED'
UNION ALL
-- I9: two live duties of one assignment in a slot.
SELECT 'I9', 'shift_occurrence', x."id", 'same slot and assignment as ' || y."id"
FROM "shift_occurrences" x JOIN "shift_occurrences" y
  ON y."slot_id" = x."slot_id" AND y."assignment_id" = x."assignment_id" AND y."id" > x."id"
WHERE x."status" <> 'CANCELLED' AND y."status" <> 'CANCELLED'
UNION ALL
-- I9: a SINGLE slot with more than one live duty.
SELECT 'I9S', 'responsibility_slot', s."id", count(o."id") || ' live duties'
FROM "responsibility_slots" s JOIN "shift_occurrences" o ON o."slot_id" = s."id" AND o."status" <> 'CANCELLED'
WHERE s."holder_mode" = 'SINGLE'
GROUP BY s."id" HAVING count(o."id") > 1
UNION ALL
-- I9: a live duty inconsistent with its slot (cancelled slot, program, date or interval).
SELECT 'I9C', 'shift_occurrence', o."id", 'slot ' || s."id"
FROM "shift_occurrences" o JOIN "responsibility_slots" s ON s."id" = o."slot_id"
WHERE o."status" <> 'CANCELLED'
  AND (s."status" = 'CANCELLED' OR o."program_id" <> s."program_id" OR o."local_date" <> s."local_date"
       OR o."start_at" < s."start_at" OR o."end_at" > s."end_at")
UNION ALL
-- SUCC: a successor whose predecessor is not a cancelled duty of the same slot.
SELECT 'SUCC', 'shift_occurrence', o."id", 'predecessor ' || o."succeeds_occurrence_id"
FROM "shift_occurrences" o LEFT JOIN "shift_occurrences" p ON p."id" = o."succeeds_occurrence_id"
WHERE o."succeeds_occurrence_id" IS NOT NULL
  AND (p."id" IS NULL OR p."slot_id" IS DISTINCT FROM o."slot_id" OR p."status" <> 'CANCELLED')
UNION ALL
-- SREV: a slot differs from its current revision snapshot, or the revision is missing.
SELECT 'SREV', 'responsibility_slot', s."id", 'revision ' || s."revision"
FROM "responsibility_slots" s
LEFT JOIN "responsibility_slot_revisions" r ON r."slot_id" = s."id" AND r."revision" = s."revision"
WHERE r."slot_id" IS NULL OR r."start_at" <> s."start_at" OR r."end_at" <> s."end_at"
   OR r."status" <> s."status" OR r."holder_mode" <> s."holder_mode"
   OR r."management" <> s."management"
UNION ALL
-- I9P (R-M3): a live duty of an age-protected Person in a program-managed slot that has not
-- started. Refused at write time; can appear later only if a Person's age data is corrected to
-- protected (Phase 2 reclassification or date of birth).
SELECT 'I9P', 'shift_occurrence', o."id", 'slot ' || s."id"
FROM "shift_occurrences" o JOIN "responsibility_slots" s ON s."id" = o."slot_id"
JOIN "persons" pp ON pp."id" = o."person_id"
LEFT JOIN "person_protected_details" pd ON pd."person_id" = pp."id"
WHERE o."status" <> 'CANCELLED' AND s."status" <> 'CANCELLED' AND s."management" = 'PROGRAM'
  AND s."start_at" > now()
  -- The organization's date, inline: organization_today() is not declared PARALLEL SAFE and
  -- would make the whole view serial (perf review: 5.8 s -> 15.6 s at S31 volumes).
  AND "person_age_protected"(pp."age_category", pd."date_of_birth",
        (now() AT TIME ZONE coalesce((SELECT og."timezone" FROM "organizations" og LIMIT 1),
                                     'America/Toronto'))::date)
UNION ALL
-- PUBI (Batch 3.2): a published revision without the publication item that set it.
SELECT 'PUBI', 'shift_occurrence', o."id", 'published revision ' || o."published_revision"
FROM "shift_occurrences" o
WHERE o."published_revision" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "schedule_publication_items" i
  WHERE i."subject_type" = 'OCCURRENCE' AND i."subject_id" = o."id"
    AND i."subject_revision" = o."published_revision")
UNION ALL
SELECT 'PUBI', 'responsibility_slot', s."id", 'published revision ' || s."published_revision"
FROM "responsibility_slots" s
WHERE s."published_revision" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "schedule_publication_items" i
  WHERE i."subject_type" = 'SLOT' AND i."subject_id" = s."id"
    AND i."subject_revision" = s."published_revision")
UNION ALL
-- I3: two live (EXPLORING/RELEASED) requests of one duty overlap (working).
SELECT 'I3', 'coverage_requirement', x."id", 'overlaps ' || y."id"
FROM "coverage_requirements" x JOIN "coverage_requirements" y
  ON y."occurrence_id" = x."occurrence_id" AND y."id" > x."id"
 AND tstzrange(x."start_at", x."end_at", '[)') && tstzrange(y."start_at", y."end_at", '[)')
WHERE x."release_state" IN ('EXPLORING', 'RELEASED') AND y."release_state" IN ('EXPLORING', 'RELEASED')
UNION ALL
SELECT 'I3', 'coverage_requirement', x."id", 'published overlap with ' || y."id"
FROM "coverage_requirements" x JOIN "coverage_requirements" y
  ON y."occurrence_id" = x."occurrence_id" AND y."id" > x."id"
 AND tstzrange(x."published_start_at", x."published_end_at", '[)')
     && tstzrange(y."published_start_at", y."published_end_at", '[)')
WHERE x."published_release_state" = 'RELEASED' AND y."published_release_state" = 'RELEASED'
UNION ALL
-- I3C: a live request outside its live duty (working or published).
SELECT 'I3C', 'coverage_requirement', q."id", 'duty ' || o."id"
FROM "coverage_requirements" q JOIN "shift_occurrences" o ON o."id" = q."occurrence_id"
WHERE (q."release_state" IN ('EXPLORING', 'RELEASED')
       AND (o."status" = 'CANCELLED' OR q."start_at" < o."start_at" OR q."end_at" > o."end_at"))
   OR (q."published_release_state" = 'RELEASED'
       AND (NOT o."published_live" OR q."published_start_at" < o."published_start_at"
            OR q."published_end_at" > o."published_end_at"))
UNION ALL
-- I4: DRAFT/CONFIRMED (working) or published CONFIRMED coverage of one request overlaps.
SELECT 'I4', 'coverage_assignment', x."id", 'overlaps ' || y."id"
FROM "coverage_assignments" x JOIN "coverage_assignments" y
  ON y."requirement_id" = x."requirement_id" AND y."id" > x."id"
 AND tstzrange(x."start_at", x."end_at", '[)') && tstzrange(y."start_at", y."end_at", '[)')
WHERE (x."status" IN ('DRAFT', 'CONFIRMED') AND y."status" IN ('DRAFT', 'CONFIRMED'))
   OR (x."published_status" = 'CONFIRMED' AND y."published_status" = 'CONFIRMED')
UNION ALL
-- I4C: coverage outside its request, or in a state its request does not allow (R12).
SELECT 'I4C', 'coverage_assignment', c."id", 'request ' || q."id"
FROM "coverage_assignments" c JOIN "coverage_requirements" q ON q."id" = c."requirement_id"
WHERE c."start_at" < q."start_at" OR c."end_at" > q."end_at"
   OR (c."status" = 'PROPOSED' AND q."release_state" NOT IN ('EXPLORING', 'RELEASED'))
   OR (c."status" IN ('DRAFT', 'CONFIRMED') AND q."release_state" <> 'RELEASED')
   OR (c."published_status" = 'CONFIRMED' AND q."published_release_state" IS DISTINCT FROM 'RELEASED')
UNION ALL
-- I5: one substitute assignment booked twice by coverage (working or published).
SELECT 'I5', 'coverage_assignment', x."id", 'overlaps ' || y."id"
FROM "coverage_assignments" x JOIN "coverage_assignments" y
  ON y."substitute_assignment_id" = x."substitute_assignment_id" AND y."id" > x."id"
 AND tstzrange(x."start_at", x."end_at", '[)') && tstzrange(y."start_at", y."end_at", '[)')
WHERE (x."status" IN ('DRAFT', 'CONFIRMED') AND y."status" IN ('DRAFT', 'CONFIRMED'))
   OR (x."published_status" = 'CONFIRMED' AND y."published_status" = 'CONFIRMED')
UNION ALL
-- I5D: coverage overlapping its substitute assignment's own duty (working or published).
SELECT 'I5D', 'coverage_assignment', c."id", 'duty ' || o."id"
FROM "coverage_assignments" c JOIN "shift_occurrences" o ON o."assignment_id" = c."substitute_assignment_id"
WHERE (c."status" IN ('DRAFT', 'CONFIRMED') AND o."status" <> 'CANCELLED'
       AND tstzrange(o."start_at", o."end_at", '[)') && tstzrange(c."start_at", c."end_at", '[)'))
   OR (c."published_status" = 'CONFIRMED' AND o."published_live"
       AND tstzrange(o."published_start_at", o."published_end_at", '[)') && tstzrange(c."start_at", c."end_at", '[)'))
UNION ALL
-- I6C: live coverage whose substitute assignment is not active, current or in the program.
SELECT 'I6C', 'coverage_assignment', c."id", 'assignment ' || a."id"
FROM "coverage_assignments" c JOIN "assignments" a ON a."id" = c."substitute_assignment_id"
JOIN "shift_occurrences" o ON o."id" = c."occurrence_id"
WHERE (c."status" IN ('PROPOSED', 'DRAFT', 'CONFIRMED') OR c."published_status" = 'CONFIRMED')
  AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
       OR (a."program_id" <> c."program_id" AND c."start_at" > now()))
UNION ALL
-- CREV: a request or coverage differs from its current revision, or the revision is missing.
SELECT 'CREV', 'coverage_requirement', q."id", 'revision ' || q."revision"
FROM "coverage_requirements" q
LEFT JOIN "coverage_requirement_revisions" r ON r."requirement_id" = q."id" AND r."revision" = q."revision"
WHERE r."requirement_id" IS NULL OR r."release_state" <> q."release_state"
   OR r."start_at" <> q."start_at" OR r."end_at" <> q."end_at"
UNION ALL
SELECT 'CREV', 'coverage_assignment', c."id", 'revision ' || c."revision"
FROM "coverage_assignments" c
LEFT JOIN "coverage_assignment_revisions" r ON r."coverage_id" = c."id" AND r."revision" = c."revision"
WHERE r."coverage_id" IS NULL OR r."status" <> c."status"
UNION ALL
-- CPUB: published columns differ from the published revision.
SELECT 'CPUB', 'coverage_requirement', q."id", 'published revision ' || q."published_revision"
FROM "coverage_requirements" q
LEFT JOIN "coverage_requirement_revisions" p ON p."requirement_id" = q."id" AND p."revision" = q."published_revision"
WHERE q."published_revision" IS NOT NULL
  AND (p."requirement_id" IS NULL OR p."release_state" <> q."published_release_state"
       OR p."start_at" <> q."published_start_at" OR p."end_at" <> q."published_end_at")
UNION ALL
SELECT 'CPUB', 'coverage_assignment', c."id", 'published revision ' || c."published_revision"
FROM "coverage_assignments" c
LEFT JOIN "coverage_assignment_revisions" p ON p."coverage_id" = c."id" AND p."revision" = c."published_revision"
WHERE c."published_revision" IS NOT NULL AND (p."coverage_id" IS NULL OR p."status" <> c."published_status")
UNION ALL
-- CPUBI: a published revision without the publication item that set it.
SELECT 'CPUBI', 'coverage_requirement', q."id", 'published revision ' || q."published_revision"
FROM "coverage_requirements" q
WHERE q."published_revision" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "schedule_publication_items" i
  WHERE i."subject_type" = 'COVERAGE_REQUIREMENT' AND i."subject_id" = q."id"
    AND i."subject_revision" = q."published_revision")
UNION ALL
SELECT 'CPUBI', 'coverage_assignment', c."id", 'published revision ' || c."published_revision"
FROM "coverage_assignments" c
WHERE c."published_revision" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "schedule_publication_items" i
  WHERE i."subject_type" = 'COVERAGE' AND i."subject_id" = c."id"
    AND i."subject_revision" = c."published_revision");
