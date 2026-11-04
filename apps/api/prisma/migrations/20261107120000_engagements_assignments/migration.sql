-- Phase 2 / Batch 2.4: engagements and assignments (DATA-MODEL.md §3 and §4.3; ARCHITECTURE §5-§6).
--
-- Additive: two tables and their enums, constraints, containment and lifecycle triggers; the
-- Batch 2.1 reference-deactivation guard and the Batch 2.3 Person guards are extended to respect
-- current or upcoming work; `assignments.manage` becomes ACTIVE (no role membership changes).
-- Decisions: P15 (concurrent engagements are confirmed, never prohibited: NO exclusion
-- constraint), P17 (descriptive employment category), P18 (end-reason categories), P20 (every
-- assignment has a program), D5 (DATE periods in America/Toronto, inclusive end). No
-- compensation, schedule, attendance or supervision data.
-- CreateEnum
CREATE TYPE "effective_status" AS ENUM ('ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "engagement_kind" AS ENUM ('EMPLOYMENT', 'TEMPORARY_PAID', 'VOLUNTEER');

-- CreateEnum
CREATE TYPE "employment_category" AS ENUM ('FULL_TIME', 'PART_TIME', 'FIXED_TERM', 'CASUAL');

-- CreateEnum
CREATE TYPE "end_reason_category" AS ENUM ('COMPLETED', 'RESIGNED', 'ENDED_BY_ORGANIZATION', 'OTHER');

-- CreateEnum
CREATE TYPE "assignment_kind" AS ENUM ('REGULAR', 'SUPPLY_POOL');

-- CreateTable
CREATE TABLE "engagements" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "kind" "engagement_kind" NOT NULL,
    "legal_employer_id" UUID,
    "employment_category" "employment_category",
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "end_reason_category" "end_reason_category",
    "concurrent_justification" VARCHAR(1000),
    "status" "effective_status" NOT NULL DEFAULT 'ACTIVE',
    "cancelled_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "engagements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assignments" (
    "id" UUID NOT NULL,
    "engagement_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "kind" "assignment_kind" NOT NULL DEFAULT 'REGULAR',
    "position_id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "work_location_id" UUID,
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "end_reason_category" "end_reason_category",
    "duplicate_justification" VARCHAR(1000),
    "status" "effective_status" NOT NULL DEFAULT 'ACTIVE',
    "cancelled_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "assignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "engagements_person_idx" ON "engagements"("person_id", "status", "end_date");

-- CreateIndex
CREATE INDEX "engagements_legal_employer_idx" ON "engagements"("legal_employer_id");

-- CreateIndex
CREATE UNIQUE INDEX "engagements_id_person_key" ON "engagements"("id", "person_id");

-- CreateIndex
CREATE INDEX "assignments_person_idx" ON "assignments"("person_id", "status", "end_date");

-- CreateIndex
CREATE INDEX "assignments_engagement_idx" ON "assignments"("engagement_id");

-- CreateIndex
CREATE INDEX "assignments_program_idx" ON "assignments"("program_id", "status", "end_date");

-- CreateIndex
CREATE INDEX "assignments_position_idx" ON "assignments"("position_id");

-- CreateIndex
CREATE INDEX "assignments_work_location_idx" ON "assignments"("work_location_id");

-- AddForeignKey
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_legal_employer_id_fkey" FOREIGN KEY ("legal_employer_id") REFERENCES "legal_employers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_engagement_person_fkey" FOREIGN KEY ("engagement_id", "person_id") REFERENCES "engagements"("id", "person_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_work_location_id_fkey" FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ---------------------------------------------------------------------------
-- The organization's calendar date (America/Toronto, decision P47). Database guards use it as
-- defence in depth; the API computes "today" from its injected clock and checks first.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "organization_today"() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT (now() AT TIME ZONE coalesce((SELECT "timezone" FROM "organizations" LIMIT 1), 'America/Toronto'))::date
$$;

-- ---------------------------------------------------------------------------
-- Constraints that Prisma cannot express
-- ---------------------------------------------------------------------------

-- Paid kinds name a legal employer; VOLUNTEER never does and has no employment category.
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_kind_employer_check" CHECK (
  ("kind" = 'VOLUNTEER') = ("legal_employer_id" IS NULL)
  AND ("employment_category" IS NULL OR "kind" <> 'VOLUNTEER'));
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_dates_check" CHECK (
  ("end_date" IS NULL OR "end_date" >= "start_date")
  AND "start_date" >= DATE '1900-01-01' AND ("end_date" IS NULL OR "end_date" <= DATE '2999-12-31'));
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_status_check" CHECK (
  ("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL)
  AND ("end_reason_category" IS NULL OR "end_date" IS NOT NULL)
  AND ("concurrent_justification" IS NULL OR btrim("concurrent_justification") <> '')
  AND "version" >= 1);

