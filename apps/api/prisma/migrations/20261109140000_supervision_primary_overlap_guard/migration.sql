-- Phase 2 / Batch 2.7 (merge review): database enforcement of the PRIMARY and duplicate rules.
--
-- The API already refuses, for one target (an assignment, or a Person supervised generally):
--   * a second ACTIVE relationship from the SAME supervisor over overlapping dates, and
--   * a second ACTIVE PRIMARY relationship over overlapping dates
-- (BATCH-2.7-NOTES.md, clarification 3). Until now direct SQL could still create both.
--
-- Narrowest enforcement (forward-only; earlier migrations untouched): `supervision_guard` gains
-- the same two checks on INSERT, after a transaction advisory lock keyed on the target, so two
-- concurrent inserts for one target cannot each miss the other. Updates can only shorten or
-- cancel (already enforced), so they cannot create an overlap. Unchanged: unlimited SECONDARY
-- relationships from distinct supervisors, cross-program mutual supervision (P41), ended and
-- cancelled history, and non-overlapping periods (inclusive end dates: a relationship ending on
-- day D overlaps one starting on D, not one starting on D + 1). No exclusion constraint, so no
-- `btree_gist` extension and no new column.
--
-- Lock order inside the guard: assignment row (FOR SHARE) → Person rows (FOR SHARE) → target
-- lock (this migration) → the pair lock (assignment supervision) or the cycle lock (general
-- supervision). Every insert takes them in this order; program transfers take only pair locks,
-- in key order. See BATCH-2.7-NOTES.md, "Concurrency".
--
-- Existing data: the migration refuses to apply (and changes nothing) if ACTIVE rows already
-- violate either rule, so they are resolved explicitly rather than tolerated silently.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "supervision_relationships" a
    JOIN "supervision_relationships" b
      ON a."id" < b."id" AND a."status" = 'ACTIVE' AND b."status" = 'ACTIVE'
     AND a."assignment_id" IS NOT DISTINCT FROM b."assignment_id"
     AND a."supervisee_person_id" IS NOT DISTINCT FROM b."supervisee_person_id"
     AND (a."supervisor_person_id" = b."supervisor_person_id"
          OR (a."kind" = 'PRIMARY' AND b."kind" = 'PRIMARY'))
     AND (a."end_date" IS NULL OR a."end_date" >= b."start_date")
     AND (b."end_date" IS NULL OR b."end_date" >= a."start_date")
  ) THEN
    RAISE EXCEPTION 'existing supervision relationships overlap (same supervisor, or two PRIMARY for one target); resolve them before applying this migration';
  END IF;
END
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

    -- One target at a time (the assignment, or the generally supervised Person): no
    -- overlapping ACTIVE relationship from the same supervisor, and at most one overlapping
    -- ACTIVE PRIMARY. Serialized per target until commit; ended (non-overlapping) and
    -- cancelled rows never count; SECONDARY relationships from other supervisors are unlimited.
    PERFORM pg_advisory_xact_lock(
      hashtext('iok.supervision.target'),
      hashtext(coalesce(NEW."assignment_id", NEW."supervisee_person_id")::text));
    IF EXISTS (
      SELECT 1 FROM "supervision_relationships" r
      WHERE r."status" = 'ACTIVE' AND r."id" <> NEW."id"
        AND r."assignment_id" IS NOT DISTINCT FROM NEW."assignment_id"
        AND r."supervisee_person_id" IS NOT DISTINCT FROM NEW."supervisee_person_id"
        AND (r."supervisor_person_id" = NEW."supervisor_person_id"
             OR (NEW."kind" = 'PRIMARY' AND r."kind" = 'PRIMARY'))
        AND (r."end_date" IS NULL OR r."end_date" >= NEW."start_date")
        AND (NEW."end_date" IS NULL OR NEW."end_date" >= r."start_date")
    ) THEN
      IF EXISTS (
        SELECT 1 FROM "supervision_relationships" r
        WHERE r."status" = 'ACTIVE' AND r."id" <> NEW."id"
          AND r."assignment_id" IS NOT DISTINCT FROM NEW."assignment_id"
          AND r."supervisee_person_id" IS NOT DISTINCT FROM NEW."supervisee_person_id"
          AND r."supervisor_person_id" = NEW."supervisor_person_id"
          AND (r."end_date" IS NULL OR r."end_date" >= NEW."start_date")
          AND (NEW."end_date" IS NULL OR NEW."end_date" >= r."start_date")
      ) THEN
        RAISE EXCEPTION 'an overlapping supervision relationship from this supervisor already exists'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE EXCEPTION 'an overlapping primary supervision relationship already exists'
        USING ERRCODE = 'check_violation';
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
