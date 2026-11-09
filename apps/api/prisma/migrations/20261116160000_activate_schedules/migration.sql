-- Phase 3, Batch 3.1A: the scheduling routes enforce `schedules.read` and `schedules.manage`, so
-- they become ACTIVE (PERMISSIONS-AND-SCOPES §1). Data-only change to two catalogue rows. Role
-- memberships are unchanged: OWNER and ADMIN already hold both, EMPLOYEE holds `schedules.read`
-- (Phase 1 seed); PAYROLL_STAFF holds neither (S25).
--
-- The `schedules.manage` description no longer mentions publication or overlap authorization,
-- which decision S10 moved to the separate `schedules.publish` and `schedules.approve_overlap`
-- keys (Batches 3.2, 3.3). Its dependencies (`schedules.read`, `workforce.read`) are enforced at
-- runtime by the B13-4 rule: a role lacking them does not confer `schedules.manage` (fail closed).
UPDATE "permissions" SET "status" = 'ACTIVE'::permission_status
WHERE "key" IN ('schedules.read', 'schedules.manage') AND "status" = 'RESERVED'::permission_status;

UPDATE "permissions"
SET "description" = 'Create and edit draft schedules (templates, duties and exceptions) for assignments in scope'
WHERE "key" = 'schedules.manage';
