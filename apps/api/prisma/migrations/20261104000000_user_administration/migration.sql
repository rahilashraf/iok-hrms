-- Phase 1 / Batch 6: user administration.
--
-- 1. Role grants record why they ended. Deactivating an account revokes its grants
--    (ACCOUNT_DEACTIVATED) so reactivation never silently restores privileges; explicit
--    revocations are REVOKED. Existing revoked grants were all explicit revocations.
-- 2. Sessions revoked by an administrator are distinguishable from the user's own.
-- 3. users.read (the user directory) becomes active.

-- CreateEnum
CREATE TYPE "grant_revocation_reason" AS ENUM ('REVOKED', 'ACCOUNT_DEACTIVATED');

-- AlterEnum
ALTER TYPE "session_revocation_reason" ADD VALUE 'ADMIN_REVOKED';

-- AlterTable
ALTER TABLE "user_role_grants" ADD COLUMN     "revocation_reason" "grant_revocation_reason";

UPDATE "user_role_grants" SET "revocation_reason" = 'REVOKED' WHERE "revoked_at" IS NOT NULL;

ALTER TABLE "user_role_grants" ADD CONSTRAINT "user_role_grants_revocation_reason_check" CHECK (
  ("revoked_at" IS NULL) = ("revocation_reason" IS NULL)
);

UPDATE "permissions" SET "status" = 'ACTIVE' WHERE "key" = 'users.read';
