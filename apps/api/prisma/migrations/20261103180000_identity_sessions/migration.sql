-- Phase 1 / Batch 3: users, password credentials and server-side sessions.
-- Generated DDL (prisma migrate diff) followed by hand-written integrity rules.

-- CreateEnum
CREATE TYPE "user_status" AS ENUM ('INVITED', 'ACTIVE', 'DEACTIVATED');

-- CreateEnum
CREATE TYPE "credential_state" AS ENUM ('NONE', 'PASSWORD_SET', 'RESET_REQUIRED');

-- CreateEnum
CREATE TYPE "session_revocation_reason" AS ENUM ('LOGOUT', 'USER_REVOKED', 'PASSWORD_CHANGED', 'SUPERSEDED', 'IDLE_TIMEOUT', 'ABSOLUTE_TIMEOUT', 'ACCOUNT_INACTIVE');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" CITEXT NOT NULL,
    "display_name" VARCHAR(200) NOT NULL,
    "status" "user_status" NOT NULL DEFAULT 'INVITED',
    "credential_state" "credential_state" NOT NULL DEFAULT 'NONE',
    "failed_login_count" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "last_login_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "password_credentials" (
    "user_id" UUID NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "changed_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_credentials_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "idle_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "absolute_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_reason" "session_revocation_reason",
    "ip_address" INET,
    "user_agent" VARCHAR(512),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_active_idx" ON "sessions"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "sessions_absolute_expires_idx" ON "sessions"("absolute_expires_at");

-- AddForeignKey
ALTER TABLE "password_credentials" ADD CONSTRAINT "password_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Integrity rules (not expressible in schema.prisma)
-- ---------------------------------------------------------------------------

ALTER TABLE "users" ADD CONSTRAINT "users_email_check" CHECK (
  char_length("email") BETWEEN 3 AND 254 AND position('@' IN "email") > 1
);
ALTER TABLE "users" ADD CONSTRAINT "users_display_name_check" CHECK (btrim("display_name") <> '');
ALTER TABLE "users" ADD CONSTRAINT "users_failed_login_count_check" CHECK ("failed_login_count" >= 0);
ALTER TABLE "users" ADD CONSTRAINT "users_version_check" CHECK ("version" >= 1);

-- Only Argon2id hashes in PHC format can be stored; plaintext cannot be.
ALTER TABLE "password_credentials" ADD CONSTRAINT "password_credentials_hash_check" CHECK (
  "password_hash" LIKE '$argon2id$v=19$m=%'
);

-- SHA-256 output only.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_token_hash_check" CHECK (octet_length("token_hash") = 32);
-- Idle expiry never extends past the absolute lifetime.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_expiry_check" CHECK (
  "absolute_expires_at" > "created_at"
  AND "idle_expires_at" <= "absolute_expires_at"
  AND "last_seen_at" >= "created_at"
);
-- A revoked session always records why.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_revocation_check" CHECK (
  ("revoked_at" IS NULL) = ("revoked_reason" IS NULL)
);
