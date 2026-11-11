-- Phase 3, Batch 3.2: publication, revisions and workforce impact (ARCHITECTURE §5, §9; R4;
-- DATA-MODEL §2.4, §5.3; decisions S7, S8, S10, S16, S17, S24, S27, S29, S36, S37, S39, S41;
-- owner answers of 2026-11-10 recorded in docs/phase-3/BATCH-3.2-NOTES.md). Additive except the
-- three replaced functions and one replaced CHECK, which are listed below.
--
-- * `schedule_publications` and `schedule_publication_items` (append-only, TRUNCATE-guarded):
--   every publication, MANUAL (a program and a local date range ≤ 93 days) or
--   IMPACT_RESOLUTION (the automatic publication of a workforce-impact resolution), and every
--   duty or slot revision it published. An empty publication is a row with no items.
-- * `schedule_impact_resolutions` (append-only): one row per resolved workforce change.
-- * A published revision can only come from a publication: the duty and slot commit checks
--   require the matching publication item (invariant view row PUBI).
-- * SUCCESSION duties: always linked to a cancelled predecessor (CHECK + commit check).
-- * I6 relaxed for started duties only (owner decision TR; started = its working OR published
--   start has passed, security review L2): a duty that has started keeps the
--   program it was frozen with when its assignment is later transferred (R4.5); every duty that
--   has not started must still match its assignment's program.
-- * `schedules.publish` (new, ACTIVE): ORGANIZATION or PROGRAM scope; OWNER and ADMIN (S27).

-- Publications ---------------------------------------------------------------------------
-- DISCARD: a discarded pending change restores the published values as a new revision, and the
-- published pointer moves to it (nothing employees see changes; the history records who did it).
CREATE TYPE "schedule_publication_kind" AS ENUM ('MANUAL', 'IMPACT_RESOLUTION', 'DISCARD');
CREATE TYPE "schedule_publication_subject" AS ENUM ('OCCURRENCE', 'SLOT');
CREATE TYPE "schedule_publication_change" AS ENUM ('ADDED', 'CHANGED', 'CANCELLED');

