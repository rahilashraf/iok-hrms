-- Phase 2 / Batch 2.8 review amendment R1 (approved 2026-11-06, PR #21 review): unit-scope
-- readers do not see assignment supervision that ended before the assignment's most recent
-- transfer into its current program. The cutoff is read from the append-only transfer history
-- (`workforce_revisions`, change_kind 'transferred'), which the API writes in the same
-- transaction as every program change.
--
-- This migration makes that history dependable on every path, not only through the API:
--
-- * `assignments_transfer_revision_guard` (CONSTRAINT TRIGGER, DEFERRABLE INITIALLY DEFERRED,
--   AFTER UPDATE OF program_id): at commit, a transaction that changed an assignment's program
--   must also have written its `transferred` revision for the new program in the same
--   transaction (matched by the rows' `xmin`). A program change without one is refused, so
--   the transfer history can no longer silently miss a transfer.
--
-- Existing rows are not inspected or changed: the API reads the history fail-closed (an
-- assignment whose latest revision does not record its current program, or that has none,
-- hides every ended supervision relationship from unit scopes). Forward-only: no column, index,
-- permission, role or data change.

CREATE FUNCTION "assignments_transfer_revision_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- At commit: the assignment's final row and the revision were both written by this
  -- transaction (same xmin; the API uses no savepoints), and the revision records the
  -- assignment's final program.
  IF NOT EXISTS (
    SELECT 1 FROM "assignments" a JOIN "workforce_revisions" w
      ON w."entity_type" = 'assignment' AND w."entity_id" = a."id"
    WHERE a."id" = NEW."id" AND w."change_kind" = 'transferred'
      AND w."program_id" = a."program_id" AND w."xmin" = a."xmin"
  ) THEN
    RAISE EXCEPTION 'an assignment''s program changes only with its transfer revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER "assignments_transfer_revision_guard"
  AFTER UPDATE OF "program_id" ON "assignments"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD."program_id" IS DISTINCT FROM NEW."program_id")
  EXECUTE FUNCTION "assignments_transfer_revision_check"();