ALTER TABLE "assignments" ADD CONSTRAINT "assignments_dates_check" CHECK (
  ("end_date" IS NULL OR "end_date" >= "start_date")
  AND "start_date" >= DATE '1900-01-01' AND ("end_date" IS NULL OR "end_date" <= DATE '2999-12-31'));
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_status_check" CHECK (
  ("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL)
  AND ("end_reason_category" IS NULL OR "end_date" IS NOT NULL)
  AND ("duplicate_justification" IS NULL OR btrim("duplicate_justification") <> '')
  AND "version" >= 1);

-- History: the revision table also records engagements and assignments.
ALTER TABLE "workforce_revisions" DROP CONSTRAINT "workforce_revisions_check";
ALTER TABLE "workforce_revisions" ADD CONSTRAINT "workforce_revisions_check" CHECK (
  "entity_type" IN ('person', 'person_protected_details', 'person_contact_point',
                    'person_emergency_contact', 'engagement', 'assignment')
  AND "revision" >= 1
  AND "change_kind" ~ '^[a-z][a-z_]*$'
  AND jsonb_typeof("snapshot") = 'object'
  AND ("protected_snapshot" IS NULL OR jsonb_typeof("protected_snapshot") = 'object')
  AND "person_id" IS NOT NULL
  AND ("program_id" IS NULL OR "entity_type" = 'assignment'));

-- ---------------------------------------------------------------------------
-- Containment: a non-cancelled assignment lies within its engagement's dates, and a cancelled
-- engagement has no non-cancelled assignment. Checked on BOTH tables (an assignment change, and
-- an engagement date or status change re-validating all its assignments). Rows are locked so a
-- concurrent change of the other table waits instead of slipping past the check.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "assignment_containment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  e RECORD;
BEGIN
  IF NEW."status" = 'CANCELLED' THEN
    RETURN NEW;
  END IF;
  SELECT "start_date", "end_date", "status" INTO e FROM "engagements"
  WHERE "id" = NEW."engagement_id" FOR SHARE;
  IF e."status" = 'CANCELLED' THEN
    RAISE EXCEPTION 'an assignment cannot be active under a cancelled engagement'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."start_date" < e."start_date"
     OR (e."end_date" IS NOT NULL AND (NEW."end_date" IS NULL OR NEW."end_date" > e."end_date")) THEN
    RAISE EXCEPTION 'assignment dates must lie within the engagement dates'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "assignments_containment_guard" BEFORE INSERT OR UPDATE ON "assignments"
  FOR EACH ROW EXECUTE FUNCTION "assignment_containment_guard"();

CREATE FUNCTION "engagement_containment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "assignments" a
    WHERE a."engagement_id" = NEW."id" AND a."status" = 'ACTIVE'
      AND (NEW."status" = 'CANCELLED'
           OR a."start_date" < NEW."start_date"
           OR (NEW."end_date" IS NOT NULL AND (a."end_date" IS NULL OR a."end_date" > NEW."end_date")))
  ) THEN
    RAISE EXCEPTION 'the engagement dates must contain all of its non-cancelled assignments'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "engagements_containment_guard"
  AFTER UPDATE OF "start_date", "end_date", "status" ON "engagements"
  FOR EACH ROW EXECUTE FUNCTION "engagement_containment_guard"();

-- ---------------------------------------------------------------------------
-- Lifecycle guards
-- ---------------------------------------------------------------------------

-- Never deleted: ended or cancelled instead (history is kept).
CREATE TRIGGER "engagements_no_delete" BEFORE DELETE ON "engagements"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "engagements_no_truncate" BEFORE TRUNCATE ON "engagements"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "assignments_no_delete" BEFORE DELETE ON "assignments"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "assignments_no_truncate" BEFORE TRUNCATE ON "assignments"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();

-- An engagement's Person, kind and legal employer never change; a cancelled engagement is
-- frozen; a new or changed non-cancelled engagement needs an ACTIVE Person (locked, so a
-- concurrent Person deactivation waits). The API requires an ACTIVE employer at creation; the
-- database requires only that it exists (historical rows keep their employer).
CREATE FUNCTION "engagement_lifecycle_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  person_status "person_status";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."person_id" IS DISTINCT FROM OLD."person_id" OR NEW."kind" IS DISTINCT FROM OLD."kind"
       OR NEW."legal_employer_id" IS DISTINCT FROM OLD."legal_employer_id"
       OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
      RAISE EXCEPTION 'an engagement''s person, kind and legal employer are immutable'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled engagement is kept as history and cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF NEW."status" = 'ACTIVE' THEN
    SELECT "status" INTO person_status FROM "persons" WHERE "id" = NEW."person_id" FOR SHARE;
    IF person_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'engagements need an active person' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "engagements_lifecycle_guard" BEFORE INSERT OR UPDATE ON "engagements"
  FOR EACH ROW EXECUTE FUNCTION "engagement_lifecycle_guard"();

