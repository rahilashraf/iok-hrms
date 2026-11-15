-- Phase 3, Batch 3.5: in-app notifications (S21, S38, R5; DATA-MODEL §2.9, §5.6; S26).
--
-- * `notifications`: addressed to the Person (S38), read by the account linked at read time.
--   Written only by a publication, in its transaction (P35-1); one per (publication, recipient,
--   subject) (P35-3). No names, times or free text are stored: the content is built at read
--   time from ids (DATA-MODEL §2.9).
-- * Integrity (direct SQL included): a notification belongs to a publication that published its
--   subject (the duty, or a request/coverage of it), and its recipient is the subject's Person
--   (a duty notice: the duty's holder; a coverage notice: the coverage's substitute). A coverage
--   notice's kind follows the published change (`ADDED` -> COVERAGE_ASSIGNED, otherwise
--   COVERAGE_RELEASED); `created_at` is the insert time; `read_at` starts null. Only `read_at`
--   may change, once, from null; nothing is deleted (S26).
-- * `schedule_publications.undeliverable_count` (DATA-MODEL §5.6): recipients without a usable
--   account at publication. Names are never stored.

CREATE TYPE "notification_kind" AS ENUM (
  'DUTY_PUBLISHED', 'DUTY_CHANGED', 'DUTY_CANCELLED', 'COVERAGE_ASSIGNED', 'COVERAGE_RELEASED',
  'DUTY_COVERED', 'OVERLAP_REVOKED');
CREATE TYPE "notification_delivery_state" AS ENUM ('DELIVERABLE', 'UNDELIVERABLE_AT_CREATION');
CREATE TYPE "notification_subject_type" AS ENUM ('OCCURRENCE', 'COVERAGE');

ALTER TABLE "schedule_publications"
  ADD COLUMN "undeliverable_count" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "schedule_publications_undeliverable_count_check" CHECK ("undeliverable_count" >= 0);

CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "recipient_person_id" UUID NOT NULL,
    "delivery_state" "notification_delivery_state" NOT NULL,
    "kind" "notification_kind" NOT NULL,
    "subject_type" "notification_subject_type" NOT NULL,
    "subject_id" UUID NOT NULL,
    -- The duty the notice is about (the subject itself, or the covered duty).
    "occurrence_id" UUID NOT NULL,
    -- The duty's attribution date (America/Toronto), for listing and the destination link.
    "local_date" DATE NOT NULL,
    "publication_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notifications_subject_check" CHECK (
      ("subject_type" = 'OCCURRENCE' AND "subject_id" = "occurrence_id"
        AND "kind" IN ('DUTY_PUBLISHED', 'DUTY_CHANGED', 'DUTY_CANCELLED', 'DUTY_COVERED'))
      OR ("subject_type" = 'COVERAGE'
        AND "kind" IN ('COVERAGE_ASSIGNED', 'COVERAGE_RELEASED'))),
    CONSTRAINT "notifications_read_check" CHECK ("read_at" IS NULL OR "read_at" >= "created_at")
);
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipient_person_id_fkey"
  FOREIGN KEY ("recipient_person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_occurrence_id_fkey"
  FOREIGN KEY ("occurrence_id") REFERENCES "shift_occurrences"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_publication_id_fkey"
  FOREIGN KEY ("publication_id") REFERENCES "schedule_publications"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- P35-3: one notice per recipient and subject per publication (idempotent generation).
CREATE UNIQUE INDEX "notifications_publication_recipient_subject_key"
  ON "notifications"("publication_id", "recipient_person_id", "subject_type", "subject_id");
-- The self-service list (newest first) and the unread count.
CREATE INDEX "notifications_recipient_created_idx"
  ON "notifications"("recipient_person_id", "created_at" DESC, "id" DESC);
CREATE INDEX "notifications_recipient_unread_idx"
  ON "notifications"("recipient_person_id") WHERE "read_at" IS NULL;
CREATE INDEX "notifications_subject_idx" ON "notifications"("subject_type", "subject_id");
CREATE INDEX "notifications_occurrence_idx" ON "notifications"("occurrence_id");

-- Never deleted (S26) ---------------------------------------------------------------------------
CREATE TRIGGER "notifications_no_delete" BEFORE DELETE ON "notifications"
  FOR EACH ROW EXECUTE FUNCTION "schedule_no_delete"();
CREATE TRIGGER "notifications_no_truncate" BEFORE TRUNCATE ON "notifications"
  FOR EACH STATEMENT EXECUTE FUNCTION "schedule_no_delete"();

-- Insert: the recipient is the subject's Person, and the publication published the subject ----
CREATE FUNCTION "notification_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  c RECORD;
  ch "schedule_publication_change";
BEGIN
  SELECT "person_id", "local_date" INTO o FROM "shift_occurrences" WHERE "id" = NEW."occurrence_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'notification: the duty does not exist' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."local_date" <> o."local_date" THEN
    RAISE EXCEPTION 'notification: the date must be the duty''s attribution date'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."subject_type" = 'OCCURRENCE' THEN
    IF NEW."recipient_person_id" <> o."person_id" THEN
      RAISE EXCEPTION 'notification: a duty notice goes to the duty''s Person (S38)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM "schedule_publication_items" i
         WHERE i."publication_id" = NEW."publication_id"
           AND ((i."subject_type" = 'OCCURRENCE' AND i."subject_id" = NEW."occurrence_id")
             OR (i."subject_type" = 'COVERAGE_REQUIREMENT' AND i."subject_id" IN (
                   SELECT "id" FROM "coverage_requirements" WHERE "occurrence_id" = NEW."occurrence_id"))
             OR (i."subject_type" = 'COVERAGE' AND i."subject_id" IN (
                   SELECT "id" FROM "coverage_assignments" WHERE "occurrence_id" = NEW."occurrence_id")))) THEN
      RAISE EXCEPTION 'notification: the publication did not publish this duty or its coverage'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT "occurrence_id", "substitute_person_id" INTO c
    FROM "coverage_assignments" WHERE "id" = NEW."subject_id";
    IF NOT FOUND OR c."occurrence_id" <> NEW."occurrence_id" THEN
      RAISE EXCEPTION 'notification: the coverage does not belong to the duty'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."recipient_person_id" <> c."substitute_person_id" THEN
      RAISE EXCEPTION 'notification: a coverage notice goes to its substitute (S38)'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT i."change" INTO ch
    FROM "schedule_publication_items" i
    WHERE i."publication_id" = NEW."publication_id" AND i."subject_type" = 'COVERAGE'
      AND i."subject_id" = NEW."subject_id";
    IF NOT FOUND THEN
      RAISE EXCEPTION 'notification: the publication did not publish this coverage'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW."kind" = 'COVERAGE_ASSIGNED') <> (ch = 'ADDED') THEN
      RAISE EXCEPTION 'notification: a coverage notice''s kind follows the published change'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW."created_at" := CURRENT_TIMESTAMP;
  NEW."read_at" := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notifications_insert_guard" BEFORE INSERT ON "notifications"
  FOR EACH ROW EXECUTE FUNCTION "notification_insert_guard"();

-- Update: only `read_at`, once, from null (stable read state) -----------------------------------
CREATE FUNCTION "notification_update_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" <> OLD."id" OR NEW."recipient_person_id" <> OLD."recipient_person_id"
     OR NEW."delivery_state" <> OLD."delivery_state" OR NEW."kind" <> OLD."kind"
     OR NEW."subject_type" <> OLD."subject_type" OR NEW."subject_id" <> OLD."subject_id"
     OR NEW."occurrence_id" <> OLD."occurrence_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."publication_id" <> OLD."publication_id" OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'notifications are immutable except for being read'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."read_at" IS NOT NULL AND NEW."read_at" IS DISTINCT FROM OLD."read_at" THEN
    RAISE EXCEPTION 'a notification''s read time is kept once set'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notifications_update_guard" BEFORE UPDATE ON "notifications"
  FOR EACH ROW EXECUTE FUNCTION "notification_update_guard"();
