-- PR #56, OPEN-DECISIONS §0s (Owner approval 2026-12-07; design PR56-EXCEPTION-ID-GUARD-DESIGN.md §5):
-- attendance exception identifiers are random UUIDv4 (§0q item 1). Earlier builds created them
-- as UUIDv7, whose first 48 bits are the creation time, readable by MINIMAL reviewers through the
-- exception id and the list cursor.
--
-- * Refuse to migrate a database that holds any other form of exception id. The message is a
--   count only: never an id, Person or date. Nothing is rewritten: ids, audit subjects and JSON
--   references stay exactly as they are. A disposable development database that fails is
--   recreated; a database with retained data fails closed and is an incident (DEPLOYMENT.md).
-- * Keep the table v4-only for every path (`attendance_exceptions_id_check`).
--
-- Prisma 7 sends this file as one multi-statement query, which PostgreSQL runs as one implicit
-- transaction: everything applies or nothing does, and `SET LOCAL` holds for the whole file. If the
-- statements were ever run separately, `LOCK TABLE` outside a transaction errors: it fails safe.
-- ACCESS EXCLUSIVE is taken up front (ADD CONSTRAINT needs it; no lock upgrade), for one scan of
-- the table; readers and writers of attendance_exceptions wait at most `lock_timeout`.
-- Never `prisma migrate resolve --applied` this migration: verify the constraint in PostgreSQL.
SET LOCAL lock_timeout = '5s';

LOCK TABLE "attendance_exceptions" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM "attendance_exceptions"
  WHERE NOT (substr("id"::text, 15, 1) = '4' AND substr("id"::text, 20, 1) IN ('8', '9', 'a', 'b'));
  IF n > 0 THEN
    RAISE EXCEPTION 'attendance_exceptions holds % identifier(s) that are not random UUIDv4', n
      USING ERRCODE = 'check_violation',
            HINT = 'Historical time-ordered exception ids must not be deployed (PR56-EXCEPTION-ID-GUARD-DESIGN.md). Recreate the development database; never rewrite ids in place.';
  END IF;
END $$;

ALTER TABLE "attendance_exceptions"
  ADD CONSTRAINT "attendance_exceptions_id_check"
  CHECK (substr("id"::text, 15, 1) = '4' AND substr("id"::text, 20, 1) IN ('8', '9', 'a', 'b'));
