-- Read-only deployment check for migration 20261207120000_attendance_exception_id_check
-- (OPEN-DECISIONS §0s; DEPLOYMENT.md "Attendance exception identifier check").
-- Prisma does not model CHECK constraints, so `prisma migrate status` and `migrate diff` stay clean
-- even when the constraint is missing, changed or not validated (for example after a forbidden
-- `prisma migrate resolve --applied`). Verify it directly in PostgreSQL.
-- Expected: constraint_ok = true and non_v4_rows = 0. Anything else: stop; do not start the API.
SELECT
  EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'public.attendance_exceptions'::regclass
      AND c.conname = 'attendance_exceptions_id_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND pg_get_constraintdef(c.oid) =
        'CHECK (((substr((id)::text, 15, 1) = ''4''::text) AND (substr((id)::text, 20, 1) = ANY (ARRAY[''8''::text, ''9''::text, ''a''::text, ''b''::text]))))'
  ) AS constraint_ok,
  (
    SELECT count(*) FROM public.attendance_exceptions
    WHERE NOT (substr(id::text, 15, 1) = '4' AND substr(id::text, 20, 1) IN ('8', '9', 'a', 'b'))
  ) AS non_v4_rows;