CREATE TABLE "schedule_publications" (
    "id" UUID NOT NULL,
    "kind" "schedule_publication_kind" NOT NULL,
    "program_id" UUID,
    "range_start" DATE,
    "range_end" DATE,
    "narrowed" BOOLEAN NOT NULL DEFAULT false,
    "excluded_self_involved" BOOLEAN NOT NULL DEFAULT false,
    "warnings_acknowledged" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "item_count" INTEGER NOT NULL,
    "published_by_id" UUID NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "correlation_id" VARCHAR(128),

    CONSTRAINT "schedule_publications_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "schedule_publications" ADD CONSTRAINT "schedule_publications_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_publications" ADD CONSTRAINT "schedule_publications_published_by_id_fkey"
  FOREIGN KEY ("published_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_publications" ADD CONSTRAINT "schedule_publications_scope_check" CHECK (
  "item_count" >= 0
  AND ("kind" <> 'MANUAL' OR ("program_id" IS NOT NULL AND "range_start" IS NOT NULL AND "range_end" IS NOT NULL))
  AND (("range_start" IS NULL) = ("range_end" IS NULL))
  AND ("range_start" IS NULL OR ("range_end" >= "range_start" AND "range_end" - "range_start" <= 92)));
CREATE INDEX "schedule_publications_program_idx" ON "schedule_publications"("program_id", "published_at");

CREATE TABLE "schedule_publication_items" (
    "publication_id" UUID NOT NULL,
    "subject_type" "schedule_publication_subject" NOT NULL,
    "subject_id" UUID NOT NULL,
    "subject_revision" INTEGER NOT NULL,
    "program_id" UUID NOT NULL,
    "change" "schedule_publication_change" NOT NULL,

    CONSTRAINT "schedule_publication_items_pkey" PRIMARY KEY ("publication_id", "subject_type", "subject_id"),
    CONSTRAINT "schedule_publication_items_revision_check" CHECK ("subject_revision" >= 1)
);
ALTER TABLE "schedule_publication_items" ADD CONSTRAINT "schedule_publication_items_publication_id_fkey"
  FOREIGN KEY ("publication_id") REFERENCES "schedule_publications"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_publication_items" ADD CONSTRAINT "schedule_publication_items_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "schedule_publication_items_subject_idx"
  ON "schedule_publication_items"("subject_type", "subject_id", "subject_revision");

-- Impact resolutions ------------------------------------------------------------------------
CREATE TABLE "schedule_impact_resolutions" (
    "id" UUID NOT NULL,
    "change" VARCHAR(20) NOT NULL,
    "assignment_ids" UUID[] NOT NULL,
    "cutoff_date" DATE,
    "impact_token" VARCHAR(128) NOT NULL,
    "resolution" JSONB NOT NULL,
    "counts" JSONB NOT NULL,
    "publication_id" UUID,
    "actor_user_id" UUID NOT NULL,
    "correlation_id" VARCHAR(128),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "schedule_impact_resolutions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "schedule_impact_resolutions_change_check" CHECK (
      -- One change kind, or several joined with '+' (a correction may transfer and change dates).
      "change" ~ '^(END|CANCEL|TRANSFER|START_LATER|MOVE)([+](END|CANCEL|TRANSFER|START_LATER|MOVE))*$'
      AND cardinality("assignment_ids") >= 1)
);
ALTER TABLE "schedule_impact_resolutions" ADD CONSTRAINT "schedule_impact_resolutions_publication_id_fkey"
  FOREIGN KEY ("publication_id") REFERENCES "schedule_publications"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "schedule_impact_resolutions" ADD CONSTRAINT "schedule_impact_resolutions_actor_user_id_fkey"
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Append-only history (3.1A pattern: UPDATE/DELETE and TRUNCATE refused).
CREATE TRIGGER "schedule_publications_append_only" BEFORE UPDATE OR DELETE ON "schedule_publications"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_publications_no_truncate" BEFORE TRUNCATE ON "schedule_publications"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_publication_items_append_only" BEFORE UPDATE OR DELETE ON "schedule_publication_items"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_publication_items_no_truncate" BEFORE TRUNCATE ON "schedule_publication_items"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_impact_resolutions_append_only" BEFORE UPDATE OR DELETE ON "schedule_impact_resolutions"
  FOR EACH ROW EXECUTE FUNCTION "schedule_append_only"();
CREATE TRIGGER "schedule_impact_resolutions_no_truncate" BEFORE TRUNCATE ON "schedule_impact_resolutions"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_append_only"();

-- Succession (replaces the 3.1B CHECK of the same name; slot rules unchanged) -----------------
ALTER TABLE "shift_occurrences" DROP CONSTRAINT "shift_occurrences_slot_origin_check";
ALTER TABLE "shift_occurrences" ADD CONSTRAINT "shift_occurrences_slot_origin_check" CHECK (
  ("slot_id" IS NULL OR ("origin" IN ('ONE_OFF', 'SUCCESSION') AND "template_id" IS NULL))
  AND ("succeeds_occurrence_id" IS NULL
       OR (("slot_id" IS NOT NULL OR "origin" = 'SUCCESSION') AND "succeeds_occurrence_id" <> "id"))
  AND ("origin" <> 'SUCCESSION' OR "succeeds_occurrence_id" IS NOT NULL));

-- R4.3: a resolution's cancellation revision carries reason ASSIGNMENT_IMPACT and a category.
ALTER TABLE "shift_occurrence_revisions" DROP CONSTRAINT "shift_occurrence_revisions_cancellation_category_check";
ALTER TABLE "shift_occurrence_revisions" ADD CONSTRAINT "shift_occurrence_revisions_cancellation_category_check"
  CHECK ("cancellation_category" IS NULL
         OR ("status" = 'CANCELLED' AND "change_reason" IN ('CANCELLED', 'ASSIGNMENT_IMPACT')));

-- Replaced functions -------------------------------------------------------------------------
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
       OR (o."program_id" <> a."program_id"
           AND least(o."start_at", coalesce(o."published_start_at", o."start_at")) > now()) THEN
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
  -- Batch 3.2: a successor (SUCCESSION origin, or a slot reassignment) follows a cancelled duty.
  IF o."succeeds_occurrence_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "shift_occurrences" q
       WHERE q."id" = o."succeeds_occurrence_id" AND q."status" = 'CANCELLED') THEN
    RAISE EXCEPTION 'schedule_succession: a successor duty follows a cancelled duty'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 3.2: a published revision is set only by a publication (never directly).
  IF o."published_revision" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "schedule_publication_items" i
       WHERE i."subject_type" = 'OCCURRENCE' AND i."subject_id" = o."id"
         AND i."subject_revision" = o."published_revision") THEN
    RAISE EXCEPTION 'schedule_publication: a duty''s published revision must come from a publication'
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

