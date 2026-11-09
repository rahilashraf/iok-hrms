-- Phase 3, Batch 3.1A, owner decision D2 (2026-11-09): an individually cancelled duty records a
-- structured cancellation category alongside the mandatory free-text reason. Stored on the
-- append-only revision that cancels the duty and on its CANCELLED_DATE exception (template
-- duties). Existing rows keep NULL (cancellations recorded before the category existed, and
-- cancellations caused by a template change or template cancellation, which carry their own
-- change reason). Adding nullable columns rewrites no row, so the append-only triggers are
-- untouched.
CREATE TYPE "schedule_cancellation_category" AS ENUM (
  'ILLNESS', 'ABSENCE', 'SCHEDULE_CHANGE', 'PROGRAM_CHANGE', 'ASSIGNMENT_ENDED',
  'ENTERED_IN_ERROR', 'OTHER');

ALTER TABLE "shift_occurrence_revisions"
  ADD COLUMN "cancellation_category" "schedule_cancellation_category";
ALTER TABLE "shift_occurrence_revisions" ADD CONSTRAINT "shift_occurrence_revisions_cancellation_category_check"
  CHECK ("cancellation_category" IS NULL OR ("status" = 'CANCELLED' AND "change_reason" = 'CANCELLED'));

ALTER TABLE "schedule_exceptions"
  ADD COLUMN "cancellation_category" "schedule_cancellation_category";
ALTER TABLE "schedule_exceptions" ADD CONSTRAINT "schedule_exceptions_cancellation_category_check"
  CHECK ("cancellation_category" IS NULL OR "category" = 'CANCELLED_DATE');
