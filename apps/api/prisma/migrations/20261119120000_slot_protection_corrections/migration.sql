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
CREATE CONSTRAINT TRIGGER "person_protected_details_slot_protection_check"
  AFTER INSERT OR UPDATE OF "date_of_birth", "person_id" ON "person_protected_details"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "person_details_slot_protection_trigger"();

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
