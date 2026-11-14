-- Phase 3, Batch 3.4B: enum values and types used by supply coverage (R12, S15, S22, S42; Q1–Q4).
-- A separate migration because PostgreSQL forbids using a value added by ALTER TYPE … ADD VALUE
-- in the same transaction (the next migration's constraints and functions use them).
--
-- * `schedule_publication_subject`: coverage requests (R12.4: they have published revisions)
--   and coverage assignments (DATA-MODEL §2.4: `subject_type = COVERAGE`) are published as items.
-- * New types: request reasons (S22), request release states (R12.2), coverage statuses (R12.4:
--   with PROPOSED), pay arrangement categories (S15) and the change reasons of their revisions.
ALTER TYPE "schedule_publication_subject" ADD VALUE IF NOT EXISTS 'COVERAGE_REQUIREMENT';
ALTER TYPE "schedule_publication_subject" ADD VALUE IF NOT EXISTS 'COVERAGE';

CREATE TYPE "coverage_reason_category" AS ENUM ('UNAVAILABLE', 'ILLNESS', 'LEAVE', 'TRAINING', 'OTHER');
CREATE TYPE "coverage_release_state" AS ENUM ('EXPLORING', 'RELEASED', 'WITHDRAWN', 'CANCELLED', 'SUPERSEDED');
CREATE TYPE "coverage_assignment_status" AS ENUM ('PROPOSED', 'DRAFT', 'CONFIRMED', 'RELEASED', 'CANCELLED', 'SUPERSEDED');
CREATE TYPE "coverage_pay_arrangement" AS ENUM ('INCLUDED_IN_SALARY', 'SEPARATELY_PAID', 'UNPAID_VOLUNTEER', 'TO_BE_DETERMINED');
CREATE TYPE "coverage_change_reason" AS ENUM (
  'CREATED', 'RELEASED', 'WITHDRAWN', 'REINSTATED', 'STAGED', 'CANCELLED', 'PUBLISHED',
  'DUTY_CANCELLED', 'SUPERSEDED');
