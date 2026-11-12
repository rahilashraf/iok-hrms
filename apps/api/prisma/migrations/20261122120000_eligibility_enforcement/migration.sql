-- Phase 3, Batch 3.4A: eligibility enforcement for scheduling (R3, R11; Decisions S13, S28,
-- S34, S35, S43). Additive; forward-only.
--
-- * `eligibility_requirements.enforcement` (C6 refined, R11.2): UNCLASSIFIED | BLOCKING |
--   ADVISORY. Existing rows become UNCLASSIFIED; the default is dropped so new rows must state
--   it. A trigger refuses UNCLASSIFIED on any new row or as the target of a change (only this
--   migration sets it), so the number of unclassified requirements can only go down.
-- * `scheduling_settings` (singleton): the one-way activation of eligibility enforcement
--   (R11.3 step 6), with who, when, why and the echoed counts. It can be set once and never
--   cleared or changed (trigger); never deleted.
-- * `schedule_publications.eligibility_enforcement` (NOT_ACTIVE | ACTIVE) records the state at
--   each publication (R11.4); `schedule_publication_items.eligibility_snapshot` records the
--   holder evaluation of each published duty (S28, S35). Both stay append-only (existing
--   guards).
-- * Permission `organization.manage_safeguarding` (new, ACTIVE, RESTRICTED, non-delegable):
--   OWNER only (S43): downgrades from BLOCKING and activation.

CREATE TYPE "requirement_enforcement" AS ENUM ('UNCLASSIFIED', 'BLOCKING', 'ADVISORY');
CREATE TYPE "eligibility_enforcement_state" AS ENUM ('NOT_ACTIVE', 'ACTIVE');

ALTER TABLE "eligibility_requirements"
  ADD COLUMN "enforcement" "requirement_enforcement" NOT NULL DEFAULT 'UNCLASSIFIED';
ALTER TABLE "eligibility_requirements" ALTER COLUMN "enforcement" DROP DEFAULT;
CREATE INDEX "eligibility_requirements_enforcement_idx" ON "eligibility_requirements"("enforcement");

CREATE FUNCTION "eligibility_requirement_enforcement_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."enforcement" = 'UNCLASSIFIED'
     AND (TG_OP = 'INSERT' OR OLD."enforcement" IS DISTINCT FROM 'UNCLASSIFIED') THEN
    RAISE EXCEPTION 'eligibility_requirement_enforcement: UNCLASSIFIED is set only by the 3.4A migration'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "eligibility_requirements_enforcement_guard"
  BEFORE INSERT OR UPDATE OF "enforcement" ON "eligibility_requirements"
  FOR EACH ROW EXECUTE FUNCTION "eligibility_requirement_enforcement_guard"();

-- Scheduling settings (one row) ---------------------------------------------------------------
CREATE TABLE "scheduling_settings" (
    "id" BOOLEAN NOT NULL DEFAULT true,
    "eligibility_enforcement_active_at" TIMESTAMPTZ(3),
    "eligibility_activated_by_id" UUID,
    "eligibility_activation_reason" VARCHAR(500),
    "eligibility_activation_counts" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "scheduling_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "scheduling_settings_singleton_check" CHECK ("id"),
    CONSTRAINT "scheduling_settings_activation_check" CHECK (
      ("eligibility_enforcement_active_at" IS NULL) = ("eligibility_activated_by_id" IS NULL)
      AND ("eligibility_enforcement_active_at" IS NULL) = ("eligibility_activation_reason" IS NULL)
      AND ("eligibility_enforcement_active_at" IS NULL) = ("eligibility_activation_counts" IS NULL)
      AND ("eligibility_activation_reason" IS NULL OR btrim("eligibility_activation_reason") <> '')
      AND "version" >= 1)
);
ALTER TABLE "scheduling_settings" ADD CONSTRAINT "scheduling_settings_eligibility_activated_by_id_fkey"
  FOREIGN KEY ("eligibility_activated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
INSERT INTO "scheduling_settings" ("id") VALUES (true);

CREATE FUNCTION "scheduling_settings_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."eligibility_enforcement_active_at" IS NOT NULL THEN
      RAISE EXCEPTION 'scheduling_settings: activation is recorded by the activation API only'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- One-way: once active, nothing about the activation changes (R11.3 step 7).
  IF OLD."eligibility_enforcement_active_at" IS NOT NULL AND (
       NEW."eligibility_enforcement_active_at" IS DISTINCT FROM OLD."eligibility_enforcement_active_at"
       OR NEW."eligibility_activated_by_id" IS DISTINCT FROM OLD."eligibility_activated_by_id"
       OR NEW."eligibility_activation_reason" IS DISTINCT FROM OLD."eligibility_activation_reason"
       OR NEW."eligibility_activation_counts" IS DISTINCT FROM OLD."eligibility_activation_counts") THEN
    RAISE EXCEPTION 'scheduling_settings: eligibility enforcement is one-way; it cannot be changed or turned off'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'scheduling_settings: every change increments version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "scheduling_settings_guard" BEFORE INSERT OR UPDATE ON "scheduling_settings"
  FOR EACH ROW EXECUTE FUNCTION "scheduling_settings_guard"();
CREATE FUNCTION "scheduling_settings_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'scheduling_settings is never deleted: % is not permitted', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "scheduling_settings_no_delete" BEFORE DELETE ON "scheduling_settings"
  FOR EACH ROW EXECUTE FUNCTION "scheduling_settings_no_delete"();
CREATE TRIGGER "scheduling_settings_no_truncate" BEFORE TRUNCATE ON "scheduling_settings"
  FOR EACH STATEMENT EXECUTE FUNCTION "scheduling_settings_no_delete"();

-- Publication records ---------------------------------------------------------------------------
ALTER TABLE "schedule_publications"
  ADD COLUMN "eligibility_enforcement" "eligibility_enforcement_state" NOT NULL DEFAULT 'NOT_ACTIVE';
ALTER TABLE "schedule_publication_items" ADD COLUMN "eligibility_snapshot" JSONB;

-- Permission ------------------------------------------------------------------------------------
INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('organization.manage_safeguarding', 'organization', 'manage_safeguarding', 'Downgrade a blocking eligibility requirement and activate eligibility enforcement for scheduling (one-way)', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, false, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", 'organization.manage_safeguarding' FROM "roles" r WHERE r."key" = 'OWNER'
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
