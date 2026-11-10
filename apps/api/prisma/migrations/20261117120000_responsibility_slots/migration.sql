-- Phase 3, Batch 3.1B: Salah responsibility slots (ARCHITECTURE-CLARIFICATIONS R13, DATA-MODEL
-- §6.4, decision S40 as revised in Revision 3). Additive: one enum value, one enum, two tables,
-- two nullable columns (and their history copies) on duties, constraints, triggers and an
-- extended invariant view. No existing row changes and no 3.1A constraint is weakened.
--
-- A slot is the program-level identity of a responsibility ("Dhuhr on 12 March, main
-- congregation"); it confers no access and carries no attendance. Each responsible Imam's duty
-- is an ordinary shift occurrence that references the slot (`slot_id`). Reassignment cancels the
-- previous holder's duty and creates the successor's (`succeeds_occurrence_id`).

ALTER TYPE "schedule_change_reason" ADD VALUE IF NOT EXISTS 'REASSIGNED';
CREATE TYPE "slot_holder_mode" AS ENUM ('SINGLE', 'JOINT');

CREATE TABLE "responsibility_slots" (
    "id" UUID NOT NULL,
    "program_id" UUID NOT NULL,
    "series_key" VARCHAR(60) NOT NULL,
    "congregation_key" VARCHAR(40) NOT NULL DEFAULT 'main',
    "local_date" DATE NOT NULL,
    "local_start_time" TIME(0) NOT NULL,
    "local_end_time" TIME(0) NOT NULL,
    "end_day_offset" SMALLINT NOT NULL DEFAULT 0,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "dst_flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "work_location_id" UUID,
    "holder_mode" "slot_holder_mode" NOT NULL DEFAULT 'SINGLE',
    "status" "occurrence_status" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "published_revision" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "responsibility_slots_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "responsibility_slots" ADD CONSTRAINT "responsibility_slots_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "responsibility_slots" ADD CONSTRAINT "responsibility_slots_work_location_id_fkey"
  FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "responsibility_slots" ADD CONSTRAINT "responsibility_slots_keys_check" CHECK (
  "series_key" ~ '^[a-z0-9][a-z0-9:_-]{0,59}$' AND "congregation_key" ~ '^[a-z0-9][a-z0-9_-]{0,39}$');
-- S4 interval rules; a Salah slot never crosses midnight (DATA-MODEL §6.4).
ALTER TABLE "responsibility_slots" ADD CONSTRAINT "responsibility_slots_interval_check" CHECK (
  "end_at" > "start_at" AND "end_at" - "start_at" <= INTERVAL '24 hours'
  AND "end_day_offset" IN (0, 1)
  AND ("end_day_offset" = 1 OR "local_end_time" > "local_start_time")
  AND ("series_key" NOT LIKE 'salah:%' OR "end_day_offset" = 0)
  AND "dst_flags" <@ ARRAY['DST_SHIFTED', 'DST_AMBIGUOUS_RESOLVED', 'DST_DURATION_CHANGED']::TEXT[]);
ALTER TABLE "responsibility_slots" ADD CONSTRAINT "responsibility_slots_publication_check" CHECK (
  "revision" >= 1 AND "version" >= 1
  AND ("published_revision" IS NULL OR ("published_revision" >= 1 AND "published_revision" <= "revision"))
  AND ("status" <> 'DRAFT' OR "published_revision" IS NULL)
  AND ("status" <> 'PUBLISHED' OR "published_revision" IS NOT NULL));
-- I8: one live slot per (program, series, congregation, date): the timetable upsert key. An
-- equality-only exclusion constraint is exactly a partial unique index; it is used because
-- Prisma reports a partial index as schema drift (same approach as 3.1A D1).
ALTER TABLE "responsibility_slots" ADD CONSTRAINT "responsibility_slots_key"
  EXCLUDE USING btree ("program_id" WITH =, "series_key" WITH =, "congregation_key" WITH =, "local_date" WITH =)
  WHERE ("status" <> 'CANCELLED');
CREATE INDEX "responsibility_slots_program_date_idx" ON "responsibility_slots"("program_id", "local_date");

CREATE TABLE "responsibility_slot_revisions" (
    "slot_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "program_id" UUID NOT NULL,
    "series_key" VARCHAR(60) NOT NULL,
    "congregation_key" VARCHAR(40) NOT NULL,
    "local_date" DATE NOT NULL,
    "local_start_time" TIME(0) NOT NULL,
    "local_end_time" TIME(0) NOT NULL,
    "end_day_offset" SMALLINT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "dst_flags" TEXT[] NOT NULL,
    "work_location_id" UUID,
    "holder_mode" "slot_holder_mode" NOT NULL,
    "status" "occurrence_status" NOT NULL,
    "change_reason" "schedule_change_reason" NOT NULL,
    "reason_note" VARCHAR(500),
    "actor_user_id" UUID,
    "correlation_id" VARCHAR(128),
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "responsibility_slot_revisions_pkey" PRIMARY KEY ("slot_id", "revision")
);
ALTER TABLE "responsibility_slot_revisions" ADD CONSTRAINT "responsibility_slot_revisions_slot_id_fkey"
  FOREIGN KEY ("slot_id") REFERENCES "responsibility_slots"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Duties gain their slot and, for a reassignment, the duty they succeed (R13.3).
ALTER TABLE "shift_occurrences" ADD COLUMN "slot_id" UUID;
ALTER TABLE "shift_occurrences" ADD COLUMN "succeeds_occurrence_id" UUID;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_slot_id_fkey"
  FOREIGN KEY ("slot_id") REFERENCES "responsibility_slots"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_succeeds_occurrence_id_fkey"
  FOREIGN KEY ("succeeds_occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Slot duties are one-off duties (never template duties); succession exists only within a slot
-- in this batch (origin SUCCESSION and impact successions are Batch 3.2).
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_slot_origin_check" CHECK (
  ("slot_id" IS NULL OR ("origin" = 'ONE_OFF' AND "template_id" IS NULL))
  AND ("succeeds_occurrence_id" IS NULL OR ("slot_id" IS NOT NULL AND "succeeds_occurrence_id" <> "id")));
-- I9 (part): at most one live duty per assignment in a slot.
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_slot_assignment_key"
  EXCLUDE USING btree ("slot_id" WITH =, "assignment_id" WITH =)
  WHERE ("slot_id" IS NOT NULL AND "status" <> 'CANCELLED');
CREATE INDEX "shift_occurrences_slot_idx" ON "shift_occurrences"("slot_id");
CREATE INDEX "shift_occurrences_succeeds_idx" ON "shift_occurrences"("succeeds_occurrence_id");
ALTER TABLE "shift_occurrence_revisions" ADD COLUMN "slot_id" UUID;
ALTER TABLE "shift_occurrence_revisions" ADD COLUMN "succeeds_occurrence_id" UUID;

-- Append-only history and undeletable slots (3.1A pattern).
CREATE TRIGGER "responsibility_slots_no_delete" BEFORE DELETE ON "responsibility_slots"
  FOR EACH ROW EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "responsibility_slots_no_truncate" BEFORE TRUNCATE ON "responsibility_slots"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "responsibility_slot_revisions_append_only" BEFORE UPDATE OR DELETE ON "responsibility_slot_revisions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "responsibility_slot_revisions_no_truncate" BEFORE TRUNCATE ON "responsibility_slot_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();

-- A slot's identity (program, series, congregation, date) never changes; a new slot starts as
-- an unpublished draft at revision 1; a cancelled, never-published slot is kept as history.
CREATE FUNCTION "responsibility_slot_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."revision" <> 1 OR NEW."published_revision" IS NOT NULL OR NEW."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'a new responsibility slot starts as an unpublished draft at revision 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."program_id" IS DISTINCT FROM OLD."program_id"
     OR NEW."series_key" IS DISTINCT FROM OLD."series_key"
     OR NEW."congregation_key" IS DISTINCT FROM OLD."congregation_key"
     OR NEW."local_date" IS DISTINCT FROM OLD."local_date"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" THEN
    RAISE EXCEPTION 'a responsibility slot''s program, series, congregation and date are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'CANCELLED' AND OLD."published_revision" IS NULL THEN
    RAISE EXCEPTION 'a cancelled, never-published responsibility slot is kept as history and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."revision" < OLD."revision"
     OR (NEW."published_revision" IS NOT NULL AND OLD."published_revision" IS NOT NULL
         AND NEW."published_revision" < OLD."published_revision") THEN
    RAISE EXCEPTION 'a responsibility slot''s revision and published revision never decrease'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "responsibility_slots_guard" BEFORE INSERT OR UPDATE ON "responsibility_slots"
  FOR EACH ROW EXECUTE FUNCTION "responsibility_slot_guard"();

-- The duty guard of 3.1A, extended: a duty's slot and predecessor are immutable too.
CREATE OR REPLACE FUNCTION "shift_occurrence_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
  t RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "person_id", "program_id", "position_id" INTO a FROM "assignments"
    WHERE "id" = NEW."assignment_id";
    IF a."program_id" IS DISTINCT FROM NEW."program_id"
       OR a."position_id" IS DISTINCT FROM NEW."position_id" THEN
      RAISE EXCEPTION 'a duty''s program and position are its assignment''s at creation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."template_id" IS NOT NULL THEN
      SELECT "assignment_id" INTO t FROM "schedule_templates" WHERE "id" = NEW."template_id";
      IF t."assignment_id" IS DISTINCT FROM NEW."assignment_id" THEN
        RAISE EXCEPTION 'a template duty belongs to its template''s assignment'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW."revision" <> 1 OR NEW."published_revision" IS NOT NULL OR NEW."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'a new duty starts as an unpublished draft at revision 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."assignment_id" IS DISTINCT FROM OLD."assignment_id"
     OR NEW."person_id" IS DISTINCT FROM OLD."person_id"
     OR NEW."program_id" IS DISTINCT FROM OLD."program_id"
     OR NEW."position_id" IS DISTINCT FROM OLD."position_id"
     OR NEW."template_id" IS DISTINCT FROM OLD."template_id"
     OR NEW."origin" IS DISTINCT FROM OLD."origin"
     OR NEW."occurrence_date" IS DISTINCT FROM OLD."occurrence_date"
     OR NEW."local_date" IS DISTINCT FROM OLD."local_date"
     OR NEW."slot_id" IS DISTINCT FROM OLD."slot_id"
     OR NEW."succeeds_occurrence_id" IS DISTINCT FROM OLD."succeeds_occurrence_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" THEN
    RAISE EXCEPTION 'a duty''s assignment, person, program, position, template, slot, predecessor, origin and date are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'CANCELLED' AND OLD."published_revision" IS NULL THEN
    RAISE EXCEPTION 'a cancelled, never-published duty is kept as history and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."revision" < OLD."revision"
     OR (NEW."published_revision" IS NOT NULL AND OLD."published_revision" IS NOT NULL
         AND NEW."published_revision" < OLD."published_revision") THEN
    RAISE EXCEPTION 'a duty''s revision and published revision never decrease'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- The duty commit check of 3.1A, extended: the revision snapshot also records the slot and the
-- predecessor.
CREATE OR REPLACE FUNCTION "shift_occurrence_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  a RECORD;
  r RECORD;
  p RECORD;
BEGIN
  SELECT * INTO o FROM "shift_occurrences" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF o."status" <> 'CANCELLED' OR o."published_live" THEN
    SELECT "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
    WHERE "id" = o."assignment_id" FOR SHARE;
    IF a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
       OR o."program_id" <> a."program_id" THEN
      RAISE EXCEPTION 'schedule_containment: a live duty must lie within its active assignment''s dates and program'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT * INTO r FROM "shift_occurrence_revisions"
  WHERE "occurrence_id" = o."id" AND "revision" = o."revision";
  IF NOT FOUND
     OR r."assignment_id" <> o."assignment_id" OR r."person_id" <> o."person_id"
     OR r."program_id" <> o."program_id" OR r."position_id" <> o."position_id"
     OR r."work_location_id" IS DISTINCT FROM o."work_location_id"
     OR r."template_id" IS DISTINCT FROM o."template_id" OR r."origin" <> o."origin"
     OR r."slot_id" IS DISTINCT FROM o."slot_id"
     OR r."succeeds_occurrence_id" IS DISTINCT FROM o."succeeds_occurrence_id"
     OR r."local_date" <> o."local_date" OR r."local_start_time" <> o."local_start_time"
     OR r."local_end_time" <> o."local_end_time" OR r."end_day_offset" <> o."end_day_offset"
     OR r."start_at" <> o."start_at" OR r."end_at" <> o."end_at"
     OR r."dst_flags" <> o."dst_flags" OR r."label" IS DISTINCT FROM o."label"
     OR r."detached" <> o."detached" OR r."status" <> o."status"
     OR r."self_prepared" <> o."self_prepared" THEN
    RAISE EXCEPTION 'schedule_revision: a duty''s working copy must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  IF o."published_revision" IS NOT NULL THEN
    SELECT "start_at", "end_at", "status" INTO p FROM "shift_occurrence_revisions"
    WHERE "occurrence_id" = o."id" AND "revision" = o."published_revision";
    IF NOT FOUND OR p."start_at" <> o."published_start_at" OR p."end_at" <> o."published_end_at"
       OR (p."status" <> 'CANCELLED') <> o."published_live" THEN
      RAISE EXCEPTION 'schedule_revision: a duty''s published columns must equal its published revision'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- I9 (rest) for one slot, at commit (R10 rules: READ COMMITTED only; VOLATILE; the slot row is
-- locked FOR NO KEY UPDATE first, then a NEW statement searches, so a concurrent transaction's
-- committed holder is always seen):
-- * a SINGLE slot has at most one live duty;
-- * every live duty of the slot has the slot's program and date and lies within its interval;
-- * a cancelled slot has no live duty;
-- * a successor's predecessor is a cancelled duty of the same slot.
CREATE FUNCTION "responsibility_slot_integrity"(slot UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
  bad INTEGER;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'slot_integrity: responsibility slots are written under READ COMMITTED only'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO s FROM "responsibility_slots" WHERE "id" = slot FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT count(*) INTO bad FROM "shift_occurrences" o
  WHERE o."slot_id" = slot AND o."status" <> 'CANCELLED'
    AND (s."status" = 'CANCELLED' OR o."program_id" <> s."program_id"
         OR o."local_date" <> s."local_date"
         OR o."start_at" < s."start_at" OR o."end_at" > s."end_at");
  IF bad > 0 THEN
    RAISE EXCEPTION 'slot_integrity: a live duty must match its live slot''s program and date and lie within its interval'
      USING ERRCODE = 'check_violation';
  END IF;
  IF s."holder_mode" = 'SINGLE' THEN
    SELECT count(*) INTO bad FROM "shift_occurrences" o
    WHERE o."slot_id" = slot AND o."status" <> 'CANCELLED';
    IF bad > 1 THEN
      RAISE EXCEPTION 'slot_holder_limit: a SINGLE responsibility slot has at most one live duty'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT count(*) INTO bad FROM "shift_occurrences" o
  LEFT JOIN "shift_occurrences" p ON p."id" = o."succeeds_occurrence_id"
  WHERE o."slot_id" = slot AND o."succeeds_occurrence_id" IS NOT NULL
    AND (p."id" IS NULL OR p."slot_id" IS DISTINCT FROM slot OR p."status" <> 'CANCELLED');
  IF bad > 0 THEN
    RAISE EXCEPTION 'slot_integrity: a successor duty succeeds a cancelled duty of the same slot'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE FUNCTION "shift_occurrence_slot_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "responsibility_slot_integrity"(NEW."slot_id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "shift_occurrences_slot_check"
  AFTER INSERT OR UPDATE ON "shift_occurrences"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW."slot_id" IS NOT NULL)
  EXECUTE FUNCTION "shift_occurrence_slot_check"();

-- A slot's own commit check: its revision snapshot, then I9 for its duties (a time, mode or
-- status change must keep them consistent).
CREATE FUNCTION "responsibility_slot_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
  r RECORD;
BEGIN
  SELECT * INTO s FROM "responsibility_slots" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO r FROM "responsibility_slot_revisions"
  WHERE "slot_id" = s."id" AND "revision" = s."revision";
  IF NOT FOUND
     OR r."program_id" <> s."program_id" OR r."series_key" <> s."series_key"
     OR r."congregation_key" <> s."congregation_key" OR r."local_date" <> s."local_date"
     OR r."local_start_time" <> s."local_start_time" OR r."local_end_time" <> s."local_end_time"
     OR r."end_day_offset" <> s."end_day_offset" OR r."start_at" <> s."start_at"
     OR r."end_at" <> s."end_at" OR r."dst_flags" <> s."dst_flags"
     OR r."work_location_id" IS DISTINCT FROM s."work_location_id"
     OR r."holder_mode" <> s."holder_mode" OR r."status" <> s."status" THEN
    RAISE EXCEPTION 'schedule_revision: a slot''s working copy must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM "responsibility_slot_integrity"(s."id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "responsibility_slots_commit_check"
  AFTER INSERT OR UPDATE ON "responsibility_slots"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "responsibility_slot_commit_check"();

-- The invariant view of 3.1A plus I8, I9 and the slot history checks (same columns).
CREATE OR REPLACE VIEW "schedule_invariant_violations" AS
SELECT 'I1'::text AS "invariant", 'shift_occurrence'::text AS "entity_type", x."id" AS "entity_id",
       ('overlaps ' || y."id")::text AS "detail"
FROM "shift_occurrences" x JOIN "shift_occurrences" y
  ON y."assignment_id" = x."assignment_id" AND y."id" > x."id"
 AND tstzrange(x."start_at", x."end_at", '[)') && tstzrange(y."start_at", y."end_at", '[)')
WHERE x."status" <> 'CANCELLED' AND y."status" <> 'CANCELLED'
UNION ALL
SELECT 'I2', 'shift_occurrence', x."id", 'published overlap with ' || y."id"
FROM "shift_occurrences" x JOIN "shift_occurrences" y
  ON y."assignment_id" = x."assignment_id" AND y."id" > x."id"
 AND tstzrange(x."published_start_at", x."published_end_at", '[)')
     && tstzrange(y."published_start_at", y."published_end_at", '[)')
WHERE x."published_live" AND y."published_live"
UNION ALL
SELECT 'I6', 'shift_occurrence', o."id", 'outside assignment ' || a."id"
FROM "shift_occurrences" o JOIN "assignments" a ON a."id" = o."assignment_id"
WHERE (o."status" <> 'CANCELLED' OR o."published_live")
  AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
       OR o."program_id" <> a."program_id" OR o."person_id" <> a."person_id")
