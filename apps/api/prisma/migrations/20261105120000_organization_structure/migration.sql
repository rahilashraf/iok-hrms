-- Phase 2 / Batch 2.1: organization and program structure.
--
-- One organization (Institute of Knowledge Foundation), which is also the sole legal employer
-- (approved clarification, 2026-11-04). Programs, positions and work locations are configured
-- through the API; none is seeded. Departments are deferred (decision P35). No organization
-- ids on business tables (decision P6).
--
-- Protected legal identity (docs/phase-2/ARCHITECTURE.md §2.5) is enforced below by triggers:
--   * organizations.legal_name, legal_employers.legal_name: only inside a transaction that set
--       SELECT set_config('iok.allow_legal_identity_change', 'on', true);
--     which only the Owner-only identity handlers do, after authorising the actor;
--   * organizations.timezone / id / singleton, legal_employers.status / id, and inserting,
--     deleting or truncating either table: only inside a reviewed migration that set
--       SELECT set_config('iok.allow_organization_settings_change', 'on', true);
-- These guards protect against application mistakes and ad-hoc SQL. They do not protect
-- against a database superuser or table owner who disables triggers: that role is outside
-- the boundary (see docs/ORGANIZATION.md).
CREATE TYPE "record_status" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateTable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL,
    "singleton" BOOLEAN NOT NULL DEFAULT true,
    "legal_name" VARCHAR(200) NOT NULL,
    "display_name" VARCHAR(200) NOT NULL,
    "short_name" VARCHAR(50),
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'America/Toronto',
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legal_employers" (
    "id" UUID NOT NULL,
    "legal_name" CITEXT NOT NULL,
    "operating_name" VARCHAR(200),
    "status" "record_status" NOT NULL DEFAULT 'ACTIVE',
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "legal_employers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "programs" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "code" CITEXT,
    "description" VARCHAR(1000),
    "operational_start_date" DATE,
    "operational_end_date" DATE,
    "status" "record_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "programs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "positions" (
    "id" UUID NOT NULL,
    "title" CITEXT NOT NULL,
    "code" CITEXT,
    "category" VARCHAR(100),
    "description" VARCHAR(1000),
    "status" "record_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "positions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_locations" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "address_line1" VARCHAR(200),
    "address_line2" VARCHAR(200),
    "city" VARCHAR(100),
    "province" VARCHAR(50),
    "postal_code" VARCHAR(20),
    "status" "record_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "work_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "program_work_locations" (
    "id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "work_location_id" UUID NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "created_by_id" UUID,
    "ended_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "program_work_locations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizations_singleton_key" ON "organizations"("singleton");

-- CreateIndex
CREATE UNIQUE INDEX "legal_employers_legal_name_key" ON "legal_employers"("legal_name");

-- CreateIndex
CREATE UNIQUE INDEX "programs_name_key" ON "programs"("name");

-- CreateIndex
CREATE UNIQUE INDEX "programs_code_key" ON "programs"("code");

-- CreateIndex
CREATE INDEX "programs_status_idx" ON "programs"("status");

-- CreateIndex
CREATE UNIQUE INDEX "positions_title_key" ON "positions"("title");

-- CreateIndex
CREATE UNIQUE INDEX "positions_code_key" ON "positions"("code");

-- CreateIndex
CREATE INDEX "positions_status_idx" ON "positions"("status");

-- CreateIndex
CREATE UNIQUE INDEX "work_locations_name_key" ON "work_locations"("name");

-- CreateIndex
CREATE INDEX "work_locations_status_idx" ON "work_locations"("status");

-- CreateIndex
CREATE INDEX "program_work_locations_program_idx" ON "program_work_locations"("program_id", "start_date");

-- CreateIndex
CREATE INDEX "program_work_locations_work_location_idx" ON "program_work_locations"("work_location_id");

-- AddForeignKey
ALTER TABLE "program_work_locations" ADD CONSTRAINT "program_work_locations_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "program_work_locations" ADD CONSTRAINT "program_work_locations_work_location_id_fkey" FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Integrity rules (not expressible in schema.prisma)
-- ---------------------------------------------------------------------------

ALTER TABLE "organizations" ADD CONSTRAINT "organizations_singleton_check" CHECK ("singleton");
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_names_check" CHECK (
  char_length(btrim("legal_name")) >= 2 AND char_length(btrim("display_name")) >= 2
  AND ("short_name" IS NULL OR char_length(btrim("short_name")) >= 1)
);
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_timezone_check" CHECK (
  "timezone" ~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+)+$'
);
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_version_check" CHECK ("version" >= 1);

ALTER TABLE "legal_employers" ADD CONSTRAINT "legal_employers_names_check" CHECK (
  char_length(btrim("legal_name")) >= 2
  AND ("operating_name" IS NULL OR char_length(btrim("operating_name")) >= 1)
);
ALTER TABLE "legal_employers" ADD CONSTRAINT "legal_employers_version_check" CHECK ("version" >= 1);

