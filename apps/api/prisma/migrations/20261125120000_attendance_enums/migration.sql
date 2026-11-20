-- Phase 4, Batch 4.1: enum values and types used by the attendance policy foundation
-- (docs/phase-4/DATA-MODEL.md §2 and §10; OPEN-DECISIONS P4-D1, P4-D34).
-- A separate migration because PostgreSQL forbids using a value added by ALTER TYPE … ADD VALUE
-- in the same transaction (the next migration's constraints use it).
--
-- * `audit_actor_type` gains DEVICE (the kiosk actor foundation). No DEVICE audit row can be
--   written in Batch 4.1: the next migration adds a staged CHECK that refuses it until the
--   kiosk device table exists (Batch 4.2).
-- * New types: attendance modes, policy status and binding levels. DEPARTMENT is a reserved,
--   inactive level (P35): the next migration refuses it.
ALTER TYPE "audit_actor_type" ADD VALUE IF NOT EXISTS 'DEVICE';

CREATE TYPE "attendance_mode" AS ENUM ('TIMED', 'PRESENCE', 'NONE');
CREATE TYPE "attendance_policy_status" AS ENUM ('ACTIVE', 'ARCHIVED');
CREATE TYPE "attendance_binding_level" AS ENUM ('ASSIGNMENT', 'POSITION', 'DEPARTMENT', 'PROGRAM', 'ORGANIZATION');
