-- B13-5 database role separation (SECURITY-OPERATIONS.md "Database roles"; DEPLOYMENT.md §4 and
-- checklist D-14). Run by an ADMINISTRATOR (a PostgreSQL superuser, e.g. Railway's `postgres`),
-- with psql, connected to the application database:
--
--   psql "<admin url of the application database>" -X -v ON_ERROR_STOP=1 \
--     [-v owner_role=iok_owner] [-v app_role=iok_app] [-v owner_window=closed|open] \
--     -f apps/api/prisma/roles/database-roles.sql
--
-- Idempotent: run it before the first migration (it creates the roles and the default
-- privileges), again right after the first `prisma migrate deploy` (it then sees
-- `_prisma_migrations` and `audit_events` and narrows them), and after every later migration or
-- restore. Every run converges the database to the same state, in one transaction: everything
-- applies or nothing does, and the closing assertions roll the whole run back on any deviation.
--
-- What it does:
-- 1. Creates `owner_role` (migrations only) and `app_role` (the API's DATABASE_URL) if they are
--    missing, both WITHOUT a password: the runtime role as LOGIN (the operator sets its password
--    interactively, `\password iok_app`), the owner role as NOLOGIN (Owner decision R-TF3-3,
--    2026-12-25: it can sign in only during a release window that an administrator opens with
--    prisma/roles/owner-login.sql). For existing roles it never touches LOGIN or the password; it
--    only removes dangerous attributes.
-- 2. Makes `owner_role` the owner of the `public` schema and of every application object in it
--    (tables, views, sequences, types, functions, `_prisma_migrations` included). Extension
--    members are left with their extension.
-- 3. Gives `app_role` exactly: CONNECT on the database; USAGE on `public`; SELECT, INSERT,
--    UPDATE, DELETE on application tables (SELECT only on views); USAGE, SELECT on sequences;
--    EXECUTE on application functions. Two narrower exceptions: `audit_events` SELECT, INSERT
--    only (its UPDATE, DELETE, TRUNCATE were revoked by migration 20261103120000_audit_events
--    and are never granted back) and `_prisma_migrations` nothing. No TRUNCATE, REFERENCES,
--    TRIGGER, MAINTAIN, CREATE, grant option, ownership or role membership.
-- 4. Sets ALTER DEFAULT PRIVILEGES FOR ROLE owner_role IN SCHEMA public, so that objects created
--    by later migrations get the runtime privileges (tables: SELECT, INSERT, UPDATE, DELETE;
--    sequences: USAGE, SELECT; functions: EXECUTE). A later append-only table therefore relies on
--    its triggers until this script is re-run and the exceptions above are extended.
-- 5. Revokes CREATE on `public` from PUBLIC (PostgreSQL 15+ already does; older servers do not).
-- 6. Revokes TEMPORARY on the database from PUBLIC and from both roles (Owner decision R-TF3-2,
--    2026-12-25): neither the API, `prisma migrate deploy`, `prisma migrate status`, the D-15/D-16
--    checks, `pg_dump` nor `pg_restore` creates temporary tables, so no role is granted TEMP. The
--    administrator (a superuser) is not affected.
-- 7. Revokes CONNECT on the database from PUBLIC (Owner decision N8, 2026-12-25). Only the two
--    roles (explicit grants above) and superusers can connect; an explicit grant to any other
--    role (for example a provider's read-only user) is left as it is.
-- 8. Owner login window (Owner decision R-TF3-3, 2026-12-25). With `owner_window=closed` (the
--    default; every run outside a release window) the closing checks also require the owner role
--    to be NOLOGIN with no password, so an owner left able to sign in after a release fails this
--    script (and D-14). `owner_window=open` skips only that check, for a run during an open
--    window (a restore, a disposable test database).
--
-- It never prints, sets or reads a password and never changes data. Nothing here is specific to
-- Railway. It refuses (and changes nothing) when run by a non-superuser, when a role name is
-- unsafe, when either role is a superuser-like, a member of another role or has members, when a
-- role or the database presets a guard-bypass setting (`session_replication_role`, `iok.*`,
-- `default_transaction_isolation` above READ COMMITTED), or when the runtime role holds a partial
-- set of privileges on a table this script does not know as narrowed (a later migration narrowed
-- it: add the table to the narrowed list here AND in prisma/roles/runtime-narrowing.sql instead
-- of letting a re-run widen it again).
--
-- The narrowed tables (`_prisma_migrations`, `audit_events`) are ALSO narrowed by the owner-run
-- prisma/roles/runtime-narrowing.sql in the release's migration job, so that a migration's default
-- privileges never reach the running API before this script is re-run (DEPLOYMENT.md §4).
--
-- From migration 20261225120000_guard_flag_hardening on, the migration-only guard flags
-- (`iok.allow_system_role_change`, `iok.allow_organization_settings_change`) are honoured only for
-- the owner of the guarded table (R-TF3-1 option B), and the trigger-set flags
-- (`iok.assignment_context_writer`, `iok.attendance_approval_invalidation`) only inside their
-- trigger chain or for that owner. Both rely on the runtime role owning nothing, being a member of
-- no role and the owner role having no members, as checked here.

\set ON_ERROR_STOP on
\if :{?owner_role}
\else
  \set owner_role iok_owner
\endif
\if :{?app_role}
\else
  \set app_role iok_app
\endif
\if :{?owner_window}
\else
  \set owner_window closed
\endif

BEGIN;
-- Catalogue-only resolution for this administrator session: no object in `public` (owned by a
-- less trusted role) can capture a name, function or operator used below.
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('iok_roles.owner_role', :'owner_role', true),
       pg_catalog.set_config('iok_roles.app_role', :'app_role', true),
       pg_catalog.set_config('iok_roles.owner_window', :'owner_window', true) \g /dev/null

-- 1. Preconditions and roles -------------------------------------------------------------------
DO $roles$
DECLARE
  owner_name text := pg_catalog.current_setting('iok_roles.owner_role');
  app_name text := pg_catalog.current_setting('iok_roles.app_role');
  name text;
  r record;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'run this script as a superuser (current user % is not one)', current_user;
  END IF;
  FOREACH name IN ARRAY ARRAY[owner_name, app_name] LOOP
    IF name !~ '^[a-z][a-z0-9_]{2,62}$' OR name ~ '^pg_' OR name IN ('postgres', 'public', current_user) THEN
      RAISE EXCEPTION 'unsafe role name %', name;
    END IF;
  END LOOP;
  IF owner_name = app_name THEN
    RAISE EXCEPTION 'the owner and runtime roles must differ';
  END IF;
  IF pg_catalog.current_setting('iok_roles.owner_window') NOT IN ('closed', 'open') THEN
    RAISE EXCEPTION 'owner_window must be closed or open, not %', pg_catalog.current_setting('iok_roles.owner_window');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = owner_name) THEN
    EXECUTE pg_catalog.format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL', owner_name);
    RAISE NOTICE 'created role % (NOLOGIN, no password: it signs in only during a release window, prisma/roles/owner-login.sql)', owner_name;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app_name) THEN
    EXECUTE pg_catalog.format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL', app_name);
    RAISE NOTICE 'created role % (no password: set one with \password %)', app_name, app_name;
  END IF;
  -- Existing roles: LOGIN and the password are left as they are.
  EXECUTE pg_catalog.format('ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', owner_name);
  EXECUTE pg_catalog.format('ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', app_name);

  -- No role membership in either direction, towards any other role (pg_* roles included) or from
  -- any other role: membership would carry ownership or privileges the runtime role must not have,
  -- and a member of the owner role passes the migration-only guard flags (R-TF3-1).
  FOR r IN
    SELECT g.rolname AS grp, m.rolname AS mem
      FROM pg_catalog.pg_auth_members a
      JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
      JOIN pg_catalog.pg_roles m ON m.oid = a.member
     WHERE m.rolname IN (owner_name, app_name) OR g.rolname IN (owner_name, app_name)
     ORDER BY 1, 2
  LOOP
    RAISE EXCEPTION 'role % is a member of role %; remove the membership first (REVOKE % FROM %)', r.mem, r.grp, r.grp, r.mem;
  END LOOP;

  -- Guard-bypass presets for either role or for this database (any role) are refused.
  FOR r IN
    SELECT coalesce(ro.rolname, '(every role)') AS who, s_setting.setting
      FROM pg_catalog.pg_db_role_setting s
      LEFT JOIN pg_catalog.pg_roles ro ON ro.oid = s.setrole
      CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS s_setting(setting)
     WHERE (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()))
       AND (s.setrole = 0 OR ro.rolname IN (owner_name, app_name))
       AND (s_setting.setting ~* '^(session_replication_role|iok\.)'
            OR s_setting.setting ~* '^default_transaction_isolation=(repeatable|serializable)')
  LOOP
    RAISE EXCEPTION 'a preset setting (%) applies to %; remove it before applying the roles', pg_catalog.split_part(r.setting, '=', 1), r.who;
  END LOOP;
