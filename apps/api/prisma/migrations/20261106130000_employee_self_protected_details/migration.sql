-- Phase 2 / Batch 2.3: decision P12b, with its approved implementation clarification
-- (2026-11-04). The built-in EMPLOYEE role (granted at SELF scope only) gains
-- workforce.read_protected: one's own protected details. It has no effect until Batch 2.5
-- links accounts to Persons (SELF covers no Person before then).
--
-- Delegation: the API exempts exactly this permission, for exactly the built-in EMPLOYEE role at
-- SELF scope, from "the actor must hold it organization-wide" (access/delegation.ts,
-- BUILT_IN_SELF_GRANT_EXCEPTIONS), so Admins keep granting and inviting Employees without
-- holding it. ADMIN and PAYROLL_STAFF are unchanged.
--
-- Built-in roles change only with iok.allow_system_role_change (Phase 1 convention), set
-- transaction-locally inside one DO block.
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", 'workforce.read_protected' FROM "roles" r WHERE r."key" = 'EMPLOYEE'
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