ALTER TABLE "programs" ADD CONSTRAINT "programs_fields_check" CHECK (
  char_length(btrim("name")) >= 2
  AND ("code" IS NULL OR "code" ~ '^[A-Za-z0-9-]{1,20}$')
  AND ("description" IS NULL OR char_length(btrim("description")) >= 1)
);
ALTER TABLE "programs" ADD CONSTRAINT "programs_operational_dates_check" CHECK (
  "operational_start_date" IS NULL OR "operational_end_date" IS NULL
  OR "operational_end_date" >= "operational_start_date"
);
ALTER TABLE "programs" ADD CONSTRAINT "programs_version_check" CHECK ("version" >= 1);

ALTER TABLE "positions" ADD CONSTRAINT "positions_fields_check" CHECK (
  char_length(btrim("title")) >= 2
  AND ("code" IS NULL OR "code" ~ '^[A-Za-z0-9-]{1,20}$')
  AND ("category" IS NULL OR char_length(btrim("category")) >= 1)
  AND ("description" IS NULL OR char_length(btrim("description")) >= 1)
);
ALTER TABLE "positions" ADD CONSTRAINT "positions_version_check" CHECK ("version" >= 1);

ALTER TABLE "work_locations" ADD CONSTRAINT "work_locations_fields_check" CHECK (
  char_length(btrim("name")) >= 2
  AND ("address_line1" IS NULL OR char_length(btrim("address_line1")) >= 1)
  AND ("address_line2" IS NULL OR char_length(btrim("address_line2")) >= 1)
  AND ("city" IS NULL OR char_length(btrim("city")) >= 1)
  AND ("province" IS NULL OR char_length(btrim("province")) >= 1)
  AND ("postal_code" IS NULL OR char_length(btrim("postal_code")) >= 1)
);
ALTER TABLE "work_locations" ADD CONSTRAINT "work_locations_version_check" CHECK ("version" >= 1);

ALTER TABLE "program_work_locations" ADD CONSTRAINT "program_work_locations_dates_check" CHECK (
  "end_date" IS NULL OR "end_date" >= "start_date"
);
ALTER TABLE "program_work_locations" ADD CONSTRAINT "program_work_locations_version_check" CHECK ("version" >= 1);

-- At most one open (no end date) link per program and work location. The API additionally
-- refuses any link whose dates overlap another link of the same pair (under a program lock).
CREATE UNIQUE INDEX "program_work_locations_open_unique_idx"
  ON "program_work_locations" ("program_id", "work_location_id") WHERE "end_date" IS NULL;

-- Unrevoked grants by scope (PROGRAM deactivation guard; scoped grants arrive in Batch 2.8).
CREATE INDEX "user_role_grants_scope_active_idx"
  ON "user_role_grants" ("scope_type", "scope_id") WHERE "revoked_at" IS NULL;

-- ---------------------------------------------------------------------------
-- Seed: the two confirmed rows only (idempotent). Nothing else is seeded.
-- ---------------------------------------------------------------------------

INSERT INTO "organizations" ("id", "singleton", "legal_name", "display_name", "short_name", "timezone")
SELECT gen_random_uuid(), true, 'Institute of Knowledge Foundation', 'Institute of Knowledge Foundation', 'IOK', 'America/Toronto'
WHERE NOT EXISTS (SELECT 1 FROM "organizations");

INSERT INTO "legal_employers" ("id", "legal_name")
SELECT gen_random_uuid(), 'Institute of Knowledge Foundation'
WHERE NOT EXISTS (SELECT 1 FROM "legal_employers");

-- ---------------------------------------------------------------------------
-- Protected legal identity (created after the seed, so the seed itself is not blocked)
-- ---------------------------------------------------------------------------

CREATE FUNCTION "organization_identity_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  settings_ok boolean := coalesce(current_setting('iok.allow_organization_settings_change', true), '') = 'on';
  identity_ok boolean := coalesce(current_setting('iok.allow_legal_identity_change', true), '') = 'on';
BEGIN
  IF TG_OP = 'TRUNCATE' OR TG_OP = 'INSERT' OR TG_OP = 'DELETE' THEN
    IF NOT settings_ok THEN
      RAISE EXCEPTION '% rows are created and removed only by a reviewed migration', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD WHEN TG_OP = 'INSERT' THEN NEW ELSE NULL END;
  END IF;

  IF TG_TABLE_NAME = 'organizations' THEN
    IF (NEW."id", NEW."singleton", NEW."timezone", NEW."created_at")
       IS DISTINCT FROM (OLD."id", OLD."singleton", OLD."timezone", OLD."created_at")
       AND NOT settings_ok THEN
      RAISE EXCEPTION 'the organization time zone and singleton change only by a reviewed migration'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSE
    IF (NEW."id", NEW."status", NEW."created_at") IS DISTINCT FROM (OLD."id", OLD."status", OLD."created_at")
       AND NOT settings_ok THEN
      RAISE EXCEPTION 'the legal employer status changes only by a reviewed migration'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF NEW."legal_name" IS DISTINCT FROM OLD."legal_name" AND NOT identity_ok THEN
    RAISE EXCEPTION 'legal names change only through the Owner legal-identity workflow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "organizations_identity_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION "organization_identity_guard"();
