-- Phase 1 / Batch 4: permissions, roles, role permissions and scoped user role grants.
-- Generated DDL (prisma migrate diff), hand-written integrity rules, catalogue seed, triggers.

-- CreateEnum
CREATE TYPE "scope_type" AS ENUM ('ORGANIZATION', 'SELF', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE');

-- CreateEnum
CREATE TYPE "permission_sensitivity" AS ENUM ('STANDARD', 'SENSITIVE', 'RESTRICTED');

-- CreateEnum
CREATE TYPE "permission_status" AS ENUM ('ACTIVE', 'RESERVED');

-- CreateEnum
CREATE TYPE "role_kind" AS ENUM ('SYSTEM', 'CUSTOM');

-- CreateTable
CREATE TABLE "permissions" (
    "key" VARCHAR(100) NOT NULL,
    "resource" VARCHAR(50) NOT NULL,
    "action" VARCHAR(50) NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "allowed_scopes" "scope_type"[],
    "sensitivity" "permission_sensitivity" NOT NULL,
    "delegable" BOOLEAN NOT NULL,
    "status" "permission_status" NOT NULL,

    CONSTRAINT "permissions_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "roles" (
    "id" UUID NOT NULL,
    "key" VARCHAR(50),
    "name" CITEXT NOT NULL,
    "description" VARCHAR(500),
    "kind" "role_kind" NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "grantable_scopes" "scope_type"[],
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "role_permissions" (
    "role_id" UUID NOT NULL,
    "permission_key" VARCHAR(100) NOT NULL,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("role_id","permission_key")
);

-- CreateTable
CREATE TABLE "user_role_grants" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "scope_type" "scope_type" NOT NULL,
    "scope_id" UUID,
    "valid_from" TIMESTAMPTZ(3) NOT NULL,
    "valid_until" TIMESTAMPTZ(3),
    "granted_at" TIMESTAMPTZ(3) NOT NULL,
    "granted_by_id" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_id" UUID,

    CONSTRAINT "user_role_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "roles_key_key" ON "roles"("key");

-- CreateIndex
CREATE UNIQUE INDEX "roles_name_key" ON "roles"("name");

-- CreateIndex
CREATE INDEX "role_permissions_permission_key_idx" ON "role_permissions"("permission_key");

-- CreateIndex
CREATE INDEX "user_role_grants_user_active_idx" ON "user_role_grants"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "user_role_grants_role_active_idx" ON "user_role_grants"("role_id", "revoked_at");

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_key_fkey" FOREIGN KEY ("permission_key") REFERENCES "permissions"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_role_grants" ADD CONSTRAINT "user_role_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_role_grants" ADD CONSTRAINT "user_role_grants_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Integrity rules (not expressible in schema.prisma)
-- ---------------------------------------------------------------------------

ALTER TABLE "permissions" ADD CONSTRAINT "permissions_key_check" CHECK (
  "key" ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$' AND "key" = "resource" || '.' || "action"
  AND cardinality("allowed_scopes") >= 1
);

ALTER TABLE "roles" ADD CONSTRAINT "roles_kind_key_check" CHECK (
  ("kind" = 'SYSTEM') = ("key" IS NOT NULL)
  AND ("key" IS NULL OR "key" ~ '^[A-Z][A-Z_]*$')
);
-- Built-in roles can never be deactivated.
ALTER TABLE "roles" ADD CONSTRAINT "roles_system_active_check" CHECK ("kind" <> 'SYSTEM' OR "is_active");
ALTER TABLE "roles" ADD CONSTRAINT "roles_name_check" CHECK (char_length(btrim("name")) >= 2);
ALTER TABLE "roles" ADD CONSTRAINT "roles_grantable_scopes_check" CHECK (cardinality("grantable_scopes") >= 1);
ALTER TABLE "roles" ADD CONSTRAINT "roles_version_check" CHECK ("version" >= 1);

-- Organisation and self grants carry no scope id; unit scopes always do.
ALTER TABLE "user_role_grants" ADD CONSTRAINT "user_role_grants_scope_check" CHECK (
  ("scope_type" IN ('ORGANIZATION', 'SELF')) = ("scope_id" IS NULL)
);
ALTER TABLE "user_role_grants" ADD CONSTRAINT "user_role_grants_validity_check" CHECK (
  "valid_until" IS NULL OR "valid_until" > "valid_from"
);
ALTER TABLE "user_role_grants" ADD CONSTRAINT "user_role_grants_revocation_check" CHECK (
  "revoked_by_id" IS NULL OR "revoked_at" IS NOT NULL
);
-- At most one active grant of a role per user and scope.
CREATE UNIQUE INDEX "user_role_grants_active_unique_idx" ON "user_role_grants" (
  "user_id", "role_id", "scope_type", COALESCE("scope_id", '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE "revoked_at" IS NULL;

-- Permission catalogue (generated from packages/contracts/src/permissions.ts).
INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('roles.read', 'roles', 'read', 'View roles and the permission catalogue', ARRAY['ORGANIZATION']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('roles.manage', 'roles', 'manage', 'Create, change, deactivate and reactivate custom roles', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, false, 'ACTIVE'::permission_status),
  ('roles.assign', 'roles', 'assign', 'Grant and revoke roles, within the granter’s own permissions', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('grants.read', 'grants', 'read', 'View role grants of users (SELF: one’s own)', ARRAY['ORGANIZATION', 'SELF']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('audit.read', 'audit', 'read', 'View the audit log', ARRAY['ORGANIZATION']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('users.read', 'users', 'read', 'View user accounts (SELF: one’s own)', ARRAY['ORGANIZATION', 'SELF']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('users.manage', 'users', 'manage', 'Invite, update, deactivate users and manage their sessions and resets', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('settings.read', 'settings', 'read', 'View system settings', ARRAY['ORGANIZATION']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('settings.manage', 'settings', 'manage', 'Change system settings', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, false, 'RESERVED'::permission_status),
  ('workforce.read', 'workforce', 'read', 'View people, engagements and assignments (SELF: one’s own record)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('workforce.manage', 'workforce', 'manage', 'Create and change people and engagements', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('assignments.manage', 'assignments', 'manage', 'Create and change assignments and supervisors', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('schedules.read', 'schedules', 'read', 'View schedules and coverage (SELF: one’s own shifts)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('schedules.manage', 'schedules', 'manage', 'Create and publish schedules, coverage and overlap authorisations', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('attendance.read', 'attendance', 'read', 'View attendance (SELF: one’s own)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('attendance.manage', 'attendance', 'manage', 'Record manual attendance and propose corrections', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('attendance.approve', 'attendance', 'approve', 'Approve attendance and corrections (never one’s own)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('kiosks.manage', 'kiosks', 'manage', 'Register, revoke and configure kiosk devices', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('volunteers.read', 'volunteers', 'read', 'View volunteer records, including minors (SELF: one’s own)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('volunteers.manage', 'volunteers', 'manage', 'Record and correct volunteer service', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('volunteers.approve', 'volunteers', 'approve', 'Approve volunteer service (never one’s own)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('compensation.read', 'compensation', 'read', 'View compensation (SELF: one’s own)', ARRAY['ORGANIZATION', 'SELF']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('compensation.propose', 'compensation', 'propose', 'Propose compensation changes', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('compensation.approve', 'compensation', 'approve', 'Approve compensation proposals (never one’s own)', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('payroll.prepare', 'payroll', 'prepare', 'Prepare payroll runs and exports', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('payroll.approve', 'payroll', 'approve', 'Approve payroll runs (never one’s own preparation)', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('leave.request', 'leave', 'request', 'Request leave for oneself', ARRAY['SELF']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('leave.read', 'leave', 'read', 'View leave (SELF: one’s own)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('leave.approve', 'leave', 'approve', 'Approve leave (never one’s own)', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status),
  ('reports.read', 'reports', 'read', 'View reports', ARRAY['ORGANIZATION', 'DEPARTMENT', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'RESERVED'::permission_status);

-- Built-in roles.
INSERT INTO "roles" ("id", "key", "name", "description", "kind", "grantable_scopes") VALUES
  (gen_random_uuid(), 'OWNER', 'Owner', 'Full organisational administration. Security rules still apply: no self-approval, no self-grants, the last active Owner is protected.', 'SYSTEM'::role_kind, ARRAY['ORGANIZATION']::scope_type[]),
  (gen_random_uuid(), 'ADMIN', 'Administrator', 'General administration without ownership, role definition, audit-log access, system settings, compensation or payroll.', 'SYSTEM'::role_kind, ARRAY['ORGANIZATION']::scope_type[]),
  (gen_random_uuid(), 'EMPLOYEE', 'Employee', 'Self-service: one’s own account, record, schedule, attendance and leave.', 'SYSTEM'::role_kind, ARRAY['SELF']::scope_type[]),
  (gen_random_uuid(), 'PAYROLL_STAFF', 'Payroll Staff', 'Least privilege for payroll preparation: read profiles and compensation, propose changes, prepare runs. Cannot approve compensation or payroll.', 'SYSTEM'::role_kind, ARRAY['ORGANIZATION']::scope_type[]);

-- Built-in role permissions.
INSERT INTO "role_permissions" ("role_id", "permission_key")
SELECT r."id", k FROM "roles" r, unnest(ARRAY['roles.read', 'roles.manage', 'roles.assign', 'grants.read', 'audit.read', 'users.read', 'users.manage', 'settings.read', 'settings.manage', 'workforce.read', 'workforce.manage', 'assignments.manage', 'schedules.read', 'schedules.manage', 'attendance.read', 'attendance.manage', 'attendance.approve', 'kiosks.manage', 'volunteers.read', 'volunteers.manage', 'volunteers.approve', 'compensation.read', 'compensation.propose', 'compensation.approve', 'payroll.prepare', 'payroll.approve', 'leave.read', 'leave.approve', 'reports.read']::varchar[]) AS k WHERE r."key" = 'OWNER';
INSERT INTO "role_permissions" ("role_id", "permission_key")
SELECT r."id", k FROM "roles" r, unnest(ARRAY['roles.read', 'roles.assign', 'grants.read', 'users.read', 'users.manage', 'settings.read', 'workforce.read', 'workforce.manage', 'assignments.manage', 'schedules.read', 'schedules.manage', 'attendance.read', 'attendance.manage', 'attendance.approve', 'kiosks.manage', 'volunteers.read', 'volunteers.manage', 'volunteers.approve', 'leave.read', 'leave.approve', 'reports.read']::varchar[]) AS k WHERE r."key" = 'ADMIN';
INSERT INTO "role_permissions" ("role_id", "permission_key")
SELECT r."id", k FROM "roles" r, unnest(ARRAY['grants.read', 'users.read', 'workforce.read', 'schedules.read', 'attendance.read', 'volunteers.read', 'leave.request', 'leave.read']::varchar[]) AS k WHERE r."key" = 'EMPLOYEE';
INSERT INTO "role_permissions" ("role_id", "permission_key")
SELECT r."id", k FROM "roles" r, unnest(ARRAY['workforce.read', 'compensation.read', 'compensation.propose', 'payroll.prepare']::varchar[]) AS k WHERE r."key" = 'PAYROLL_STAFF';

-- ---------------------------------------------------------------------------
-- Triggers (created after the seed so the seed itself is not blocked)
-- ---------------------------------------------------------------------------

-- Non-delegable permissions (e.g. roles.manage) may only belong to the built-in OWNER role.
CREATE FUNCTION "access_role_permission_delegable_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "permissions" p, "roles" r
    WHERE p."key" = NEW."permission_key" AND r."id" = NEW."role_id"
      AND NOT p."delegable" AND r."key" IS DISTINCT FROM 'OWNER'
  ) THEN
    RAISE EXCEPTION 'permission % is not delegable and may only be held by the OWNER role', NEW."permission_key"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "role_permissions_delegable_check"
  BEFORE INSERT OR UPDATE ON "role_permissions"
  FOR EACH ROW EXECUTE FUNCTION "access_role_permission_delegable_check"();

-- Built-in roles change only through a reviewed migration, which must first run
--   SELECT set_config('iok.allow_system_role_change', 'on', true);
-- Roles are never deleted (custom roles are deactivated instead).
CREATE FUNCTION "access_system_role_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_role uuid;
BEGIN
  IF TG_TABLE_NAME = 'roles' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'roles are never deleted; deactivate custom roles instead'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."kind" = 'SYSTEM' AND coalesce(current_setting('iok.allow_system_role_change', true), '') <> 'on' THEN
      RAISE EXCEPTION 'built-in role % can only be changed by a migration', OLD."key"
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  target_role := CASE WHEN TG_OP = 'DELETE' THEN OLD."role_id" ELSE NEW."role_id" END;
  IF EXISTS (SELECT 1 FROM "roles" WHERE "id" = target_role AND "kind" = 'SYSTEM')
     AND coalesce(current_setting('iok.allow_system_role_change', true), '') <> 'on' THEN
    RAISE EXCEPTION 'permissions of built-in roles can only be changed by a migration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
CREATE TRIGGER "roles_system_guard"
  BEFORE UPDATE OR DELETE ON "roles"
  FOR EACH ROW EXECUTE FUNCTION "access_system_role_guard"();
CREATE TRIGGER "role_permissions_system_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "role_permissions"
  FOR EACH ROW EXECUTE FUNCTION "access_system_role_guard"();

-- Grants are revoked, never deleted: their history is part of the access record.
CREATE FUNCTION "access_grant_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'role grants are revoked, never deleted' USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "user_role_grants_no_delete"
  BEFORE DELETE ON "user_role_grants"
  FOR EACH ROW EXECUTE FUNCTION "access_grant_no_delete"();

-- Defence in depth for the last active Owner: refuse any revocation of an Owner grant, or
-- deactivation of an Owner account, that would leave no active Owner. (The application
-- additionally serialises these operations with an advisory lock, which this trigger alone
-- cannot do under READ COMMITTED.)
CREATE FUNCTION "access_active_owner_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  removes_owner boolean;
BEGIN
  IF TG_TABLE_NAME = 'user_role_grants' THEN
    removes_owner := OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL
      AND OLD."scope_type" = 'ORGANIZATION'
      AND EXISTS (SELECT 1 FROM "roles" r WHERE r."id" = OLD."role_id" AND r."key" = 'OWNER');
  ELSE
    removes_owner := OLD."status" = 'ACTIVE' AND NEW."status" <> 'ACTIVE'
      AND EXISTS (
        SELECT 1 FROM "user_role_grants" g JOIN "roles" r ON r."id" = g."role_id"
        WHERE g."user_id" = OLD."id" AND g."revoked_at" IS NULL
          AND g."scope_type" = 'ORGANIZATION' AND r."key" = 'OWNER'
      );
  END IF;

  IF removes_owner AND NOT EXISTS (
    SELECT 1 FROM "user_role_grants" g
    JOIN "roles" r ON r."id" = g."role_id"
    JOIN "users" u ON u."id" = g."user_id"
    WHERE r."key" = 'OWNER' AND g."scope_type" = 'ORGANIZATION'
      AND g."revoked_at" IS NULL AND u."status" = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'the last active Owner cannot be removed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "user_role_grants_active_owner_guard"
  AFTER UPDATE OF "revoked_at" ON "user_role_grants"
  FOR EACH ROW EXECUTE FUNCTION "access_active_owner_guard"();
CREATE TRIGGER "users_active_owner_guard"
  AFTER UPDATE OF "status" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "access_active_owner_guard"();
