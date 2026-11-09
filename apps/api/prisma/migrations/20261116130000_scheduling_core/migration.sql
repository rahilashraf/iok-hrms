-- Phase 3, Batch 3.1A: core scheduling (templates, duties, revisions, exceptions).
-- Design: docs/phase-3/DATA-MODEL.md §1–§2, §5.1, §6.1; ARCHITECTURE-REFINEMENTS R2;
-- ARCHITECTURE-CLARIFICATIONS R10. Decisions S1–S6, S11 (Option A), S17, S24, S29/S39.
--
-- Additive only, except one new UNIQUE index on "assignments"("id", "person_id") so duties can
-- reference an assignment together with its Person (composite foreign key). No data is changed.
-- Batch 3.1A creates DRAFT and CANCELLED duties only; publication (and so the published-state
-- columns below) is used from Batch 3.2.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
CREATE TYPE "schedule_template_status" AS ENUM ('DRAFT', 'ACTIVE', 'ENDED', 'CANCELLED');
CREATE TYPE "occurrence_status" AS ENUM ('DRAFT', 'PUBLISHED', 'CANCELLED');
CREATE TYPE "occurrence_origin" AS ENUM ('TEMPLATE', 'ONE_OFF');
CREATE TYPE "schedule_change_reason" AS ENUM (
  'CREATED', 'EDITED', 'TEMPLATE_CHANGED', 'EXCEPTION', 'ASSIGNMENT_IMPACT', 'CANCELLED',
  'DISCARDED', 'CORRECTION');
CREATE TYPE "schedule_exception_category" AS ENUM (
  'CANCELLED_DATE', 'TIME_CHANGED', 'LOCATION_CHANGED', 'ADDED_DATE');

-- Duties and templates reference an assignment together with its Person.
CREATE UNIQUE INDEX "assignments_id_person_key" ON "assignments"("id", "person_id");

