-- Phase 4, Batch 4.5B-1: recompute-request reasons (OPEN-DECISIONS §0j, Q4).
--
-- Additive only. `OVERLAP_AUTHORIZED` is written by the overlap-authorization creation producer
-- (an approval takes effect from the instant recorded after the Person lock, Q5);
-- `POLICY_CHANGED` by the narrow prospective policy-change producer (Q3, P1). Every existing
-- value keeps its meaning, and no guard changes: a request's reason is still its first cause
-- and never changes afterwards (residual N-B2).

ALTER TYPE "attendance_recompute_reason" ADD VALUE 'OVERLAP_AUTHORIZED';
ALTER TYPE "attendance_recompute_reason" ADD VALUE 'POLICY_CHANGED';
