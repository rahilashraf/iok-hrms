-- Phase 4, Batch 4.5B-1: recompute-request reasons (OPEN-DECISIONS §0j, Q4).
--
-- Additive only. `OVERLAP_AUTHORIZED` is written by the overlap-authorization creation producer
-- (an approval takes effect from the instant recorded after the Person lock, Q5);
-- `POLICY_CHANGED` by the narrow prospective policy-change producer (Q3, P1). Every existing
-- value keeps its meaning, and no guard changes: a request's reason is still its first cause
-- and never changes afterwards (residual N-B2).

ALTER TYPE "attendance_recompute_reason" ADD VALUE 'OVERLAP_AUTHORIZED';
ALTER TYPE "attendance_recompute_reason" ADD VALUE 'POLICY_CHANGED';

-- Review M1/N1: the narrow policy producer selects pending requests by date (on or after the
-- policy's first day − 2); without this partial index that would scan the whole pending queue.
CREATE INDEX "attendance_recompute_requests_pending_date_idx"
  ON "attendance_recompute_requests"("local_date") WHERE "processed_at" IS NULL;
