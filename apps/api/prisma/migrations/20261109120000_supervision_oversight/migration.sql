-- Phase 2 / Batch 2.7: supervision and program oversight (ARCHITECTURE §7; DATA-MODEL §3 and
-- §4.5; API-CONTRACTS §6). Decisions P21 (three relationship types, D3), P33, P41 and P45
-- (approved 2026-11-06).
--
-- Additive: two tables and their enums, constraints and guard triggers; the assignment, Person
-- and program guards are extended so no supervision or oversight row is left inconsistent with
-- the records it depends on. NOTHING here creates, changes or reads a role grant: a
-- relationship or designation confers no access (P21, P45). No permission or role changes.

-- CreateEnum
CREATE TYPE "supervision_kind" AS ENUM ('PRIMARY', 'SECONDARY');

-- CreateEnum
CREATE TYPE "oversight_role" AS ENUM ('COORDINATOR', 'SUPERVISOR');

-- CreateTable
CREATE TABLE "supervision_relationships" (
    "id" UUID NOT NULL,
    "supervisor_person_id" UUID NOT NULL,
    "assignment_id" UUID,
    "supervisee_person_id" UUID,
    "kind" "supervision_kind" NOT NULL DEFAULT 'PRIMARY',
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "status" "effective_status" NOT NULL DEFAULT 'ACTIVE',
    "cancelled_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "supervision_relationships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "program_oversight" (
    "id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "role" "oversight_role" NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "status" "effective_status" NOT NULL DEFAULT 'ACTIVE',
    "cancelled_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "program_oversight_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "supervision_supervisor_idx" ON "supervision_relationships"("supervisor_person_id", "status", "end_date");

-- CreateIndex
CREATE INDEX "supervision_assignment_idx" ON "supervision_relationships"("assignment_id", "status");

-- CreateIndex
CREATE INDEX "supervision_supervisee_idx" ON "supervision_relationships"("supervisee_person_id", "status");

-- CreateIndex
CREATE INDEX "program_oversight_program_idx" ON "program_oversight"("program_id", "status");

-- CreateIndex
CREATE INDEX "program_oversight_person_idx" ON "program_oversight"("person_id", "status");

-- AddForeignKey
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_relationships_supervisor_person_id_fkey" FOREIGN KEY ("supervisor_person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_relationships_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_relationships_supervisee_person_id_fkey" FOREIGN KEY ("supervisee_person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "program_oversight" ADD CONSTRAINT "program_oversight_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "program_oversight" ADD CONSTRAINT "program_oversight_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Constraints that Prisma cannot express
-- ---------------------------------------------------------------------------

-- Exactly one target: a specific assignment, or a Person generally (person-level).
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_target_check" CHECK (
  ("assignment_id" IS NULL) <> ("supervisee_person_id" IS NULL));
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_dates_check" CHECK (
  ("end_date" IS NULL OR "end_date" >= "start_date")
  AND "start_date" >= DATE '1900-01-01' AND ("end_date" IS NULL OR "end_date" <= DATE '2999-12-31'));
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_status_check" CHECK (
  ("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL) AND "version" >= 1);
-- A Person never supervises themselves generally (the assignment case is checked by trigger).
ALTER TABLE "supervision_relationships" ADD CONSTRAINT "supervision_not_self_check" CHECK (
  "supervisee_person_id" IS NULL OR "supervisee_person_id" <> "supervisor_person_id");

ALTER TABLE "program_oversight" ADD CONSTRAINT "program_oversight_dates_check" CHECK (
  ("end_date" IS NULL OR "end_date" >= "start_date")
  AND "start_date" >= DATE '1900-01-01' AND ("end_date" IS NULL OR "end_date" <= DATE '2999-12-31'));
ALTER TABLE "program_oversight" ADD CONSTRAINT "program_oversight_status_check" CHECK (
  ("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL) AND "version" >= 1);
-- One open-ended designation per program, Person and role (DATA-MODEL §4.5). Overlapping
-- dated designations are refused by the trigger below.
CREATE UNIQUE INDEX "program_oversight_open_key" ON "program_oversight"("program_id", "person_id", "role")
  WHERE "status" = 'ACTIVE' AND "end_date" IS NULL;

-- History: the revision table also records supervision relationships and oversight. Their
-- revisions belong to the supervisee (or the assignment holder) and to the designated Person.
ALTER TABLE "workforce_revisions" DROP CONSTRAINT "workforce_revisions_check";
ALTER TABLE "workforce_revisions" ADD CONSTRAINT "workforce_revisions_check" CHECK (
  "entity_type" IN ('person', 'person_protected_details', 'person_contact_point',
                    'person_emergency_contact', 'engagement', 'assignment',
                    'supervision_relationship', 'program_oversight')
  AND "revision" >= 1
  AND "change_kind" ~ '^[a-z][a-z_]*$'
  AND jsonb_typeof("snapshot") = 'object'
  AND ("protected_snapshot" IS NULL OR jsonb_typeof("protected_snapshot") = 'object')
  AND "person_id" IS NOT NULL
  AND ("program_id" IS NULL OR "entity_type" IN ('assignment', 'supervision_relationship', 'program_oversight')));

-- ---------------------------------------------------------------------------
-- Supervision guard (BEFORE INSERT OR UPDATE)
--
-- * Identity columns never change; a cancelled row is frozen; an end date can only be set or
--   brought forward (a relationship is never extended or reinstated: a new one is created).
-- * A new relationship needs ACTIVE Persons (locked FOR SHARE, so a concurrent Person
--   deactivation waits and then sees it). The API also requires the supervisor to have a
--   current engagement (P33); the database requires only existence for history.
-- * Not self: the supervisor is not the supervisee, nor the holder of the supervised
--   assignment (supervision_not_self).
-- * Assignment supervision lies within the assignment's dates, and the assignment is not
--   cancelled (supervision_within_assignment).
-- * P41 (supervision_no_cycle), on INSERT only (an update can only shorten or cancel, which
--   never creates a cycle):
--   - person-level: refused when it closes a cycle among ACTIVE person-level relationships
--     that are all in effect on at least one common date (recursive walk, depth <= 32);
--     serialized by a transaction advisory lock so two concurrent inserts cannot each miss
--     the other;
--   - assignment-level: refused when the assignment holder already supervises (ACTIVE,
--     overlapping dates) an assignment of the new supervisor in the SAME program. Different
--     programs are allowed (the API returns a warning). Both Persons are row-locked by the
--     API in ascending id order, which serializes the reverse pair.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "supervision_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
  target_person uuid := NEW."supervisee_person_id";
  s_status "person_status";
  t_status "person_status";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."supervisor_person_id" IS DISTINCT FROM OLD."supervisor_person_id"
       OR NEW."assignment_id" IS DISTINCT FROM OLD."assignment_id"
       OR NEW."supervisee_person_id" IS DISTINCT FROM OLD."supervisee_person_id"
       OR NEW."kind" IS DISTINCT FROM OLD."kind"
       OR NEW."start_date" IS DISTINCT FROM OLD."start_date"
       OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
      RAISE EXCEPTION 'a supervision relationship''s parties, kind and start date are immutable'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled supervision relationship is kept as history and cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."end_date" IS DISTINCT FROM OLD."end_date"
       AND (NEW."end_date" IS NULL OR (OLD."end_date" IS NOT NULL AND NEW."end_date" > OLD."end_date")) THEN
      RAISE EXCEPTION 'a supervision relationship can only be ended earlier, never extended'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW."status" = 'CANCELLED' THEN
    RETURN NEW;
  END IF;

  IF NEW."assignment_id" IS NOT NULL THEN
    SELECT "person_id", "program_id", "start_date", "end_date", "status" INTO a
    FROM "assignments" WHERE "id" = NEW."assignment_id" FOR SHARE;
    target_person := a."person_id";
    IF a."person_id" = NEW."supervisor_person_id" THEN
      RAISE EXCEPTION 'a person cannot supervise their own assignment' USING ERRCODE = 'check_violation';
    END IF;
    IF a."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled assignment cannot be supervised' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."start_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND (NEW."end_date" IS NULL OR NEW."end_date" > a."end_date")) THEN
      RAISE EXCEPTION 'supervision dates must lie within the assignment dates'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT "status" INTO s_status FROM "persons" WHERE "id" = NEW."supervisor_person_id" FOR SHARE;
    SELECT "status" INTO t_status FROM "persons"
    WHERE "id" = target_person FOR SHARE;
    IF s_status IS DISTINCT FROM 'ACTIVE' OR t_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'supervision needs active persons' USING ERRCODE = 'check_violation';
    END IF;

    IF NEW."assignment_id" IS NOT NULL THEN
      IF EXISTS (
        SELECT 1 FROM "supervision_relationships" r
        JOIN "assignments" ra ON ra."id" = r."assignment_id"
        WHERE r."status" = 'ACTIVE'
          AND r."supervisor_person_id" = a."person_id"
          AND ra."person_id" = NEW."supervisor_person_id"
          AND ra."program_id" = a."program_id"
          AND (r."end_date" IS NULL OR r."end_date" >= NEW."start_date")
          AND (NEW."end_date" IS NULL OR NEW."end_date" >= r."start_date")
      ) THEN
        RAISE EXCEPTION 'mutual supervision within the same program is not allowed'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      PERFORM pg_advisory_xact_lock(hashtext('iok.supervision.person_level_cycles'));
      IF EXISTS (
        WITH RECURSIVE walk("node", "lo", "hi", "depth") AS (
          SELECT NEW."supervisee_person_id", NEW."start_date", NEW."end_date", 0
          UNION ALL
          SELECT r."supervisee_person_id",
                 greatest(w."lo", r."start_date"),
                 CASE WHEN w."hi" IS NULL THEN r."end_date"
                      WHEN r."end_date" IS NULL THEN w."hi"
                      ELSE least(w."hi", r."end_date") END,
                 w."depth" + 1
          FROM walk w
          JOIN "supervision_relationships" r
            ON r."supervisor_person_id" = w."node"
           AND r."supervisee_person_id" IS NOT NULL
           AND r."status" = 'ACTIVE'
           AND (r."end_date" IS NULL OR r."end_date" >= w."lo")
           AND (w."hi" IS NULL OR w."hi" >= r."start_date")
          WHERE w."depth" < 32 AND w."node" <> NEW."supervisor_person_id"
        )
        SELECT 1 FROM walk WHERE "node" = NEW."supervisor_person_id"
      ) THEN
        RAISE EXCEPTION 'this supervision would create a cycle of general supervision'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "supervision_relationships_guard" BEFORE INSERT OR UPDATE ON "supervision_relationships"
  FOR EACH ROW EXECUTE FUNCTION "supervision_guard"();

-- ---------------------------------------------------------------------------
-- Program oversight guard (BEFORE INSERT OR UPDATE): identity columns never change, a
-- cancelled row is frozen, an end date is only set or brought forward; a new designation
-- needs an ACTIVE program and an ACTIVE Person (locked FOR SHARE) and must not overlap another
-- ACTIVE designation of the same Person, program and role.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "program_oversight_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p_status "record_status";
  person_status "person_status";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."program_id" IS DISTINCT FROM OLD."program_id"
       OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
       OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."start_date" IS DISTINCT FROM OLD."start_date"
       OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
      RAISE EXCEPTION 'an oversight designation''s program, person, role and start date are immutable'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled oversight designation is kept as history and cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."end_date" IS DISTINCT FROM OLD."end_date"
       AND (NEW."end_date" IS NULL OR (OLD."end_date" IS NOT NULL AND NEW."end_date" > OLD."end_date")) THEN
      RAISE EXCEPTION 'an oversight designation can only be ended earlier, never extended'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT "status" INTO p_status FROM "programs" WHERE "id" = NEW."program_id" FOR SHARE;
  SELECT "status" INTO person_status FROM "persons" WHERE "id" = NEW."person_id" FOR SHARE;
  IF p_status IS DISTINCT FROM 'ACTIVE' OR person_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'oversight needs an active program and an active person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "program_oversight" o
    WHERE o."program_id" = NEW."program_id" AND o."person_id" = NEW."person_id"
      AND o."role" = NEW."role" AND o."status" = 'ACTIVE' AND o."id" <> NEW."id"
      AND (o."end_date" IS NULL OR o."end_date" >= NEW."start_date")
      AND (NEW."end_date" IS NULL OR NEW."end_date" >= o."start_date")
  ) THEN
    RAISE EXCEPTION 'an overlapping oversight designation already exists'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "program_oversight_guard" BEFORE INSERT OR UPDATE ON "program_oversight"
  FOR EACH ROW EXECUTE FUNCTION "program_oversight_guard"();

-- Never deleted: ended or cancelled instead (history is kept).
CREATE TRIGGER "supervision_relationships_no_delete" BEFORE DELETE ON "supervision_relationships"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "supervision_relationships_no_truncate" BEFORE TRUNCATE ON "supervision_relationships"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "program_oversight_no_delete" BEFORE DELETE ON "program_oversight"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "program_oversight_no_truncate" BEFORE TRUNCATE ON "program_oversight"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();

-- ---------------------------------------------------------------------------
-- Assignment changes re-validate their supervision (AFTER UPDATE): a cancelled assignment has
-- no ACTIVE supervision; changed dates still contain every ACTIVE supervision row; a program
-- change (transfer) must not create same-program mutual supervision (P41). The API ends or
-- cancels the supervision rows first, in the same transaction.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "assignment_supervision_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "supervision_relationships" r
    WHERE r."assignment_id" = NEW."id" AND r."status" = 'ACTIVE'
      AND (NEW."status" = 'CANCELLED'
           OR r."start_date" < NEW."start_date"
           OR (NEW."end_date" IS NOT NULL AND (r."end_date" IS NULL OR r."end_date" > NEW."end_date")))
  ) THEN
    RAISE EXCEPTION 'the assignment dates must contain all of its active supervision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."program_id" IS DISTINCT FROM OLD."program_id" AND EXISTS (
    SELECT 1
    FROM "supervision_relationships" mine
    JOIN "supervision_relationships" theirs
      ON theirs."status" = 'ACTIVE' AND theirs."supervisor_person_id" = NEW."person_id"
    JOIN "assignments" ta ON ta."id" = theirs."assignment_id"
    WHERE mine."assignment_id" = NEW."id" AND mine."status" = 'ACTIVE'
      AND ta."person_id" = mine."supervisor_person_id"
      AND ta."program_id" = NEW."program_id"
      AND (mine."end_date" IS NULL OR mine."end_date" >= theirs."start_date")
      AND (theirs."end_date" IS NULL OR theirs."end_date" >= mine."start_date")
  ) THEN
    RAISE EXCEPTION 'mutual supervision within the same program is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "assignments_supervision_guard"
  AFTER UPDATE OF "start_date", "end_date", "status", "program_id" ON "assignments"
  FOR EACH ROW EXECUTE FUNCTION "assignment_supervision_guard"();

