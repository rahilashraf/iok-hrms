-- Phase 1 / Batch 6b: TOTP multi-factor authentication.
--
-- totp_credentials: encrypted TOTP secrets (AES-256-GCM, key outside the database).
-- recovery_codes:   SHA-256 of one-time recovery codes.
-- mfa_challenges:   SHA-256 of short-lived, single-purpose sign-in challenges.
-- sessions.mfa_verified_at: authentication assurance of each session.

-- CreateEnum
CREATE TYPE "totp_credential_status" AS ENUM ('PENDING', 'ACTIVE', 'REVOKED');
-- CreateEnum
CREATE TYPE "mfa_challenge_purpose" AS ENUM ('VERIFY', 'ENROLL');
-- AlterEnum
ALTER TYPE "session_revocation_reason" ADD VALUE 'MFA_RESET';
-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "mfa_verified_at" TIMESTAMPTZ(3);
-- CreateTable
CREATE TABLE "totp_credentials" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" "totp_credential_status" NOT NULL,
    "secret_ciphertext" BYTEA,
    "key_id" VARCHAR(16),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "confirmed_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_id" UUID,
    "revocation_reason" VARCHAR(50),
    "last_used_step" BIGINT,
    CONSTRAINT "totp_credentials_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "recovery_codes" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "code_hash" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    CONSTRAINT "recovery_codes_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "mfa_challenges" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "purpose" "mfa_challenge_purpose" NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL,
    "user_version" INTEGER NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revocation_reason" VARCHAR(50),
    CONSTRAINT "mfa_challenges_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "totp_credentials_user_status_idx" ON "totp_credentials"("user_id", "status");
-- CreateIndex
CREATE UNIQUE INDEX "recovery_codes_user_code_key" ON "recovery_codes"("user_id", "code_hash");
-- CreateIndex
CREATE UNIQUE INDEX "mfa_challenges_token_hash_key" ON "mfa_challenges"("token_hash");
-- CreateIndex
CREATE INDEX "mfa_challenges_user_open_idx" ON "mfa_challenges"("user_id", "consumed_at");
-- AddForeignKey
ALTER TABLE "totp_credentials" ADD CONSTRAINT "totp_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- totp_credentials: one pending and one active credential per user at most; secrets exist
-- only while the credential is pending or active; revoked secrets are erased.
ALTER TABLE "totp_credentials" ADD CONSTRAINT "totp_credentials_state_check" CHECK (
  ("status" = 'REVOKED') = ("revoked_at" IS NOT NULL)
  AND ("status" = 'REVOKED') = ("secret_ciphertext" IS NULL)
  AND ("secret_ciphertext" IS NULL) = ("key_id" IS NULL)
  AND ("status" <> 'ACTIVE' OR "confirmed_at" IS NOT NULL)
  AND ("status" <> 'PENDING' OR ("expires_at" IS NOT NULL AND "confirmed_at" IS NULL))
  AND ("revoked_at" IS NULL OR "revocation_reason" IS NOT NULL)
  AND ("last_used_step" IS NULL OR "last_used_step" >= 0)
);
CREATE UNIQUE INDEX "totp_credentials_one_pending_idx" ON "totp_credentials" ("user_id")
  WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "totp_credentials_one_active_idx" ON "totp_credentials" ("user_id")
  WHERE "status" = 'ACTIVE';

ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_hash_check" CHECK (octet_length("code_hash") = 32);
ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_state_check" CHECK (
  "used_at" IS NULL OR "revoked_at" IS NULL
);

ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_token_hash_check" CHECK (octet_length("token_hash") = 32);
ALTER TABLE "mfa_challenges" ADD CONSTRAINT "mfa_challenges_state_check" CHECK (
  "expires_at" > "created_at"
  AND "attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 10 AND "attempts" <= "max_attempts"
  AND ("consumed_at" IS NULL OR "revoked_at" IS NULL)
  AND ("revoked_at" IS NULL OR "revocation_reason" IS NOT NULL)
);

-- Authentication history is never deleted.
CREATE TRIGGER "totp_credentials_no_delete" BEFORE DELETE ON "totp_credentials"
  FOR EACH ROW EXECUTE FUNCTION "identity_no_delete"();
CREATE TRIGGER "recovery_codes_no_delete" BEFORE DELETE ON "recovery_codes"
  FOR EACH ROW EXECUTE FUNCTION "identity_no_delete"();
CREATE TRIGGER "mfa_challenges_no_delete" BEFORE DELETE ON "mfa_challenges"
  FOR EACH ROW EXECUTE FUNCTION "identity_no_delete"();
