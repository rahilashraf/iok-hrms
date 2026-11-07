-- Phase 2 / Batch 2.8: PROGRAM and ASSIGNED_PEOPLE scoped authorization (ARCHITECTURE §8;
-- PERMISSIONS-AND-SCOPES §1; decisions P40, P22, P11, P24 approved 2026-11-06).
--
-- From this batch the API evaluates PROGRAM and ASSIGNED_PEOPLE grants. This migration makes
-- the database refuse every grant whose scope anchor is not valid, on every path (API or
-- direct SQL), and keeps identity-dependent grants consistent with account links:
--
-- * Pre-flight: refuses to apply (changing nothing) if any unrevoked PROGRAM, ASSIGNED_PEOPLE
--   or DEPARTMENT grant already exists. Until now such rows conferred nothing; applying this
--   batch must never silently turn a stray row into effective access. Revoke them first.
-- * `user_role_grants_scope_ref` (BEFORE INSERT OR UPDATE): an unrevoked grant
--   - DEPARTMENT: refused (inert, decision P35);
--   - PROGRAM: `scope_id` is an existing ACTIVE program (read FOR SHARE, so a concurrent
--     program deactivation waits; the program guard refuses deactivation while unrevoked
--     PROGRAM grants reference it);
--   - ASSIGNED_PEOPLE: `scope_id` equals the grantee's own linked Person (`users.person_id`,
--     read FOR SHARE) and that Person is ACTIVE;
--   - ORGANIZATION and SELF: no `scope_id` (the existing scope check).
--   Revocation (setting `revoked_at`) is always allowed; a revoked grant is never revived.
-- * `user_person_link_guard` (extended): an account cannot be unlinked or re-pointed while it
--   holds an unrevoked ASSIGNED_PEOPLE grant anchored to its current Person (the API revokes
--   them first, reason ACCOUNT_UNLINKED), so relinking never revives old grants.
--
-- No column, index, permission, role or existing grant changes. The index on unrevoked grants
-- by (scope_type, scope_id) already exists (`user_role_grants_scope_active_idx`, Batch 2.1).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "user_role_grants"
    WHERE "revoked_at" IS NULL AND "scope_type" IN ('PROGRAM', 'ASSIGNED_PEOPLE', 'DEPARTMENT')
  ) THEN
    RAISE EXCEPTION 'unrevoked PROGRAM, ASSIGNED_PEOPLE or DEPARTMENT grants exist; revoke them before enabling scoped authorization';
  END IF;
END
$$;

CREATE FUNCTION "user_role_grant_scope_ref"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  program_status text;
  linked uuid;
  person_status text;
BEGIN
  IF NEW."revoked_at" IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND OLD."revoked_at" IS NULL THEN
      RETURN NEW; -- revocation
    END IF;
    IF TG_OP = 'INSERT' THEN
      RETURN NEW; -- a historical (already revoked) row confers nothing
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."revoked_at" IS NOT NULL AND NEW."revoked_at" IS NULL THEN
    RAISE EXCEPTION 'a revoked grant cannot be reinstated; create a new grant'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW."scope_type" IS NOT DISTINCT FROM OLD."scope_type"
     AND NEW."scope_id" IS NOT DISTINCT FROM OLD."scope_id"
     AND NEW."user_id" IS NOT DISTINCT FROM OLD."user_id" THEN
    RETURN NEW; -- e.g. a revoked row's metadata; scope facts unchanged
  END IF;
  IF NEW."revoked_at" IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF NEW."scope_type" = 'DEPARTMENT' THEN
    RAISE EXCEPTION 'DEPARTMENT scope cannot be granted' USING ERRCODE = 'check_violation';
  ELSIF NEW."scope_type" = 'PROGRAM' THEN
    SELECT "status"::text INTO program_status FROM "programs" WHERE "id" = NEW."scope_id" FOR SHARE;
    IF program_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'a PROGRAM grant needs an active program' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."scope_type" = 'ASSIGNED_PEOPLE' THEN
    SELECT "person_id" INTO linked FROM "users" WHERE "id" = NEW."user_id" FOR SHARE;
    IF linked IS NULL OR linked IS DISTINCT FROM NEW."scope_id" THEN
      RAISE EXCEPTION 'an ASSIGNED_PEOPLE grant must be anchored to the grantee''s own linked person'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT "status"::text INTO person_status FROM "persons" WHERE "id" = linked FOR SHARE;
    IF person_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'an ASSIGNED_PEOPLE grant needs an active person' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "user_role_grants_scope_ref" BEFORE INSERT OR UPDATE ON "user_role_grants"
  FOR EACH ROW EXECUTE FUNCTION "user_role_grant_scope_ref"();

-- Account links (Batch 2.5 guard, extended): unlinking or re-pointing an account is refused
-- while it holds an unrevoked ASSIGNED_PEOPLE grant anchored to its current Person.
CREATE OR REPLACE FUNCTION "user_person_link_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  person_status text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."person_id" IS NOT NULL
     AND NEW."person_id" IS DISTINCT FROM OLD."person_id"
     AND EXISTS (
       SELECT 1 FROM "user_role_grants"
       WHERE "user_id" = OLD."id" AND "scope_type" = 'ASSIGNED_PEOPLE'
         AND "scope_id" = OLD."person_id" AND "revoked_at" IS NULL) THEN
    RAISE EXCEPTION 'revoke the account''s ASSIGNED_PEOPLE grants before unlinking it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."person_id" IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."person_id" IS NOT DISTINCT FROM NEW."person_id" THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."person_id" IS NOT NULL THEN
    RAISE EXCEPTION 'an account linked to a person must be unlinked before it is linked again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'DEACTIVATED' THEN
    RAISE EXCEPTION 'a deactivated account cannot be linked to a person'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "status"::text INTO person_status FROM "persons" WHERE "id" = NEW."person_id" FOR SHARE;
  IF person_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'an account can be linked only to an active person'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
