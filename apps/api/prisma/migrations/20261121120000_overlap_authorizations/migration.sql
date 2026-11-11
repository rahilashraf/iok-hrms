-- Phase 3, Batch 3.3: overlap authorizations (S9, S10, S29; ARCHITECTURE §4.5, §7;
-- DATA-MODEL §2.8; owner decisions O1–O4 of 2026-11-11).
--
-- * `overlap_authorizations`: approval that two DIFFERENT assignments of one Person may have
--   overlapping duties (I7 is a service rule, not a database invariant). Kinds STANDING (from an
--   optional date, until revoked), TEMPORARY (a date range) and ONE_TIME (named occurrences).
--   It records the programs of both assignments at approval (owner decision O2: it covers only
--   duties whose frozen program matches) and the approver's scope (organization-managed slot
--   duties need an organization-scope approval). Immutable except ACTIVE -> REVOKED.
-- * `overlap_authorization_occurrences`: the occurrences of a ONE_TIME authorization with the
--   interval each had at approval (owner decision O1). Append-only.
-- * Duplicates (owner decision O4): one ACTIVE STANDING per pair; ACTIVE TEMPORARY ranges of a
--   pair never overlap (exclusion constraint).
-- * Never the Person themselves: the approver's and revoker's linked Person differ from the
--   authorization's Person (trigger). The service also refuses holders and checks scope.
-- * A GiST index over published intervals per Person (published overlap checks).
-- * `schedules.approve_overlap` (new, ACTIVE, SENSITIVE): ORGANIZATION or PROGRAM; OWNER and
--   ADMIN (S27).

CREATE TYPE "overlap_authorization_kind" AS ENUM ('STANDING', 'TEMPORARY', 'ONE_TIME');
CREATE TYPE "overlap_authorization_status" AS ENUM ('ACTIVE', 'REVOKED');

