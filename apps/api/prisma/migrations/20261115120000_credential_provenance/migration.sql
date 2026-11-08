-- Phase 2, Batch 2.13, decision B13-8 (approved 2026-11-08): credentials set before an account
-- is linked to a Person must not open that Person's protected self-service information.
--
-- Provenance. A credential is "trusted" when it was established by redeeming a one-time link
-- whose issuer held organization-wide workforce.read_protected when it was issued (or by the
-- operator bootstrap command), or by the holder changing such a password. Nothing older is
-- known, so every existing credential and link starts untrusted (fail closed).
--
-- Invariant (CHECK): an account linked to a Person never holds a usable password
-- (PASSWORD_SET) unless that password is trusted.

-- AlterEnum
ALTER TYPE "session_revocation_reason" ADD VALUE 'ACCOUNT_LINKED';

-- AlterTable
ALTER TABLE "users" ADD COLUMN "credential_trusted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "invitations" ADD COLUMN "issuer_trusted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "password_reset_tokens" ADD COLUMN "issuer_trusted" BOOLEAN NOT NULL DEFAULT false;

-- Fail closed for accounts linked before this rule. Abort rather than leave the organization
-- without an Owner who can still sign in and recover the others.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "user_role_grants" g JOIN "roles" r ON r."id" = g."role_id"
    WHERE r."key" = 'OWNER' AND g."scope_type" = 'ORGANIZATION' AND g."revoked_at" IS NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM "user_role_grants" g
    JOIN "roles" r ON r."id" = g."role_id"
    JOIN "users" u ON u."id" = g."user_id"
    WHERE r."key" = 'OWNER' AND g."scope_type" = 'ORGANIZATION' AND g."revoked_at" IS NULL
      AND u."status" = 'ACTIVE' AND u."credential_state" = 'PASSWORD_SET' AND u."person_id" IS NULL
  ) AND EXISTS (
    SELECT 1 FROM "users" WHERE "person_id" IS NOT NULL AND "credential_state" = 'PASSWORD_SET'
  ) THEN
    RAISE EXCEPTION 'B13-8: no active, unlinked Owner would remain able to sign in; see SECURITY-OPERATIONS.md (credential provenance) before applying this migration'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

UPDATE "users"
SET "credential_state" = 'RESET_REQUIRED', "version" = "version" + 1
WHERE "person_id" IS NOT NULL AND "credential_state" = 'PASSWORD_SET';

UPDATE "password_reset_tokens" t
SET "status" = 'REVOKED', "revoked_at" = CURRENT_TIMESTAMP
FROM "users" u
WHERE u."id" = t."user_id" AND u."person_id" IS NOT NULL AND t."status" = 'PENDING';

UPDATE "invitations" i
SET "expires_at" = CURRENT_TIMESTAMP
FROM "users" u
WHERE u."id" = i."user_id" AND u."person_id" IS NOT NULL AND i."status" = 'PENDING'
  AND i."expires_at" > CURRENT_TIMESTAMP;

-- AddCheckConstraint
ALTER TABLE "users" ADD CONSTRAINT "users_linked_credential_trusted"
  CHECK ("person_id" IS NULL OR "credential_state" <> 'PASSWORD_SET' OR "credential_trusted");