-- ---------------------------------------------------------------------------
-- schedule_templates: a weekly pattern for ONE assignment (S1, S2)
-- ---------------------------------------------------------------------------
CREATE TABLE "schedule_templates" (
    "id" UUID NOT NULL,
    "assignment_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "label" VARCHAR(100),
    "work_location_id" UUID,
    "weekdays" SMALLINT[] NOT NULL,
    "interval_weeks" SMALLINT NOT NULL DEFAULT 1,
    "anchor_date" DATE NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "local_start_time" TIME(0) NOT NULL,
    "local_end_time" TIME(0) NOT NULL,
    "end_day_offset" SMALLINT NOT NULL DEFAULT 0,
    "materialized_through" DATE,
    "status" "schedule_template_status" NOT NULL DEFAULT 'DRAFT',
    "self_prepared" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "schedule_templates_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "schedule_templates_assignment_idx" ON "schedule_templates"("assignment_id", "status");
CREATE INDEX "schedule_templates_program_idx" ON "schedule_templates"("program_id", "status");

ALTER TABLE "schedule_templates" ADD CONSTRAINT "schedule_templates_assignment_person_fkey"
  FOREIGN KEY ("assignment_id", "person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_templates" ADD CONSTRAINT "schedule_templates_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_templates" ADD CONSTRAINT "schedule_templates_work_location_id_fkey"
  FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ISO weekdays 1–7, at least one, none repeated (a function: CHECK allows no subquery).
CREATE FUNCTION "schedule_weekdays_valid"(days SMALLINT[]) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT cardinality(days) BETWEEN 1 AND 7
    AND days <@ ARRAY[1, 2, 3, 4, 5, 6, 7]::SMALLINT[]
    AND cardinality(days) = (SELECT count(DISTINCT d) FROM unnest(days) AS d)
$$;

ALTER TABLE "schedule_templates" ADD CONSTRAINT "schedule_templates_rule_check" CHECK (
  "schedule_weekdays_valid"("weekdays")
  AND "interval_weeks" BETWEEN 1 AND 4
  AND ("end_date" IS NULL OR "end_date" >= "start_date")
  AND "start_date" >= DATE '1900-01-01' AND ("end_date" IS NULL OR "end_date" <= DATE '2999-12-31')
  AND "end_day_offset" IN (0, 1)
  AND ("end_day_offset" = 1 OR "local_end_time" > "local_start_time")
  AND ("label" IS NULL OR btrim("label") <> '')
  AND "revision" >= 1 AND "version" >= 1);
-- An ENDED template has an end date.
ALTER TABLE "schedule_templates" ADD CONSTRAINT "schedule_templates_status_check" CHECK (
  "status" <> 'ENDED' OR "end_date" IS NOT NULL);

-- Template history: append-only snapshots, one per revision.
CREATE TABLE "schedule_template_revisions" (
    "template_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "change_reason" "schedule_change_reason" NOT NULL,
    "reason_note" VARCHAR(500),
    "actor_user_id" UUID,
    "correlation_id" VARCHAR(128),
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "schedule_template_revisions_pkey" PRIMARY KEY ("template_id", "revision")
);
ALTER TABLE "schedule_template_revisions" ADD CONSTRAINT "schedule_template_revisions_template_id_fkey"
  FOREIGN KEY ("template_id") REFERENCES "schedule_templates"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_template_revisions" ADD CONSTRAINT "schedule_template_revisions_check" CHECK (
  "revision" >= 1 AND jsonb_typeof("snapshot") = 'object');

-- ---------------------------------------------------------------------------
-- shift_occurrences: one dated duty of one assignment (stable id; Phase 4 references it)
-- ---------------------------------------------------------------------------
CREATE TABLE "shift_occurrences" (
    "id" UUID NOT NULL,
    "assignment_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "position_id" UUID NOT NULL,
    "work_location_id" UUID,
    "template_id" UUID,
    "occurrence_date" DATE,
    "origin" "occurrence_origin" NOT NULL,
    "local_date" DATE NOT NULL,
    "local_start_time" TIME(0) NOT NULL,
    "local_end_time" TIME(0) NOT NULL,
    "end_day_offset" SMALLINT NOT NULL DEFAULT 0,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "dst_flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "label" VARCHAR(100),
    "detached" BOOLEAN NOT NULL DEFAULT false,
    "status" "occurrence_status" NOT NULL DEFAULT 'DRAFT',
    "self_prepared" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "published_revision" INTEGER,
    "published_start_at" TIMESTAMPTZ(3),
    "published_end_at" TIMESTAMPTZ(3),
    "published_live" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "shift_occurrences_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_assignment_person_fkey"
  FOREIGN KEY ("assignment_id", "person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_position_id_fkey"
  FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_work_location_id_fkey"
  FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_template_id_fkey"
  FOREIGN KEY ("template_id") REFERENCES "schedule_templates"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Interval order, the 24-hour limit (S4), origin, flags and the publication pointer.
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_interval_check" CHECK (
  "end_at" > "start_at"
  AND "end_at" - "start_at" <= INTERVAL '24 hours'
  AND "end_day_offset" IN (0, 1)
  AND ("end_day_offset" = 1 OR "local_end_time" > "local_start_time")
  AND "local_date" >= DATE '1900-01-01' AND "local_date" <= DATE '2999-12-31');
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_origin_check" CHECK (
  ("origin" = 'TEMPLATE') = ("template_id" IS NOT NULL)
  AND ("origin" = 'TEMPLATE') = ("occurrence_date" IS NOT NULL)
  AND ("occurrence_date" IS NULL OR "occurrence_date" = "local_date"));
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_flags_check" CHECK (
  "dst_flags" <@ ARRAY['DST_SHIFTED', 'DST_AMBIGUOUS_RESOLVED', 'DST_DURATION_CHANGED']::TEXT[]
  AND ("label" IS NULL OR btrim("label") <> ''));
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_publication_check" CHECK (
  "revision" >= 1 AND "version" >= 1
  AND ("published_revision" IS NULL OR ("published_revision" >= 1 AND "published_revision" <= "revision"))
  AND (("published_revision" IS NULL) = ("published_start_at" IS NULL))
  AND (("published_revision" IS NULL) = ("published_end_at" IS NULL))
  AND ("published_revision" IS NOT NULL OR NOT "published_live")
  AND ("published_end_at" IS NULL OR "published_end_at" > "published_start_at")
  -- DRAFT: never published; PUBLISHED: has a published revision; CANCELLED: either.
  AND ("status" <> 'DRAFT' OR "published_revision" IS NULL)
  AND ("status" <> 'PUBLISHED' OR "published_revision" IS NOT NULL));

-- Materialization is idempotent: at most one LIVE duty per template and date. Partial (a
-- deviation from DATA-MODEL §2.2, recorded in the 3.1A notes): a date that a template change
-- cancelled can be produced again if the rule later includes it; a date cancelled individually
-- (an exception) is detached, and the service never re-materializes a date with a detached duty.
-- Expressed as a btree exclusion constraint (equality only, so equivalent to a partial UNIQUE
-- index) because Prisma cannot model partial indexes and would report one as schema drift.
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_template_date_key"
  EXCLUDE USING btree ("template_id" WITH =, "occurrence_date" WITH =)
  WHERE ("status" <> 'CANCELLED');

