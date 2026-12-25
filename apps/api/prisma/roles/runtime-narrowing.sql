-- B13-5 runtime narrowing, run by the MIGRATION OWNER right after `prisma migrate deploy` in the
-- run-to-completion `migrate` job (DEPLOYMENT.md §4; SECURITY-OPERATIONS.md "Database roles"):
--
--   pnpm --filter @iok/api db:runtime-narrowing      (prisma db execute --file prisma/roles/runtime-narrowing.sql)
--
-- Why: the owner role's default privileges give every table a migration creates SELECT, INSERT,
-- UPDATE, DELETE for the runtime role. For the narrowed tables below that is too much, and the API
-- is deployed right after the job, before an administrator can re-run
-- prisma/roles/database-roles.sql. This step closes that window without a superuser and without
-- psql: it revokes, from EVERY grantee other than the table's owner (PUBLIC included), every
-- table or column privilege outside the allowed set, then checks the result and fails (the job
-- ends Crashed and the API is not deployed) if anything is left. No role name appears here.
--
-- The narrowed list must match the exceptions in prisma/roles/database-roles.sql, which refuses to
-- widen a table it does not know as narrowed:
--   _prisma_migrations  nothing   (migration history: the runtime role needs no access)
--   audit_events        SELECT, INSERT (append-only; UPDATE, DELETE, TRUNCATE never granted back)
--
-- Idempotent. In the default single-role layout (development, tests, CI) nobody but the owner
-- holds privileges on these tables, so it changes nothing. It never changes data.
DO $narrow$
DECLARE
  r record;
  leftover text;
BEGIN
  FOR r IN
    WITH narrowed(relname, allowed) AS (
      VALUES ('_prisma_migrations', '{}'::text[]), ('audit_events', ARRAY['SELECT', 'INSERT']))
    SELECT DISTINCT c.oid::pg_catalog.regclass::text AS obj, a.grantee, a.privilege_type::text AS privilege
      FROM narrowed n
      JOIN pg_catalog.pg_class c
        ON c.relname OPERATOR(pg_catalog.=) n.relname
       AND c.relnamespace OPERATOR(pg_catalog.=) 'public'::pg_catalog.regnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
     WHERE a.grantee OPERATOR(pg_catalog.<>) c.relowner
       AND NOT (a.privilege_type::text OPERATOR(pg_catalog.=) ANY (n.allowed))
  LOOP
    EXECUTE pg_catalog.format('REVOKE %s ON TABLE %s FROM %s', r.privilege, r.obj,
      CASE WHEN r.grantee OPERATOR(pg_catalog.=) 0 THEN 'PUBLIC' ELSE r.grantee::pg_catalog.regrole::text END);
  END LOOP;
  -- Column-level grants on the narrowed tables: none are allowed for non-owners.
  FOR r IN
    SELECT DISTINCT c.oid::pg_catalog.regclass::text AS obj, at.attname, a.grantee, a.privilege_type::text AS privilege
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_attribute at ON at.attrelid OPERATOR(pg_catalog.=) c.oid
      CROSS JOIN LATERAL pg_catalog.aclexplode(at.attacl) a
     WHERE c.relname OPERATOR(pg_catalog.=) ANY (ARRAY['_prisma_migrations', 'audit_events'])
       AND c.relnamespace OPERATOR(pg_catalog.=) 'public'::pg_catalog.regnamespace
       AND a.grantee OPERATOR(pg_catalog.<>) c.relowner
  LOOP
    EXECUTE pg_catalog.format('REVOKE %s (%I) ON TABLE %s FROM %s', r.privilege, r.attname, r.obj,
      CASE WHEN r.grantee OPERATOR(pg_catalog.=) 0 THEN 'PUBLIC' ELSE r.grantee::pg_catalog.regrole::text END);
  END LOOP;

  -- Closing check: a grant made by another grantor (which this role cannot revoke) is left over.
  WITH narrowed(relname, allowed) AS (
    VALUES ('_prisma_migrations', '{}'::text[]), ('audit_events', ARRAY['SELECT', 'INSERT'])),
  tables AS (
    SELECT c.oid, c.relname, c.relowner, c.relacl, n.allowed
      FROM narrowed n
      JOIN pg_catalog.pg_class c
        ON c.relname OPERATOR(pg_catalog.=) n.relname
       AND c.relnamespace OPERATOR(pg_catalog.=) 'public'::pg_catalog.regnamespace),
  bad AS (
    SELECT t.relname AS obj, a.grantee, a.privilege_type::text AS privilege
      FROM tables t CROSS JOIN LATERAL pg_catalog.aclexplode(t.relacl) a
     WHERE a.grantee OPERATOR(pg_catalog.<>) t.relowner
       AND NOT (a.privilege_type::text OPERATOR(pg_catalog.=) ANY (t.allowed))
    UNION
    SELECT t.relname || '.' || at.attname, a.grantee, a.privilege_type::text
      FROM tables t
      JOIN pg_catalog.pg_attribute at ON at.attrelid OPERATOR(pg_catalog.=) t.oid
      CROSS JOIN LATERAL pg_catalog.aclexplode(at.attacl) a
     WHERE a.grantee OPERATOR(pg_catalog.<>) t.relowner)
  SELECT pg_catalog.string_agg(pg_catalog.format('%s: %s for %s', b.obj, b.privilege,
           CASE WHEN b.grantee OPERATOR(pg_catalog.=) 0 THEN 'PUBLIC' ELSE b.grantee::pg_catalog.regrole::text END), '; ')
    INTO leftover
    FROM bad b;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'runtime narrowing incomplete (grants this role cannot revoke): %', leftover
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'Run prisma/roles/database-roles.sql as the administrator before starting the API (DEPLOYMENT.md §4).';
  END IF;
END
$narrow$;
