-- Phase 2 / Batch 2.7 fix: concurrent overlapping program-oversight designations.
--
-- `program_oversight_guard` refused an insert that overlapped an existing ACTIVE designation of
-- the same program, Person and role, but its row locks on the program and the Person are
-- SHARED. Two concurrent transactions inserting overlapping FINITE designations (the partial
-- unique index covers only open-ended ones) could each pass the check before the other
-- committed, so both committed. The API path was already serialized by its Person row lock;
-- direct SQL was not. Reproduced in plain PostgreSQL and in
-- test/supervision-concurrency.int-spec.ts.
--
-- Fix (narrow, forward-only): the guard takes a transaction-scoped advisory lock keyed on
-- (program, Person, role) before the overlap check. A second insert for the same key waits
-- until the first commits (and is then refused) or rolls back (and then proceeds). Other
-- programs, Persons and roles never wait. Rules, columns, constraints and indexes unchanged;
-- updates (end, cancel) keep their existing path. No data changes.
--
-- The same audit found the identical gap in the P41 same-program mutual-supervision check of
-- `supervision_guard` (two concurrent direct-SQL inserts, X supervising Y's assignment and Y
-- supervising X's in the same program, both committed). The guard now takes an advisory lock
-- on the unordered pair of Persons and the program before that check, and a program transfer
-- (`assignment_supervision_guard`) takes the same locks for the new program. The P41 rule
-- itself (and the cycle check, already serialized) is unchanged.

CREATE OR REPLACE FUNCTION "program_oversight_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p_status "record_status";
  person_status "person_status";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."program_id" IS DISTINCT FROM OLD."program_id"
       OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
       OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."start_date" IS DISTINCT FROM OLD."start_date"
       OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
      RAISE EXCEPTION 'an oversight designation''s program, person, role and start date are immutable'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled oversight designation is kept as history and cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."end_date" IS DISTINCT FROM OLD."end_date"
       AND (NEW."end_date" IS NULL OR (OLD."end_date" IS NOT NULL AND NEW."end_date" > OLD."end_date")) THEN
      RAISE EXCEPTION 'an oversight designation can only be ended earlier, never extended'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT "status" INTO p_status FROM "programs" WHERE "id" = NEW."program_id" FOR SHARE;
  SELECT "status" INTO person_status FROM "persons" WHERE "id" = NEW."person_id" FOR SHARE;
  IF p_status IS DISTINCT FROM 'ACTIVE' OR person_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'oversight needs an active program and an active person'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Serialize inserts of the same program, Person and role until commit, so two concurrent
  -- overlapping designations cannot each miss the other (the row locks above are shared).
  PERFORM pg_advisory_xact_lock(
    hashtext('iok.program_oversight'),
    hashtext(NEW."program_id"::text || ':' || NEW."person_id"::text || ':' || NEW."role"::text));
  IF EXISTS (
    SELECT 1 FROM "program_oversight" o
    WHERE o."program_id" = NEW."program_id" AND o."person_id" = NEW."person_id"
      AND o."role" = NEW."role" AND o."status" = 'ACTIVE' AND o."id" <> NEW."id"
      AND (o."end_date" IS NULL OR o."end_date" >= NEW."start_date")
      AND (NEW."end_date" IS NULL OR NEW."end_date" >= o."start_date")
  ) THEN
    RAISE EXCEPTION 'an overlapping oversight designation already exists'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "supervision_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
  target_person uuid := NEW."supervisee_person_id";
  s_status "person_status";
  t_status "person_status";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."supervisor_person_id" IS DISTINCT FROM OLD."supervisor_person_id"
       OR NEW."assignment_id" IS DISTINCT FROM OLD."assignment_id"
       OR NEW."supervisee_person_id" IS DISTINCT FROM OLD."supervisee_person_id"
       OR NEW."kind" IS DISTINCT FROM OLD."kind"
       OR NEW."start_date" IS DISTINCT FROM OLD."start_date"
       OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
      RAISE EXCEPTION 'a supervision relationship''s parties, kind and start date are immutable'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled supervision relationship is kept as history and cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."end_date" IS DISTINCT FROM OLD."end_date"
       AND (NEW."end_date" IS NULL OR (OLD."end_date" IS NOT NULL AND NEW."end_date" > OLD."end_date")) THEN
      RAISE EXCEPTION 'a supervision relationship can only be ended earlier, never extended'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW."status" = 'CANCELLED' THEN
    RETURN NEW;
  END IF;

  IF NEW."assignment_id" IS NOT NULL THEN
    SELECT "person_id", "program_id", "start_date", "end_date", "status" INTO a
    FROM "assignments" WHERE "id" = NEW."assignment_id" FOR SHARE;
    target_person := a."person_id";
    IF a."person_id" = NEW."supervisor_person_id" THEN
      RAISE EXCEPTION 'a person cannot supervise their own assignment' USING ERRCODE = 'check_violation';
    END IF;
    IF a."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'a cancelled assignment cannot be supervised' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."start_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND (NEW."end_date" IS NULL OR NEW."end_date" > a."end_date")) THEN
      RAISE EXCEPTION 'supervision dates must lie within the assignment dates'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT "status" INTO s_status FROM "persons" WHERE "id" = NEW."supervisor_person_id" FOR SHARE;
    SELECT "status" INTO t_status FROM "persons"
    WHERE "id" = target_person FOR SHARE;
    IF s_status IS DISTINCT FROM 'ACTIVE' OR t_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'supervision needs active persons' USING ERRCODE = 'check_violation';
    END IF;

    IF NEW."assignment_id" IS NOT NULL THEN
      -- Serialize the reverse pair: the same two Persons (in either direction) in this program.
      PERFORM pg_advisory_xact_lock(
        hashtext('iok.supervision.mutual'),
        hashtext(least(a."person_id", NEW."supervisor_person_id")::text || ':'
                 || greatest(a."person_id", NEW."supervisor_person_id")::text || ':'
                 || a."program_id"::text));
      IF EXISTS (
        SELECT 1 FROM "supervision_relationships" r
        JOIN "assignments" ra ON ra."id" = r."assignment_id"
        WHERE r."status" = 'ACTIVE'
          AND r."supervisor_person_id" = a."person_id"
          AND ra."person_id" = NEW."supervisor_person_id"
          AND ra."program_id" = a."program_id"
          AND (r."end_date" IS NULL OR r."end_date" >= NEW."start_date")
          AND (NEW."end_date" IS NULL OR NEW."end_date" >= r."start_date")
      ) THEN
        RAISE EXCEPTION 'mutual supervision within the same program is not allowed'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      PERFORM pg_advisory_xact_lock(hashtext('iok.supervision.person_level_cycles'));
      IF EXISTS (
        WITH RECURSIVE walk("node", "lo", "hi", "depth") AS (
          SELECT NEW."supervisee_person_id", NEW."start_date", NEW."end_date", 0
          UNION ALL
          SELECT r."supervisee_person_id",
                 greatest(w."lo", r."start_date"),
                 CASE WHEN w."hi" IS NULL THEN r."end_date"
                      WHEN r."end_date" IS NULL THEN w."hi"
                      ELSE least(w."hi", r."end_date") END,
                 w."depth" + 1
          FROM walk w
          JOIN "supervision_relationships" r
            ON r."supervisor_person_id" = w."node"
           AND r."supervisee_person_id" IS NOT NULL
           AND r."status" = 'ACTIVE'
           AND (r."end_date" IS NULL OR r."end_date" >= w."lo")
           AND (w."hi" IS NULL OR w."hi" >= r."start_date")
          WHERE w."depth" < 32 AND w."node" <> NEW."supervisor_person_id"
        )
        SELECT 1 FROM walk WHERE "node" = NEW."supervisor_person_id"
      ) THEN
        RAISE EXCEPTION 'this supervision would create a cycle of general supervision'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "assignment_supervision_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "supervision_relationships" r
    WHERE r."assignment_id" = NEW."id" AND r."status" = 'ACTIVE'
      AND (NEW."status" = 'CANCELLED'
           OR r."start_date" < NEW."start_date"
           OR (NEW."end_date" IS NOT NULL AND (r."end_date" IS NULL OR r."end_date" > NEW."end_date")))
  ) THEN
    RAISE EXCEPTION 'the assignment dates must contain all of its active supervision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."program_id" IS DISTINCT FROM OLD."program_id" THEN
    -- A transfer takes the same pair locks for the new program as an insert would.
    PERFORM pg_advisory_xact_lock(hashtext('iok.supervision.mutual'), k.key)
    FROM (
      SELECT DISTINCT hashtext(least(NEW."person_id", mine."supervisor_person_id")::text || ':'
                               || greatest(NEW."person_id", mine."supervisor_person_id")::text || ':'
                               || NEW."program_id"::text) AS key
      FROM "supervision_relationships" mine
      WHERE mine."assignment_id" = NEW."id" AND mine."status" = 'ACTIVE'
      ORDER BY 1
    ) k;
  END IF;
  IF NEW."program_id" IS DISTINCT FROM OLD."program_id" AND EXISTS (
    SELECT 1
    FROM "supervision_relationships" mine
    JOIN "supervision_relationships" theirs
      ON theirs."status" = 'ACTIVE' AND theirs."supervisor_person_id" = NEW."person_id"
    JOIN "assignments" ta ON ta."id" = theirs."assignment_id"
    WHERE mine."assignment_id" = NEW."id" AND mine."status" = 'ACTIVE'
      AND ta."person_id" = mine."supervisor_person_id"
      AND ta."program_id" = NEW."program_id"
      AND (mine."end_date" IS NULL OR mine."end_date" >= theirs."start_date")
      AND (theirs."end_date" IS NULL OR theirs."end_date" >= mine."start_date")
  ) THEN
    RAISE EXCEPTION 'mutual supervision within the same program is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