-- I1 (working state) and I2 (published state): two live duties of the SAME assignment never
-- overlap. Half-open intervals, so adjacent duties are not an overlap. DEFERRABLE INITIALLY
-- DEFERRED: a swap inside one transaction passes; the check runs at commit (R2.3, R10).
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_assignment_no_overlap"
  EXCLUDE USING gist ("assignment_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
  WHERE ("status" <> 'CANCELLED') DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_published_no_overlap"
  EXCLUDE USING gist ("assignment_id" WITH =, tstzrange("published_start_at", "published_end_at", '[)') WITH &&)
  WHERE ("published_live") DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX "shift_occurrences_program_date_idx" ON "shift_occurrences"("program_id", "local_date");
CREATE INDEX "shift_occurrences_person_date_idx" ON "shift_occurrences"("person_id", "local_date");
CREATE INDEX "shift_occurrences_assignment_start_idx" ON "shift_occurrences"("assignment_id", "start_at");
CREATE INDEX "shift_occurrences_person_interval_idx" ON "shift_occurrences"
  USING gist ("person_id", tstzrange("start_at", "end_at", '[)')) WHERE ("status" <> 'CANCELLED');
CREATE INDEX "shift_occurrences_pending_idx" ON "shift_occurrences"("program_id", "local_date")
  WHERE ("published_revision" IS DISTINCT FROM "revision");

-- Duty history: one typed snapshot per revision (Phase 4 joins these). Never constrained by the
-- exclusions: history is not state.
CREATE TABLE "shift_occurrence_revisions" (
    "occurrence_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "assignment_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "position_id" UUID NOT NULL,
    "work_location_id" UUID,
    "template_id" UUID,
    "origin" "occurrence_origin" NOT NULL,
    "local_date" DATE NOT NULL,
    "local_start_time" TIME(0) NOT NULL,
    "local_end_time" TIME(0) NOT NULL,
    "end_day_offset" SMALLINT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "dst_flags" TEXT[] NOT NULL,
    "label" VARCHAR(100),
    "detached" BOOLEAN NOT NULL,
    "status" "occurrence_status" NOT NULL,
    "self_prepared" BOOLEAN NOT NULL,
    "change_reason" "schedule_change_reason" NOT NULL,
    "reason_note" VARCHAR(500),
    "actor_user_id" UUID,
    "correlation_id" VARCHAR(128),
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shift_occurrence_revisions_pkey" PRIMARY KEY ("occurrence_id", "revision")
);
ALTER TABLE "shift_occurrence_revisions" ADD CONSTRAINT "shift_occurrence_revisions_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "shift_occurrence_revisions" ADD CONSTRAINT "shift_occurrence_revisions_check" CHECK (
  "revision" >= 1 AND "end_at" > "start_at" AND "end_at" - "start_at" <= INTERVAL '24 hours');

