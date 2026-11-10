-- Phase 3, Batch 3.1B, owner decision RM3-A (SM4, 2026-11-10): an age correction that makes a
-- Person age-protected must not leave them holding live duties in future program-managed
-- responsibility slots. Additive and forward-only.
--
-- * `person_slot_protection_check(person)`: at commit (deferred constraint triggers) after a
--   change of `persons.age_category` or `person_protected_details.date_of_birth`, refuses the
--   transaction if the Person is now age-protected (as of the organization's date) and holds a
--   live duty in a live, not yet started, PROGRAM slot. The Person row is locked first, then a
--   separate statement searches (R10 rule); READ COMMITTED only.
-- * `responsibility_slot_integrity`: unchanged rules; it now locks the holders' Person rows
--   (shared) before the protected-holder search, so a duty write and an age correction are
--   always serialized (no write-skew between the two checks).
-- * Invariant view: unchanged rows; I9P no longer calls organization_today() (PARALLEL UNSAFE),
--   which had made the whole view serial.
-- The API refuses or resolves first (people.service + scheduling/slot-safeguarding.ts); these
-- are the backstop for every other path (another service, direct SQL).

CREATE FUNCTION "person_slot_protection_check"(person UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  bad INTEGER;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'slot_integrity: responsibility slots are written under READ COMMITTED only'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM "persons" WHERE "id" = person FOR NO KEY UPDATE;
  SELECT count(*) INTO bad FROM "shift_occurrences" o
  JOIN "responsibility_slots" s ON s."id" = o."slot_id"
  JOIN "persons" pp ON pp."id" = o."person_id"
  LEFT JOIN "person_protected_details" pd ON pd."person_id" = pp."id"
  WHERE o."person_id" = person AND o."status" <> 'CANCELLED' AND s."status" <> 'CANCELLED'
    AND s."management" = 'PROGRAM' AND s."start_at" > now()
    AND "person_age_protected"(pp."age_category", pd."date_of_birth", "organization_today"());
  IF bad > 0 THEN
    RAISE EXCEPTION 'slot_management: an age-protected Person may hold only an organization-managed slot'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

CREATE FUNCTION "persons_slot_protection_trigger"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "person_slot_protection_check"(NEW."id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "persons_slot_protection_check"
  AFTER UPDATE OF "age_category" ON "persons"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW."age_category" IS DISTINCT FROM OLD."age_category")
  EXECUTE FUNCTION "persons_slot_protection_trigger"();

CREATE FUNCTION "person_details_slot_protection_trigger"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "person_slot_protection_check"(NEW."person_id");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "person_protected_details_slot_protection_insert"
  AFTER INSERT ON "person_protected_details"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "person_details_slot_protection_trigger"();
-- Review F1: a verification-only update (which still names date_of_birth in its SET list)
-- does not fire the check; only an actual change of the date of birth (or Person) does.
CREATE CONSTRAINT TRIGGER "person_protected_details_slot_protection_check"
  AFTER UPDATE OF "date_of_birth", "person_id" ON "person_protected_details"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."date_of_birth" IS DISTINCT FROM OLD."date_of_birth"
        OR NEW."person_id" IS DISTINCT FROM OLD."person_id")
  EXECUTE FUNCTION "person_details_slot_protection_trigger"();

CREATE OR REPLACE FUNCTION "responsibility_slot_integrity"(slot UUID) RETURNS void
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
  -- R-M3 (owner decision, option 2): an age-protected Person (as of the organization's date)
  -- may hold only an organization-managed slot, so program managers never face a holder they
  -- may not see. Checked whenever a duty of the slot or the slot itself is written, for slots
  -- that have not started (a started slot is never changed by the timetable, D5, and an
  -- age-data correction must neither freeze it nor block the started-duty exception).
  IF s."management" = 'PROGRAM' AND s."start_at" > now() THEN
    -- RM3-A: lock the holders' Person rows (shared) before searching, so a concurrent age
    -- correction (which updates or locks the Person row) is serialized with this check.
    PERFORM 1 FROM "persons" pp
    WHERE pp."id" IN (SELECT o."person_id" FROM "shift_occurrences" o
                      WHERE o."slot_id" = slot AND o."status" <> 'CANCELLED')
    ORDER BY pp."id" FOR SHARE;
    SELECT count(*) INTO bad FROM "shift_occurrences" o
    JOIN "persons" pp ON pp."id" = o."person_id"
    LEFT JOIN "person_protected_details" pd ON pd."person_id" = pp."id"
    WHERE o."slot_id" = slot AND o."status" <> 'CANCELLED' AND s."start_at" > now()
      AND "person_age_protected"(pp."age_category", pd."date_of_birth", "organization_today"());
    IF bad > 0 THEN
      RAISE EXCEPTION 'slot_management: an age-protected Person may hold only an organization-managed slot'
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

-- Performance (owner request, 2026-11-10): the I9P row computes the organization's date inline
-- (same expression as organization_today()) so the invariant view keeps its parallel plan.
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
                                     'America/Toronto'))::date);
