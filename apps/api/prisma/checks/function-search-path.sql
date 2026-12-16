-- Read-only deployment and drift check for migration 20261208130000_function_search_path_hardening
-- (OPEN-DECISIONS §0u; DEPLOYMENT.md "Function search_path check", checklist D-16).
-- Prisma does not model function configuration, so `prisma migrate status` and `migrate diff` stay
-- clean when a function loses its pinned search_path (for example after a CREATE OR REPLACE
-- FUNCTION without the SET clause, or ALTER FUNCTION ... RESET). Verify it directly in PostgreSQL.
--
-- Application functions: every function or procedure outside the system schemas that is not part
-- of an extension. Each must carry exactly one setting, the pinned search_path; any other setting
-- (for example a guard's bypass flag attached with ALTER FUNCTION ... SET) is reported too.
-- Every operator and function below is schema-qualified, so the result does not depend on the
-- search_path of the session that runs it. This is a configuration check, not tamper detection:
-- a replaced body that keeps the pin is not detected.
--
-- Expected (every committed migration through 20261216130000_attendance_allocation_decisions:
-- the hardening's 116, 16 pinned functions of 20261209120000_attendance_session_replacement, 8 of
-- the approvals, 5 of the recalculations and 3 of the allocation decisions):
--   application_functions = 148, unpinned_count = 0, security_definer_count = 0,
--   other_application_objects = {} (no application operators, aggregates, window functions or casts),
--   extension_members = 'btree_gist 1.7: 188 functions, 264 members; citext 1.6: 47 functions, 89 members; plpgsql 1.0: 3 functions, 4 members'.
-- Anything else: stop; do not start the API. A later migration that adds functions or changes an
-- extension updates these expectations in the same change (DB-FUNCTION-HARDENING-NOTES.md §4).
WITH app AS (
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                           pg_catalog.pg_get_function_identity_arguments(p.oid)) AS signature,
         p.proconfig,
         p.prosecdef
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE p.prokind OPERATOR(pg_catalog.=) ANY (ARRAY['f', 'p']::pg_catalog."char"[])
     AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
     AND pg_catalog.left(n.nspname::pg_catalog.text, 3) OPERATOR(pg_catalog.<>) 'pg_'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) p.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
),
unpinned AS (
  SELECT signature FROM app
   WHERE NOT coalesce(proconfig OPERATOR(pg_catalog.=)
                      ARRAY['search_path=pg_catalog, public, pg_temp']::pg_catalog.text[], false)
),
-- Overloads that could take precedence over built-ins for closely matching argument types, and
-- objects a SET clause cannot pin. None is created by the committed migrations.
other AS (
  SELECT pg_catalog.format('operator %I.%s(%s, %s)', n.nspname, o.oprname,
                         o.oprleft::pg_catalog.regtype, o.oprright::pg_catalog.regtype) AS object
    FROM pg_catalog.pg_operator o
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) o.oprnamespace
   WHERE n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
     AND pg_catalog.left(n.nspname::pg_catalog.text, 3) OPERATOR(pg_catalog.<>) 'pg_'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_operator'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) o.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
  UNION ALL
  SELECT pg_catalog.format('aggregate or window function %I.%I(%s)', n.nspname, p.proname,
                         pg_catalog.pg_get_function_identity_arguments(p.oid))
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE p.prokind OPERATOR(pg_catalog.=) ANY (ARRAY['a', 'w']::pg_catalog."char"[])
     AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
     AND pg_catalog.left(n.nspname::pg_catalog.text, 3) OPERATOR(pg_catalog.<>) 'pg_'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) p.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
  UNION ALL
  SELECT pg_catalog.format('cast (%s AS %s)', c.castsource::pg_catalog.regtype, c.casttarget::pg_catalog.regtype)
    FROM pg_catalog.pg_cast c
   WHERE c.oid OPERATOR(pg_catalog.>=) 16384::pg_catalog.oid
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_cast'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) c.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
),
-- Extension members are excluded above. Their counts, per extension, for functions and for every
-- member object (operators and casts included), expose an object hidden in an extension.
extension_members AS (
  SELECT pg_catalog.format('%s %s: %s functions, %s members', e.extname, e.extversion,
           pg_catalog.count(*) FILTER (
             WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass),
           pg_catalog.count(*)) AS entry
    FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_extension e ON e.oid OPERATOR(pg_catalog.=) d.refobjid
   WHERE d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass
     AND d.deptype OPERATOR(pg_catalog.=) 'e'
   GROUP BY e.extname, e.extversion
)
SELECT
  (SELECT pg_catalog.count(*) FROM app) AS application_functions,
  (SELECT pg_catalog.count(*) FROM unpinned) AS unpinned_count,
  (SELECT coalesce(pg_catalog.array_agg(signature ORDER BY signature), '{}') FROM unpinned) AS unpinned,
  (SELECT pg_catalog.count(*) FROM app WHERE prosecdef) AS security_definer_count,
  (SELECT coalesce(pg_catalog.array_agg(signature ORDER BY signature), '{}') FROM app WHERE prosecdef)
    AS security_definer,
  (SELECT coalesce(pg_catalog.array_agg(object ORDER BY object), '{}') FROM other) AS other_application_objects,
  (SELECT coalesce(pg_catalog.string_agg(entry, '; ' ORDER BY entry), '') FROM extension_members)
    AS extension_members;