END
$roles$;

-- 2. Ownership: the owner role owns the schema and every application object ----------------------
DO $ownership$
DECLARE
  owner_name text := pg_catalog.current_setting('iok_roles.owner_role');
  owner_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = owner_name);
  r record;
BEGIN
  IF (SELECT nspowner FROM pg_catalog.pg_namespace WHERE nspname = 'public') <> owner_oid THEN
    EXECUTE pg_catalog.format('ALTER SCHEMA public OWNER TO %I', owner_name);
  END IF;
  -- Tables first (their indexes, row types and owned or identity sequences follow them), then
  -- views, then any remaining sequence.
  FOR r IN
    SELECT c.oid::pg_catalog.regclass AS obj, c.relkind
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace
       AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
       AND c.relowner <> owner_oid
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.relkind NOT IN ('r', 'p', 'f'), c.oid
  LOOP
    EXECUTE pg_catalog.format('ALTER %s %s OWNER TO %I',
      CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
      r.obj, owner_name);
  END LOOP;
  FOR r IN
    SELECT c.oid::pg_catalog.regclass AS obj
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind = 'S' AND c.relowner <> owner_oid
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE pg_catalog.format('ALTER SEQUENCE %s OWNER TO %I', r.obj, owner_name);
  END LOOP;
  -- Standalone types (enums, domains, ranges, composite types); array types follow them.
  FOR r IN
    SELECT t.oid::pg_catalog.regtype AS obj, t.typtype
      FROM pg_catalog.pg_type t
     WHERE t.typnamespace = 'public'::pg_catalog.regnamespace AND t.typowner <> owner_oid
       AND t.typtype IN ('e', 'd', 'r', 'c', 'b')
       AND NOT (t.typtype = 'c' AND (SELECT relkind FROM pg_catalog.pg_class WHERE oid = t.typrelid) <> 'c')
       AND NOT (t.typtype = 'b' AND t.typelem <> 0)
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_type'::pg_catalog.regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE pg_catalog.format('ALTER %s %s OWNER TO %I', CASE r.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, r.obj, owner_name);
  END LOOP;
  FOR r IN
    SELECT p.oid::pg_catalog.regprocedure AS obj
      FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::pg_catalog.regnamespace AND p.proowner <> owner_oid
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE pg_catalog.format('ALTER ROUTINE %s OWNER TO %I', r.obj, owner_name);
  END LOOP;
