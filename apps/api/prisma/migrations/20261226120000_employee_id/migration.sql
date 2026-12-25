-- Employee ID (Owner decisions ID-1 to ID-5, 2026-12-25; docs/phase-4/EMPLOYEE-ID.md).
--
-- The kiosk attendance number (4.2-Q4) becomes the permanent employee ID. No second identifier.
-- * Widened from exactly five digits to 5-10 digits, kept as text (leading zeros preserved, the
--   representation as entered is stored).
-- * IDs that differ only by leading zeros are refused (ID-4), also against RETIRED reservations,
--   by a unique index on the zero-stripped value. Together with the existing primary key and the
--   permanence triggers, an ID (or a zero-equivalent of it) is never reassigned to anyone.
-- * Existing numbers, attendance history and PIN credentials are preserved: no value is
--   rewritten. CHAR(5) -> VARCHAR(10) only drops trailing blanks, and the CHECK constraint has
--   always required five digits, so there are none (asserted below).
-- * The migration refuses (and changes nothing) if existing values collide on the zero-stripped
--   value. It never generates or rewrites an ID.

-- 1. Refuse loudly on any existing collision or unexpected value.
DO $$
DECLARE
  collisions integer;
  malformed integer;
BEGIN
  SELECT count(*) INTO collisions FROM (
    SELECT ltrim("attendance_number", '0') FROM "attendance_number_reservations"
    GROUP BY 1 HAVING count(*) > 1) c;
  IF collisions > 0 THEN
    RAISE EXCEPTION 'employee ID migration refused: % zero-stripped attendance number value(s) are shared by more than one reservation; resolve them first (EMPLOYEE-ID.md, remediation)', collisions;
  END IF;
  SELECT (SELECT count(*) FROM "attendance_number_reservations" WHERE "attendance_number" !~ '^[0-9]{5}$')
       + (SELECT count(*) FROM "attendance_identities" WHERE "attendance_number" !~ '^[0-9]{5}$')
    INTO malformed;
  IF malformed > 0 THEN
    RAISE EXCEPTION 'employee ID migration refused: % existing attendance number(s) are not exactly five digits', malformed;
  END IF;
END;
$$;

-- 2. The invariant view reads the column: keep its exact definition, drop it, recreate it below.
CREATE TEMPORARY TABLE "employee_id_saved_view" AS
  SELECT pg_catalog.pg_get_viewdef('public.attendance_invariant_violations'::regclass, false) AS def;
DROP VIEW "attendance_invariant_violations";

-- 3. Widen both columns (the composite foreign key is dropped and recreated around the change).
ALTER TABLE "attendance_identities" DROP CONSTRAINT "attendance_identities_number_fkey";
ALTER TABLE "attendance_identities" DROP CONSTRAINT "attendance_identities_number_check";
ALTER TABLE "attendance_number_reservations" DROP CONSTRAINT "attendance_number_reservations_number_check";

ALTER TABLE "attendance_number_reservations"
  ALTER COLUMN "attendance_number" TYPE VARCHAR(10) USING "attendance_number"::varchar;
ALTER TABLE "attendance_identities"
  ALTER COLUMN "attendance_number" TYPE VARCHAR(10) USING "attendance_number"::varchar;

ALTER TABLE "attendance_number_reservations" ADD CONSTRAINT "attendance_number_reservations_number_check"
  CHECK ("attendance_number" ~ '^[0-9]{5,10}$');
ALTER TABLE "attendance_identities" ADD CONSTRAINT "attendance_identities_number_check"
  CHECK ("attendance_number" ~ '^[0-9]{5,10}$');
ALTER TABLE "attendance_identities" ADD CONSTRAINT "attendance_identities_number_fkey"
  FOREIGN KEY ("attendance_number", "person_id")
  REFERENCES "attendance_number_reservations"("attendance_number", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 4. ID-4: one zero-stripped value per reservation, live or retired (never reassigned). Concurrent
-- reservations of zero-equivalent IDs are serialized by this index: exactly one commits.
CREATE UNIQUE INDEX "attendance_number_reservations_zero_key"
  ON "attendance_number_reservations" ((ltrim("attendance_number", '0')));

-- 5. Recreate the view exactly as it was.
DO $$
BEGIN
  EXECUTE 'CREATE VIEW "attendance_invariant_violations" AS ' || (SELECT def FROM "employee_id_saved_view");
END;
$$;
DROP TABLE "employee_id_saved_view";
