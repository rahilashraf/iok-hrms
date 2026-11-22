-- Phase 4, Batch 4.2: enum values and types for registered kiosks and PIN authentication
-- (docs/phase-4/DATA-MODEL.md §4, KIOSK-SECURITY.md, OPEN-DECISIONS §0d).
-- A separate migration because PostgreSQL forbids using a value added by ALTER TYPE … ADD VALUE
-- in the same transaction (the next migration's constraints use the new notification values).
--
-- * `notification_kind` / `notification_subject_type`: kiosk security notices delivered through
--   the existing Phase 3.5 notification centre (Owner decision 4.2-Q2).
-- * New types for devices, actions, network mode, PIN issuance method, authentication-attempt
--   outcomes and security-event types.
ALTER TYPE "notification_kind" ADD VALUE IF NOT EXISTS 'KIOSK_SECURITY_NOTICE';
ALTER TYPE "notification_kind" ADD VALUE IF NOT EXISTS 'KIOSK_PIN_LOCKOUT_NOTICE';
ALTER TYPE "notification_subject_type" ADD VALUE IF NOT EXISTS 'KIOSK_SECURITY_EVENT';

CREATE TYPE "kiosk_device_status" AS ENUM ('PENDING_ENROLLMENT', 'ACTIVE', 'SUSPENDED', 'REVOKED');
CREATE TYPE "kiosk_action" AS ENUM ('CLOCK', 'BREAK', 'PRESENCE');
-- REFUSE is defined by DATA-MODEL but refused by a CHECK until the Owner authorizes it (P4-D7).
CREATE TYPE "kiosk_network_mode" AS ENUM ('FLAG', 'REFUSE');
CREATE TYPE "attendance_pin_method" AS ENUM ('ADMIN_ISSUED', 'SELF_SET');
CREATE TYPE "kiosk_auth_outcome" AS ENUM (
  'SUCCESS', 'WRONG_PIN', 'UNKNOWN_NUMBER', 'LOCKED_DEVICE', 'LOCKED_PERSON', 'SUSPENDED',
  'NO_PIN', 'INELIGIBLE', 'THROTTLED', 'ENROLLMENT_FAILED', 'ROTATION_FAILED', 'DEVICE_REFUSED');
CREATE TYPE "kiosk_security_event_type" AS ENUM (
  'ENROLLMENT_IP_LIMIT', 'ENROLLMENT_GLOBAL_LIMIT', 'DEVICE_THROTTLED', 'DEVICE_REFUSAL_SPIKE',
  'PERSON_DEVICE_LOCKED',
  'PERSON_REPEATED_DEVICE_LOCKS', 'PERSON_LOCKED', 'ORGANIZATION_FAILURE_THRESHOLD',
  'NETWORK_UNEXPECTED');