CREATE TABLE "overlap_authorizations" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "assignment_a_id" UUID NOT NULL,
    "assignment_b_id" UUID NOT NULL,
    "program_a_id" UUID NOT NULL,
    "program_b_id" UUID NOT NULL,
    "kind" "overlap_authorization_kind" NOT NULL,
    "valid_from" DATE,
    "valid_to" DATE,
    "compatibility_statement" VARCHAR(500) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "approver_scope" VARCHAR(12) NOT NULL,
    "approved_by_id" UUID NOT NULL,
    "approved_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "overlap_authorization_status" NOT NULL DEFAULT 'ACTIVE',
    "revoked_by_id" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "revoke_reason" VARCHAR(500),
    "correlation_id" VARCHAR(128),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "overlap_authorizations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "overlap_authorizations_pair_check" CHECK ("assignment_a_id" < "assignment_b_id"),
    CONSTRAINT "overlap_authorizations_kind_check" CHECK (
      ("kind" = 'STANDING' AND "valid_to" IS NULL)
      OR ("kind" = 'TEMPORARY' AND "valid_from" IS NOT NULL AND "valid_to" IS NOT NULL
          AND "valid_to" >= "valid_from")
      OR ("kind" = 'ONE_TIME' AND "valid_from" IS NULL AND "valid_to" IS NULL)),
    CONSTRAINT "overlap_authorizations_text_check" CHECK (
      length(btrim("compatibility_statement")) > 0 AND length(btrim("reason")) > 0),
    CONSTRAINT "overlap_authorizations_scope_check" CHECK (
      "approver_scope" IN ('ORGANIZATION', 'PROGRAM')),
    CONSTRAINT "overlap_authorizations_revoked_check" CHECK (
      ("status" = 'ACTIVE' AND "revoked_by_id" IS NULL AND "revoked_at" IS NULL
         AND "revoke_reason" IS NULL)
      OR ("status" = 'REVOKED' AND "revoked_by_id" IS NOT NULL AND "revoked_at" IS NOT NULL
         AND "revoke_reason" IS NOT NULL AND length(btrim("revoke_reason")) > 0)),
    CONSTRAINT "overlap_authorizations_version_check" CHECK ("version" >= 1)
);
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_assignment_a_fkey"
  FOREIGN KEY ("assignment_a_id", "person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_assignment_b_fkey"
  FOREIGN KEY ("assignment_b_id", "person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_program_a_id_fkey"
  FOREIGN KEY ("program_a_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_program_b_id_fkey"
  FOREIGN KEY ("program_b_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_approved_by_id_fkey"
  FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_revoked_by_id_fkey"
  FOREIGN KEY ("revoked_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "overlap_authorizations_person_idx" ON "overlap_authorizations"("person_id", "status");
CREATE INDEX "overlap_authorizations_pair_idx" ON "overlap_authorizations"("assignment_a_id", "assignment_b_id");
-- Owner decision O4: no duplicate active authorizations for a pair.
CREATE UNIQUE INDEX "overlap_authorizations_standing_key" ON "overlap_authorizations"
  ("assignment_a_id", "assignment_b_id") WHERE ("status" = 'ACTIVE' AND "kind" = 'STANDING');
ALTER TABLE "overlap_authorizations" ADD CONSTRAINT "overlap_authorizations_temporary_key"
  EXCLUDE USING gist ("assignment_a_id" WITH =, "assignment_b_id" WITH =,
                      daterange("valid_from", "valid_to", '[]') WITH &&)
  WHERE ("status" = 'ACTIVE' AND "kind" = 'TEMPORARY');

CREATE TABLE "overlap_authorization_occurrences" (
    "authorization_id" UUID NOT NULL,
    "occurrence_id" UUID NOT NULL,
    "approved_start_at" TIMESTAMPTZ(3) NOT NULL,
    "approved_end_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "overlap_authorization_occurrences_pkey" PRIMARY KEY ("authorization_id", "occurrence_id"),
    CONSTRAINT "overlap_authorization_occurrences_interval_check" CHECK ("approved_end_at" > "approved_start_at")
);
ALTER TABLE "overlap_authorization_occurrences" ADD CONSTRAINT "overlap_authorization_occurrences_authorization_id_fkey"
  FOREIGN KEY ("authorization_id") REFERENCES "overlap_authorizations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "overlap_authorization_occurrences" ADD CONSTRAINT "overlap_authorization_occurrences_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "overlap_authorization_occurrences_occurrence_idx" ON "overlap_authorization_occurrences"("occurrence_id");

-- Published intervals per Person (published-state overlap checks; the working-state index
-- `shift_occurrences_person_interval_idx` exists since 3.1A).
CREATE INDEX "shift_occurrences_person_published_idx" ON "shift_occurrences"
  USING gist ("person_id", tstzrange("published_start_at", "published_end_at", '[)'))
  WHERE ("published_live");

-- Guards --------------------------------------------------------------------------------------
CREATE FUNCTION "overlap_authorization_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
  b RECORD;
  actor_person UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'ACTIVE' OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'overlap_authorization: a new authorization is ACTIVE at version 1'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT "program_id", "status" INTO a FROM "assignments" WHERE "id" = NEW."assignment_a_id";
    SELECT "program_id", "status" INTO b FROM "assignments" WHERE "id" = NEW."assignment_b_id";
    IF a."program_id" IS DISTINCT FROM NEW."program_a_id"
       OR b."program_id" IS DISTINCT FROM NEW."program_b_id" THEN
      RAISE EXCEPTION 'overlap_authorization: the programs are the assignments'' programs at approval'
        USING ERRCODE = 'check_violation';
    END IF;
    IF a."status" <> 'ACTIVE' OR b."status" <> 'ACTIVE' THEN
      RAISE EXCEPTION 'overlap_authorization: both assignments must be active'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT "person_id" INTO actor_person FROM "users" WHERE "id" = NEW."approved_by_id";
    IF actor_person IS NOT DISTINCT FROM NEW."person_id" THEN
      RAISE EXCEPTION 'overlap_authorization_self: never approved by the Person themselves'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: only ACTIVE -> REVOKED; everything else is history.
  IF OLD."status" <> 'ACTIVE' OR NEW."status" <> 'REVOKED'
     OR NEW."id" IS DISTINCT FROM OLD."id" OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
     OR NEW."assignment_a_id" IS DISTINCT FROM OLD."assignment_a_id"
     OR NEW."assignment_b_id" IS DISTINCT FROM OLD."assignment_b_id"
     OR NEW."program_a_id" IS DISTINCT FROM OLD."program_a_id"
     OR NEW."program_b_id" IS DISTINCT FROM OLD."program_b_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."valid_from" IS DISTINCT FROM OLD."valid_from"
     OR NEW."valid_to" IS DISTINCT FROM OLD."valid_to"
     OR NEW."compatibility_statement" IS DISTINCT FROM OLD."compatibility_statement"
     OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."approver_scope" IS DISTINCT FROM OLD."approver_scope"
     OR NEW."approved_by_id" IS DISTINCT FROM OLD."approved_by_id"
     OR NEW."approved_at" IS DISTINCT FROM OLD."approved_at"
     OR NEW."correlation_id" IS DISTINCT FROM OLD."correlation_id"
     OR NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'overlap_authorization: an authorization is immutable; it can only be revoked once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT "person_id" INTO actor_person FROM "users" WHERE "id" = NEW."revoked_by_id";
  IF actor_person IS NOT DISTINCT FROM NEW."person_id" THEN
    RAISE EXCEPTION 'overlap_authorization_self: never revoked by the Person themselves'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "overlap_authorizations_guard" BEFORE INSERT OR UPDATE ON "overlap_authorizations"
  FOR EACH ROW EXECUTE FUNCTION "overlap_authorization_guard"();
CREATE TRIGGER "overlap_authorizations_no_delete" BEFORE DELETE ON "overlap_authorizations"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "overlap_authorizations_no_truncate" BEFORE TRUNCATE ON "overlap_authorizations"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();

CREATE FUNCTION "overlap_authorization_occurrence_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  auth RECORD;
  occ RECORD;
BEGIN
  SELECT "kind", "status", "person_id", "assignment_a_id", "assignment_b_id" INTO auth
  FROM "overlap_authorizations" WHERE "id" = NEW."authorization_id";
  SELECT "person_id", "assignment_id" INTO occ FROM "shift_occurrences" WHERE "id" = NEW."occurrence_id";
  IF auth."kind" <> 'ONE_TIME' OR auth."status" <> 'ACTIVE'
     OR occ."person_id" IS DISTINCT FROM auth."person_id"
     OR occ."assignment_id" NOT IN (auth."assignment_a_id", auth."assignment_b_id") THEN
    RAISE EXCEPTION 'overlap_authorization: a one-time authorization names live duties of its own two assignments'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "overlap_authorization_occurrences_guard" BEFORE INSERT ON "overlap_authorization_occurrences"
  FOR EACH ROW EXECUTE FUNCTION "overlap_authorization_occurrence_guard"();
CREATE TRIGGER "overlap_authorization_occurrences_append_only" BEFORE UPDATE OR DELETE ON "overlap_authorization_occurrences"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "overlap_authorization_occurrences_no_truncate" BEFORE TRUNCATE ON "overlap_authorization_occurrences"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();

-- A ONE_TIME authorization names at least one duty of EACH assignment (checked at commit, after
-- its occurrence rows are inserted in the same transaction).
CREATE FUNCTION "overlap_authorization_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  auth RECORD;
BEGIN
  SELECT * INTO auth FROM "overlap_authorizations" WHERE "id" = NEW."id";
  IF auth."kind" = 'ONE_TIME' AND (
       NOT EXISTS (SELECT 1 FROM "overlap_authorization_occurrences" x JOIN "shift_occurrences" o ON o."id" = x."occurrence_id"
                   WHERE x."authorization_id" = auth."id" AND o."assignment_id" = auth."assignment_a_id")
    OR NOT EXISTS (SELECT 1 FROM "overlap_authorization_occurrences" x JOIN "shift_occurrences" o ON o."id" = x."occurrence_id"
                   WHERE x."authorization_id" = auth."id" AND o."assignment_id" = auth."assignment_b_id")) THEN
    RAISE EXCEPTION 'overlap_authorization: a one-time authorization names a duty of each assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "overlap_authorizations_commit_check" AFTER INSERT ON "overlap_authorizations"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "overlap_authorization_commit_check"();

-- Permission ---------------------------------------------------------------------------------
INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('schedules.approve_overlap', 'schedules', 'approve_overlap', 'Authorize or revoke overlapping duties of one person on two assignments (never one’s own)', ARRAY['ORGANIZATION', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", 'schedules.approve_overlap' FROM "roles" r WHERE r."key" IN ('OWNER', 'ADMIN')
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
