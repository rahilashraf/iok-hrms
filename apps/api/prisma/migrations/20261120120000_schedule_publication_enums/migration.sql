-- Phase 3, Batch 3.2: enum values used by publication and impact resolution. A separate
-- migration because PostgreSQL forbids using a value added by ALTER TYPE … ADD VALUE in the
-- same transaction (the next migration's CHECK constraints and functions use them).
--
-- * `schedule_change_reason.PUBLISHED`: the revision that turns a never-published draft into a
--   published duty or slot (its working status changes from DRAFT to PUBLISHED).
-- * `occurrence_origin.SUCCESSION`: a duty created by a schedule-impact resolution (R4) on
--   another assignment (REASSIGN) or on the same assignment in its new program
--   (MOVE_WITH_ASSIGNMENT); it always links to the cancelled duty it succeeds.
ALTER TYPE "schedule_change_reason" ADD VALUE IF NOT EXISTS 'PUBLISHED';
ALTER TYPE "occurrence_origin" ADD VALUE IF NOT EXISTS 'SUCCESSION';
