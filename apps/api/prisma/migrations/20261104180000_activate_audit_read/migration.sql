-- Phase 1 / Batch 9: the audit-log viewer enforces `audit.read`, so it becomes ACTIVE
-- (decision Q11). Data-only change to the catalogue row; role memberships are unchanged:
-- the built-in OWNER role already holds it, ADMIN does not (decision Q3), and custom roles
-- may include it as before (it remains delegable).
UPDATE "permissions" SET "status" = 'ACTIVE'::permission_status
WHERE "key" = 'audit.read' AND "status" = 'RESERVED'::permission_status;
