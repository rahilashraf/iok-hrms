-- Phase 4, Batch 4.5A: attendance derivation enums (OPEN-DECISIONS §0i, Q11).
--
-- Enum values are added in their own migration: PostgreSQL does not allow a value added by
-- ALTER TYPE … ADD VALUE to be used in the same transaction (the derivation migration that
-- follows uses them in CHECK constraints).
--
-- * `attendance_day_derivation_state` gains FULL (a valid complete derivation), PROVISIONAL
--   (valid from closed evidence, but an OPEN or UNRESOLVED session prevents finality; never
--   approvable) and UNDERIVABLE (a deterministic input defect; derived values stay null).
-- * `attendance_allocation_role`: ORIGINAL and COVERAGE (published TIMED segments) and
--   UNSCHEDULED (physical time no eligible published TIMED segment matches; P4-D15).
-- * `attendance_overlap_status`: the as-of classification of an allocation piece (Q2, AI20).

ALTER TYPE "attendance_day_derivation_state" ADD VALUE 'FULL';
ALTER TYPE "attendance_day_derivation_state" ADD VALUE 'PROVISIONAL';
ALTER TYPE "attendance_day_derivation_state" ADD VALUE 'UNDERIVABLE';

CREATE TYPE "attendance_allocation_role" AS ENUM ('ORIGINAL', 'COVERAGE', 'UNSCHEDULED');
CREATE TYPE "attendance_overlap_status" AS ENUM ('NONE', 'AUTHORIZED', 'UNAUTHORIZED');
