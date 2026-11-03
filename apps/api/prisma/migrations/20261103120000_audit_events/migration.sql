-- Phase 1 / Batch 2: append-only audit trail.
-- Generated DDL (prisma migrate diff) followed by hand-written integrity and append-only rules.

-- CreateEnum
CREATE TYPE "audit_actor_type" AS ENUM ('USER', 'SYSTEM', 'CLI');

-- CreateEnum
CREATE TYPE "audit_outcome" AS ENUM ('SUCCESS', 'DENIED', 'FAILURE');

-- CreateEnum
CREATE TYPE "audit_source" AS ENUM ('API', 'CLI', 'SEED', 'SYSTEM');

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_type" "audit_actor_type" NOT NULL,
    "actor_user_id" UUID,
    "actor_label" VARCHAR(200),
    "action" VARCHAR(100) NOT NULL,
    "outcome" "audit_outcome" NOT NULL,
    "source" "audit_source" NOT NULL,
    "subject_type" VARCHAR(64),
    "subject_id" VARCHAR(128),
    "correlation_id" VARCHAR(128),
    "reason" VARCHAR(1000),
    "details" JSONB,
    "ip_address" INET,
    "user_agent" VARCHAR(512),

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_events_occurred_at_idx" ON "audit_events"("occurred_at" DESC);

-- CreateIndex
CREATE INDEX "audit_events_actor_user_idx" ON "audit_events"("actor_user_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "audit_events_subject_idx" ON "audit_events"("subject_type", "subject_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "audit_events_action_idx" ON "audit_events"("action", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "audit_events_correlation_idx" ON "audit_events"("correlation_id");


-- ---------------------------------------------------------------------------
-- Integrity rules (not expressible in schema.prisma)
-- ---------------------------------------------------------------------------

-- A USER actor is identified by user id; SYSTEM and CLI actors by a label instead.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_check" CHECK (
  ("actor_type" = 'USER' AND "actor_user_id" IS NOT NULL)
  OR ("actor_type" <> 'USER' AND "actor_user_id" IS NULL AND "actor_label" IS NOT NULL)
);

-- Dotted lowercase action names, e.g. "auth.login.failed".
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action_format_check" CHECK (
  "action" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'
);

-- A subject id is meaningless without its type.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_subject_check" CHECK (
  "subject_id" IS NULL OR "subject_type" IS NOT NULL
);

-- Details are a bounded JSON object (data minimisation: never whole records).
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_details_check" CHECK (
  "details" IS NULL
  OR (jsonb_typeof("details") = 'object' AND octet_length("details"::text) <= 16384)
);

-- ---------------------------------------------------------------------------
-- Append-only enforcement
--
-- Rejects UPDATE, DELETE and TRUNCATE for every role, including the table owner used by
-- the application. Retention purges, when a policy is approved, must be a separate,
-- reviewed migration or maintenance procedure; they are not possible through the API.
-- ---------------------------------------------------------------------------

CREATE FUNCTION "audit_events_reject_modification"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "audit_events_no_update_delete"
  BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "audit_events_reject_modification"();

CREATE TRIGGER "audit_events_no_truncate"
  BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_events_reject_modification"();

-- Defence in depth for any future non-owner roles.
REVOKE UPDATE, DELETE, TRUNCATE ON "audit_events" FROM PUBLIC;