-- A reason-coded deviation from a template on one date (ARCHITECTURE §2.3).
CREATE TABLE "schedule_exceptions" (
    "id" UUID NOT NULL,
    "occurrence_id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "occurrence_date" DATE NOT NULL,
    "category" "schedule_exception_category" NOT NULL,
    "reason_note" VARCHAR(500),
    "occurrence_revision" INTEGER NOT NULL,
    "actor_user_id" UUID,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "schedule_exceptions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "schedule_exceptions_template_idx" ON "schedule_exceptions"("template_id", "occurrence_date");
CREATE INDEX "schedule_exceptions_occurrence_idx" ON "schedule_exceptions"("occurrence_id");
ALTER TABLE "schedule_exceptions" ADD CONSTRAINT "schedule_exceptions_occurrence_revision_fkey"
  FOREIGN KEY ("occurrence_id", "occurrence_revision")
  REFERENCES "shift_occurrence_revisions"("occurrence_id", "revision") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_exceptions" ADD CONSTRAINT "schedule_exceptions_template_id_fkey"
  FOREIGN KEY ("template_id") REFERENCES "schedule_templates"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Append-only and undeletable (Phase 2 pattern; TRUNCATE guarded for every role)
-- ---------------------------------------------------------------------------
CREATE FUNCTION "schedule_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE FUNCTION "schedule_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are cancelled or ended, never deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "schedule_templates_no_delete" BEFORE DELETE ON "schedule_templates"
  FOR EACH ROW EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "schedule_templates_no_truncate" BEFORE TRUNCATE ON "schedule_templates"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "shift_occurrences_no_delete" BEFORE DELETE ON "shift_occurrences"
  FOR EACH ROW EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "shift_occurrences_no_truncate" BEFORE TRUNCATE ON "shift_occurrences"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "schedule_template_revisions_append_only" BEFORE UPDATE OR DELETE ON "schedule_template_revisions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_template_revisions_no_truncate" BEFORE TRUNCATE ON "schedule_template_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "shift_occurrence_revisions_append_only" BEFORE UPDATE OR DELETE ON "shift_occurrence_revisions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "shift_occurrence_revisions_no_truncate" BEFORE TRUNCATE ON "shift_occurrence_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_exceptions_append_only" BEFORE UPDATE OR DELETE ON "schedule_exceptions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_exceptions_no_truncate" BEFORE TRUNCATE ON "schedule_exceptions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();

-- ---------------------------------------------------------------------------
-- Frozen fields (S17) and lifecycle
-- ---------------------------------------------------------------------------

-- A template's assignment, Person and program never change; a CANCELLED template is frozen;
-- an ENDED one may only be cancelled (never reopened). At creation, its Person and program are
-- the assignment's (frozen thereafter).
CREATE FUNCTION "schedule_template_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "person_id", "program_id" INTO a FROM "assignments" WHERE "id" = NEW."assignment_id";
    IF a."program_id" IS DISTINCT FROM NEW."program_id" THEN
      RAISE EXCEPTION 'a schedule template belongs to its assignment''s program'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."assignment_id" IS DISTINCT FROM OLD."assignment_id"
     OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
     OR NEW."program_id" IS DISTINCT FROM OLD."program_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" THEN
    RAISE EXCEPTION 'a schedule template''s assignment, person and program are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'CANCELLED' THEN
    RAISE EXCEPTION 'a cancelled schedule template is kept as history and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'ENDED' AND NEW."status" NOT IN ('ENDED', 'CANCELLED') THEN
    RAISE EXCEPTION 'an ended schedule template cannot be reopened'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'ACTIVE' AND NEW."status" = 'DRAFT' THEN
    RAISE EXCEPTION 'an active schedule template cannot return to draft'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."revision" < OLD."revision" THEN
    RAISE EXCEPTION 'a schedule template''s revision never decreases'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "schedule_templates_guard" BEFORE INSERT OR UPDATE ON "schedule_templates"
  FOR EACH ROW EXECUTE FUNCTION "schedule_template_guard"();

-- A duty's assignment, Person, program, position, template, origin and date never change
-- (S17: they are those of the assignment AT CREATION); a never-published CANCELLED duty is
-- frozen; the revision never decreases. Publication columns are set only by publication
-- (Batch 3.2) and are checked against the revision table at commit (below).
CREATE FUNCTION "shift_occurrence_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
  t RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "person_id", "program_id", "position_id" INTO a FROM "assignments"
    WHERE "id" = NEW."assignment_id";
    IF a."program_id" IS DISTINCT FROM NEW."program_id"
       OR a."position_id" IS DISTINCT FROM NEW."position_id" THEN
      RAISE EXCEPTION 'a duty''s program and position are its assignment''s at creation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."template_id" IS NOT NULL THEN
      SELECT "assignment_id" INTO t FROM "schedule_templates" WHERE "id" = NEW."template_id";
      IF t."assignment_id" IS DISTINCT FROM NEW."assignment_id" THEN
        RAISE EXCEPTION 'a template duty belongs to its template''s assignment'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW."revision" <> 1 OR NEW."published_revision" IS NOT NULL OR NEW."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'a new duty starts as an unpublished draft at revision 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."assignment_id" IS DISTINCT FROM OLD."assignment_id"
     OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
     OR NEW."program_id" IS DISTINCT FROM OLD."program_id"
     OR NEW."position_id" IS DISTINCT FROM OLD."position_id"
     OR NEW."template_id" IS DISTINCT FROM OLD."template_id"
     OR NEW."origin" IS DISTINCT FROM OLD."origin"
     OR NEW."occurrence_date" IS DISTINCT FROM OLD."occurrence_date"
     OR NEW."local_date" IS DISTINCT FROM OLD."local_date"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" THEN
    RAISE EXCEPTION 'a duty''s assignment, person, program, position, template, origin and date are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'CANCELLED' AND OLD."published_revision" IS NULL THEN
    RAISE EXCEPTION 'a cancelled, never-published duty is kept as history and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."revision" < OLD."revision"
     OR (NEW."published_revision" IS NOT NULL AND OLD."published_revision" IS NOT NULL
         AND NEW."published_revision" < OLD."published_revision") THEN
    RAISE EXCEPTION 'a duty''s revision and published revision never decrease'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "shift_occurrences_guard" BEFORE INSERT OR UPDATE ON "shift_occurrences"
  FOR EACH ROW EXECUTE FUNCTION "shift_occurrence_guard"();

-- ---------------------------------------------------------------------------
-- Deferred constraint triggers (checked at commit; R2.3, R10):
-- * I6 containment: a live duty, or a live (DRAFT/ACTIVE) template, lies within its
--   assignment's dates (by attribution date, S6), the assignment is ACTIVE, and the program is
--   the assignment's. The assignment row is locked FOR SHARE, so a concurrent assignment change
--   waits and its own deferred guard (lifecycle-guard migration) then sees this duty.
-- * Revision integrity: the working copy equals the snapshot at its current revision, and the
--   published columns equal the published revision (so every change is recorded in history).
-- Functions are VOLATILE (the default): each statement takes a fresh snapshot (R10 C-a).
-- ---------------------------------------------------------------------------
CREATE FUNCTION "shift_occurrence_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  a RECORD;
  r RECORD;
  p RECORD;
BEGIN
  SELECT * INTO o FROM "shift_occurrences" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF o."status" <> 'CANCELLED' OR o."published_live" THEN
    SELECT "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
    WHERE "id" = o."assignment_id" FOR SHARE;
    IF a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
       OR o."program_id" <> a."program_id" THEN
      RAISE EXCEPTION 'schedule_containment: a live duty must lie within its active assignment''s dates and program'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT * INTO r FROM "shift_occurrence_revisions"
  WHERE "occurrence_id" = o."id" AND "revision" = o."revision";
  IF NOT FOUND
     OR r."assignment_id" <> o."assignment_id" OR r."person_id" <> o."person_id"
     OR r."program_id" <> o."program_id" OR r."position_id" <> o."position_id"
     OR r."work_location_id" IS DISTINCT FROM o."work_location_id"
     OR r."template_id" IS DISTINCT FROM o."template_id" OR r."origin" <> o."origin"
     OR r."local_date" <> o."local_date" OR r."local_start_time" <> o."local_start_time"
     OR r."local_end_time" <> o."local_end_time" OR r."end_day_offset" <> o."end_day_offset"
     OR r."start_at" <> o."start_at" OR r."end_at" <> o."end_at"
     OR r."dst_flags" <> o."dst_flags" OR r."label" IS DISTINCT FROM o."label"
     OR r."detached" <> o."detached" OR r."status" <> o."status"
     OR r."self_prepared" <> o."self_prepared" THEN
    RAISE EXCEPTION 'schedule_revision: a duty''s working copy must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  IF o."published_revision" IS NOT NULL THEN
    SELECT "start_at", "end_at", "status" INTO p FROM "shift_occurrence_revisions"
    WHERE "occurrence_id" = o."id" AND "revision" = o."published_revision";
    IF NOT FOUND OR p."start_at" <> o."published_start_at" OR p."end_at" <> o."published_end_at"
       OR (p."status" <> 'CANCELLED') <> o."published_live" THEN
      RAISE EXCEPTION 'schedule_revision: a duty''s published columns must equal its published revision'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "shift_occurrences_commit_check"
  AFTER INSERT OR UPDATE ON "shift_occurrences"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "shift_occurrence_commit_check"();

CREATE FUNCTION "schedule_template_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  t RECORD;
  a RECORD;
BEGIN
  SELECT * INTO t FROM "schedule_templates" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF t."status" IN ('DRAFT', 'ACTIVE') THEN
    SELECT "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
    WHERE "id" = t."assignment_id" FOR SHARE;
    IF a."status" <> 'ACTIVE' OR t."start_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND (t."end_date" IS NULL OR t."end_date" > a."end_date"))
       OR t."program_id" <> a."program_id" THEN
      RAISE EXCEPTION 'schedule_containment: a draft or active template must lie within its active assignment''s dates and program'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "schedule_template_revisions"
                 WHERE "template_id" = t."id" AND "revision" = t."revision") THEN
    RAISE EXCEPTION 'schedule_revision: a template''s current revision must be recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "schedule_templates_commit_check"
  AFTER INSERT OR UPDATE ON "schedule_templates"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "schedule_template_commit_check"();
