-- Phase 2 / Batch 2.1: idempotent create requests (API-CONTRACTS.md §1, `Idempotency-Key`).
--
-- One row per (actor, key): only a SHA-256 of the canonical request is kept, never the
-- request body; the successful response is kept for a 24-hour replay window. Rows are
-- short-lived technical records (not audit history), so expired rows may be deleted; the
-- API purges them opportunistically. No background job is required.
-- CreateTable
CREATE TABLE "idempotency_keys" (
    "id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "key" UUID NOT NULL,
    "scope" VARCHAR(300) NOT NULL,
    "request_hash" BYTEA NOT NULL,
    "response_status" INTEGER NOT NULL,
    "response_body" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idempotency_keys_expires_idx" ON "idempotency_keys"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_keys_actor_key_key" ON "idempotency_keys"("actor_user_id", "key");


ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_request_hash_check"
  CHECK (octet_length("request_hash") = 32);
-- Only successful responses are recorded (failures are never replayed).
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_response_status_check"
  CHECK ("response_status" BETWEEN 200 AND 299);
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_response_size_check"
  CHECK (pg_column_size("response_body") <= 65536);
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_window_check"
  CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '24 hours');
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_scope_check"
  CHECK ("scope" ~ '^(POST|PUT|PATCH) /[A-Za-z0-9/_:.-]+$');