UNION ALL
SELECT 'I6T', 'schedule_template', t."id", 'outside assignment ' || a."id"
FROM "schedule_templates" t JOIN "assignments" a ON a."id" = t."assignment_id"
WHERE t."status" IN ('DRAFT', 'ACTIVE')
  AND (a."status" <> 'ACTIVE' OR t."start_date" < a."start_date"
       OR (a."end_date" IS NOT NULL AND (t."end_date" IS NULL OR t."end_date" > a."end_date"))
       OR t."program_id" <> a."program_id")
UNION ALL
SELECT 'REV', 'shift_occurrence', o."id", 'revision ' || o."revision"
FROM "shift_occurrences" o
LEFT JOIN "shift_occurrence_revisions" r ON r."occurrence_id" = o."id" AND r."revision" = o."revision"
WHERE r."occurrence_id" IS NULL OR r."start_at" <> o."start_at" OR r."end_at" <> o."end_at"
   OR r."status" <> o."status" OR r."local_date" <> o."local_date"
   OR r."slot_id" IS DISTINCT FROM o."slot_id"
UNION ALL
SELECT 'PUB', 'shift_occurrence', o."id", 'published revision ' || o."published_revision"
FROM "shift_occurrences" o
LEFT JOIN "shift_occurrence_revisions" p ON p."occurrence_id" = o."id" AND p."revision" = o."published_revision"
WHERE o."published_revision" IS NOT NULL
  AND (p."occurrence_id" IS NULL OR p."start_at" <> o."published_start_at"
       OR p."end_at" <> o."published_end_at" OR (p."status" <> 'CANCELLED') <> o."published_live")