-- ---------------------------------------------------------------------------
-- Reference guard (Batches 2.1/2.4 extended): a program also cannot be deactivated while a
-- current or upcoming oversight designation names it.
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
      IF EXISTS (SELECT 1 FROM "program_oversight"
                 WHERE "program_id" = OLD."id" AND "status" = 'ACTIVE'
                   AND ("end_date" IS NULL OR "end_date" >= "organization_today"())) THEN
        RAISE EXCEPTION 'program has current or upcoming oversight' USING ERRCODE = 'check_violation';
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

-- ---------------------------------------------------------------------------
-- Person guard (Batches 2.3/2.4 extended): a Person also cannot be deactivated (or merged)
-- while they are the supervisor or the general supervisee of a current or upcoming ACTIVE
-- relationship, or hold a current or upcoming oversight designation. Nothing is ended
-- automatically: the relationships are ended explicitly first.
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
  IF OLD."status" = 'ACTIVE' AND NEW."status" <> 'ACTIVE' AND (
    EXISTS (
      SELECT 1 FROM "supervision_relationships"
      WHERE ("supervisor_person_id" = OLD."id" OR "supervisee_person_id" = OLD."id")
        AND "status" = 'ACTIVE'
        AND ("end_date" IS NULL OR "end_date" >= "organization_today"()))
    OR EXISTS (
      SELECT 1 FROM "program_oversight"
      WHERE "person_id" = OLD."id" AND "status" = 'ACTIVE'
        AND ("end_date" IS NULL OR "end_date" >= "organization_today"()))
  ) THEN
    RAISE EXCEPTION 'person has current or upcoming supervision or oversight'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
