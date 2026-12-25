-- TF3 / B13-5, Owner decisions of 2026-12-25 (SECURITY-OPERATIONS.md "Database roles"): no guard
-- flag can be used by the runtime role to bypass a guard. Part 1 (R-TF3-1 option B): the
-- migration-only overrides are honoured only for the migration owner. Part 2 (below): the flags
-- that the database's own triggers set are honoured only inside that trigger chain or for the
-- migration owner.
--
-- Two guards accept a transaction-local setting that only a reviewed migration may use:
--   * access_system_role_guard()     iok.allow_system_role_change: built-in roles and their
--                                    permissions;
--   * organization_identity_guard()  iok.allow_organization_settings_change: organization and
--                                    legal-employer rows, time zone, singleton, employer status.
-- Any session can set an `iok.*` placeholder (set_config, SET LOCAL, or a role or database preset),
-- so after the role separation the runtime role could still unlock both. From this migration on
-- the flag counts only when BOTH the session user (the role that authenticated; only a superuser
-- can change it) AND the current user (changes with SET ROLE, which needs membership) are members
-- of the role that owns the guarded table:
--   pg_has_role(SESSION_USER, <table owner>, 'MEMBER') AND pg_has_role(CURRENT_USER, <table owner>, 'MEMBER')
-- Why the table owner: it is exactly the role that can already disable the trigger, drop or
-- replace the guard and alter the table, so the check grants nothing to anyone who could not
-- already bypass the guard. No role name is written into the schema: in the default single-role
-- layout (development, tests, CI: one role migrates, runs the API and owns every table) the check
-- is always true and behaviour is unchanged; in the production layout
-- (apps/api/prisma/roles/database-roles.sql: iok_owner owns every object, iok_app owns nothing
-- and is a member of no role) only the migration owner passes (and a superuser, who bypasses
-- every guard anyway). 'MEMBER' rather than 'USAGE': a role that can SET ROLE to the owner
-- already has the owner's powers, whether or not it inherits them. Both users are checked so that
-- neither a superuser session that did SET ROLE to the runtime role nor a SECURITY DEFINER
-- function owned by the owner (none exist; D-16 security_definer_count = 0) counts as the owner
-- acting for a runtime caller.
--
-- Unchanged: the settings the API itself sets at runtime (iok.allow_legal_identity_change,
-- iok.allow_age_reclassification, iok.assignment_transition_at, iok.attendance_derivation,
-- iok.attendance_reconstruction): the runtime role is the API, and these are its own boundary.
-- Error messages are unchanged; a refused migration-only flag adds a DETAIL. No table, trigger,
-- grant or data changes; five functions are replaced and none added, so the D-16 inventory stays
-- 148 and no function is SECURITY DEFINER.
--
-- Forward-only. Prisma 7 sends this file as one multi-statement query, which PostgreSQL runs as one
-- implicit transaction: everything applies or nothing does. Recovery from a failed apply:
-- `prisma migrate resolve --rolled-back` for this migration, fix the cause, deploy again. Never
-- `--applied`. Every replaced function keeps the pinned `search_path = pg_catalog, public, pg_temp`; the
-- closing block refuses to finish otherwise (the PR #57 assertion).
SET LOCAL lock_timeout = '5s';

-- Built-in roles change only through a reviewed migration run by the migration owner, which first
-- runs SELECT set_config('iok.allow_system_role_change', 'on', true);
-- Roles are never deleted (custom roles are deactivated instead).
CREATE OR REPLACE FUNCTION "access_system_role_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  target_role uuid;
  table_owner oid := (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID);
  flag_set boolean := coalesce(pg_catalog.current_setting('iok.allow_system_role_change', true), '') OPERATOR(pg_catalog.=) 'on';
  migration_ok boolean;
  refused text;
BEGIN
  migration_ok := flag_set
    AND pg_catalog.pg_has_role(SESSION_USER, table_owner, 'MEMBER')
    AND pg_catalog.pg_has_role(CURRENT_USER, table_owner, 'MEMBER');
  IF flag_set AND NOT migration_ok THEN
    refused := 'iok.allow_system_role_change is honoured only for the migration owner (the owner of the table)';
  END IF;

  IF TG_TABLE_NAME = 'roles' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'roles are never deleted; deactivate custom roles instead'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."kind" = 'SYSTEM' AND NOT migration_ok THEN
      RAISE EXCEPTION 'built-in role % can only be changed by a migration', OLD."key"
        USING ERRCODE = 'insufficient_privilege', DETAIL = coalesce(refused, '');
    END IF;
    RETURN NEW;
  END IF;

  target_role := CASE WHEN TG_OP = 'DELETE' THEN OLD."role_id" ELSE NEW."role_id" END;
  IF EXISTS (SELECT 1 FROM "roles" WHERE "id" = target_role AND "kind" = 'SYSTEM')
     AND NOT migration_ok THEN
    RAISE EXCEPTION 'permissions of built-in roles can only be changed by a migration'
      USING ERRCODE = 'insufficient_privilege', DETAIL = coalesce(refused, '');
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

-- Organization and legal-employer rows, the time zone, the singleton and the legal-employer status
-- change only through a reviewed migration run by the migration owner
-- (iok.allow_organization_settings_change). Legal names change through the Owner legal-identity
-- workflow of the API (iok.allow_legal_identity_change, a runtime setting: unchanged).
CREATE OR REPLACE FUNCTION "organization_identity_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  table_owner oid := (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID);
  settings_flag boolean := coalesce(pg_catalog.current_setting('iok.allow_organization_settings_change', true), '') OPERATOR(pg_catalog.=) 'on';
  settings_ok boolean;
  identity_ok boolean := coalesce(pg_catalog.current_setting('iok.allow_legal_identity_change', true), '') OPERATOR(pg_catalog.=) 'on';
  refused text := '';
BEGIN
  settings_ok := settings_flag
    AND pg_catalog.pg_has_role(SESSION_USER, table_owner, 'MEMBER')
    AND pg_catalog.pg_has_role(CURRENT_USER, table_owner, 'MEMBER');
  IF settings_flag AND NOT settings_ok THEN
    refused := 'iok.allow_organization_settings_change is honoured only for the migration owner (the owner of the table)';
  END IF;

  IF TG_OP = 'TRUNCATE' OR TG_OP = 'INSERT' OR TG_OP = 'DELETE' THEN
    IF NOT settings_ok THEN
      RAISE EXCEPTION '% rows are created and removed only by a reviewed migration', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege', DETAIL = refused;
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD WHEN TG_OP = 'INSERT' THEN NEW ELSE NULL END;
  END IF;

  IF TG_TABLE_NAME = 'organizations' THEN
    IF (NEW."id", NEW."singleton", NEW."timezone", NEW."created_at")
       IS DISTINCT FROM (OLD."id", OLD."singleton", OLD."timezone", OLD."created_at")
       AND NOT settings_ok THEN
      RAISE EXCEPTION 'the organization time zone and singleton change only by a reviewed migration'
        USING ERRCODE = 'insufficient_privilege', DETAIL = refused;
    END IF;
  ELSE
    IF (NEW."id", NEW."status", NEW."created_at") IS DISTINCT FROM (OLD."id", OLD."status", OLD."created_at")
       AND NOT settings_ok THEN
      RAISE EXCEPTION 'the legal employer status changes only by a reviewed migration'
        USING ERRCODE = 'insufficient_privilege', DETAIL = refused;
    END IF;
  END IF;

  IF NEW."legal_name" IS DISTINCT FROM OLD."legal_name" AND NOT identity_ok THEN
    RAISE EXCEPTION 'legal names change only through the Owner legal-identity workflow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

-- ================================================================================================
-- Flags set by the database's own triggers (Owner, 2026-12-25: no residual bypass accepted)
-- ================================================================================================
-- iok.assignment_context_writer (set by assignment_context_created / assignment_context_transition
-- before they write assignment_context_history) and iok.attendance_approval_invalidation (set to
-- the transaction id by attendance_approval_derivation_invalidation /
-- attendance_approval_exception_invalidation before they invalidate an approval). Triggers run as
-- the invoker, so a value they set can also be set by the runtime role's own session. From here on
-- the guard also requires that it is itself running inside a trigger chain
-- (pg_trigger_depth() > 1: the guard is depth 1 for a client statement, depth 2 or more below one
-- of those writer triggers), or that the migration owner is acting (as for the migration-only
-- flags: migrations and the single-role layout write these rows directly). Sound because, in the
-- committed schema (checked by guard-flag-hardening.int-spec.ts): only those four trigger
-- functions write the two tables; no trigger function runs dynamic SQL; no foreign key cascades
-- into them; there are no rules; the runtime role cannot create triggers, rules or functions.
-- Messages are unchanged.
CREATE OR REPLACE FUNCTION "assignment_context_history_insert_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  -- The writer flag counts only inside the database's own trigger chain (pg_trigger_depth() > 1:
  -- this guard fires below assignment_context_created/_transition) or for the migration owner
  -- (migrations and the single-role layout write history directly). A client statement of the
  -- runtime role always runs this guard at depth 1.
  IF coalesce(current_setting('iok.assignment_context_writer', true), '') <> 'on'
     OR NOT (pg_catalog.pg_trigger_depth() > 1
             OR (pg_catalog.pg_has_role(SESSION_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID), 'MEMBER')
          AND pg_catalog.pg_has_role(CURRENT_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID), 'MEMBER'))) THEN
    RAISE EXCEPTION 'assignment context history is written only by assignment changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION "assignment_context_history_update_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  -- The writer flag counts only inside the database's own trigger chain (pg_trigger_depth() > 1:
  -- this guard fires below assignment_context_created/_transition) or for the migration owner
  -- (migrations and the single-role layout write history directly). A client statement of the
  -- runtime role always runs this guard at depth 1.
  IF coalesce(current_setting('iok.assignment_context_writer', true), '') <> 'on'
     OR NOT (pg_catalog.pg_trigger_depth() > 1
             OR (pg_catalog.pg_has_role(SESSION_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID), 'MEMBER')
          AND pg_catalog.pg_has_role(CURRENT_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID), 'MEMBER'))) THEN
    RAISE EXCEPTION 'assignment context history is immutable; only assignment changes close the current interval'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF ROW(NEW."id", NEW."assignment_id", NEW."person_id", NEW."position_id", NEW."program_id",
         NEW."valid_from", NEW."reliable", NEW."provenance", NEW."source_revision_id", NEW."recorded_at")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."assignment_id", OLD."person_id", OLD."position_id", OLD."program_id",
         OLD."valid_from", OLD."reliable", OLD."provenance", OLD."source_revision_id", OLD."recorded_at")
     OR OLD."valid_to" IS NOT NULL OR NEW."valid_to" IS NULL THEN
    RAISE EXCEPTION 'assignment context history is immutable; only the current interval is closed, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION "attendance_approval_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
  d record;
  decision boolean;
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'attendance approvals are never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The guard reads after the Person lock: only READ COMMITTED gives a snapshot after the wait.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'attendance approvals are written at READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;

  IF TG_OP = 'INSERT' THEN
    IF NEW."version" <> 1 OR NEW."status" NOT IN ('APPROVED', 'REJECTED') THEN
      RAISE EXCEPTION 'an approval row is created by its first decision' USING ERRCODE = 'check_violation';
    END IF;
    decision := true;
  ELSE
    IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
       OR NEW."assignment_id" <> OLD."assignment_id" OR NEW."created_at" <> OLD."created_at" THEN
      RAISE EXCEPTION 'an approval''s subject never changes' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."version" <> OLD."version" + 1 THEN
      RAISE EXCEPTION 'every approval change advances its version by one' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'PENDING' AND NEW."status" IN ('APPROVED', 'REJECTED') THEN
      decision := true;
    ELSIF OLD."status" IN ('APPROVED', 'REJECTED') AND NEW."status" = 'PENDING' THEN
      decision := false;
      IF NEW."last_action" = 'INVALIDATED' THEN
        -- Only the invalidation triggers (this guard then fires at pg_trigger_depth() > 1) or the
        -- migration owner; a client statement of the runtime role runs it at depth 1.
        IF coalesce(current_setting('iok.attendance_approval_invalidation', true), '') <> pg_current_xact_id()::text
           OR NOT (pg_catalog.pg_trigger_depth() > 1
                   OR (pg_catalog.pg_has_role(SESSION_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID), 'MEMBER')
                       AND pg_catalog.pg_has_role(CURRENT_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) TG_RELID), 'MEMBER'))) THEN
          RAISE EXCEPTION 'approvals are invalidated only by the database' USING ERRCODE = 'insufficient_privilege';
        END IF;
      ELSIF NEW."last_action" = 'REOPENED' THEN
        IF attendance_account_ever_linked(NEW."last_actor_id", NEW."person_id") THEN
          RAISE EXCEPTION 'SELF_APPROVAL: an account linked to the Person cannot reopen its attendance'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
      END IF;
    ELSE
      RAISE EXCEPTION 'approval transition % -> % is not allowed', OLD."status", NEW."status"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF decision THEN
    -- Never one's own attendance, by any current, earlier or unattributable link (no override).
    IF attendance_account_ever_linked(NEW."decided_by_id", NEW."person_id") THEN
      RAISE EXCEPTION 'SELF_APPROVAL: an account linked to the Person cannot decide its attendance'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- P4-D32: volunteer assignments are approved only in Phase 5.
    IF EXISTS (SELECT 1 FROM "assignments" a JOIN "engagements" g ON g."id" = a."engagement_id"
               WHERE a."id" = NEW."assignment_id" AND g."kind" = 'VOLUNTEER') THEN
      RAISE EXCEPTION 'ATTENDANCE_NOT_APPROVABLE: volunteer service is approved in Phase 5'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The decision is bound to the current, complete (FULL) derivation of the assignment-day.
    SELECT da."derivation_state", da."derivation_hash", da."derivation_version" INTO d
      FROM "attendance_day_assignments" da
     WHERE da."person_id" = NEW."person_id" AND da."local_date" = NEW."local_date"
       AND da."assignment_id" = NEW."assignment_id";
    IF NOT FOUND OR d."derivation_state" <> 'FULL' THEN
      RAISE EXCEPTION 'ATTENDANCE_NOT_APPROVABLE: the assignment-day has no complete derivation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF d."derivation_hash" IS DISTINCT FROM NEW."derivation_hash"
       OR d."derivation_version" IS DISTINCT FROM NEW."derivation_version" THEN
      RAISE EXCEPTION 'ATTENDANCE_CHANGED: the decision is not bound to the current derivation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF attendance_approval_recompute_pending(NEW."person_id", NEW."local_date") THEN
      RAISE EXCEPTION 'ATTENDANCE_RECOMPUTE_PENDING: the Person-day is waiting for recomputation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" = 'APPROVED' THEN
      IF cardinality(attendance_approval_blocker_ids(NEW."person_id", NEW."local_date", NEW."assignment_id")) > 0 THEN
        RAISE EXCEPTION 'BLOCKING_EXCEPTIONS: the assignment-day has open approval-blocking exceptions'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."separation_override_reason" IS NULL
         AND attendance_approval_authored(NEW."decided_by_id", NEW."person_id", NEW."local_date") THEN
        RAISE EXCEPTION 'SEPARATION_OF_DUTIES: the approver recorded evidence in this derivation'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- ================================================================================================
-- Closing assertion: every application function carries exactly the search_path pin (PR #57)
-- ================================================================================================
DO $$
DECLARE
  missing text;
BEGIN
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                                                 pg_catalog.pg_get_function_identity_arguments(p.oid)),
                               ', ' ORDER BY n.nspname, p.proname)
    INTO missing
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE p.prokind OPERATOR(pg_catalog.=) ANY (ARRAY['f', 'p']::pg_catalog."char"[])
     AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
     AND pg_catalog.left(n.nspname::pg_catalog.text, 3) OPERATOR(pg_catalog.<>) 'pg_'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) p.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
     AND NOT coalesce(p.proconfig OPERATOR(pg_catalog.=)
                      ARRAY['search_path=pg_catalog, public, pg_temp']::pg_catalog.text[], false);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'application functions without exactly the required search_path pin: %', missing
      USING ERRCODE = 'invalid_function_definition',
            HINT = 'The database differs from the committed migrations. Investigate before deploying (DEPLOYMENT.md, function search_path check).';
  END IF;
END $$;
