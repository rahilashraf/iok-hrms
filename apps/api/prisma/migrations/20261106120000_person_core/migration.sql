-- Phase 2 / Batch 2.3: Person core (docs/phase-2/DATA-MODEL.md §3 and §4.2; ARCHITECTURE §4).
--
-- Additive only: six new tables, their enums, constraints and guard triggers, the shared
-- age-protection function, and the catalogue changes approved for Batch 2.3 (decisions P7,
-- P8, P9, P12b, P13, P31, P32, P39). No Phase 1 or Batch 2.1 column, row or constraint is
-- changed, apart from the workforce permission rows named below.
--
-- Not collected (decision P9): SIN, home or residential address, banking details, medical or
-- health information, photographs. No column for them exists.
-- CreateEnum
CREATE TYPE "person_status" AS ENUM ('ACTIVE', 'INACTIVE', 'MERGED');

-- CreateEnum
CREATE TYPE "age_category" AS ENUM ('KNOWN_ADULT', 'KNOWN_MINOR', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "age_verification_status" AS ENUM ('UNVERIFIED', 'VERIFIED');

-- CreateEnum
CREATE TYPE "age_verification_method" AS ENUM ('DOCUMENT_SIGHTED', 'DECLARATION', 'OTHER');

-- CreateEnum
CREATE TYPE "contact_kind" AS ENUM ('EMAIL', 'PHONE');

-- CreateEnum
CREATE TYPE "contact_purpose" AS ENUM ('WORK', 'PERSONAL');

-- CreateEnum
CREATE TYPE "archive_status" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateTable
CREATE TABLE "persons" (
    "id" UUID NOT NULL,
    "legal_given_names" VARCHAR(200) NOT NULL,
    "legal_family_name" VARCHAR(200),
    "preferred_name" VARCHAR(200),
    "name_key" VARCHAR(400) NOT NULL,
    "age_category" "age_category" NOT NULL,
    "status" "person_status" NOT NULL DEFAULT 'ACTIVE',
    "merged_into_person_id" UUID,
    "merged_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "persons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "person_protected_details" (
    "person_id" UUID NOT NULL,
    "date_of_birth" DATE,
    "age_verification_status" "age_verification_status" NOT NULL DEFAULT 'UNVERIFIED',
    "age_verification_method" "age_verification_method",
    "age_verified_by_id" UUID,
    "age_verified_at" TIMESTAMPTZ(3),
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "person_protected_details_pkey" PRIMARY KEY ("person_id")
);

-- CreateTable
CREATE TABLE "person_contact_points" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "kind" "contact_kind" NOT NULL,
    "purpose" "contact_purpose" NOT NULL,
    "value" VARCHAR(320) NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "status" "archive_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_by_id" UUID,
    "archived_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "person_contact_points_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "person_emergency_contacts" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "relationship" VARCHAR(100),
    "phone" VARCHAR(32) NOT NULL,
    "priority" SMALLINT NOT NULL DEFAULT 1,
    "status" "archive_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_by_id" UUID,
    "archived_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "person_emergency_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "person_duplicate_reviews" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "candidate_person_id" UUID NOT NULL,
    "matched_rules" VARCHAR(40)[],
    "decision" VARCHAR(30) NOT NULL,
    "decided_by_id" UUID NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,
    "reason" VARCHAR(1000) NOT NULL,

    CONSTRAINT "person_duplicate_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workforce_revisions" (
    "id" UUID NOT NULL,
    "entity_type" VARCHAR(40) NOT NULL,
    "entity_id" UUID NOT NULL,
    "person_id" UUID,
    "program_id" UUID,
    "revision" INTEGER NOT NULL,
    "change_kind" VARCHAR(40) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "protected_snapshot" JSONB,
    "subject_age_protected" BOOLEAN NOT NULL,
    "reason" VARCHAR(1000),
    "actor_user_id" UUID,
    "correlation_id" VARCHAR(128),
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workforce_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "persons_name_key_idx" ON "persons"("name_key");

-- CreateIndex
CREATE INDEX "persons_status_idx" ON "persons"("status");

-- CreateIndex
CREATE INDEX "person_contact_points_person_idx" ON "person_contact_points"("person_id");

-- CreateIndex
CREATE INDEX "person_contact_points_value_idx" ON "person_contact_points"("kind", "value");

-- CreateIndex
CREATE INDEX "person_emergency_contacts_person_idx" ON "person_emergency_contacts"("person_id");

-- CreateIndex
CREATE INDEX "person_duplicate_reviews_person_idx" ON "person_duplicate_reviews"("person_id");

-- CreateIndex
CREATE INDEX "person_duplicate_reviews_candidate_idx" ON "person_duplicate_reviews"("candidate_person_id");

-- CreateIndex
CREATE INDEX "workforce_revisions_person_idx" ON "workforce_revisions"("person_id", "recorded_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "workforce_revisions_entity_revision_key" ON "workforce_revisions"("entity_type", "entity_id", "revision");

-- AddForeignKey
ALTER TABLE "persons" ADD CONSTRAINT "persons_merged_into_person_id_fkey" FOREIGN KEY ("merged_into_person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_protected_details" ADD CONSTRAINT "person_protected_details_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_contact_points" ADD CONSTRAINT "person_contact_points_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_emergency_contacts" ADD CONSTRAINT "person_emergency_contacts_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ---------------------------------------------------------------------------
-- Constraints that Prisma cannot express
-- ---------------------------------------------------------------------------

ALTER TABLE "persons" ADD CONSTRAINT "persons_name_check" CHECK (
  btrim("legal_given_names") <> '' AND "legal_given_names" = btrim("legal_given_names")
  AND ("legal_family_name" IS NULL OR (btrim("legal_family_name") <> '' AND "legal_family_name" = btrim("legal_family_name")))
  AND ("preferred_name" IS NULL OR (btrim("preferred_name") <> '' AND "preferred_name" = btrim("preferred_name")))
  AND btrim("name_key") <> '');
ALTER TABLE "persons" ADD CONSTRAINT "persons_merge_check" CHECK (
  ("status" = 'MERGED') = ("merged_into_person_id" IS NOT NULL AND "merged_at" IS NOT NULL)
  AND ("merged_into_person_id" IS NULL OR "merged_into_person_id" <> "id"));
ALTER TABLE "persons" ADD CONSTRAINT "persons_version_check" CHECK ("version" >= 1);

ALTER TABLE "person_protected_details" ADD CONSTRAINT "person_protected_details_verification_check" CHECK (
  ("age_verification_status" = 'VERIFIED') =
    ("age_verification_method" IS NOT NULL AND "age_verified_by_id" IS NOT NULL AND "age_verified_at" IS NOT NULL)
  AND ("age_verification_status" = 'VERIFIED' OR
    ("age_verification_method" IS NULL AND "age_verified_by_id" IS NULL AND "age_verified_at" IS NULL)));
ALTER TABLE "person_protected_details" ADD CONSTRAINT "person_protected_details_dob_check"
  CHECK ("date_of_birth" IS NULL OR "date_of_birth" >= DATE '1900-01-01');
ALTER TABLE "person_protected_details" ADD CONSTRAINT "person_protected_details_version_check" CHECK ("version" >= 1);

-- Normalized values only: lower-case email; E.164 phone.
ALTER TABLE "person_contact_points" ADD CONSTRAINT "person_contact_points_value_check" CHECK (
  ("kind" = 'EMAIL' AND "value" = lower("value") AND "value" ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')
  OR ("kind" = 'PHONE' AND "value" ~ '^\+[1-9][0-9]{7,14}$'));
ALTER TABLE "person_contact_points" ADD CONSTRAINT "person_contact_points_archive_check" CHECK (
  ("status" = 'ARCHIVED') = ("archived_at" IS NOT NULL) AND NOT ("is_primary" AND "status" = 'ARCHIVED'));
ALTER TABLE "person_contact_points" ADD CONSTRAINT "person_contact_points_version_check" CHECK ("version" >= 1);
-- At most one primary per (person, kind, purpose) among active contacts.
CREATE UNIQUE INDEX "person_contact_points_primary_key"
  ON "person_contact_points" ("person_id", "kind", "purpose")
  WHERE "is_primary" AND "status" = 'ACTIVE';

ALTER TABLE "person_emergency_contacts" ADD CONSTRAINT "person_emergency_contacts_check" CHECK (
  btrim("name") <> '' AND "name" = btrim("name")
  AND ("relationship" IS NULL OR (btrim("relationship") <> '' AND "relationship" = btrim("relationship")))
  AND "phone" ~ '^\+[1-9][0-9]{7,14}$'
  AND "priority" BETWEEN 1 AND 9
  AND ("status" = 'ARCHIVED') = ("archived_at" IS NOT NULL)
  AND "version" >= 1);

ALTER TABLE "person_duplicate_reviews" ADD CONSTRAINT "person_duplicate_reviews_check" CHECK (
  "decision" IN ('CONFIRMED_DISTINCT', 'MERGED')
  AND "person_id" <> "candidate_person_id"
  AND "matched_rules" IS NOT NULL AND cardinality("matched_rules") >= 1
  AND "matched_rules" <@ ARRAY['legal_name', 'work_email', 'work_phone']::varchar[]
  AND btrim("reason") <> '');

ALTER TABLE "workforce_revisions" ADD CONSTRAINT "workforce_revisions_check" CHECK (
  "entity_type" IN ('person', 'person_protected_details', 'person_contact_point', 'person_emergency_contact')
  AND "revision" >= 1
  AND "change_kind" ~ '^[a-z][a-z_]*$'
  AND jsonb_typeof("snapshot") = 'object'
  AND ("protected_snapshot" IS NULL OR jsonb_typeof("protected_snapshot") = 'object')
  AND "person_id" IS NOT NULL);

-- Directory sort: the display name (preferred name, else the legal names), then id.
CREATE FUNCTION "person_display_name"(given varchar, family varchar, preferred varchar) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(preferred, given || coalesce(' ' || family, ''))
$$;
CREATE INDEX "persons_display_name_idx"
  ON "persons" (lower("person_display_name"("legal_given_names", "legal_family_name", "preferred_name")), "id");

-- ---------------------------------------------------------------------------
-- Effective age protection (decisions P7, P39; ARCHITECTURE §4.4). The ONE predicate used by
-- every query that decides whether a Person is age-protected. `today` is the organization's
-- local date computed by the API (America/Toronto), never current_date.
--
-- Protected unless the category is KNOWN_ADULT AND no recorded date of birth says the person
-- is under 18 on `today`. So: KNOWN_MINOR and UNKNOWN are always protected (even with an adult
-- date of birth: only an explicit reclassification lowers protection); a contradiction between
-- the category and the date of birth resolves to protected; a missing date of birth never
-- makes anyone an adult except an explicit KNOWN_ADULT; NULL inputs fail closed.
-- 18th birthday: adult from the day `date_of_birth <= today - 18 years` (a 29 February birth
-- becomes adult on 1 March in a common year, the later and so more protective date).
-- ---------------------------------------------------------------------------
CREATE FUNCTION "person_age_protected"(category "age_category", date_of_birth date, today date)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT category IS NULL OR category <> 'KNOWN_ADULT'::"age_category" OR today IS NULL
      OR (date_of_birth IS NOT NULL AND date_of_birth > (today - interval '18 years')::date)
$$;

-- ---------------------------------------------------------------------------
-- Guard triggers
-- ---------------------------------------------------------------------------

-- People and their details are deactivated or archived, never deleted (retention: P16).
CREATE FUNCTION "workforce_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are deactivated or archived, never deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "persons_no_delete" BEFORE DELETE ON "persons"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "persons_no_truncate" BEFORE TRUNCATE ON "persons"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "person_protected_details_no_delete" BEFORE DELETE ON "person_protected_details"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "person_protected_details_no_truncate" BEFORE TRUNCATE ON "person_protected_details"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "person_contact_points_no_delete" BEFORE DELETE ON "person_contact_points"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "person_contact_points_no_truncate" BEFORE TRUNCATE ON "person_contact_points"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "person_emergency_contacts_no_delete" BEFORE DELETE ON "person_emergency_contacts"
  FOR EACH ROW EXECUTE FUNCTION "workforce_no_delete"();
CREATE TRIGGER "person_emergency_contacts_no_truncate" BEFORE TRUNCATE ON "person_emergency_contacts"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_no_delete"();

-- Record history and duplicate decisions are append-only (like audit_events).
CREATE FUNCTION "workforce_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "workforce_revisions_append_only" BEFORE UPDATE OR DELETE ON "workforce_revisions"
  FOR EACH ROW EXECUTE FUNCTION "workforce_append_only"();
CREATE TRIGGER "workforce_revisions_no_truncate" BEFORE TRUNCATE ON "workforce_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_append_only"();
CREATE TRIGGER "person_duplicate_reviews_append_only" BEFORE UPDATE OR DELETE ON "person_duplicate_reviews"
  FOR EACH ROW EXECUTE FUNCTION "workforce_append_only"();
CREATE TRIGGER "person_duplicate_reviews_no_truncate" BEFORE TRUNCATE ON "person_duplicate_reviews"
  FOR EACH STATEMENT EXECUTE FUNCTION "workforce_append_only"();

-- The age category changes only through the explicit reclassification operation, which sets
-- iok.allow_age_reclassification for its own transaction (defence in depth: no ordinary
-- update path, and no direct SQL, can silently change it). The merge columns stay null until
-- the optional merge batch, and a MERGED Person is terminal.
CREATE FUNCTION "person_guard"() RETURNS trigger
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
  RETURN NEW;
END;
$$;
CREATE TRIGGER "persons_guard" BEFORE UPDATE ON "persons"
  FOR EACH ROW EXECUTE FUNCTION "person_guard"();

-- A date of birth cannot be in the future (organization date, America/Toronto).
CREATE FUNCTION "person_protected_details_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."date_of_birth" IS NOT NULL
     AND NEW."date_of_birth" > (now() AT TIME ZONE 'America/Toronto')::date THEN
    RAISE EXCEPTION 'date_of_birth cannot be in the future' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."person_id" IS DISTINCT FROM OLD."person_id" THEN
    RAISE EXCEPTION 'person_id is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "person_protected_details_guard" BEFORE INSERT OR UPDATE ON "person_protected_details"
  FOR EACH ROW EXECUTE FUNCTION "person_protected_details_guard"();

-- Contact points and emergency contacts: the owning Person, and a contact point's kind and
-- purpose (its privacy tier), never change; an archived row is never reactivated.
CREATE FUNCTION "person_contact_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."person_id" IS DISTINCT FROM OLD."person_id" THEN
    RAISE EXCEPTION 'person_id is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Nested (PL/pgSQL does not short-circuit AND): only contact points have kind and purpose.
  IF TG_TABLE_NAME = 'person_contact_points' THEN
    IF NEW."kind" IS DISTINCT FROM OLD."kind" OR NEW."purpose" IS DISTINCT FROM OLD."purpose" THEN
      RAISE EXCEPTION 'a contact point''s kind and purpose are immutable' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF OLD."status" = 'ARCHIVED' THEN
    RAISE EXCEPTION 'archived % rows are kept as history and cannot be changed', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "person_contact_points_guard" BEFORE UPDATE ON "person_contact_points"
  FOR EACH ROW EXECUTE FUNCTION "person_contact_guard"();
CREATE TRIGGER "person_emergency_contacts_guard" BEFORE UPDATE ON "person_emergency_contacts"
  FOR EACH ROW EXECUTE FUNCTION "person_contact_guard"();

-- ---------------------------------------------------------------------------
-- Permission catalogue (must equal @iok/contracts permissions.ts) and built-in roles
-- ---------------------------------------------------------------------------

-- workforce.read: ACTIVE (organization and SELF scopes are evaluable now; PROGRAM and
-- ASSIGNED_PEOPLE from Batch 2.8). workforce.manage: ACTIVE and narrowed to ORGANIZATION
-- (decision P32). Neither key's role memberships change.
UPDATE "permissions" SET "status" = 'ACTIVE'::permission_status
WHERE "key" = 'workforce.read' AND "status" = 'RESERVED'::permission_status;
UPDATE "permissions"
SET "status" = 'ACTIVE'::permission_status,
    "allowed_scopes" = ARRAY['ORGANIZATION']::scope_type[],
    "description" = 'Create and change people (organization-wide only)'
WHERE "key" = 'workforce.manage';

INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('workforce.read_protected', 'workforce', 'read_protected', 'View protected personal details: date of birth, age verification, personal and emergency contacts (SELF: one’s own)', ARRAY['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('workforce.read_minors', 'workforce', 'read_minors', 'View and manage people who are minors or of unknown age', ARRAY['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;

-- OWNER holds every organisation-level permission (both new keys). ADMIN and PAYROLL_STAFF
-- are unchanged: neither gains protected details or minors (decision P12).
--
-- EMPLOYEE + workforce.read_protected (decision P12b) is NOT added here: with the unchanged
-- Phase 1 delegation rule it would stop Admins (who must not hold read_protected) from granting
-- or inviting the Employee role. It has no effect before Batch 2.5 (SELF covers no Person until
-- accounts are linked), so it waits for a decision on that contradiction (BATCH-2.3-NOTES.md).
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r,
    unnest(ARRAY['workforce.read_protected', 'workforce.read_minors']::varchar[]) AS k
  WHERE r."key" = 'OWNER'
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
