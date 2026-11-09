-- Phase 3, Batch 3.1A: refusal-only assignment lifecycle guard (approved choice P3; invariant
-- I6; ARCHITECTURE §9, DATA-MODEL §2.2). Full impact resolution is Batch 3.2 (C2, C7).
--
-- An assignment change that would strand a live duty or a draft/active template is refused:
-- ending it (or its engagement) before a duty's attribution date, moving its start after a
-- duty, cancelling it, or transferring it to another program while any live duty or template
-- exists. Extending, reinstating or moving the start earlier is never refused.
--
-- The API checks first (409 SCHEDULE_IMPACT, with counts) while holding the assignment row
-- FOR UPDATE, so service paths never reach this error; this deferred constraint trigger is the
-- backstop for every other path. It runs at commit with a fresh snapshot (VOLATILE function),
-- after any concurrent duty insert has either committed (and is seen here) or is waiting on
-- this row's lock (and then sees the change in its own commit check).
-- With no scheduled duties or templates it finds nothing and changes no Phase 2 behaviour.
CREATE FUNCTION "assignment_schedule_guard"() RETURNS trigger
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
           OR o."program_id" <> a."program_id"))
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
CREATE CONSTRAINT TRIGGER "assignments_schedule_guard"
  AFTER UPDATE OF "start_date", "end_date", "status", "program_id" ON "assignments"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assignment_schedule_guard"();