-- An assignment's engagement and Person never change, and a cancelled assignment is frozen.
CREATE FUNCTION "assignment_lifecycle_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."engagement_id" IS DISTINCT FROM OLD."engagement_id"
     OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'an assignment''s engagement and person are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'CANCELLED' THEN
    RAISE EXCEPTION 'a cancelled assignment is kept as history and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "assignments_lifecycle_guard" BEFORE UPDATE ON "assignments"
  FOR EACH ROW EXECUTE FUNCTION "assignment_lifecycle_guard"();

-- ---------------------------------------------------------------------------
-- Reference guards (Batch 2.1 extended): a program, position or work location cannot be
-- deactivated while a current or upcoming non-cancelled assignment uses it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "organization_deactivation_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = 'ACTIVE' AND NEW."status" = 'INACTIVE' THEN
    IF TG_TABLE_NAME = 'programs' THEN
      IF EXISTS (SELECT 1 FROM "program_work_locations"
                 WHERE "program_id" = OLD."id" AND "end_date" IS NULL) THEN
        RAISE EXCEPTION 'program has open work-location links' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM "user_role_grants"
                 WHERE "scope_type" = 'PROGRAM' AND "scope_id" = OLD."id" AND "revoked_at" IS NULL) THEN
        RAISE EXCEPTION 'program has unrevoked program-scoped grants' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM "assignments"
                 WHERE "program_id" = OLD."id" AND "status" = 'ACTIVE'
                   AND ("end_date" IS NULL OR "end_date" >= "organization_today"())) THEN
        RAISE EXCEPTION 'program has current or upcoming assignments' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF TG_TABLE_NAME = 'work_locations' THEN
      IF EXISTS (SELECT 1 FROM "program_work_locations"
                 WHERE "work_location_id" = OLD."id" AND "end_date" IS NULL) THEN
        RAISE EXCEPTION 'work location has open program links' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM "assignments"
                 WHERE "work_location_id" = OLD."id" AND "status" = 'ACTIVE'
                   AND ("end_date" IS NULL OR "end_date" >= "organization_today"())) THEN
        RAISE EXCEPTION 'work location has current or upcoming assignments' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF TG_TABLE_NAME = 'positions' THEN
      IF EXISTS (SELECT 1 FROM "assignments"
                 WHERE "position_id" = OLD."id" AND "status" = 'ACTIVE'
                   AND ("end_date" IS NULL OR "end_date" >= "organization_today"())) THEN
        RAISE EXCEPTION 'position has current or upcoming assignments' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "positions_deactivation_guard" BEFORE UPDATE OF "status" ON "positions"
  FOR EACH ROW EXECUTE FUNCTION "organization_deactivation_guard"();

-- ---------------------------------------------------------------------------
-- Person guard (Batch 2.3 extended): a Person cannot be deactivated (or merged) while a
-- current or upcoming non-cancelled engagement exists.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "person_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."age_category" IS DISTINCT FROM OLD."age_category"
     AND coalesce(current_setting('iok.allow_age_reclassification', true), '') <> 'on' THEN
    RAISE EXCEPTION 'the age category changes only through age reclassification'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'MERGED' THEN
    RAISE EXCEPTION 'a merged person cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."created_at" IS DISTINCT FROM OLD."created_at" OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" THEN
    RAISE EXCEPTION 'creation metadata is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'ACTIVE' AND NEW."status" <> 'ACTIVE' AND EXISTS (
    SELECT 1 FROM "engagements"
    WHERE "person_id" = OLD."id" AND "status" = 'ACTIVE'
      AND ("end_date" IS NULL OR "end_date" >= "organization_today"())
  ) THEN
    RAISE EXCEPTION 'person has current or upcoming engagements' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Permission catalogue (must equal @iok/contracts permissions.ts)
-- ---------------------------------------------------------------------------

-- assignments.manage becomes ACTIVE, enforced organization-wide in this batch (PROGRAM scope
-- from Batch 2.8; DEPARTMENT stays listed but inert). OWNER and ADMIN already hold it; no
-- role membership changes.
UPDATE "permissions" SET "status" = 'ACTIVE'::permission_status
WHERE "key" = 'assignments.manage' AND "status" = 'RESERVED'::permission_status;
