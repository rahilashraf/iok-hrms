-- Phase 1 / Batch 5: invitations, invitation roles, administrator-assisted password reset tokens.
-- Generated DDL (prisma migrate diff) followed by hand-written integrity rules.

-- CreateEnum
CREATE TYPE "invitation_purpose" AS ENUM ('INVITE', 'BOOTSTRAP_OWNER');

-- CreateEnum
CREATE TYPE "invitation_status" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "password_reset_status" AS ENUM ('PENDING', 'USED', 'REVOKED');

-- AlterEnum
ALTER TYPE "session_revocation_reason" ADD VALUE 'PASSWORD_RESET';

-- CreateTable
CREATE TABLE "invitations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "purpose" "invitation_purpose" NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "status" "invitation_status" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "invited_by_id" UUID,
    "accepted_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_id" UUID,
    "revocation_reason" VARCHAR(50),

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitation_roles" (
    "invitation_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "scope_type" "scope_type" NOT NULL,

    CONSTRAINT "invitation_roles_pkey" PRIMARY KEY ("invitation_id","role_id","scope_type")
);

-- CreateTable
CREATE TABLE "password_reset_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "status" "password_reset_status" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "issued_by_id" UUID NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "invitations"("token_hash");

-- CreateIndex
CREATE INDEX "invitations_user_status_idx" ON "invitations"("user_id", "status");

-- CreateIndex
CREATE INDEX "invitations_status_created_idx" ON "invitations"("status", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key" ON "password_reset_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "password_reset_tokens_user_status_idx" ON "password_reset_tokens"("user_id", "status");

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation_roles" ADD CONSTRAINT "invitation_roles_invitation_id_fkey" FOREIGN KEY ("invitation_id") REFERENCES "invitations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation_roles" ADD CONSTRAINT "invitation_roles_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Integrity rules (not expressible in schema.prisma)
-- ---------------------------------------------------------------------------

ALTER TABLE "invitations" ADD CONSTRAINT "invitations_token_hash_check" CHECK (octet_length("token_hash") = 32);
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_expiry_check" CHECK ("expires_at" > "created_at");
-- Each status carries exactly its own timestamps.
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_status_check" CHECK (
  ("status" = 'ACCEPTED') = ("accepted_at" IS NOT NULL)
  AND ("status" IN ('REVOKED', 'SUPERSEDED')) = ("revoked_at" IS NOT NULL)
  AND ("revoked_at" IS NULL OR "revocation_reason" IS NOT NULL)
);
-- Only the CLI bootstrap invitation has no inviting user.
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_inviter_check" CHECK (
  ("purpose" = 'BOOTSTRAP_OWNER') = ("invited_by_id" IS NULL)
);
-- At most one pending invitation per account.
CREATE UNIQUE INDEX "invitations_one_pending_per_user_idx" ON "invitations" ("user_id")
  WHERE "status" = 'PENDING';

ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_token_hash_check" CHECK (octet_length("token_hash") = 32);
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_expiry_check" CHECK ("expires_at" > "created_at");
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_status_check" CHECK (
  ("status" = 'USED') = ("used_at" IS NOT NULL)
  AND ("status" = 'REVOKED') = ("revoked_at" IS NOT NULL)
);
-- At most one pending reset per account.
CREATE UNIQUE INDEX "password_reset_tokens_one_pending_per_user_idx" ON "password_reset_tokens" ("user_id")
  WHERE "status" = 'PENDING';

-- Invitations and reset tokens are part of the account history: never deleted.
CREATE FUNCTION "identity_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "invitations_no_delete" BEFORE DELETE ON "invitations"
  FOR EACH ROW EXECUTE FUNCTION "identity_no_delete"();
CREATE TRIGGER "invitation_roles_no_delete" BEFORE DELETE ON "invitation_roles"
  FOR EACH ROW EXECUTE FUNCTION "identity_no_delete"();
CREATE TRIGGER "password_reset_tokens_no_delete" BEFORE DELETE ON "password_reset_tokens"
  FOR EACH ROW EXECUTE FUNCTION "identity_no_delete"();

-- ---------------------------------------------------------------------------
-- Catalogue: users.manage is now enforced (invitations, password resets).
-- ---------------------------------------------------------------------------
UPDATE "permissions" SET "status" = 'ACTIVE' WHERE "key" = 'users.manage';
