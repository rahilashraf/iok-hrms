-- Phase 4.6C PR-1: allocation decisions (ARCHITECTURE §7.2; DATA-MODEL §6; OPEN-DECISIONS §0ac;
-- BATCH-4.6C-NOTES.md). Enum values only: a value added by ALTER TYPE cannot be used in the
-- transaction that adds it, and Prisma applies each migration in its own transaction, so the
-- values the next migration's constraints and guards name are committed here first.
--
-- * `DECIDED`: an allocation of formerly unscheduled time to the assignment a reviewer chose (an
--   append-only allocation decision). Written only by the derivation.
-- * `ALLOCATION_DECISION`: the recompute-request reason of a Person-day whose allocation decisions
--   changed.
--
-- Forward-only and additive; no row is read or changed. Rollback after apply is a restore of the
-- pre-migration backup (DEPLOYMENT.md): PostgreSQL cannot drop an enum value.
ALTER TYPE "attendance_allocation_role" ADD VALUE 'DECIDED';
ALTER TYPE "attendance_recompute_reason" ADD VALUE 'ALLOCATION_DECISION';
