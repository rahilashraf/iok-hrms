-- Read-only deployment and drift check for migration 20261208130000_function_search_path_hardening
-- (OPEN-DECISIONS §0u; DEPLOYMENT.md "Function search_path check").
-- Prisma does not model function configuration, so `prisma migrate status` and `migrate diff` stay
-- clean when a function loses its pinned search_path (for example after a CREATE OR REPLACE
-- FUNCTION without the SET clause, or ALTER FUNCTION ... RESET). Verify it directly in PostgreSQL.
-- Application functions: every function or procedure outside the system schemas that is not part
-- of an extension.
-- Expected: unpinned_count = 0 and security_definer_count = 0. Anything else: stop; do not start
-- the API. A SECURITY DEFINER function needs its own security review before it may be deployed.
WITH app AS (
  SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid)) AS signature,
         p.proconfig,
         p.prosecdef
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prokind IN ('f', 'p')
     AND n.nspname <> 'information_schema'
     AND n.nspname NOT LIKE 'pg\_%'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid = p.oid AND d.deptype = 'e')
)
SELECT
  (SELECT count(*) FROM app) AS application_functions,
  (SELECT count(*) FROM app
    WHERE NOT ('search_path=pg_catalog, public, pg_temp' = ANY (coalesce(proconfig, '{}')))) AS unpinned_count,
  (SELECT coalesce(array_agg(signature ORDER BY signature), '{}') FROM app
    WHERE NOT ('search_path=pg_catalog, public, pg_temp' = ANY (coalesce(proconfig, '{}')))) AS unpinned,
  (SELECT count(*) FROM app WHERE prosecdef) AS security_definer_count,
  (SELECT coalesce(array_agg(signature ORDER BY signature), '{}') FROM app WHERE prosecdef) AS security_definer;