END
$ownership$;

-- 3. Privileges on existing objects --------------------------------------------------------------
DO $privileges$
DECLARE
  owner_name text := pg_catalog.current_setting('iok_roles.owner_role');
  app_name text := pg_catalog.current_setting('iok_roles.app_role');
  app_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = app_name);
  db text := pg_catalog.current_database();
  r record;
BEGIN
  -- Never widen a table that a later migration narrowed (review S2): the runtime role holding some
  -- but not all of its usual privileges on a table not in the narrowed list stops the run. No
  -- privileges at all (a new restore) and more than the usual set are both normal and converge.
  FOR r IN
    SELECT c.oid::pg_catalog.regclass AS obj, c.relkind,
           pg_catalog.array_agg(a.privilege_type::text ORDER BY a.privilege_type) AS held
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
       AND c.relname NOT IN ('_prisma_migrations', 'audit_events')
       AND a.grantee = app_oid
     GROUP BY c.oid, c.relkind
  LOOP
    IF NOT (r.held @> CASE WHEN r.relkind IN ('v', 'm') THEN ARRAY['SELECT']
                           ELSE ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] END) THEN
      RAISE EXCEPTION '% holds only % on %, which this script does not list as narrowed; add the table to the narrowed lists (here and prisma/roles/runtime-narrowing.sql) instead of widening it',
        app_name, r.held, r.obj;
    END IF;
  END LOOP;

  -- Database: the runtime role may only connect. The owner role may also create (trusted
  -- extensions in migrations, e.g. citext and btree_gist on a fresh database, need it).
  EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM %I', db, app_name);
  EXECUTE pg_catalog.format('GRANT CONNECT ON DATABASE %I TO %I', db, app_name);
  EXECUTE pg_catalog.format('GRANT CONNECT, CREATE ON DATABASE %I TO %I', db, owner_name);
  -- R-TF3-2: no temporary tables for anyone but the administrator.
  EXECUTE pg_catalog.format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', db);
  EXECUTE pg_catalog.format('REVOKE TEMPORARY ON DATABASE %I FROM %I', db, owner_name);
  -- N8: only roles with an explicit grant (and superusers) connect to the application database.
  EXECUTE pg_catalog.format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', db);
  -- Schema: usage only; nobody but the owner creates objects in it.
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA public FROM %I', app_name);
  EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA public TO %I', app_name);

  -- Relations: first remove whatever the runtime role holds (table and column level), then grant
  -- exactly the intended set. Only objects whose ACL names the role are revoked, so no ACL is
  -- materialised needlessly.
  FOR r IN
    SELECT c.oid::pg_catalog.regclass AS obj, c.relkind
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
       AND (EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee = app_oid)
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute at, pg_catalog.aclexplode(at.attacl) a
                        WHERE at.attrelid = c.oid AND a.grantee = app_oid))
  LOOP
    IF r.relkind = 'S' THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON SEQUENCE %s FROM %I', r.obj, app_name);
    ELSE
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %s FROM %I', r.obj, app_name);
      -- Column-level grants survive a table-level REVOKE ALL only for named columns (a table
      -- without columns has none).
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute at WHERE at.attrelid = r.obj AND at.attnum > 0 AND NOT at.attisdropped) THEN
        EXECUTE (SELECT pg_catalog.format('REVOKE ALL (%s) ON TABLE %s FROM %I',
                          pg_catalog.string_agg(pg_catalog.quote_ident(at.attname), ', '), r.obj, app_name)
                   FROM pg_catalog.pg_attribute at WHERE at.attrelid = r.obj AND at.attnum > 0 AND NOT at.attisdropped);
      END IF;
    END IF;
  END LOOP;
  FOR r IN
    SELECT c.oid::pg_catalog.regclass AS obj, c.relname, c.relkind
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    IF r.relname = '_prisma_migrations' THEN
      CONTINUE; -- migration history: the runtime role needs nothing
    ELSIF r.relkind = 'S' THEN
      EXECUTE pg_catalog.format('GRANT USAGE, SELECT ON SEQUENCE %s TO %I', r.obj, app_name);
    ELSIF r.relkind IN ('v', 'm') THEN
      EXECUTE pg_catalog.format('GRANT SELECT ON TABLE %s TO %I', r.obj, app_name);
    ELSIF r.relname = 'audit_events' THEN
      EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE %s TO %I', r.obj, app_name);
    ELSE
      EXECUTE pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s TO %I', r.obj, app_name);
    END IF;
  END LOOP;

  -- Application functions (extension members keep their own ACLs; PUBLIC can execute them).
  FOR r IN
    SELECT p.oid::pg_catalog.regprocedure AS obj
      FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::pg_catalog.regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                        WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p2, pg_catalog.aclexplode(p2.proacl) a WHERE p2.oid = r.obj AND a.grantee = app_oid) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON ROUTINE %s FROM %I', r.obj, app_name);
    END IF;
    EXECUTE pg_catalog.format('GRANT EXECUTE ON ROUTINE %s TO %I', r.obj, app_name);
  END LOOP;

  -- 4. Default privileges for objects that later migrations create as the owner role. Reset
  -- first (schema-specific and global entries), then grant.
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TYPES FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SCHEMAS FROM %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', owner_name, app_name);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO %I', owner_name, app_name);
END
$privileges$;

