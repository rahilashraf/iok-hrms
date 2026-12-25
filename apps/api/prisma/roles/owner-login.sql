-- Release window of the migration owner role (Owner decision R-TF3-3, 2026-12-25;
-- SECURITY-OPERATIONS.md "Migration credential isolation"; DEPLOYMENT.md §4). Run by the
-- ADMINISTRATOR (a PostgreSQL superuser, e.g. Railway's `postgres`), with psql, connected to the
-- application database. Outside a release window the owner role is NOLOGIN with no password, so
-- a copy of an earlier owner URL is useless; neither the owner role nor the runtime role can
-- change that (only a superuser can alter their LOGIN or VALID UNTIL).
--
-- Open (in one interactive psql session as the administrator):
--   \password iok_owner          (a NEW random password from the password manager; psql hashes
--                                 it before sending, so it reaches no log or history)
--   \set window open
--   \i apps/api/prisma/roles/owner-login.sql
-- or, once the password is set:
--   psql "<admin url>" -X -v ON_ERROR_STOP=1 -v window=open [-v valid_minutes=120] \
--     [-v owner_role=iok_owner] -f apps/api/prisma/roles/owner-login.sql
--
-- Close (after the release; also the emergency stop):
--   psql "<admin url>" -X -v ON_ERROR_STOP=1 -v window=close [-v owner_role=iok_owner] \
--     -f apps/api/prisma/roles/owner-login.sql
--
-- open:  refuses while the owner role can log in (an open, or expired but unclosed, window must be
--        closed first) and unless it has a password (close removes it, so a password present was
--        set after the last close: every window has a fresh password), then sets LOGIN and
--        VALID UNTIL now + valid_minutes (default 120, 5 to 480): a window that is never closed
--        still stops accepting the password when it expires.
-- close: NOLOGIN and PASSWORD NULL in one transaction, then ends every session of the owner role
--        and fails if one is left. Idempotent.
-- Both print the owner role's state (never a password). Nothing here is specific to Railway.

\set ON_ERROR_STOP on
\if :{?owner_role}
\else
  \set owner_role iok_owner
\endif
\if :{?window}
\else
  \set window ''
\endif
\if :{?valid_minutes}
\else
  \set valid_minutes 120
\endif

BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('iok_window.owner_role', :'owner_role', true),
       pg_catalog.set_config('iok_window.window', :'window', true),
       pg_catalog.set_config('iok_window.valid_minutes', :'valid_minutes', true) \g /dev/null

DO $window$
DECLARE
  owner_name text := pg_catalog.current_setting('iok_window.owner_role');
  action text := pg_catalog.current_setting('iok_window.window');
  minutes_text text := pg_catalog.current_setting('iok_window.valid_minutes');
  r record;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'run this script as a superuser (current user % is not one)', current_user;
  END IF;
  IF action NOT IN ('open', 'close') THEN
    RAISE EXCEPTION 'set -v window=open or -v window=close (got "%")', action;
  END IF;
  IF owner_name !~ '^[a-z][a-z0-9_]{2,62}$' OR owner_name ~ '^pg_' OR owner_name IN ('postgres', 'public', current_user) THEN
    RAISE EXCEPTION 'unsafe role name %', owner_name;
  END IF;
  SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin, rolpassword
    INTO r FROM pg_catalog.pg_authid WHERE rolname = owner_name;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role % does not exist (create it with prisma/roles/database-roles.sql)', owner_name;
  END IF;
  IF r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls THEN
    RAISE EXCEPTION 'role % has superuser-like attributes; re-apply prisma/roles/database-roles.sql first', owner_name;
  END IF;

  IF action = 'close' THEN
    EXECUTE pg_catalog.format('ALTER ROLE %I NOLOGIN PASSWORD NULL', owner_name);
    RETURN;
  END IF;

  IF minutes_text !~ '^[0-9]{1,3}$' OR minutes_text::int NOT BETWEEN 5 AND 480 THEN
    RAISE EXCEPTION 'valid_minutes must be a whole number from 5 to 480 (got "%")', minutes_text;
  END IF;
  IF r.rolcanlogin THEN
    RAISE EXCEPTION 'role % can already log in (a window is open or was never closed): close it first (-v window=close), set a new password, then open', owner_name;
  END IF;
  IF r.rolpassword IS NULL THEN
    RAISE EXCEPTION 'role % has no password: set a new one first (\password %), then open the window', owner_name, owner_name;
  END IF;
  IF r.rolpassword NOT LIKE 'SCRAM-SHA-256$%' THEN
    RAISE EXCEPTION 'the password of role % is not a SCRAM-SHA-256 verifier; set it again with \password (password_encryption = scram-sha-256)', owner_name;
  END IF;
  EXECUTE pg_catalog.format('ALTER ROLE %I LOGIN VALID UNTIL %L', owner_name,
    (pg_catalog.now() + pg_catalog.make_interval(mins => minutes_text::int))::text);
END
$window$;

COMMIT;

-- close: end the sessions that a NOLOGIN does not end, and fail if any is left.
SELECT :'window' = 'close' AS iok_window_closing,
       pg_catalog.set_config('iok_window.owner_role', :'owner_role', false) AS iok_window_role \gset
\if :iok_window_closing
SELECT pg_catalog.count(pg_catalog.pg_terminate_backend(pid, 5000)) AS sessions_ended
  FROM pg_catalog.pg_stat_activity WHERE usename = :'owner_role' AND pid <> pg_catalog.pg_backend_pid();
DO $sessions$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity
              WHERE usename = pg_catalog.current_setting('iok_window.owner_role')) THEN
    RAISE EXCEPTION 'a session of the owner role is still open after the window was closed';
  END IF;
END
$sessions$;
\endif

-- State (no secrets).
SELECT r.rolname AS role, r.rolcanlogin AS can_login, r.rolpassword IS NOT NULL AS has_password,
       r.rolvaliduntil AS valid_until,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity a WHERE a.usename = r.rolname) AS sessions
  FROM pg_catalog.pg_authid r
 WHERE r.rolname = :'owner_role';