UNION ALL
SELECT 'TPL', 'shift_occurrence', o."id", 'template ' || t."id"
FROM "shift_occurrences" o JOIN "schedule_templates" t ON t."id" = o."template_id"
WHERE t."assignment_id" <> o."assignment_id"
UNION ALL
-- I8: two live slots with one key.
SELECT 'I8', 'responsibility_slot', x."id", 'same key as ' || y."id"
FROM "responsibility_slots" x JOIN "responsibility_slots" y
  ON y."program_id" = x."program_id" AND y."series_key" = x."series_key"
 AND y."congregation_key" = x."congregation_key" AND y."local_date" = x."local_date" AND y."id" > x."id"
WHERE x."status" <> 'CANCELLED' AND y."status" <> 'CANCELLED'
UNION ALL
-- I9: two live duties of one assignment in a slot.
SELECT 'I9', 'shift_occurrence', x."id", 'same slot and assignment as ' || y."id"
FROM "shift_occurrences" x JOIN "shift_occurrences" y
  ON y."slot_id" = x."slot_id" AND y."assignment_id" = x."assignment_id" AND y."id" > x."id"
WHERE x."status" <> 'CANCELLED' AND y."status" <> 'CANCELLED'
UNION ALL
-- I9: a SINGLE slot with more than one live duty.
SELECT 'I9S', 'responsibility_slot', s."id", count(o."id") || ' live duties'
FROM "responsibility_slots" s JOIN "shift_occurrences" o ON o."slot_id" = s."id" AND o."status" <> 'CANCELLED'
WHERE s."holder_mode" = 'SINGLE'
GROUP BY s."id" HAVING count(o."id") > 1
UNION ALL
-- I9: a live duty inconsistent with its slot (cancelled slot, program, date or interval).
SELECT 'I9C', 'shift_occurrence', o."id", 'slot ' || s."id"
FROM "shift_occurrences" o JOIN "responsibility_slots" s ON s."id" = o."slot_id"
WHERE o."status" <> 'CANCELLED'
  AND (s."status" = 'CANCELLED' OR o."program_id" <> s."program_id" OR o."local_date" <> s."local_date"
       OR o."start_at" < s."start_at" OR o."end_at" > s."end_at")
UNION ALL
-- SUCC: a successor whose predecessor is not a cancelled duty of the same slot.
SELECT 'SUCC', 'shift_occurrence', o."id", 'predecessor ' || o."succeeds_occurrence_id"
FROM "shift_occurrences" o LEFT JOIN "shift_occurrences" p ON p."id" = o."succeeds_occurrence_id"
WHERE o."succeeds_occurrence_id" IS NOT NULL
  AND (p."id" IS NULL OR p."slot_id" IS DISTINCT FROM o."slot_id" OR p."status" <> 'CANCELLED')
UNION ALL
-- SREV: a slot differs from its current revision snapshot, or the revision is missing.
SELECT 'SREV', 'responsibility_slot', s."id", 'revision ' || s."revision"
FROM "responsibility_slots" s
LEFT JOIN "responsibility_slot_revisions" r ON r."slot_id" = s."id" AND r."revision" = s."revision"
WHERE r."slot_id" IS NULL OR r."start_at" <> s."start_at" OR r."end_at" <> s."end_at"
   OR r."status" <> s."status" OR r."holder_mode" <> s."holder_mode";