-- 5. Closing assertions: any deviation rolls the whole run back -----------------------------------
DO $verify$
DECLARE
  owner_name text := pg_catalog.current_setting('iok_roles.owner_role');
  app_name text := pg_catalog.current_setting('iok_roles.app_role');
  owner_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = owner_name);
  app_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = app_name);
  db text := pg_catalog.current_database();
  privs text[] := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  problems text[] := '{}';
  r record;
  p text;
  expected text[];
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    privs := pg_catalog.array_append(privs, 'MAINTAIN');
  END IF;
  -- Role attributes and memberships.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE oid IN (owner_oid, app_oid)
              AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    problems := pg_catalog.array_append(problems, 'a role has SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member IN (owner_oid, app_oid) OR roleid IN (owner_oid, app_oid)) THEN
    problems := pg_catalog.array_append(problems, 'a role is a member of another role or has members');
  END IF;
  -- The runtime role owns nothing, in any database (shared dependency records).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend
              WHERE refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND refobjid = app_oid AND deptype = 'o') THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('%s owns objects', app_name));
  END IF;
  -- Every application object in public belongs to the owner role.
  FOR r IN
    SELECT pg_catalog.format('relation %s', c.oid::pg_catalog.regclass) AS obj FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relowner <> owner_oid
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL
    SELECT pg_catalog.format('function %s', p.oid::pg_catalog.regprocedure) FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::pg_catalog.regnamespace AND p.proowner <> owner_oid
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT pg_catalog.format('type %s', t.oid::pg_catalog.regtype) FROM pg_catalog.pg_type t
     WHERE t.typnamespace = 'public'::pg_catalog.regnamespace AND t.typowner <> owner_oid
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_type'::pg_catalog.regclass
                        AND d.objid IN (t.oid, t.typelem) AND d.deptype = 'e')
    UNION ALL
    SELECT 'schema public' WHERE (SELECT nspowner FROM pg_catalog.pg_namespace WHERE nspname = 'public') <> owner_oid
  LOOP
    problems := pg_catalog.array_append(problems, (r.obj || ' is not owned by ' || owner_name));
  END LOOP;
  -- Database and schema.
  IF pg_catalog.has_database_privilege(app_oid, db, 'CREATE') THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('%s can CREATE in the database', app_name));
  END IF;
  IF pg_catalog.has_database_privilege(app_oid, db, 'TEMPORARY') OR pg_catalog.has_database_privilege(owner_oid, db, 'TEMPORARY')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
                 WHERE d.datname = db AND a.grantee = 0 AND a.privilege_type = 'TEMPORARY')
     OR (SELECT d.datacl IS NULL FROM pg_catalog.pg_database d WHERE d.datname = db) THEN
    problems := pg_catalog.array_append(problems, 'PUBLIC, the owner role or the runtime role can create TEMPORARY tables (R-TF3-2)');
  END IF;
  IF NOT pg_catalog.has_database_privilege(app_oid, db, 'CONNECT') THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('%s cannot CONNECT', app_name));
  END IF;
  IF NOT pg_catalog.has_database_privilege(owner_oid, db, 'CONNECT') THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('%s cannot CONNECT', owner_name));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
              WHERE d.datname = db AND a.grantee = 0 AND a.privilege_type = 'CONNECT') THEN
    problems := pg_catalog.array_append(problems, 'PUBLIC can CONNECT to the database (N8)');
  END IF;
  -- R-TF3-3: outside a release window the owner role cannot sign in and has no password.
  IF pg_catalog.current_setting('iok_roles.owner_window') = 'closed'
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_authid WHERE oid = owner_oid AND (rolcanlogin OR rolpassword IS NOT NULL)) THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format(
      '%s can log in or has a password outside a release window (close the window: prisma/roles/owner-login.sql -v window=close)', owner_name));
  END IF;
  IF pg_catalog.has_schema_privilege(app_oid, 'public', 'CREATE')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
                 WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE') THEN
    problems := pg_catalog.array_append(problems, 'PUBLIC or the runtime role can CREATE in schema public');
  END IF;
  -- Exact table privileges, without grant option, no column-level grants.
  FOR r IN
    SELECT c.oid, c.oid::pg_catalog.regclass AS obj, c.relname, c.relkind FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    expected := CASE
      WHEN r.relname = '_prisma_migrations' THEN '{}'::text[]
      WHEN r.relname = 'audit_events' THEN ARRAY['SELECT', 'INSERT']
      WHEN r.relkind IN ('v', 'm') THEN ARRAY['SELECT']
      ELSE ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] END;
    FOREACH p IN ARRAY privs LOOP
      IF pg_catalog.has_table_privilege(app_oid, r.oid, p) <> (p = ANY (expected)) THEN
        problems := pg_catalog.array_append(problems, pg_catalog.format('%s: %s %s', r.obj, CASE WHEN p = ANY (expected) THEN 'lacks' ELSE 'has' END, p));
      END IF;
      IF pg_catalog.has_table_privilege(app_oid, r.oid, p || ' WITH GRANT OPTION') THEN
        problems := pg_catalog.array_append(problems, pg_catalog.format('%s: %s WITH GRANT OPTION', r.obj, p));
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute at, pg_catalog.aclexplode(at.attacl) a
                WHERE at.attrelid = r.oid AND a.grantee IN (0, app_oid)) THEN
      problems := pg_catalog.array_append(problems, pg_catalog.format('%s: column-level grant to %s or PUBLIC', r.obj, app_name));
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
              WHERE c.oid = pg_catalog.to_regclass('public.audit_events') AND a.grantee = 0
                AND a.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE')) THEN
    problems := pg_catalog.array_append(problems, 'audit_events: UPDATE, DELETE or TRUNCATE granted to PUBLIC');
  END IF;
  FOR r IN
    SELECT c.oid, c.oid::pg_catalog.regclass AS obj FROM pg_catalog.pg_class c
     WHERE c.relnamespace = 'public'::pg_catalog.regnamespace AND c.relkind = 'S'
  LOOP
    IF NOT (pg_catalog.has_sequence_privilege(app_oid, r.oid, 'USAGE') AND pg_catalog.has_sequence_privilege(app_oid, r.oid, 'SELECT'))
       OR pg_catalog.has_sequence_privilege(app_oid, r.oid, 'UPDATE') THEN
      problems := pg_catalog.array_append(problems, pg_catalog.format('%s: sequence privileges are not exactly USAGE, SELECT', r.obj));
    END IF;
  END LOOP;
  FOR r IN
    SELECT p.oid, p.oid::pg_catalog.regprocedure AS obj FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::pg_catalog.regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF NOT pg_catalog.has_function_privilege(app_oid, r.oid, 'EXECUTE') THEN
      problems := pg_catalog.array_append(problems, pg_catalog.format('%s: no EXECUTE', r.obj));
    END IF;
  END LOOP;
  -- Default privileges: exactly the three intended entries name the runtime role.
  SELECT pg_catalog.array_agg(e.entry ORDER BY e.entry COLLATE "C") INTO expected
    FROM (SELECT pg_catalog.format('%s %s %s', CASE WHEN d.defaclnamespace = 0 THEN '(all schemas)'
                                     ELSE d.defaclnamespace::pg_catalog.regnamespace::text END,
                                   d.defaclobjtype, a.privilege_type) AS entry
            FROM pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
           WHERE d.defaclrole = owner_oid AND a.grantee = app_oid) e;
  IF expected IS DISTINCT FROM ARRAY['public S SELECT', 'public S USAGE', 'public f EXECUTE', 'public r DELETE',
                                     'public r INSERT', 'public r SELECT', 'public r UPDATE'] THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('unexpected default privileges for %s: %s', app_name, expected));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
              WHERE d.defaclrole = owner_oid AND a.grantee <> app_oid AND a.grantee <> owner_oid) THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('default privileges of %s grant to another role or PUBLIC', owner_name));
  END IF;
  IF pg_catalog.cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'role separation check failed (nothing applied): %', pg_catalog.array_to_string(problems, '; ');
  END IF;
END
$verify$;

COMMIT;

-- Summary (no secrets): what the runtime role can do, per privilege, and the role attributes.
SELECT r.rolname AS role, r.rolcanlogin AS can_login, r.rolpassword IS NOT NULL AS has_password,
       r.rolvaliduntil AS valid_until, r.rolsuper AS superuser, r.rolinherit AS inherit,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_shdepend s
         WHERE s.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND s.refobjid = r.oid AND s.deptype = 'o') AS owned_objects
  FROM pg_catalog.pg_authid r
 WHERE r.rolname IN (:'owner_role', :'app_role')
 ORDER BY r.rolname;
