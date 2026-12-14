-- Batch 4.6B PR-1: attendance-day approvals (ROADMAP 4.6; ARCHITECTURE §7.4, §10; API-CONTRACTS §9;
-- DATA-MODEL §7; CONCURRENCY AI10, AI16; OPEN-DECISIONS P4-D16, P4-D17, P4-D18, P4-D28, P4-D32 and
-- the Phase 4.6B Owner approval of D-3 and D-4, BATCH-4.6B-NOTES.md).
--
-- * `attendance_approvals`: one current decision per assignment-day (Person, date, assignment; AI10),
--   bound to the assignment-day derivation hash it was made against. No row means PENDING; a row
--   returns to PENDING when it is invalidated or reopened.
-- * `attendance_approval_revisions`: append-only history of every state change, written by this
--   database (an AFTER trigger), never by the API.
-- * The eligibility rules are re-checked here, so a direct SQL write cannot approve a stale,
--   provisional, volunteer, blocked or recompute-pending day, or approve one's own attendance or (without
--   a recorded override reason) a day containing one's own manual, correction or void evidence.
--   NOT enforced here (the database knows no scopes): the caller's coverage of the assignment on the
--   date, and that only an ORGANIZATION `attendance.approve` holder may record an override. Those are
--   API-only; a direct SQL writer is outside that boundary until B13-5 role separation (production gate).
-- * Invalidation is automatic and lives in the database: a change of an assignment-day's derivation
--   hash or state returns its APPROVED and REJECTED decisions to PENDING, and an approval-blocking
--   exception that becomes OPEN returns the APPROVED decisions it blocks to PENDING, in the same
--   transaction, on every write path (AI16).
-- * Forward-only and additive: two new tables, two enums, eight functions and their triggers. No
--   existing row is read or changed. Prisma 7 sends this file as one multi-statement query, which
--   PostgreSQL runs as one implicit transaction: everything applies or nothing does. Recovery from a
--   failed apply: `prisma migrate resolve --rolled-back` for this migration, fix the cause, deploy
--   again. Never `--applied`. After a successful apply there is no down migration: rollback is a
--   restore of the pre-migration backup (DEPLOYMENT.md).
-- * Every function created here pins `search_path = pg_catalog, public, pg_temp`; the closing block
--   refuses to finish otherwise (the PR #57 assertion).
SET LOCAL lock_timeout = '5s';

LOCK TABLE "attendance_day_assignments", "attendance_exceptions" IN SHARE ROW EXCLUSIVE MODE;

-- ================================================================================================
-- 1. Types and tables
-- ================================================================================================
CREATE TYPE "attendance_approval_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
CREATE TYPE "attendance_approval_action" AS ENUM ('APPROVED', 'REJECTED', 'INVALIDATED', 'REOPENED');

CREATE TABLE "attendance_approvals" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,
    "assignment_id" UUID NOT NULL,
    "status" "attendance_approval_status" NOT NULL,
    "derivation_hash" BYTEA,
    "derivation_version" SMALLINT,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_reason" VARCHAR(500),
    "separation_override_reason" VARCHAR(500),
    "last_action" "attendance_approval_action" NOT NULL,
    "last_actor_id" UUID,
    "last_reason" VARCHAR(500),
    "last_cause" VARCHAR(32),
    "last_changed_at" TIMESTAMPTZ(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_approvals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_approvals_version_check" CHECK ("version" >= 1),
    CONSTRAINT "attendance_approvals_reasons_check" CHECK (
      ("decision_reason" IS NULL OR length(btrim("decision_reason")) > 0)
      AND ("separation_override_reason" IS NULL OR length(btrim("separation_override_reason")) > 0)
      AND ("last_reason" IS NULL OR length(btrim("last_reason")) > 0)),
    -- The shape of each state (ARCHITECTURE §10): a decision is bound to a hash and a decider; a
    -- PENDING row was invalidated (by the database, no actor) or reopened (an actor and a reason).
    CONSTRAINT "attendance_approvals_state_check" CHECK (
      (
        "status" = 'PENDING' AND "derivation_hash" IS NULL AND "derivation_version" IS NULL
        AND "decided_by_id" IS NULL AND "decided_at" IS NULL AND "decision_reason" IS NULL
        AND "separation_override_reason" IS NULL
        AND (("last_action" = 'INVALIDATED' AND "last_actor_id" IS NULL AND "last_reason" IS NULL
              AND "last_cause" IN ('DERIVATION_CHANGED', 'BLOCKING_EXCEPTION'))
          OR ("last_action" = 'REOPENED' AND "last_actor_id" IS NOT NULL AND "last_reason" IS NOT NULL
              AND "last_cause" IS NULL))
      ) OR (
        "status" = 'APPROVED' AND "derivation_hash" IS NOT NULL AND "derivation_version" IS NOT NULL
        AND "decided_by_id" IS NOT NULL AND "decided_at" IS NOT NULL
        AND "last_action" = 'APPROVED' AND "last_actor_id" = "decided_by_id" AND "last_cause" IS NULL
      ) OR (
        "status" = 'REJECTED' AND "derivation_hash" IS NOT NULL AND "derivation_version" IS NOT NULL
        AND "decided_by_id" IS NOT NULL AND "decided_at" IS NOT NULL AND "decision_reason" IS NOT NULL
        AND "separation_override_reason" IS NULL
        AND "last_action" = 'REJECTED' AND "last_actor_id" = "decided_by_id" AND "last_cause" IS NULL
      ))
);
CREATE UNIQUE INDEX "attendance_approvals_day_key" ON "attendance_approvals"("person_id", "local_date", "assignment_id");
CREATE INDEX "attendance_approvals_date_idx" ON "attendance_approvals"("local_date", "status");
CREATE INDEX "attendance_approvals_assignment_idx" ON "attendance_approvals"("assignment_id", "local_date");
ALTER TABLE "attendance_approvals" ADD CONSTRAINT "attendance_approvals_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_approvals" ADD CONSTRAINT "attendance_approvals_day_fkey"
  FOREIGN KEY ("person_id", "local_date", "assignment_id")
  REFERENCES "attendance_day_assignments"("person_id", "local_date", "assignment_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_approvals" ADD CONSTRAINT "attendance_approvals_decided_by_id_fkey"
  FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_approvals" ADD CONSTRAINT "attendance_approvals_last_actor_id_fkey"
  FOREIGN KEY ("last_actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "attendance_approval_revisions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "approval_id" UUID NOT NULL,
    "approval_version" INTEGER NOT NULL,
    "person_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,
    "assignment_id" UUID NOT NULL,
    "action" "attendance_approval_action" NOT NULL,
    "from_status" "attendance_approval_status",
    "to_status" "attendance_approval_status" NOT NULL,
    "derivation_hash" BYTEA,
    "previous_hash" BYTEA,
    "current_hash" BYTEA,
    "actor_user_id" UUID,
    "reason" VARCHAR(500),
    "separation_override_reason" VARCHAR(500),
    "cause" VARCHAR(32),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_approval_revisions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "attendance_approval_revisions_version_key" ON "attendance_approval_revisions"("approval_id", "approval_version");
CREATE INDEX "attendance_approval_revisions_person_idx" ON "attendance_approval_revisions"("person_id", "local_date");
ALTER TABLE "attendance_approval_revisions" ADD CONSTRAINT "attendance_approval_revisions_approval_id_fkey"
  FOREIGN KEY ("approval_id") REFERENCES "attendance_approvals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_approval_revisions" ADD CONSTRAINT "attendance_approval_revisions_actor_user_id_fkey"
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ================================================================================================
-- 2. Shared predicates (used by the guard and by the API, so both apply one definition)
-- ================================================================================================

-- The OPEN approval-blocking exceptions (P4-D16, ARCHITECTURE §8) that block the assignment-day.
-- * Dates: an exception touches its own date, every organization-local date its session (or its
--   break's session) spans, and its event's date.
-- * Person-level exceptions (no owner program) block every assignment-day of the dates they touch,
--   including UNSCHEDULED and AMBIGUOUS time, which 4.6B never allocates (fail closed, 4.6C).
-- * A program-owned exception blocks the assignment-days of any assignment that had that program in
--   any context on the date, and every assignment-day whose program on the date is unknown.
-- Evaluated on the complete internal exception state, never a reader's redacted view (§0m).
CREATE FUNCTION attendance_approval_blocker_ids(p_person uuid, p_date date, p_assignment uuid)
RETURNS uuid[] LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH ctx AS (
    SELECT h."program_id", h."reliable" FROM "assignment_context_history" h
    WHERE h."assignment_id" = p_assignment
      AND (h."valid_from" IS NULL OR "attendance_local_date"(h."valid_from") <= p_date)
      AND (h."valid_to" IS NULL OR "attendance_local_date"(h."valid_to" - interval '1 millisecond') >= p_date))
  SELECT coalesce(array_agg(x."id" ORDER BY x."id"), ARRAY[]::uuid[])
  FROM "attendance_exceptions" x
  WHERE x."person_id" = p_person AND x."status" = 'OPEN' AND x."severity" = 'BLOCKS_APPROVAL'
    AND (x."local_date" = p_date
         OR EXISTS (SELECT 1 FROM "timed_sessions" s
                    WHERE s."id" = coalesce(x."session_id",
                                            (SELECT b."session_id" FROM "session_breaks" b WHERE b."id" = x."break_id"))
                      AND s."local_date" <= p_date
                      AND "attendance_local_date"(coalesce(s."end_at", s."horizon_at") - interval '1 millisecond') >= p_date)
         OR EXISTS (SELECT 1 FROM "attendance_events" e WHERE e."id" = x."event_id" AND e."local_date" = p_date))
    AND (x."owner_program_id" IS NULL
         OR x."owner_program_id" IN (SELECT c."program_id" FROM ctx c WHERE c."program_id" IS NOT NULL)
         OR NOT EXISTS (SELECT 1 FROM ctx c WHERE c."program_id" IS NOT NULL AND c."reliable"));
$$;

-- P4-D28 with the approved D-3 definition: the account recorded attendance evidence of the Person
-- (a MANUAL entry, a CORRECTION or a VOID; correction-request deciders record those as themselves)
-- that bears on the date. A chain event bears on every date of its whole chain (the root's instant,
-- every corrected instant and every recording date), and on every date spanned by a session (any
-- status) that a root of the chain starts, ends, marks unresolved or holds as a break.
CREATE FUNCTION attendance_approval_authored(p_user uuid, p_person uuid, p_date date)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH RECURSIVE authored AS (
    SELECT e."id", e."supersedes_event_id" FROM "attendance_events" e
    WHERE e."person_id" = p_person AND e."actor_user_id" = p_user
  ), roots AS (
    SELECT DISTINCT CASE WHEN a."supersedes_event_id" IS NULL THEN a."id"
                         ELSE "attendance_event_root"(a."id") END AS "root"
    FROM authored a
  ), chain("id", "root") AS (
    SELECT r."root", r."root" FROM roots r WHERE r."root" IS NOT NULL
    UNION ALL
    SELECT e."id", c."root" FROM "attendance_events" e JOIN chain c ON e."supersedes_event_id" = c."id"
  )
  SELECT p_user IS NOT NULL AND (
    EXISTS (SELECT 1 FROM chain c JOIN "attendance_events" e ON e."id" = c."id"
            WHERE p_date IN (e."local_date", "attendance_local_date"(e."occurred_at"),
                             "attendance_local_date"(e."corrected_occurred_at")))
    OR EXISTS (SELECT 1 FROM "timed_sessions" s
               WHERE s."person_id" = p_person
                 AND s."local_date" <= p_date
                 AND "attendance_local_date"(coalesce(s."end_at", s."horizon_at") - interval '1 millisecond') >= p_date
                 AND (EXISTS (SELECT 1 FROM roots r
                              WHERE r."root" IN (s."start_event_id", s."end_event_id", s."unresolved_event_id"))
                      OR EXISTS (SELECT 1 FROM "session_breaks" b JOIN roots r
                                   ON r."root" IN (b."start_event_id", b."end_event_id")
                                 WHERE b."session_id" = s."id"))));
$$;

-- AI16 (review F5): a durable recompute request for the Person-day's derivation window is pending.
CREATE FUNCTION attendance_approval_recompute_pending(p_person uuid, p_date date)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM "attendance_recompute_requests" r
                 WHERE r."person_id" = p_person AND r."processed_at" IS NULL
                   AND r."local_date" BETWEEN p_date - 2 AND p_date + 2);
$$;

-- ================================================================================================
-- 3. Approval guard (every write path)
-- ================================================================================================
CREATE FUNCTION attendance_approval_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  d record;
  decision boolean;
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'attendance approvals are never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The guard reads after the Person lock: only READ COMMITTED gives a snapshot after the wait.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'attendance approvals are written at READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;

  IF TG_OP = 'INSERT' THEN
    IF NEW."version" <> 1 OR NEW."status" NOT IN ('APPROVED', 'REJECTED') THEN
      RAISE EXCEPTION 'an approval row is created by its first decision' USING ERRCODE = 'check_violation';
    END IF;
    decision := true;
  ELSE
    IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
       OR NEW."assignment_id" <> OLD."assignment_id" OR NEW."created_at" <> OLD."created_at" THEN
      RAISE EXCEPTION 'an approval''s subject never changes' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."version" <> OLD."version" + 1 THEN
      RAISE EXCEPTION 'every approval change advances its version by one' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'PENDING' AND NEW."status" IN ('APPROVED', 'REJECTED') THEN
      decision := true;
    ELSIF OLD."status" IN ('APPROVED', 'REJECTED') AND NEW."status" = 'PENDING' THEN
      decision := false;
      IF NEW."last_action" = 'INVALIDATED' THEN
        IF coalesce(current_setting('iok.attendance_approval_invalidation', true), '') <> pg_current_xact_id()::text THEN
          RAISE EXCEPTION 'approvals are invalidated only by the database' USING ERRCODE = 'insufficient_privilege';
        END IF;
      ELSIF NEW."last_action" = 'REOPENED' THEN
        IF attendance_account_ever_linked(NEW."last_actor_id", NEW."person_id") THEN
          RAISE EXCEPTION 'SELF_APPROVAL: an account linked to the Person cannot reopen its attendance'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
      END IF;
    ELSE
      RAISE EXCEPTION 'approval transition % -> % is not allowed', OLD."status", NEW."status"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF decision THEN
    -- Never one's own attendance, by any current, earlier or unattributable link (no override).
    IF attendance_account_ever_linked(NEW."decided_by_id", NEW."person_id") THEN
      RAISE EXCEPTION 'SELF_APPROVAL: an account linked to the Person cannot decide its attendance'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- P4-D32: volunteer assignments are approved only in Phase 5.
    IF EXISTS (SELECT 1 FROM "assignments" a JOIN "engagements" g ON g."id" = a."engagement_id"
               WHERE a."id" = NEW."assignment_id" AND g."kind" = 'VOLUNTEER') THEN
      RAISE EXCEPTION 'ATTENDANCE_NOT_APPROVABLE: volunteer service is approved in Phase 5'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The decision is bound to the current, complete (FULL) derivation of the assignment-day.
    SELECT da."derivation_state", da."derivation_hash", da."derivation_version" INTO d
      FROM "attendance_day_assignments" da
     WHERE da."person_id" = NEW."person_id" AND da."local_date" = NEW."local_date"
       AND da."assignment_id" = NEW."assignment_id";
    IF NOT FOUND OR d."derivation_state" <> 'FULL' THEN
      RAISE EXCEPTION 'ATTENDANCE_NOT_APPROVABLE: the assignment-day has no complete derivation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF d."derivation_hash" IS DISTINCT FROM NEW."derivation_hash"
       OR d."derivation_version" IS DISTINCT FROM NEW."derivation_version" THEN
      RAISE EXCEPTION 'ATTENDANCE_CHANGED: the decision is not bound to the current derivation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF attendance_approval_recompute_pending(NEW."person_id", NEW."local_date") THEN
      RAISE EXCEPTION 'ATTENDANCE_RECOMPUTE_PENDING: the Person-day is waiting for recomputation'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" = 'APPROVED' THEN
      IF cardinality(attendance_approval_blocker_ids(NEW."person_id", NEW."local_date", NEW."assignment_id")) > 0 THEN
        RAISE EXCEPTION 'BLOCKING_EXCEPTIONS: the assignment-day has open approval-blocking exceptions'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."separation_override_reason" IS NULL
         AND attendance_approval_authored(NEW."decided_by_id", NEW."person_id", NEW."local_date") THEN
        RAISE EXCEPTION 'SEPARATION_OF_DUTIES: the approver recorded evidence in this derivation'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "attendance_approvals_guard" BEFORE INSERT OR UPDATE OR DELETE ON "attendance_approvals"
  FOR EACH ROW EXECUTE FUNCTION attendance_approval_guard();
CREATE TRIGGER "attendance_approvals_no_truncate" BEFORE TRUNCATE ON "attendance_approvals"
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_approval_guard();

-- ================================================================================================
-- 4. Append-only history, written by the database
-- ================================================================================================
CREATE FUNCTION attendance_approval_history() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE current bytea;
BEGIN
  SELECT da."derivation_hash" INTO current FROM "attendance_day_assignments" da
   WHERE da."person_id" = NEW."person_id" AND da."local_date" = NEW."local_date"
     AND da."assignment_id" = NEW."assignment_id";
  INSERT INTO "attendance_approval_revisions" ("approval_id", "approval_version", "person_id",
    "local_date", "assignment_id", "action", "from_status", "to_status", "derivation_hash",
    "previous_hash", "current_hash", "actor_user_id", "reason", "separation_override_reason", "cause",
    "created_at")
  VALUES (NEW."id", NEW."version", NEW."person_id", NEW."local_date", NEW."assignment_id",
    NEW."last_action", CASE WHEN TG_OP = 'UPDATE' THEN OLD."status" END, NEW."status",
    NEW."derivation_hash", CASE WHEN TG_OP = 'UPDATE' THEN OLD."derivation_hash" END, current,
    NEW."last_actor_id", coalesce(NEW."decision_reason", NEW."last_reason"),
    NEW."separation_override_reason", NEW."last_cause", NEW."last_changed_at");
  IF NEW."last_action" = 'INVALIDATED' THEN
    -- A system change of a recorded decision is audited (no reason: the cause is recorded).
    INSERT INTO "audit_events" ("id", "occurred_at", "actor_type", "actor_label", "action", "outcome",
      "source", "subject_type", "subject_id", "details")
    VALUES (gen_random_uuid(), NEW."last_changed_at", 'SYSTEM', 'attendance-approval-invalidation',
      'attendance.approval.invalidated', 'SUCCESS', 'SYSTEM', 'attendance_approval', NEW."id"::text,
      jsonb_build_object('cause', NEW."last_cause", 'previousStatus', OLD."status",
                         'version', NEW."version"));
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "attendance_approvals_history" AFTER INSERT OR UPDATE ON "attendance_approvals"
  FOR EACH ROW EXECUTE FUNCTION attendance_approval_history();

-- A revision is accepted only as the record of the approval's current version (one per version).
CREATE FUNCTION attendance_approval_revision_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'attendance approval revisions are append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "attendance_approvals" a
                 WHERE a."id" = NEW."approval_id" AND a."version" = NEW."approval_version"
                   AND a."status" = NEW."to_status" AND a."last_action" = NEW."action"
                   AND a."person_id" = NEW."person_id" AND a."local_date" = NEW."local_date"
                   AND a."assignment_id" = NEW."assignment_id"
                   AND a."last_actor_id" IS NOT DISTINCT FROM NEW."actor_user_id"
                   AND a."derivation_hash" IS NOT DISTINCT FROM NEW."derivation_hash") THEN
    RAISE EXCEPTION 'a revision records the approval''s current version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "attendance_approval_revisions_guard" BEFORE INSERT OR UPDATE OR DELETE ON "attendance_approval_revisions"
  FOR EACH ROW EXECUTE FUNCTION attendance_approval_revision_guard();
CREATE TRIGGER "attendance_approval_revisions_no_truncate" BEFORE TRUNCATE ON "attendance_approval_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_append_only();

-- ================================================================================================
-- 5. Automatic invalidation (AI16; ARCHITECTURE §10: APPROVED -> INVALIDATED -> PENDING)
-- ================================================================================================

-- A changed derivation hash or state of an assignment-day returns its decisions (APPROVED and,
-- per the Owner's 4.6B default, REJECTED) to PENDING unless they are bound to the new FULL hash.
CREATE FUNCTION attendance_approval_derivation_invalidation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE prior text := coalesce(current_setting('iok.attendance_approval_invalidation', true), '');
BEGIN
  PERFORM set_config('iok.attendance_approval_invalidation', pg_current_xact_id()::text, true);
  UPDATE "attendance_approvals" a
     SET "status" = 'PENDING', "derivation_hash" = NULL, "derivation_version" = NULL,
         "decided_by_id" = NULL, "decided_at" = NULL, "decision_reason" = NULL,
         "separation_override_reason" = NULL, "last_action" = 'INVALIDATED', "last_actor_id" = NULL,
         "last_reason" = NULL, "last_cause" = 'DERIVATION_CHANGED',
         "last_changed_at" = date_trunc('milliseconds', clock_timestamp()),
         "version" = a."version" + 1, "updated_at" = date_trunc('milliseconds', clock_timestamp())
   WHERE a."person_id" = NEW."person_id" AND a."local_date" = NEW."local_date"
     AND a."assignment_id" = NEW."assignment_id" AND a."status" IN ('APPROVED', 'REJECTED')
     AND (NEW."derivation_state" <> 'FULL'
          OR a."derivation_hash" IS DISTINCT FROM NEW."derivation_hash"
          OR a."derivation_version" IS DISTINCT FROM NEW."derivation_version");
  PERFORM set_config('iok.attendance_approval_invalidation', prior, true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER "attendance_day_assignments_approval_invalidation" AFTER UPDATE ON "attendance_day_assignments"
  FOR EACH ROW
  WHEN (OLD."derivation_hash" IS DISTINCT FROM NEW."derivation_hash"
        OR OLD."derivation_state" IS DISTINCT FROM NEW."derivation_state"
        OR OLD."derivation_version" IS DISTINCT FROM NEW."derivation_version")
  EXECUTE FUNCTION attendance_approval_derivation_invalidation();

-- An approval-blocking exception that becomes OPEN (raised, or reopened by attendance.reopen)
-- returns the APPROVED decisions it blocks to PENDING: no approved day keeps an open blocker.
CREATE FUNCTION attendance_approval_exception_invalidation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  prior text := coalesce(current_setting('iok.attendance_approval_invalidation', true), '');
  touched date[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "attendance_approvals" a
                 WHERE a."person_id" = NEW."person_id" AND a."status" = 'APPROVED') THEN
    RETURN NULL;
  END IF;
  -- The dates the exception touches (the same dates attendance_approval_blocker_ids matches), so
  -- the work is bounded by them and never by the Person's whole approval history.
  SELECT array_agg(DISTINCT t."d") INTO touched FROM (
    SELECT NEW."local_date" AS "d"
    UNION ALL
    SELECT g::date FROM "timed_sessions" s,
      generate_series(s."local_date"::timestamp,
                      "attendance_local_date"(coalesce(s."end_at", s."horizon_at") - interval '1 millisecond')::timestamp,
                      interval '1 day') AS g
    WHERE s."id" = coalesce(NEW."session_id",
                            (SELECT b."session_id" FROM "session_breaks" b WHERE b."id" = NEW."break_id"))
    UNION ALL
    SELECT e."local_date" FROM "attendance_events" e WHERE e."id" = NEW."event_id") t
  WHERE t."d" IS NOT NULL;
  IF touched IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('iok.attendance_approval_invalidation', pg_current_xact_id()::text, true);
  UPDATE "attendance_approvals" a
     SET "status" = 'PENDING', "derivation_hash" = NULL, "derivation_version" = NULL,
         "decided_by_id" = NULL, "decided_at" = NULL, "decision_reason" = NULL,
         "separation_override_reason" = NULL, "last_action" = 'INVALIDATED', "last_actor_id" = NULL,
         "last_reason" = NULL, "last_cause" = 'BLOCKING_EXCEPTION',
         "last_changed_at" = date_trunc('milliseconds', clock_timestamp()),
         "version" = a."version" + 1, "updated_at" = date_trunc('milliseconds', clock_timestamp())
   WHERE a."person_id" = NEW."person_id" AND a."status" = 'APPROVED' AND a."local_date" = ANY (touched)
     AND NEW."id" = ANY (attendance_approval_blocker_ids(a."person_id", a."local_date", a."assignment_id"));
  PERFORM set_config('iok.attendance_approval_invalidation', prior, true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER "attendance_exceptions_approval_invalidation_insert" AFTER INSERT ON "attendance_exceptions"
  FOR EACH ROW WHEN (NEW."status" = 'OPEN' AND NEW."severity" = 'BLOCKS_APPROVAL')
  EXECUTE FUNCTION attendance_approval_exception_invalidation();
CREATE TRIGGER "attendance_exceptions_approval_invalidation_update" AFTER UPDATE ON "attendance_exceptions"
  FOR EACH ROW WHEN (NEW."status" = 'OPEN' AND NEW."severity" = 'BLOCKS_APPROVAL'
                     AND (OLD."status" IS DISTINCT FROM NEW."status" OR OLD."severity" IS DISTINCT FROM NEW."severity"))
  EXECUTE FUNCTION attendance_approval_exception_invalidation();

-- ================================================================================================
-- 6. Closing assertion: every application function carries exactly the search_path pin (PR #57)
-- ================================================================================================
DO $$
DECLARE
  missing text;
BEGIN
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                                                 pg_catalog.pg_get_function_identity_arguments(p.oid)),
                               ', ' ORDER BY n.nspname, p.proname)
    INTO missing
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE p.prokind OPERATOR(pg_catalog.=) ANY (ARRAY['f', 'p']::pg_catalog."char"[])
     AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
     AND pg_catalog.left(n.nspname::pg_catalog.text, 3) OPERATOR(pg_catalog.<>) 'pg_'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) p.oid
                        AND d.deptype OPERATOR(pg_catalog.=) 'e')
     AND NOT coalesce(p.proconfig OPERATOR(pg_catalog.=)
                      ARRAY['search_path=pg_catalog, public, pg_temp']::pg_catalog.text[], false);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'application functions without exactly the required search_path pin: %', missing
      USING ERRCODE = 'invalid_function_definition',
            HINT = 'The database differs from the committed migrations. Investigate before deploying (DEPLOYMENT.md, function search_path check).';
  END IF;
END $$;