CREATE TRIGGER "organizations_identity_truncate_guard"
  BEFORE TRUNCATE ON "organizations"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_identity_guard"();
CREATE TRIGGER "legal_employers_identity_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "legal_employers"
  FOR EACH ROW EXECUTE FUNCTION "organization_identity_guard"();
CREATE TRIGGER "legal_employers_identity_truncate_guard"
  BEFORE TRUNCATE ON "legal_employers"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_identity_guard"();

-- ---------------------------------------------------------------------------
-- Reference records are deactivated, never deleted (history is kept)
-- ---------------------------------------------------------------------------

CREATE FUNCTION "organization_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are deactivated or ended, never deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "programs_no_delete" BEFORE DELETE ON "programs"
  FOR EACH ROW EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "programs_no_truncate" BEFORE TRUNCATE ON "programs"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "positions_no_delete" BEFORE DELETE ON "positions"
  FOR EACH ROW EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "positions_no_truncate" BEFORE TRUNCATE ON "positions"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "work_locations_no_delete" BEFORE DELETE ON "work_locations"
  FOR EACH ROW EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "work_locations_no_truncate" BEFORE TRUNCATE ON "work_locations"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "program_work_locations_no_delete" BEFORE DELETE ON "program_work_locations"
  FOR EACH ROW EXECUTE FUNCTION "organization_no_delete"();
CREATE TRIGGER "program_work_locations_no_truncate" BEFORE TRUNCATE ON "program_work_locations"
  FOR EACH STATEMENT EXECUTE FUNCTION "organization_no_delete"();

-- ---------------------------------------------------------------------------
-- Deactivation guards (defence in depth; the API checks first and reports counts)
-- ---------------------------------------------------------------------------

-- A program or work location cannot be deactivated while an open (no end date) program
-- link references it; a program also not while an unrevoked PROGRAM-scoped grant does.
-- Later batches extend this function for assignments (2.4).
CREATE FUNCTION "organization_deactivation_guard"() RETURNS trigger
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
    ELSIF TG_TABLE_NAME = 'work_locations' THEN
      IF EXISTS (SELECT 1 FROM "program_work_locations"
                 WHERE "work_location_id" = OLD."id" AND "end_date" IS NULL) THEN
        RAISE EXCEPTION 'work location has open program links' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "programs_deactivation_guard" BEFORE UPDATE OF "status" ON "programs"
  FOR EACH ROW EXECUTE FUNCTION "organization_deactivation_guard"();
CREATE TRIGGER "work_locations_deactivation_guard" BEFORE UPDATE OF "status" ON "work_locations"
  FOR EACH ROW EXECUTE FUNCTION "organization_deactivation_guard"();

-- Links are created only between ACTIVE records; afterwards only their end may be set,
-- once (ended links are history and are never reopened or re-pointed).
CREATE FUNCTION "program_work_location_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM "programs" WHERE "id" = NEW."program_id" AND "status" = 'ACTIVE')
       OR NOT EXISTS (SELECT 1 FROM "work_locations" WHERE "id" = NEW."work_location_id" AND "status" = 'ACTIVE') THEN
      RAISE EXCEPTION 'links require an active program and work location' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."program_id", NEW."work_location_id", NEW."start_date", NEW."created_at")
     IS DISTINCT FROM (OLD."program_id", OLD."work_location_id", OLD."start_date", OLD."created_at")
     OR (OLD."end_date" IS NOT NULL AND NEW."end_date" IS DISTINCT FROM OLD."end_date") THEN
    RAISE EXCEPTION 'a program work-location link can only be ended, once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "program_work_locations_guard" BEFORE INSERT OR UPDATE ON "program_work_locations"
  FOR EACH ROW EXECUTE FUNCTION "program_work_location_guard"();

-- ---------------------------------------------------------------------------
-- Permission catalogue (must equal @iok/contracts permissions.ts) and built-in roles
-- ---------------------------------------------------------------------------

INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('organization.read', 'organization', 'read', 'View the organization, legal employer, programs, positions and work locations', ARRAY['ORGANIZATION']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('organization.manage', 'organization', 'manage', 'Manage programs, positions, work locations and ordinary organization details (never legal identity)', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('organization.manage_identity', 'organization', 'manage_identity', 'Change the protected legal names of the organization and the legal employer', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, false, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;

-- Built-in roles change only with iok.allow_system_role_change (Phase 1 convention). The
-- setting is transaction-local and the inserts run in the same statement (a DO block), so it
-- applies to them whether or not the migration runner wraps the file in a transaction.
-- OWNER holds every organisation-level permission, including the non-delegable
-- organization.manage_identity (the delegable-check trigger allows it only on OWNER).
-- ADMIN gains ordinary organization management only (decision P12a).
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r,
    unnest(ARRAY['organization.read', 'organization.manage', 'organization.manage_identity']::varchar[]) AS k
  WHERE r."key" = 'OWNER'
  ON CONFLICT DO NOTHING;
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r,
    unnest(ARRAY['organization.read', 'organization.manage']::varchar[]) AS k
  WHERE r."key" = 'ADMIN'
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