CREATE OR REPLACE FUNCTION "responsibility_slot_commit_check"() RETURNS trigger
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
     OR r."holder_mode" <> s."holder_mode" OR r."management" <> s."management"
     OR r."status" <> s."status" THEN
    RAISE EXCEPTION 'schedule_revision: a slot''s working copy must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 3.2: a slot's published revision is set only by a publication.
  IF s."published_revision" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "schedule_publication_items" i
       WHERE i."subject_type" = 'SLOT' AND i."subject_id" = s."id"
         AND i."subject_revision" = s."published_revision") THEN
    RAISE EXCEPTION 'schedule_publication: a slot''s published revision must come from a publication'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM "responsibility_slot_integrity"(s."id");
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION "assignment_schedule_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
BEGIN
  SELECT "id", "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
  WHERE "id" = NEW."id";
  IF EXISTS (
    SELECT 1 FROM "shift_occurrences" o
    WHERE o."assignment_id" = a."id" AND (o."status" <> 'CANCELLED' OR o."published_live")
      AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
           OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
           OR (o."program_id" <> a."program_id"
           AND least(o."start_at", coalesce(o."published_start_at", o."start_at")) > now())))
  OR EXISTS (
    SELECT 1 FROM "schedule_templates" t
    WHERE t."assignment_id" = a."id" AND t."status" IN ('DRAFT', 'ACTIVE')
      AND (a."status" <> 'ACTIVE' OR t."start_date" < a."start_date"
           OR (a."end_date" IS NOT NULL AND (t."end_date" IS NULL OR t."end_date" > a."end_date"))
           OR t."program_id" <> a."program_id")) THEN
    RAISE EXCEPTION 'schedule_impact: the assignment change would leave scheduled duties or templates outside it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- Permission ----------------------------------------------------------------------------------
INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('schedules.publish', 'schedules', 'publish', 'Publish pending schedule changes for a program (never items involving oneself)', ARRAY['ORGANIZATION', 'PROGRAM']::scope_type[], 'STANDARD'::permission_sensitivity, true, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", 'schedules.publish' FROM "roles" r WHERE r."key" IN ('OWNER', 'ADMIN')
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;

-- Invariant view (adds PUBI; I6 relaxed for started duties) ---------------------------------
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
       OR (o."program_id" <> a."program_id"
           AND least(o."start_at", coalesce(o."published_start_at", o."start_at")) > now())
       OR o."person_id" <> a."person_id")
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
   OR r."status" <> s."status" OR r."holder_mode" <> s."holder_mode"
   OR r."management" <> s."management"
UNION ALL
-- I9P (R-M3): a live duty of an age-protected Person in a program-managed slot that has not
-- started. Refused at write time; can appear later only if a Person's age data is corrected to
-- protected (Phase 2 reclassification or date of birth).
SELECT 'I9P', 'shift_occurrence', o."id", 'slot ' || s."id"
FROM "shift_occurrences" o JOIN "responsibility_slots" s ON s."id" = o."slot_id"
JOIN "persons" pp ON pp."id" = o."person_id"
LEFT JOIN "person_protected_details" pd ON pd."person_id" = pp."id"
WHERE o."status" <> 'CANCELLED' AND s."status" <> 'CANCELLED' AND s."management" = 'PROGRAM'
  AND s."start_at" > now()
  -- The organization's date, inline: organization_today() is not declared PARALLEL SAFE and
  -- would make the whole view serial (perf review: 5.8 s -> 15.6 s at S31 volumes).
  AND "person_age_protected"(pp."age_category", pd."date_of_birth",
        (now() AT TIME ZONE coalesce((SELECT og."timezone" FROM "organizations" og LIMIT 1),
                                     'America/Toronto'))::date)
UNION ALL
-- PUBI (Batch 3.2): a published revision without the publication item that set it.
SELECT 'PUBI', 'shift_occurrence', o."id", 'published revision ' || o."published_revision"
FROM "shift_occurrences" o
WHERE o."published_revision" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "schedule_publication_items" i
  WHERE i."subject_type" = 'OCCURRENCE' AND i."subject_id" = o."id"
    AND i."subject_revision" = o."published_revision")
UNION ALL
SELECT 'PUBI', 'responsibility_slot', s."id", 'published revision ' || s."published_revision"
FROM "responsibility_slots" s
WHERE s."published_revision" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "schedule_publication_items" i
  WHERE i."subject_type" = 'SLOT' AND i."subject_id" = s."id"
    AND i."subject_revision" = s."published_revision");
