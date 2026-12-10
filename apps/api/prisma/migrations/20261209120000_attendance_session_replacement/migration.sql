-- Batch 4.6-min B: attendance event correction, void and session replacement
-- (BATCH-4.6MIN-B-DESIGN.md §2–§4, §12, §13.7 and §14; OPEN-DECISIONS §0t, §0v, §0w; Owner
-- authorization of D-14, C-1 and C-2).
--
-- * Evidence stays immutable: a CORRECTION or VOID is appended to a root's chain; a CLOSED or
--   UNRESOLVED session whose evidence changes becomes VOID (one-way, with its cause) and, for a
--   correction, is replaced by exactly one RECONSTRUCTED session built from the effective evidence.
-- * Every rule the API checks first is re-checked here, and the faithfulness rules run at COMMIT
--   (deferred constraint triggers), bound to the writing transaction by stamped xid8 columns
--   (pg_current_xact_id(), never xmin), so savepoints, PL/pgSQL exception blocks, flags left by
--   other transactions and audit rows of earlier transactions cannot satisfy them.
-- * Separation of duties uses the account-link history (current and earlier links, including those
--   recorded in the audit trail before this migration); a link that cannot be attributed fails closed.
-- * Forward-only and additive. Prisma 7 sends this file as one multi-statement query, which
--   PostgreSQL runs as one implicit transaction: everything applies or nothing does, and SET LOCAL
--   holds for the whole file. The pre-checks refuse (counts only, never row data) a database whose
--   existing rows the new rules could not accept; such a database needs an incident review.
--   Recovery from a failed apply: `prisma migrate resolve --rolled-back` for this migration, fix the
--   cause, deploy again. Never `--applied`. After a successful apply there is no down migration:
--   rollback is a restore of the pre-migration backup (DEPLOYMENT.md).
-- * Every function created or replaced here pins `search_path = pg_catalog, public, pg_temp`; the
--   closing block refuses to finish otherwise (the PR #57 assertion).
-- * The tables are locked up front, in one order, so no lock is upgraded mid-migration; readers and
--   writers wait at most `lock_timeout`.
SET LOCAL lock_timeout = '5s';

LOCK TABLE "persons", "users" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "audit_events", "attendance_events", "timed_sessions", "session_breaks",
           "attendance_exceptions", "attendance_correction_requests" IN ACCESS EXCLUSIVE MODE;

-- ================================================================================================
-- 1. Pre-checks: fail closed, counts only
-- ================================================================================================
DO $$
DECLARE n bigint;
BEGIN
  -- No application path has voided a session or appended a chain event before this migration.
  SELECT count(*) INTO n FROM "timed_sessions" WHERE "status" = 'VOID';
  IF n > 0 THEN
    RAISE EXCEPTION 'timed_sessions holds % VOID session(s) created outside the application', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
  SELECT count(*) INTO n FROM "attendance_events" WHERE "type" IN ('CORRECTION', 'VOID');
  IF n > 0 THEN
    RAISE EXCEPTION 'attendance_events holds % CORRECTION or VOID event(s) created outside the application', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
  -- N7-6: an auto-closed break ends at its own session's clock-out.
  SELECT count(*) INTO n FROM "session_breaks" b JOIN "timed_sessions" t ON t."id" = b."session_id"
   WHERE b."auto_closed" AND t."end_event_id" IS DISTINCT FROM b."end_event_id";
  IF n > 0 THEN
    RAISE EXCEPTION 'session_breaks holds % auto-closed break(s) not ending at their session''s clock-out', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
  -- D-18 (ii): at most one OPEN MISSING_CLOCK_IN per clock-out, dated by that clock-out.
  SELECT count(*) INTO n FROM (
    SELECT "event_id" FROM "attendance_exceptions" WHERE "type" = 'MISSING_CLOCK_IN' AND "status" = 'OPEN'
     GROUP BY "event_id" HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION '% clock-out(s) have more than one OPEN MISSING_CLOCK_IN', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
  SELECT count(*) INTO n FROM "attendance_exceptions" x JOIN "attendance_events" e ON e."id" = x."event_id"
   WHERE x."type" = 'MISSING_CLOCK_IN' AND x."status" = 'OPEN'
     AND x."local_date" <> "attendance_local_date"(e."occurred_at");
  IF n > 0 THEN
    RAISE EXCEPTION '% OPEN MISSING_CLOCK_IN exception(s) are not dated by their clock-out', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
  -- N1-c: a MISSING_CLOCK_OUT names its session.
  SELECT count(*) INTO n FROM "attendance_exceptions" WHERE "type" = 'MISSING_CLOCK_OUT' AND "session_id" IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION '% MISSING_CLOCK_OUT exception(s) name no session', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
END $$;

-- ================================================================================================
-- 2. Columns and constraints
-- ================================================================================================

-- v7.2 F5: audit rows record their (top-level) transaction, stamped by the database.
ALTER TABLE "audit_events" ADD COLUMN "created_xid" xid8;

-- 3. Sessions: lineage, void cause, partial uniqueness -----------------------------------------
ALTER TABLE "timed_sessions"
  ADD COLUMN "origin" VARCHAR(16) NOT NULL DEFAULT 'CAPTURE',
  ADD COLUMN "replaces_session_id" UUID,
  ADD COLUMN "void_reason" VARCHAR(32),
  ADD COLUMN "voided_by_event_id" UUID,
  ADD COLUMN "voided_at" TIMESTAMPTZ(3),
  ADD CONSTRAINT "timed_sessions_origin_check" CHECK (
    "origin" IN ('CAPTURE', 'RECONSTRUCTED') AND ("replaces_session_id" IS NULL OR "origin" = 'RECONSTRUCTED')),
  ADD CONSTRAINT "timed_sessions_void_check" CHECK (
    ("status" = 'VOID') = ("void_reason" IS NOT NULL)
    AND ("void_reason" IS NULL) = ("voided_by_event_id" IS NULL)
    AND ("void_reason" IS NULL) = ("voided_at" IS NULL)
    AND ("void_reason" IS NULL OR "void_reason" IN ('EVIDENCE_CORRECTED', 'EVIDENCE_VOIDED'))),
  ADD CONSTRAINT "timed_sessions_replaces_fkey" FOREIGN KEY ("replaces_session_id")
    REFERENCES "timed_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "timed_sessions_voided_by_fkey" FOREIGN KEY ("voided_by_event_id")
    REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- R5/R6/R7: transaction binding and recording instants.
ALTER TABLE "timed_sessions" ADD COLUMN "created_xid" xid8;

ALTER TABLE "attendance_events" ADD COLUMN "created_xid" xid8;

ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_chain_time_check" CHECK (
  "type" NOT IN ('CORRECTION', 'VOID') OR "occurred_at" = "received_at");

ALTER TABLE "attendance_exceptions" DROP CONSTRAINT "attendance_exceptions_superseded_check";

ALTER TABLE "attendance_exceptions" ADD CONSTRAINT "attendance_exceptions_superseded_check" CHECK (
  ("status" = 'SUPERSEDED') = ("superseded_at" IS NOT NULL)
  AND ("superseded_at" IS NULL) = ("superseded_reason" IS NULL)
  AND ("superseded_reason" IS NULL OR "superseded_reason" IN (
        'CAUSE_NO_LONGER_DERIVED', 'PUBLISHED_CANCELLATION', 'PUBLISHED_RELEASE',
        'PUBLISHED_COVERAGE_WITHDRAWN', 'EVIDENCE_CORRECTED', 'EVIDENCE_VOIDED'))
  AND ("superseded_derivation_hash" IS NULL OR octet_length("superseded_derivation_hash") = 32)
  AND ("superseded_derivation_hash" IS NULL OR "superseded_at" IS NOT NULL));

-- v7.1 V7-1: exceptions record the (top-level) transaction that raised them and that last changed their
-- status, stamped by the database (a SAVEPOINT does not change pg_current_xact_id(), unlike xmin).
ALTER TABLE "attendance_exceptions" ADD COLUMN "created_xid" xid8, ADD COLUMN "status_xid" xid8;

-- v4 N7 / B-6: the request records the head it was made against; an acceptance is bound to the
-- exact event its decider recorded in the same transaction.
ALTER TABLE "attendance_correction_requests" ADD COLUMN "basis_head_event_id" UUID;

ALTER TABLE "attendance_correction_requests" ADD CONSTRAINT "attendance_correction_requests_basis_head_event_id_fkey"
  FOREIGN KEY ("basis_head_event_id") REFERENCES "attendance_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ================================================================================================
-- 3. Indexes
-- ================================================================================================

CREATE UNIQUE INDEX "timed_sessions_replaces_key" ON "timed_sessions"("replaces_session_id")
  WHERE "replaces_session_id" IS NOT NULL;

DROP INDEX "timed_sessions_start_event_key";

DROP INDEX "timed_sessions_end_event_key";

DROP INDEX "timed_sessions_unresolved_event_key";

CREATE UNIQUE INDEX "timed_sessions_start_event_key" ON "timed_sessions"("start_event_id") WHERE "status" <> 'VOID';

CREATE UNIQUE INDEX "timed_sessions_end_event_key" ON "timed_sessions"("end_event_id") WHERE "status" <> 'VOID';

CREATE UNIQUE INDEX "timed_sessions_unresolved_event_key" ON "timed_sessions"("unresolved_event_id") WHERE "status" <> 'VOID';

DROP INDEX "session_breaks_start_event_key";

CREATE UNIQUE INDEX "session_breaks_start_event_key" ON "session_breaks"("session_id", "start_event_id");

CREATE INDEX "session_breaks_start_event_idx" ON "session_breaks"("start_event_id");

-- K-B (candidate B-20 rule): lets the kiosk compare corrected instants without scanning a Person's
-- whole history.
CREATE INDEX "attendance_events_corrected_idx" ON "attendance_events"("person_id", "corrected_occurred_at")
  WHERE "type" = 'CORRECTION';

-- v4 N2/N3/N6: one person-level commit-time check, re-run by every later write of the same
-- transaction (so SET CONSTRAINTS ... IMMEDIATE followed by more DML is checked again).
CREATE INDEX "attendance_events_chain_xid_idx" ON "attendance_events"("person_id", "created_xid")
  WHERE "type" IN ('CORRECTION', 'VOID');

CREATE INDEX "timed_sessions_reconstructed_xid_idx" ON "timed_sessions"("person_id", "created_xid")
  WHERE "origin" = 'RECONSTRUCTED';

CREATE INDEX "timed_sessions_void_idx" ON "timed_sessions"("person_id") WHERE "status" = 'VOID';

CREATE INDEX "session_breaks_end_event_idx" ON "session_breaks"("end_event_id");

CREATE UNIQUE INDEX "attendance_correction_requests_result_event_key" ON "attendance_correction_requests"("result_event_id")
  WHERE "result_event_id" IS NOT NULL;

-- v7 D-18 (ii): at most one OPEN MISSING_CLOCK_IN per clock-out (no duplicate open exceptions).
CREATE UNIQUE INDEX "attendance_exceptions_open_missing_clock_in_key" ON "attendance_exceptions"("event_id")
  WHERE "type" = 'MISSING_CLOCK_IN' AND "status" = 'OPEN';

-- ================================================================================================
-- 4. Account-link history (F2), audit transaction stamp (F5), immutable identifiers (N2)
-- ================================================================================================

-- F2 (R-3): a database-maintained account-link history. Every change of users.person_id is recorded,
-- append-only, in the changing transaction, so a transient unlink cannot hide a link from the guards.
-- Links that predate this migration are backfilled from the current links and from the audit trail
-- (`workforce.account.linked` / `.unlinked`, the only writers of users.person_id since Batch 2.4).
-- An audit record that names no readable account or no readable Person is recorded as
-- AUDIT_UNATTRIBUTABLE with the unknown side NULL, and then counts as a link of every account to
-- that Person (or of that account to every Person): it fails closed, as the API does (4.6A D3).
CREATE TABLE "user_person_link_history" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID,
  "person_id" UUID,
  "linked" BOOLEAN NOT NULL,
  "source" VARCHAR(32) NOT NULL,
  "recorded_xid" xid8 NOT NULL,
  "recorded_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "user_person_link_history_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "user_person_link_history_source_check" CHECK (
    "source" IN ('LINK_CHANGE', 'CURRENT_AT_MIGRATION', 'AUDIT_BACKFILL', 'AUDIT_UNATTRIBUTABLE')
    AND ("user_id" IS NOT NULL OR "person_id" IS NOT NULL)
    AND (("user_id" IS NULL OR "person_id" IS NULL) = ("source" = 'AUDIT_UNATTRIBUTABLE')))
);
CREATE INDEX "user_person_link_history_user_idx" ON "user_person_link_history"("user_id", "person_id");
CREATE INDEX "user_person_link_history_person_idx" ON "user_person_link_history"("person_id");

CREATE FUNCTION user_person_link_history_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'the account-link history is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "user_person_link_history_append_only" BEFORE UPDATE OR DELETE ON "user_person_link_history"
  FOR EACH ROW EXECUTE FUNCTION user_person_link_history_append_only();
CREATE TRIGGER "user_person_link_history_no_truncate" BEFORE TRUNCATE ON "user_person_link_history"
  FOR EACH STATEMENT EXECUTE FUNCTION user_person_link_history_append_only();

CREATE FUNCTION user_person_link_record() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."person_id" IS NOT NULL AND OLD."person_id" IS DISTINCT FROM NEW."person_id" THEN
    INSERT INTO "user_person_link_history" ("user_id", "person_id", "linked", "source", "recorded_xid", "recorded_at")
    VALUES (OLD."id", OLD."person_id", false, 'LINK_CHANGE', pg_current_xact_id(), clock_timestamp());
  END IF;
  IF NEW."person_id" IS NOT NULL AND (TG_OP = 'INSERT' OR OLD."person_id" IS DISTINCT FROM NEW."person_id") THEN
    INSERT INTO "user_person_link_history" ("user_id", "person_id", "linked", "source", "recorded_xid", "recorded_at")
    VALUES (NEW."id", NEW."person_id", true, 'LINK_CHANGE', pg_current_xact_id(), clock_timestamp());
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "users_person_link_history" AFTER INSERT OR UPDATE OF "person_id" ON "users"
  FOR EACH ROW EXECUTE FUNCTION user_person_link_record();

-- Backfill (read-only on users and audit_events; nothing existing is rewritten).
INSERT INTO "user_person_link_history" ("user_id", "person_id", "linked", "source", "recorded_xid", "recorded_at")
SELECT "id", "person_id", true, 'CURRENT_AT_MIGRATION', pg_current_xact_id(), clock_timestamp()
  FROM "users" WHERE "person_id" IS NOT NULL;
INSERT INTO "user_person_link_history" ("user_id", "person_id", "linked", "source", "recorded_xid", "recorded_at")
SELECT CASE WHEN a."details"->>'userId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (a."details"->>'userId')::uuid END,
       CASE WHEN a."subject_type" = 'person'
             AND a."subject_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN a."subject_id"::uuid END,
       a."action" = 'workforce.account.linked',
       CASE WHEN a."details"->>'userId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             AND a."subject_type" = 'person'
             AND a."subject_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN 'AUDIT_BACKFILL' ELSE 'AUDIT_UNATTRIBUTABLE' END,
       pg_current_xact_id(), a."occurred_at"
  FROM "audit_events" a
 WHERE a."action" IN ('workforce.account.linked', 'workforce.account.unlinked')
   AND a."outcome" = 'SUCCESS'
   AND (   a."details"->>'userId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR (a."subject_type" = 'person'
            AND a."subject_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'));
-- A record with neither side readable cannot be attributed to anything: fail closed for everyone.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM "audit_events" a
   WHERE a."action" IN ('workforce.account.linked', 'workforce.account.unlinked') AND a."outcome" = 'SUCCESS'
     AND NOT coalesce(a."details"->>'userId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
     AND NOT (a."subject_type" = 'person'
              AND coalesce(a."subject_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false));
  IF n > 0 THEN
    RAISE EXCEPTION '% account-link audit record(s) name neither a readable account nor a readable Person', n
      USING ERRCODE = 'check_violation', HINT = 'Incident review required before deploying (DEPLOYMENT.md).';
  END IF;
END $$;

-- The account is, or was, linked to the Person (F2, D-16, every database separation-of-duties rule).
CREATE FUNCTION attendance_account_ever_linked(p_user uuid, p_person uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $f$
  SELECT p_user IS NOT NULL AND (
    EXISTS (SELECT 1 FROM "users" u WHERE u."id" = p_user AND u."person_id" = p_person)
    OR EXISTS (SELECT 1 FROM "user_person_link_history" h WHERE h."user_id" = p_user AND h."person_id" = p_person)
    OR EXISTS (SELECT 1 FROM "user_person_link_history" h WHERE h."user_id" IS NULL AND h."person_id" = p_person)
    OR EXISTS (SELECT 1 FROM "user_person_link_history" h WHERE h."user_id" = p_user AND h."person_id" IS NULL));
$f$;

CREATE FUNCTION audit_event_xid_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW."created_xid" := pg_current_xact_id();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "audit_events_xid_stamp" BEFORE INSERT ON "audit_events" FOR EACH ROW EXECUTE FUNCTION audit_event_xid_stamp();

-- v7.3 N2: an account's id never changes (the link history and every actor reference rely on it).
CREATE FUNCTION users_id_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'an account''s id never changes' USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "users_id_immutable" BEFORE UPDATE OF "id" ON "users"
  FOR EACH ROW WHEN (NEW."id" IS DISTINCT FROM OLD."id") EXECUTE FUNCTION users_id_immutable();

-- v7.4: a Person's id never changes either (the link history keys on both ids).
CREATE FUNCTION persons_id_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'a Person''s id never changes' USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "persons_id_immutable" BEFORE UPDATE OF "id" ON "persons"
  FOR EACH ROW WHEN (NEW."id" IS DISTINCT FROM OLD."id") EXECUTE FUNCTION persons_id_immutable();

-- ================================================================================================
-- 5. Chain and evidence helpers
-- ================================================================================================

-- 1. Chain helpers -----------------------------------------------------------------------------
CREATE FUNCTION attendance_event_root(p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH RECURSIVE up(id, sup) AS (
    SELECT id, supersedes_event_id FROM attendance_events WHERE id = p_id
    UNION ALL
    SELECT e.id, e.supersedes_event_id FROM attendance_events e JOIN up ON e.id = up.sup)
  SELECT id FROM up WHERE sup IS NULL;
$$;

-- Effective value of a root's chain (ARCHITECTURE §3.2a): CORRECTION pushes a value,
-- VOID LAST_CORRECTION pops one, VOID EVENT voids.
CREATE FUNCTION attendance_event_effective(p_root uuid, OUT head_id uuid, OUT voided boolean,
                                           OUT effective_at timestamptz, OUT corrections int)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE cur uuid := p_root; ev record; stack timestamptz[];
BEGIN
  SELECT ARRAY[occurred_at] INTO stack FROM attendance_events WHERE id = p_root;
  IF stack IS NULL THEN RETURN; END IF;
  voided := false;
  LOOP
    SELECT id, type, corrected_occurred_at, void_scope INTO ev FROM attendance_events
      WHERE supersedes_event_id = cur AND type IN ('CORRECTION', 'VOID');
    EXIT WHEN NOT FOUND;
    cur := ev.id;
    IF ev.type = 'CORRECTION' THEN
      voided := false; stack := stack || ev.corrected_occurred_at;
    ELSIF ev.void_scope = 'EVENT' THEN
      voided := true;
    ELSE
      stack := stack[1:cardinality(stack) - 1]; voided := false;
    END IF;
  END LOOP;
  head_id := cur; effective_at := stack[cardinality(stack)]; corrections := cardinality(stack) - 1;
END;
$$;

CREATE FUNCTION attendance_reconstructing() RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(current_setting('iok.attendance_reconstruction', true), '') = pg_current_xact_id()::text;
$$;

-- v6 N5-5
CREATE FUNCTION attendance_missing_clock_in_applies(p_event uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $f$
  SELECT p_event IS NOT NULL
     AND EXISTS (SELECT 1 FROM "attendance_events" e WHERE e."id" = p_event AND e."type" = 'CLOCK_OUT' AND e."supersedes_event_id" IS NULL)
     AND NOT (attendance_event_effective(p_event)).voided
     AND NOT EXISTS (SELECT 1 FROM "timed_sessions" t WHERE t."end_event_id" = p_event AND t."status" <> 'VOID');
$f$;

-- v6 N5-1
CREATE FUNCTION attendance_evidence_matches(p_root uuid, p_at timestamptz) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $f$
  SELECT NOT eff.voided AND eff.effective_at = p_at FROM attendance_event_effective(p_root) eff;
$f$;

-- ================================================================================================
-- 6. Guards, rebuilt from their latest committed definitions
-- ================================================================================================

CREATE OR REPLACE FUNCTION "attendance_event_insert_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE root_type attendance_event_type; head record; eff record;
BEGIN
  -- R5/R7: MANUAL and chain events record their transaction; chain events are stamped with the
  -- recording instant, inside this transaction.
  -- v4: chain events are always MANUAL and always record their transaction.
  IF NEW."type" IN ('CORRECTION', 'VOID') AND NEW."source" <> 'MANUAL' THEN
    RAISE EXCEPTION 'a correction or void is recorded by an account' USING ERRCODE = 'check_violation';
  END IF;
  NEW."created_xid" := pg_current_xact_id();  -- v6 N5-4: every source
  IF NEW."type" IN ('CORRECTION', 'VOID') AND NOT (
       -- received_at is stored at millisecond precision, so the bounds are widened by its rounding.
       NEW."received_at" >= transaction_timestamp() - interval '1 millisecond'
       AND NEW."received_at" <= clock_timestamp() + interval '1 millisecond') THEN
    RAISE EXCEPTION 'a correction or void is stamped when it is recorded' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."local_date" <> "attendance_local_date"(NEW."occurred_at") THEN
    RAISE EXCEPTION 'an attendance event''s local date is the organization date of its instant'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."declared_assignment_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "assignments" a
       WHERE a."id" = NEW."declared_assignment_id" AND a."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'a declared assignment belongs to the event''s Person' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."supersedes_event_id" IS NOT NULL THEN
    SELECT "type", "void_scope", "person_id" INTO head FROM "attendance_events" WHERE "id" = NEW."supersedes_event_id";
    IF NOT FOUND OR head."person_id" <> NEW."person_id" THEN
      RAISE EXCEPTION 'a correction or void supersedes an event of the same Person' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type" INTO root_type FROM "attendance_events" WHERE "id" = attendance_event_root(NEW."supersedes_event_id");
    IF root_type NOT IN ('CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END') THEN
      RAISE EXCEPTION 'only clock and break evidence is corrected or voided' USING ERRCODE = 'check_violation';
    END IF;
    eff := attendance_event_effective(attendance_event_root(NEW."supersedes_event_id"));
    IF NEW."type" = 'CORRECTION' AND (NEW."corrected_occurred_at" IS NULL OR NEW."corrected_occurred_at" > NEW."received_at") THEN
      RAISE EXCEPTION 'a correction gives a past instant' USING ERRCODE = 'check_violation';
    END IF;
    -- Decision B-15: a corrected instant stays within 24 hours of the original evidence.
    IF NEW."type" = 'CORRECTION' AND abs(extract(epoch FROM NEW."corrected_occurred_at" - (
         SELECT "occurred_at" FROM "attendance_events" WHERE "id" = attendance_event_root(NEW."supersedes_event_id")))) > 86400 THEN
      RAISE EXCEPTION 'a correction stays within 24 hours of the original evidence' USING ERRCODE = 'check_violation';
    END IF;
    IF eff.voided THEN  -- un-voiding is not in Batch B (decision B-4)
      RAISE EXCEPTION 'a voided event is not corrected or voided again' USING ERRCODE = 'check_violation';
    END IF;
    -- v4 N3: a correction changes the effective instant.
    IF NEW."type" = 'CORRECTION' AND NEW."corrected_occurred_at" = eff.effective_at THEN
      RAISE EXCEPTION 'a correction changes the effective instant' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."type" = 'VOID' AND NEW."void_scope" = 'LAST_CORRECTION' AND eff.corrections = 0 THEN
      RAISE EXCEPTION 'there is no correction to revert' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- v4 N7: a correction, a void, or manual evidence recorded by the reconstruction is never
  -- recorded by an account linked to the Person (no override). Historical links are the API's.
  IF NEW."source" = 'MANUAL' AND (NEW."type" IN ('CORRECTION', 'VOID') OR attendance_reconstructing())
     AND attendance_account_ever_linked(NEW."actor_user_id", NEW."person_id") THEN
    RAISE EXCEPTION 'a Person''s evidence is never corrected by their own account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Batch 4.4 block, carried over unchanged from 20261201120000_presence_confirmations.
  IF NEW."type" = 'PRESENCE_CONFIRM' THEN
    IF NEW."declared_assignment_id" IS NOT NULL THEN
      RAISE EXCEPTION 'a presence confirmation carries no assignment declaration'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."occurrence_id" IS NOT NULL AND (
         NEW."occurrence_revision" IS NULL OR NOT EXISTS (
           SELECT 1 FROM "shift_occurrences" o
           WHERE o."id" = NEW."occurrence_id" AND o."published_revision" >= NEW."occurrence_revision"
             AND (o."person_id" = NEW."person_id" OR EXISTS (
                   SELECT 1 FROM "coverage_assignments" c
                   WHERE c."occurrence_id" = o."id" AND c."substitute_person_id" = NEW."person_id"
                     AND c."published_revision" IS NOT NULL)))) THEN
      RAISE EXCEPTION 'a presence confirmation names the Person''s own published occurrence'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "timed_session_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ev RECORD; eff RECORD; old_s RECORD;
  reconstructing boolean := attendance_reconstructing();
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."created_xid" := pg_current_xact_id();
    IF NEW."origin" = 'CAPTURE' THEN
      -- Unchanged 4.3A rule.
      IF NEW."status" <> 'OPEN' THEN
        RAISE EXCEPTION 'a timed session starts OPEN' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."horizon_at" <> NEW."start_at" + make_interval(mins => NEW."max_session_minutes") THEN
        RAISE EXCEPTION 'a new session''s horizon is its start plus its maximum length' USING ERRCODE = 'check_violation';
      END IF;
      SELECT "type", "person_id", "occurred_at", "local_date" INTO ev FROM "attendance_events" WHERE "id" = NEW."start_event_id";
      IF NOT FOUND OR ev."type" <> 'CLOCK_IN' OR ev."person_id" <> NEW."person_id"
         OR ev."occurred_at" <> NEW."start_at" OR ev."local_date" <> NEW."local_date"
         OR EXISTS (SELECT 1 FROM "attendance_events" c WHERE c."supersedes_event_id" = NEW."start_event_id")  -- v4 N4: never corrected or voided evidence
         OR EXISTS (SELECT 1 FROM "attendance_correction_requests" q WHERE q."result_event_id" = NEW."start_event_id") THEN  -- v5 V4-7
        RAISE EXCEPTION 'a session starts at its Person''s CLOCK_IN event' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END IF;
    -- RECONSTRUCTED: built from effective evidence, only by the reconstruction transaction.
    IF NOT reconstructing THEN
      RAISE EXCEPTION 'only the reconstruction inserts a reconstructed session' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."status" NOT IN ('CLOSED', 'UNRESOLVED') OR NEW."void_reason" IS NOT NULL THEN
      RAISE EXCEPTION 'a reconstructed session is CLOSED or UNRESOLVED' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id" INTO ev FROM "attendance_events" WHERE "id" = NEW."start_event_id";
    eff := attendance_event_effective(NEW."start_event_id");
    IF NOT FOUND OR ev."type" <> 'CLOCK_IN' OR ev."person_id" <> NEW."person_id" OR eff.voided
       OR eff.effective_at <> NEW."start_at" OR "attendance_local_date"(NEW."start_at") <> NEW."local_date" THEN
      RAISE EXCEPTION 'a reconstructed session starts at the effective instant of its Person''s live CLOCK_IN'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" = 'CLOSED' THEN
      SELECT "type", "person_id" INTO ev FROM "attendance_events" WHERE "id" = NEW."end_event_id";
      eff := attendance_event_effective(NEW."end_event_id");
      IF NOT FOUND OR ev."type" <> 'CLOCK_OUT' OR ev."person_id" <> NEW."person_id" OR eff.voided
         OR eff.effective_at <> NEW."end_at"
         OR NEW."horizon_at" <> NEW."start_at" + make_interval(mins => NEW."max_session_minutes") THEN
        RAISE EXCEPTION 'a reconstructed session closes at the effective instant of its Person''s live CLOCK_OUT'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      SELECT "type", "person_id", "occurred_at" INTO ev FROM "attendance_events" WHERE "id" = NEW."unresolved_event_id";
      IF NOT FOUND OR ev."type" NOT IN ('SESSION_ABANDONED', 'SESSION_UNRESOLVED')
         OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" < NEW."start_at"
         -- v4 N5: the horizon is the capture rule's, from the effective start.
         OR NEW."horizon_at" <> least(ev."occurred_at", NEW."start_at" + make_interval(mins => NEW."max_session_minutes"))
         OR NEW."horizon_at" <= NEW."start_at" THEN
        RAISE EXCEPTION 'a reconstructed UNRESOLVED session keeps its marker' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW."replaces_session_id" IS NOT NULL THEN
      SELECT * INTO old_s FROM "timed_sessions" WHERE "id" = NEW."replaces_session_id";
      IF NOT FOUND OR old_s."status" <> 'VOID' OR old_s."void_reason" <> 'EVIDENCE_CORRECTED'
         OR old_s."person_id" <> NEW."person_id" OR old_s."local_date" <> NEW."local_date"
         OR old_s."start_event_id" <> NEW."start_event_id"
         OR old_s."session_rules_revision_id" <> NEW."session_rules_revision_id"
         OR old_s."max_session_minutes" <> NEW."max_session_minutes"
         OR old_s."long_session_minutes" IS DISTINCT FROM NEW."long_session_minutes"
         OR old_s."policy_revision_ids" <> NEW."policy_revision_ids" THEN
        RAISE EXCEPTION 'a replacement takes the place of its voided session, on its date, with its rules'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."start_event_id" <> OLD."start_event_id" OR NEW."start_at" <> OLD."start_at"
     OR NEW."session_rules_revision_id" <> OLD."session_rules_revision_id"
     OR NEW."max_session_minutes" <> OLD."max_session_minutes"
     OR NEW."long_session_minutes" IS DISTINCT FROM OLD."long_session_minutes"
     OR NEW."policy_revision_ids" <> OLD."policy_revision_ids"
     OR NEW."created_at" <> OLD."created_at"
     OR NEW."created_xid" IS DISTINCT FROM OLD."created_xid"
     OR NEW."origin" <> OLD."origin" OR NEW."replaces_session_id" IS DISTINCT FROM OLD."replaces_session_id" THEN
    RAISE EXCEPTION 'a session''s start and rules never change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Batch B: voiding is only the reconstruction's, only of a CLOSED or UNRESOLVED session, with its cause.
  IF NEW."status" = 'VOID' AND OLD."status" <> 'VOID' THEN
    IF NOT reconstructing OR OLD."status" NOT IN ('CLOSED', 'UNRESOLVED')
       OR OLD."created_xid" = pg_current_xact_id()  -- v4 N1: never a session built by this transaction
       OR NEW."end_at" IS DISTINCT FROM OLD."end_at" OR NEW."horizon_at" <> OLD."horizon_at"
       OR NEW."end_event_id" IS DISTINCT FROM OLD."end_event_id"
       OR NEW."unresolved_event_id" IS DISTINCT FROM OLD."unresolved_event_id"
       -- R2: the cause is a chain event (or a missing-punch BREAK_END) of this transaction, on
       -- one of this session's own roots, and the reason matches it.
       OR NOT EXISTS (
         SELECT 1 FROM "attendance_events" e
         WHERE e."id" = NEW."voided_by_event_id" AND e."person_id" = NEW."person_id"
           AND e."created_xid" = pg_current_xact_id()
           AND (
             (e."type" IN ('CORRECTION', 'VOID') AND attendance_event_root(e."id") IN (
                SELECT x FROM unnest(ARRAY[OLD."start_event_id", OLD."end_event_id"]) x
                UNION SELECT b."start_event_id" FROM "session_breaks" b WHERE b."session_id" = OLD."id"
                UNION SELECT b."end_event_id" FROM "session_breaks" b WHERE b."session_id" = OLD."id"))
             OR (e."type" = 'BREAK_END' AND NEW."void_reason" = 'EVIDENCE_CORRECTED'))
           AND ((NEW."void_reason" = 'EVIDENCE_VOIDED') = (
                 e."type" = 'VOID' AND e."void_scope" = 'EVENT'
                 AND attendance_event_root(e."id") = OLD."start_event_id"))) THEN
      RAISE EXCEPTION 'a session is voided only by the reconstruction, with its cause' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."void_reason" IS DISTINCT FROM OLD."void_reason" OR NEW."voided_by_event_id" IS DISTINCT FROM OLD."voided_by_event_id"
     OR NEW."voided_at" IS DISTINCT FROM OLD."voided_at" THEN
    RAISE EXCEPTION 'a void cause is recorded only with the transition' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."unresolved_event_id" IS DISTINCT FROM OLD."unresolved_event_id"
     AND NOT (OLD."status" = 'OPEN' AND NEW."status" = 'UNRESOLVED') THEN  -- v6.2 N6-3
    RAISE EXCEPTION 'an unresolved marker is recorded only when the session becomes UNRESOLVED' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."horizon_at" > OLD."horizon_at" THEN
    RAISE EXCEPTION 'a session horizon never extends' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."horizon_at" <> OLD."horizon_at" AND NOT (OLD."status" = 'OPEN' AND NEW."status" = 'UNRESOLVED') THEN
    RAISE EXCEPTION 'a session horizon changes only when the session becomes UNRESOLVED' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'VOID' OR (OLD."status" = 'CLOSED' AND NEW."status" <> 'VOID') THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'a % session does not change', OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" = 'CLOSED' THEN
    SELECT "type", "person_id", "occurred_at" INTO ev FROM "attendance_events" WHERE "id" = NEW."end_event_id";
    IF NOT FOUND OR ev."type" <> 'CLOCK_OUT' OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" <> NEW."end_at"
       OR EXISTS (SELECT 1 FROM "attendance_events" c WHERE c."supersedes_event_id" = NEW."end_event_id") THEN  -- v4 N4
      RAISE EXCEPTION 'a session closes at its Person''s CLOCK_OUT event' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "session_breaks" b WHERE b."session_id" = NEW."id" AND b."end_at" IS NULL) THEN
      RAISE EXCEPTION 'a session closes only after its open break is closed' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "session_breaks" b WHERE b."session_id" = NEW."id" AND b."auto_closed"
                 AND b."end_event_id" IS DISTINCT FROM NEW."end_event_id") THEN  -- v6.2 N6-1
      RAISE EXCEPTION 'an auto-closed break ends at its own session''s clock-out' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "session_breaks" b WHERE b."session_id" = NEW."id"
                 AND (b."start_at" > NEW."end_at" OR b."end_at" > NEW."end_at")) THEN  -- v6.3 N7-3; v6.4 N8-3: a zero-length break at the end is inside
      RAISE EXCEPTION 'a session closes after all of its breaks' USING ERRCODE = 'check_violation';
    END IF;
    -- v5 V4-9: a reconstructed UNRESOLVED session is closed in place only by an accepted request.
    IF OLD."status" = 'UNRESOLVED' AND NEW."origin" = 'RECONSTRUCTED' AND NOT EXISTS (
         SELECT 1 FROM "attendance_correction_requests" q
         WHERE q."result_event_id" = NEW."end_event_id" AND q."status" = 'ACCEPTED') THEN
      RAISE EXCEPTION 'a reconstructed session is closed only by an accepted request' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."status" = 'UNRESOLVED' THEN
    IF OLD."status" <> 'OPEN' AND NEW."unresolved_event_id" IS DISTINCT FROM OLD."unresolved_event_id" THEN
      RAISE EXCEPTION 'an unresolved session keeps its cause' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'OPEN' AND NOT EXISTS (SELECT 1 FROM "attendance_events" m
         WHERE m."id" = NEW."unresolved_event_id" AND m."created_xid" = pg_current_xact_id()) THEN  -- v6.4 N8-2
      RAISE EXCEPTION 'a session becomes UNRESOLVED with a marker recorded with the transition' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id", "occurred_at" INTO ev FROM "attendance_events" WHERE "id" = NEW."unresolved_event_id";
    IF NOT FOUND OR ev."type" NOT IN ('SESSION_ABANDONED', 'SESSION_UNRESOLVED')
       OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" < NEW."start_at" THEN
      RAISE EXCEPTION 'a session becomes UNRESOLVED only through its Person''s evidence' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."status" = 'OPEN' THEN
    IF OLD."status" <> 'OPEN' OR NEW."horizon_at" <> OLD."horizon_at" THEN
      RAISE EXCEPTION 'a session never reopens' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "session_break_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s RECORD; ev RECORD; eff RECORD; s_found boolean;
  reconstructing boolean := attendance_reconstructing();
BEGIN
  SELECT "person_id", "status", "start_at", "end_at", "horizon_at", "origin", "end_event_id",
         "created_xid" = pg_current_xact_id() AS same_tx INTO s
    FROM "timed_sessions" WHERE "id" = NEW."session_id";
  s_found := FOUND;
  IF TG_OP = 'INSERT' THEN
    -- A break start is used by at most one live session (the Person row lock serializes writers).
    PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM "session_breaks" b JOIN "timed_sessions" t ON t."id" = b."session_id"
               WHERE b."start_event_id" = NEW."start_event_id" AND t."status" <> 'VOID') THEN
      RAISE EXCEPTION 'a break start belongs to one live session' USING ERRCODE = 'unique_violation';
    END IF;
    IF s_found AND s."status" = 'OPEN' THEN
      -- Unchanged 4.3A rule.
      IF s."person_id" <> NEW."person_id" OR NEW."start_at" < s."start_at" OR NEW."start_at" >= s."horizon_at"
         OR NEW."end_at" IS NOT NULL THEN
        RAISE EXCEPTION 'a break starts inside its Person''s OPEN session' USING ERRCODE = 'check_violation';
      END IF;
      SELECT "type", "person_id", "occurred_at" INTO ev FROM "attendance_events" WHERE "id" = NEW."start_event_id";
      IF NOT FOUND OR ev."type" <> 'BREAK_START' OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" <> NEW."start_at"
         OR EXISTS (SELECT 1 FROM "attendance_events" c WHERE c."supersedes_event_id" = NEW."start_event_id") THEN  -- v4 N4
        RAISE EXCEPTION 'a break starts at its Person''s BREAK_START event' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END IF;
    -- Reconstructed breaks: complete, inside the session, built in the session's own transaction.
    IF NOT reconstructing OR NOT s_found OR s."origin" <> 'RECONSTRUCTED' OR s."status" = 'VOID'
       OR NOT s."same_tx" OR s."person_id" <> NEW."person_id"
       OR (NEW."end_at" IS NULL AND s."status" <> 'UNRESOLVED')
       OR NEW."start_at" < s."start_at" OR NEW."start_at" >= s."horizon_at"
       OR NEW."end_at" > coalesce(s."end_at", s."horizon_at") THEN
      RAISE EXCEPTION 'a break is added to a closed session only by its reconstruction' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "type", "person_id" INTO ev FROM "attendance_events" WHERE "id" = NEW."start_event_id";
    eff := attendance_event_effective(NEW."start_event_id");
    IF NOT FOUND OR ev."type" <> 'BREAK_START' OR ev."person_id" <> NEW."person_id" OR eff.voided
       OR eff.effective_at <> NEW."start_at" THEN
      RAISE EXCEPTION 'a reconstructed break starts at its live BREAK_START' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."end_at" IS NULL THEN RETURN NEW; END IF;  -- R4: an UNRESOLVED session's open break
    SELECT "type", "person_id" INTO ev FROM "attendance_events" WHERE "id" = NEW."end_event_id";
    eff := attendance_event_effective(NEW."end_event_id");
    IF NOT FOUND OR ev."person_id" <> NEW."person_id" OR eff.voided OR eff.effective_at <> NEW."end_at"
       OR ev."type" <> (CASE WHEN NEW."auto_closed" THEN 'CLOCK_OUT' ELSE 'BREAK_END' END)::"attendance_event_type"
       OR (NEW."auto_closed" AND NEW."end_event_id" IS DISTINCT FROM s."end_event_id") THEN
      RAISE EXCEPTION 'a reconstructed break ends at its live BREAK_END (or its session''s CLOCK_OUT)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."session_id" <> OLD."session_id" OR NEW."person_id" <> OLD."person_id"
     OR NEW."start_event_id" <> OLD."start_event_id" OR NEW."start_at" <> OLD."start_at"
     OR NEW."created_at" <> OLD."created_at" OR OLD."end_at" IS NOT NULL
     OR s."status" = 'VOID'  -- v5 V4-4: a VOID session's breaks are history
     -- v6 N5-3: only a further replacement changes them; v6.1: except the auto-close by the CLOCK_OUT
     -- that this transaction's accepted missing-punch request records (B-19/D-1 path, review W4).
     OR (s."origin" = 'RECONSTRUCTED' AND NOT (NEW."auto_closed" AND EXISTS (
           SELECT 1 FROM "attendance_correction_requests" q JOIN "attendance_events" c ON c."id" = q."result_event_id"
           WHERE q."result_event_id" = NEW."end_event_id" AND q."status" = 'ACCEPTED' AND q."kind" = 'MISSING_PUNCH'
             AND c."type" = 'CLOCK_OUT' AND c."created_xid" = pg_current_xact_id()
             AND q."person_id" = NEW."person_id"
             AND NOT EXISTS (SELECT 1 FROM "timed_sessions" o WHERE o."end_event_id" = NEW."end_event_id"
                               AND o."id" <> NEW."session_id" AND o."status" <> 'VOID')))) THEN  -- v6.2 N6-1
    RAISE EXCEPTION 'a break only closes, once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."end_at" IS NOT NULL THEN
    SELECT "type", "person_id", "occurred_at" INTO ev FROM "attendance_events" WHERE "id" = NEW."end_event_id";
    IF NOT FOUND OR ev."person_id" <> NEW."person_id" OR ev."occurred_at" <> NEW."end_at"
       OR ev."type" <> (CASE WHEN NEW."auto_closed" THEN 'CLOCK_OUT' ELSE 'BREAK_END' END)::"attendance_event_type"
       OR NEW."end_at" > s."horizon_at" OR EXISTS (SELECT 1 FROM "attendance_events" c WHERE c."supersedes_event_id" = NEW."end_event_id") THEN  -- v4 N4
      RAISE EXCEPTION 'a break closes at its Person''s BREAK_END (or the CLOCK_OUT that closes it)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "attendance_exception_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'an attendance exception is raised OPEN' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW."event_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "attendance_events" e
          WHERE e."id" = NEW."event_id" AND e."person_id" = NEW."person_id"))
       OR (NEW."session_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "timed_sessions" s
          WHERE s."id" = NEW."session_id" AND s."person_id" = NEW."person_id"))
       OR (NEW."break_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "session_breaks" b
          WHERE b."id" = NEW."break_id" AND b."person_id" = NEW."person_id"))
       -- Batch 4.4: a confirmation subject is the Person's own; an occurrence subject is one the
       -- Person holds or covers (never another Person's responsibility).
       OR (NEW."confirmation_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "presence_confirmations" p
          WHERE p."id" = NEW."confirmation_id" AND p."person_id" = NEW."person_id"))
       OR (NEW."occurrence_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "shift_occurrences" o
          WHERE o."id" = NEW."occurrence_id" AND (o."person_id" = NEW."person_id" OR EXISTS (
            SELECT 1 FROM "coverage_assignments" c
            WHERE c."occurrence_id" = o."id" AND c."substitute_person_id" = NEW."person_id")))) THEN
      RAISE EXCEPTION 'an attendance exception concerns its own Person''s evidence'
        USING ERRCODE = 'check_violation';
    END IF;
    -- v5 V4-5: capture-state exceptions are never raised on a VOID session or its breaks.
    IF EXISTS (  -- v6 N5-6: any type
         SELECT 1 FROM "timed_sessions" s
         WHERE s."status" = 'VOID' AND (s."id" = NEW."session_id"
           OR s."id" = (SELECT b."session_id" FROM "session_breaks" b WHERE b."id" = NEW."break_id"))) THEN
      RAISE EXCEPTION 'an exception is not raised on a voided session' USING ERRCODE = 'check_violation';
    END IF;
    -- v6 N5-5: MISSING_CLOCK_IN concerns a live CLOCK_OUT that ends no live session.
    IF NEW."type" = 'MISSING_CLOCK_IN' AND NOT attendance_missing_clock_in_applies(NEW."event_id") THEN
      RAISE EXCEPTION 'MISSING_CLOCK_IN concerns a live clock-out outside any live session' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."type" = 'MISSING_CLOCK_IN'  -- v7 D-18 (ii)
       AND NEW."local_date" <> "attendance_local_date"((attendance_event_effective(NEW."event_id")).effective_at) THEN
      RAISE EXCEPTION 'MISSING_CLOCK_IN is dated by its clock-out''s effective instant' USING ERRCODE = 'check_violation';
    END IF;
    -- v7.4 N1 (insert path): a MISSING_CLOCK_OUT names its session, and is never raised on a session that an
    -- accepted request closed.
    IF NEW."type" = 'MISSING_CLOCK_OUT' AND NEW."session_id" IS NULL THEN
      RAISE EXCEPTION 'MISSING_CLOCK_OUT names its session' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."type" = 'MISSING_CLOCK_OUT' AND EXISTS (
         SELECT 1 FROM "timed_sessions" s JOIN "attendance_correction_requests" q ON q."result_event_id" = s."end_event_id"
         WHERE s."id" = NEW."session_id" AND q."status" = 'ACCEPTED') THEN
      RAISE EXCEPTION 'a session closed by an accepted request raises no MISSING_CLOCK_OUT' USING ERRCODE = 'check_violation';
    END IF;
    -- Batch 4.5A: only the derivation records a derivation owner, and only for its own types.
    IF NEW."derivation_owner_date" IS NOT NULL AND NEW."type" NOT IN (
         'UNSCHEDULED_ATTENDANCE', 'AMBIGUOUS_ALLOCATION', 'LATE_START', 'EARLY_DEPARTURE',
         'UNAUTHORIZED_OVERLAP', 'REQUIRED_BREAK_NOT_TAKEN', 'LOCATION_MISMATCH') THEN
      RAISE EXCEPTION 'only derivation exceptions record a derivation owner'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Transaction stamps (stamped here, after every check, so no other trigger order matters).
    NEW."created_xid" := pg_current_xact_id(); NEW."status_xid" := NULL;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id" OR NEW."local_date" <> OLD."local_date"
     OR NEW."type" <> OLD."type" OR NEW."severity" <> OLD."severity"
     OR NEW."owner_program_id" IS DISTINCT FROM OLD."owner_program_id"
     OR NEW."event_id" IS DISTINCT FROM OLD."event_id" OR NEW."session_id" IS DISTINCT FROM OLD."session_id"
     OR NEW."break_id" IS DISTINCT FROM OLD."break_id"
     OR NEW."occurrence_id" IS DISTINCT FROM OLD."occurrence_id"
     OR NEW."confirmation_id" IS DISTINCT FROM OLD."confirmation_id"
     OR NEW."derivation_owner_date" IS DISTINCT FROM OLD."derivation_owner_date"
     OR NEW."dedupe_key" <> OLD."dedupe_key" OR NEW."details" <> OLD."details"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'an attendance exception''s cause never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'OPEN' AND NEW."status" IN ('RESOLVED', 'DISMISSED', 'SUPERSEDED'))
       OR (OLD."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" = 'OPEN')) THEN
    RAISE EXCEPTION 'attendance exception transition % -> % is not allowed', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  -- v7.2 F4: a resolution is recorded only with its status transition.
  IF NEW."status" = OLD."status" AND (NEW."resolved_by_id" IS DISTINCT FROM OLD."resolved_by_id"
       OR NEW."resolution_reason" IS DISTINCT FROM OLD."resolution_reason" OR NEW."resolved_at" IS DISTINCT FROM OLD."resolved_at") THEN
    RAISE EXCEPTION 'a resolution is recorded only with its status transition' USING ERRCODE = 'check_violation';
  END IF;
  -- v7.3 F4: a decision is made once per transaction (no reopen-and-redecide rewrite in one transaction).
  IF NEW."status" <> OLD."status" AND OLD."status_xid" = pg_current_xact_id() THEN
    RAISE EXCEPTION 'an exception''s status changes once per transaction' USING ERRCODE = 'check_violation';
  END IF;
  -- v7.3 N1: the B-19 resolution is durable: a MISSING_CLOCK_OUT whose session an accepted request closed
  -- is never reopened.
  IF OLD."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" = 'OPEN' AND NEW."type" = 'MISSING_CLOCK_OUT' AND EXISTS (
       SELECT 1 FROM "timed_sessions" s JOIN "attendance_correction_requests" q ON q."result_event_id" = s."end_event_id"
       WHERE s."id" = NEW."session_id" AND q."status" = 'ACCEPTED') THEN
    RAISE EXCEPTION 'a missing clock-out resolved by an accepted request is not reopened' USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 4.5A (Q4): a supersession is recorded once, with its transition, and never changes.
  IF (NEW."superseded_at" IS DISTINCT FROM OLD."superseded_at"
      OR NEW."superseded_reason" IS DISTINCT FROM OLD."superseded_reason"
      OR NEW."superseded_derivation_hash" IS DISTINCT FROM OLD."superseded_derivation_hash")
     AND NOT (OLD."status" = 'OPEN' AND NEW."status" = 'SUPERSEDED') THEN
    RAISE EXCEPTION 'a supersession is recorded only with its transition' USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 4.6-min A (D3): an exception is never resolved or dismissed by its own Person (no
  -- override). The reopening actor is not stored on the row; the API refuses self-reopening.
  IF NEW."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" IS DISTINCT FROM OLD."status"
     AND attendance_account_ever_linked(NEW."resolved_by_id", NEW."person_id") THEN
    RAISE EXCEPTION 'an attendance exception is never reviewed by its own Person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Batch 4.6-min B (AI18): an exception about a VOID session is never reopened.
  IF OLD."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" = 'OPEN' AND EXISTS (
       SELECT 1 FROM "timed_sessions" s
       WHERE s."status" = 'VOID' AND (s."id" = NEW."session_id"
         OR s."id" = (SELECT b."session_id" FROM "session_breaks" b WHERE b."id" = NEW."break_id"))) THEN
    RAISE EXCEPTION 'an exception about a voided session is not reopened' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" = 'OPEN' AND NEW."type" = 'MISSING_CLOCK_IN'
     AND NOT attendance_missing_clock_in_applies(NEW."event_id") THEN  -- v6 N5-5
    RAISE EXCEPTION 'MISSING_CLOCK_IN concerns a live clock-out outside any live session' USING ERRCODE = 'check_violation';
  END IF;
  -- Review finding 2 (F3): a reopened MISSING_CLOCK_IN is on its orphan's effective date, as at insert.
  IF OLD."status" IN ('RESOLVED', 'DISMISSED') AND NEW."status" = 'OPEN' AND NEW."type" = 'MISSING_CLOCK_IN'
     AND NEW."local_date" <> "attendance_local_date"((attendance_event_effective(NEW."event_id")).effective_at) THEN
    RAISE EXCEPTION 'MISSING_CLOCK_IN is dated by its clock-out''s effective instant' USING ERRCODE = 'check_violation';
  END IF;
  -- Batch 4.6-min B (AI18): the reconstruction supersedes capture-state exceptions whose cause it
  -- replaced: those of a VOID session or its breaks, and MISSING_CLOCK_IN of a CLOCK_OUT that is
  -- no longer an orphan or no longer live. Never security or capture-fact exceptions.
  IF OLD."status" = 'OPEN' AND NEW."status" = 'SUPERSEDED'
     AND NEW."superseded_reason" IN ('EVIDENCE_CORRECTED', 'EVIDENCE_VOIDED') THEN
    IF coalesce(current_setting('iok.attendance_reconstruction', true), '') <> pg_current_xact_id()::text THEN
      RAISE EXCEPTION 'only the reconstruction supersedes for corrected evidence' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT (
         (OLD."type" IN ('MISSING_CLOCK_OUT', 'BREAK_END_MISSING', 'LONG_SESSION') AND EXISTS (
            SELECT 1 FROM "timed_sessions" s
            WHERE s."status" = 'VOID' AND EXISTS (SELECT 1 FROM "attendance_events" v
                WHERE v."id" = s."voided_by_event_id" AND v."created_xid" = pg_current_xact_id()) AND (s."id" = OLD."session_id"
              OR s."id" = (SELECT b."session_id" FROM "session_breaks" b WHERE b."id" = OLD."break_id"))))
         OR (OLD."type" = 'MISSING_CLOCK_IN' AND OLD."event_id" IS NOT NULL AND (
            (attendance_event_effective(OLD."event_id")).voided
            -- v7 D-18 (ii): this transaction moved the orphan to another organization date
            OR (NEW."superseded_reason" = 'EVIDENCE_CORRECTED' AND EXISTS (
                  SELECT 1 FROM "attendance_events" c WHERE c."type" IN ('CORRECTION', 'VOID') AND c."created_xid" = pg_current_xact_id()  -- v7.2 F3
                    AND attendance_event_root(c."id") = OLD."event_id")
                AND OLD."local_date" <> "attendance_local_date"((attendance_event_effective(OLD."event_id")).effective_at))
            OR EXISTS (
              SELECT 1 FROM "timed_sessions" s WHERE s."status" <> 'VOID' AND s."end_event_id" = OLD."event_id"
                AND s."created_xid" = pg_current_xact_id() AND s."origin" = 'RECONSTRUCTED')))) THEN
      RAISE EXCEPTION 'this exception''s cause was not replaced' USING ERRCODE = 'check_violation';
    END IF;
    NEW."created_xid" := OLD."created_xid";
    NEW."status_xid" := CASE WHEN NEW."status" IS DISTINCT FROM OLD."status" THEN pg_current_xact_id() ELSE OLD."status_xid" END;
    RETURN NEW;
  END IF;
  IF OLD."status" = 'OPEN' AND NEW."status" = 'SUPERSEDED' THEN
    -- Only the derivation supersedes, and only what it owns: derivation-raised exceptions, or a
    -- PRESENCE_NOT_CONFIRMED prompt whose responsibility a published cancellation or release
    -- removed. Never capture-time, security or SCHEDULE_CHANGED_AFTER_CAPTURE exceptions.
    IF coalesce(current_setting('iok.attendance_derivation', true), '') <> 'on' THEN
      RAISE EXCEPTION 'only the derivation supersedes an exception' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT (
         (OLD."derivation_owner_date" IS NOT NULL AND NEW."superseded_reason" = 'CAUSE_NO_LONGER_DERIVED')
         OR (OLD."type" = 'PRESENCE_NOT_CONFIRMED' AND NEW."superseded_reason" IN (
               'PUBLISHED_CANCELLATION', 'PUBLISHED_RELEASE', 'PUBLISHED_COVERAGE_WITHDRAWN'))) THEN
      RAISE EXCEPTION 'this exception cannot be superseded by derivation' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW."created_xid" := OLD."created_xid";
  NEW."status_xid" := CASE WHEN NEW."status" IS DISTINCT FROM OLD."status" THEN pg_current_xact_id() ELSE OLD."status_xid" END;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "attendance_correction_request_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE e RECORD;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN  -- v6.3 N7-4
    RAISE EXCEPTION 'attendance evidence is written at READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'SUBMITTED' THEN
      RAISE EXCEPTION 'a correction request is submitted' USING ERRCODE = 'check_violation';
    END IF;
    -- Only the account linked to the Person requests for them.
    IF NOT EXISTS (SELECT 1 FROM "users" u
                   WHERE u."id" = NEW."requested_by_user_id" AND u."person_id" = NEW."person_id") THEN
      RAISE EXCEPTION 'a correction request is made by the Person''s own account'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Batch B (B-6): a WRONG_TIME request records the current head of the chain it proposes to change
    -- (v5 V4-10: required for new requests; rows from before the migration have none).
    -- v5.1: a build from before Batch B does not send a basis; the database records the current head,
    -- the value a Batch B build sends, so older builds keep working and every new WRONG_TIME row has one.
    IF NEW."kind" = 'WRONG_TIME' AND NEW."basis_head_event_id" IS NULL AND (NEW."proposed"->>'eventId') IS NOT NULL
       AND EXISTS (SELECT 1 FROM "attendance_events" x  -- v6 N5-11
                   WHERE x."id" = attendance_event_root((NEW."proposed"->>'eventId')::uuid) AND x."person_id" = NEW."person_id"
                     AND x."type" IN ('CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END')
                     AND NOT (attendance_event_effective(x."id")).voided) THEN
      NEW."basis_head_event_id" := (attendance_event_effective(attendance_event_root((NEW."proposed"->>'eventId')::uuid))).head_id;
    END IF;
    IF (NEW."kind" = 'WRONG_TIME') <> (NEW."basis_head_event_id" IS NOT NULL) OR (NEW."basis_head_event_id" IS NOT NULL AND (NEW."kind" <> 'WRONG_TIME'
         OR (attendance_event_effective(attendance_event_root((NEW."proposed"->>'eventId')::uuid))).head_id
            IS DISTINCT FROM NEW."basis_head_event_id")) THEN
      RAISE EXCEPTION 'a request''s basis is the current head of the evidence it names' USING ERRCODE = 'check_violation';
    END IF;
    -- D5: at most 10 SUBMITTED requests per Person. The Person row lock (the one the API takes
    -- first, so no new lock order) serializes concurrent inserts even outside the API.
    PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM "attendance_correction_requests" r
        WHERE r."person_id" = NEW."person_id" AND r."status" = 'SUBMITTED') >= 10 THEN
      RAISE EXCEPTION 'too many open correction requests' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."person_id" <> OLD."person_id"
     OR NEW."requested_by_user_id" <> OLD."requested_by_user_id"
     OR NEW."local_date" <> OLD."local_date" OR NEW."kind" <> OLD."kind"
     OR NEW."proposed" <> OLD."proposed" OR NEW."reason" <> OLD."reason"
     OR NEW."created_at" <> OLD."created_at"
     OR NEW."basis_head_event_id" IS DISTINCT FROM OLD."basis_head_event_id" THEN
    RAISE EXCEPTION 'a correction request''s content never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" <> 'SUBMITTED' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'a % correction request does not change', OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" IN ('ACCEPTED', 'REJECTED') THEN
    -- No self-decision (PERMISSIONS-AND-SCOPES §4; no override).
    IF NEW."decided_by_id" = NEW."requested_by_user_id"
       OR attendance_account_ever_linked(NEW."decided_by_id", NEW."person_id") THEN
      RAISE EXCEPTION 'a correction request is never decided by its requester'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF NEW."status" = 'ACCEPTED' THEN
    -- v4 N7: the result is the event the decider recorded in this transaction, and it is exactly
    -- what was requested (against the recorded basis, when there is one).
    SELECT * INTO e FROM "attendance_events" WHERE "id" = NEW."result_event_id";
    IF NOT FOUND OR e."person_id" <> NEW."person_id" OR e."source" <> 'MANUAL'
       OR e."actor_user_id" IS DISTINCT FROM NEW."decided_by_id"
       OR e."created_xid" IS DISTINCT FROM pg_current_xact_id()
       OR NOT (CASE NEW."kind"
         WHEN 'WRONG_TIME' THEN
           e."type" = 'CORRECTION'
           AND attendance_event_root(e."id") = attendance_event_root((NEW."proposed"->>'eventId')::uuid)
           AND e."corrected_occurred_at" = (NEW."proposed"->>'correctedOccurredAt')::timestamptz(3)
           AND (NEW."basis_head_event_id" IS NULL OR e."supersedes_event_id" = NEW."basis_head_event_id")
         WHEN 'MISSING_PUNCH' THEN
           e."type"::text = NEW."proposed"->>'type' AND e."supersedes_event_id" IS NULL
           AND e."occurred_at" = (NEW."proposed"->>'occurredAt')::timestamptz(3)
         ELSE false END) THEN
      RAISE EXCEPTION 'an accepted correction request names the event its decider recorded for it'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- D-16 (a): a Person's clock and break evidence is never recorded manually by an account that is or
-- was linked to them (current link, link history, unattributable records). No override.
CREATE FUNCTION attendance_manual_self_entry_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF attendance_account_ever_linked(NEW."actor_user_id", NEW."person_id") THEN
    RAISE EXCEPTION 'a Person''s clock and break evidence is never recorded manually by their own account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_events_b_manual_self_entry" BEFORE INSERT ON "attendance_events"
  FOR EACH ROW WHEN (NEW."source" = 'MANUAL' AND NEW."type" IN ('CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END'))
  EXECUTE FUNCTION attendance_manual_self_entry_guard();

-- ================================================================================================
-- 7. Person lock taken in the database before every guarded read
-- ================================================================================================

-- v6.2 N6-2: every guard that takes the Person lock and then reads needs a snapshot taken after the
-- lock wait, which only READ COMMITTED gives. Fail closed for any other isolation level.
CREATE FUNCTION attendance_reconstruction_person_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'attendance evidence is written at READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;
  IF TG_TABLE_NAME = 'attendance_events' THEN
    NEW."received_at" := date_trunc('milliseconds', clock_timestamp());
    NEW."occurred_at" := NEW."received_at";
    NEW."local_date" := "attendance_local_date"(NEW."received_at");
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "attendance_events_a_chain_lock" BEFORE INSERT ON "attendance_events"
  FOR EACH ROW WHEN (NEW."type" IN ('CORRECTION', 'VOID'))
  EXECUTE FUNCTION attendance_reconstruction_person_lock();

CREATE TRIGGER "timed_sessions_a_person_lock" BEFORE INSERT OR UPDATE ON "timed_sessions"
  FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_person_lock();

CREATE TRIGGER "session_breaks_a_person_lock" BEFORE INSERT OR UPDATE ON "session_breaks"
  FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_person_lock();

-- v6 N5-2: exception inserts and updates take the Person lock in the database before their guard reads.
CREATE TRIGGER "attendance_exceptions_a_person_lock" BEFORE INSERT OR UPDATE ON "attendance_exceptions"
  FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_person_lock();

-- ================================================================================================
-- 8. Commit-time checks (deferred constraint triggers)
-- ================================================================================================

CREATE FUNCTION attendance_person_reconstruction_check(p uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur xid8 := pg_current_xact_id(); e RECORD; v RECORD; r RECORD; s RECORD; b RECORD; cover_end timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "attendance_events" x WHERE x."person_id" = p AND x."created_xid" = cur
                   AND x."type" IN ('CORRECTION', 'VOID'))
     AND NOT EXISTS (SELECT 1 FROM "timed_sessions" x WHERE x."person_id" = p AND x."created_xid" = cur
                       AND x."origin" = 'RECONSTRUCTED')
     -- v5 V4-1: a session voided by this transaction (whatever its cause)
     AND NOT EXISTS (SELECT 1 FROM "timed_sessions" x JOIN "attendance_events" c ON c."id" = x."voided_by_event_id"
                       WHERE x."person_id" = p AND x."status" = 'VOID' AND c."created_xid" = cur)
     -- v5 V4-7: a request accepted by this transaction
     AND NOT EXISTS (SELECT 1 FROM "attendance_correction_requests" q JOIN "attendance_events" c ON c."id" = q."result_event_id"
                       WHERE q."person_id" = p AND q."status" = 'ACCEPTED' AND c."created_xid" = cur) THEN
    RETURN;  -- this transaction reconstructs nothing for the Person
  END IF;
  -- C1 (R3): corrected or voided evidence never stays in an OPEN session or in a live session built
  -- before this transaction.
  FOR e IN SELECT DISTINCT attendance_event_root(x."id") AS root FROM "attendance_events" x
             WHERE x."person_id" = p AND x."created_xid" = cur AND x."type" IN ('CORRECTION', 'VOID') LOOP
    -- v5 V4-2: only a RECONSTRUCTED, non-OPEN session of this transaction may hold a corrected root
    -- (C3 checks it against effective instants); v5 V4-12: indexed lookups by root.
    IF EXISTS (
         SELECT 1 FROM "timed_sessions" t
         WHERE (t."start_event_id" = e."root" OR t."end_event_id" = e."root") AND t."status" <> 'VOID'
           AND NOT (t."origin" = 'RECONSTRUCTED' AND t."status" <> 'OPEN' AND t."created_xid" = cur)
         UNION ALL
         SELECT 1 FROM "session_breaks" sb JOIN "timed_sessions" t ON t."id" = sb."session_id"
         WHERE (sb."start_event_id" = e."root" OR sb."end_event_id" = e."root") AND t."status" <> 'VOID'
           AND NOT (t."origin" = 'RECONSTRUCTED' AND t."status" <> 'OPEN' AND t."created_xid" = cur)) THEN
      RAISE EXCEPTION 'corrected evidence still belongs to a session that was not replaced' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  -- C2: every session voided by this transaction is replaced (unless its start was voided), keeps no
  -- open capture exception, and a voided break start takes its own BREAK_END with it (N6).
  FOR v IN SELECT t.* FROM "timed_sessions" t JOIN "attendance_events" c ON c."id" = t."voided_by_event_id"
             WHERE t."person_id" = p AND t."status" = 'VOID' AND c."created_xid" = cur LOOP
    IF v."void_reason" = 'EVIDENCE_CORRECTED' AND NOT EXISTS (
         SELECT 1 FROM "timed_sessions" x WHERE x."replaces_session_id" = v."id") THEN
      RAISE EXCEPTION 'a session voided for a correction is replaced' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "attendance_exceptions" x
               WHERE x."status" = 'OPEN' AND x."type" IN ('MISSING_CLOCK_OUT', 'BREAK_END_MISSING', 'LONG_SESSION')
                 AND (x."session_id" = v."id" OR x."break_id" IN (
                       SELECT sb."id" FROM "session_breaks" sb WHERE sb."session_id" = v."id"))) THEN
      RAISE EXCEPTION 'a voided session keeps no open capture exception' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "session_breaks" sb
               WHERE sb."session_id" = v."id" AND NOT sb."auto_closed" AND sb."end_event_id" IS NOT NULL
                 AND (attendance_event_effective(sb."start_event_id")).voided
                 AND NOT (attendance_event_effective(sb."end_event_id")).voided) THEN
      RAISE EXCEPTION 'a voided break start voids its break end' USING ERRCODE = 'check_violation';
    END IF;
    -- v5 V4-14: a CLOCK_IN void leaves its live CLOCK_OUT an orphan that reports MISSING_CLOCK_IN.
    -- v7 D-15 (a) / D-18 (i): a session voided with its CLOCK_IN leaves no live break evidence outside
    -- a live session: each break event is voided in this transaction, or the break is carried, with
    -- the same evidence, by the session this transaction recovers at the same orphan CLOCK_OUT.
    IF v."void_reason" = 'EVIDENCE_VOIDED' AND EXISTS (
         SELECT 1 FROM "session_breaks" sb
         WHERE sb."session_id" = v."id"
           AND (NOT (attendance_event_effective(sb."start_event_id")).voided
                OR (NOT sb."auto_closed" AND sb."end_event_id" IS NOT NULL
                    AND NOT (attendance_event_effective(sb."end_event_id")).voided))
           AND NOT EXISTS (
             SELECT 1 FROM "session_breaks" nb JOIN "timed_sessions" t ON t."id" = nb."session_id"
             WHERE nb."start_event_id" = sb."start_event_id" AND nb."end_event_id" IS NOT DISTINCT FROM sb."end_event_id"
               AND nb."auto_closed" = sb."auto_closed" AND t."status" <> 'VOID' AND t."origin" = 'RECONSTRUCTED'
               AND t."created_xid" = cur AND t."replaces_session_id" IS NULL
               AND t."end_event_id" IS NOT DISTINCT FROM v."end_event_id" AND v."end_event_id" IS NOT NULL)) THEN
      RAISE EXCEPTION 'a voided clock-in voids its break evidence in the same transaction' USING ERRCODE = 'check_violation';
    END IF;
    -- v7: only a clock-out that is still an orphan at commit reports MISSING_CLOCK_IN.
    IF v."void_reason" = 'EVIDENCE_VOIDED' AND attendance_missing_clock_in_applies(v."end_event_id") AND NOT EXISTS (
         SELECT 1 FROM "attendance_exceptions" x WHERE x."event_id" = v."end_event_id"
           AND x."type" = 'MISSING_CLOCK_IN' AND x."status" = 'OPEN') THEN
      RAISE EXCEPTION 'an orphaned clock-out reports MISSING_CLOCK_IN' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  -- v5 V4-14: a voided orphan CLOCK_OUT keeps no OPEN MISSING_CLOCK_IN.
  IF EXISTS (SELECT 1 FROM "attendance_events" c JOIN "attendance_exceptions" x ON x."event_id" = attendance_event_root(c."id")
             WHERE c."person_id" = p AND c."created_xid" = cur AND c."type" = 'VOID' AND c."void_scope" = 'EVENT'
               AND x."type" = 'MISSING_CLOCK_IN' AND x."status" = 'OPEN') THEN
    RAISE EXCEPTION 'a voided clock-out keeps no open MISSING_CLOCK_IN' USING ERRCODE = 'check_violation';
  END IF;
  -- v5 V4-7: a request accepted by this transaction has its effect: a MISSING_PUNCH CLOCK_IN or
  -- BREAK_END result is used by a session reconstructed here; a CLOCK_OUT result closes a session.
  IF EXISTS (
       SELECT 1 FROM "attendance_correction_requests" q JOIN "attendance_events" c ON c."id" = q."result_event_id"
       WHERE q."person_id" = p AND q."status" = 'ACCEPTED' AND c."created_xid" = cur AND q."kind" = 'MISSING_PUNCH'
         AND NOT CASE c."type"
           WHEN 'CLOCK_OUT' THEN EXISTS (SELECT 1 FROM "timed_sessions" t WHERE t."end_event_id" = c."id" AND t."status" = 'CLOSED'
                                         AND t."unresolved_event_id" IS NOT NULL  -- v6 N5-9
                                         AND (SELECT m."created_xid" FROM "attendance_events" m WHERE m."id" = t."unresolved_event_id")
                                             IS DISTINCT FROM cur)  -- v6.3 N7-2: unresolved before this transaction
           ELSE EXISTS (SELECT 1 FROM "timed_sessions" t WHERE t."person_id" = p AND t."created_xid" = cur
                          AND t."origin" = 'RECONSTRUCTED' AND t."status" <> 'VOID'
                          AND (t."start_event_id" = c."id" OR EXISTS (SELECT 1 FROM "session_breaks" sb
                                 WHERE sb."session_id" = t."id" AND sb."end_event_id" = c."id")))
         END) THEN
    RAISE EXCEPTION 'an accepted missing punch is applied in its transaction' USING ERRCODE = 'check_violation';
  END IF;
  -- v7 B-19 (D-2): when an accepted MISSING_PUNCH CLOCK_OUT closes its UNRESOLVED session, every
  -- MISSING_CLOCK_OUT of that session is RESOLVED in this transaction by the decider, with the
  -- decision reason, and each resolution has its audit row in this transaction.
  IF EXISTS (
       SELECT 1 FROM "attendance_correction_requests" q JOIN "attendance_events" c ON c."id" = q."result_event_id"
         JOIN "timed_sessions" t ON t."end_event_id" = c."id" AND t."status" = 'CLOSED'
         JOIN "attendance_exceptions" x ON x."session_id" = t."id" AND x."type" = 'MISSING_CLOCK_OUT'
       WHERE q."person_id" = p AND q."status" = 'ACCEPTED' AND c."created_xid" = cur AND c."type" = 'CLOCK_OUT'
         AND q."kind" = 'MISSING_PUNCH'
         AND (x."status" = 'OPEN'
              OR (x."status_xid" = cur AND NOT (  -- v7.1 V7-1: stamped xid, not xmin (savepoints)
                    x."status" = 'RESOLVED' AND x."resolved_by_id" = q."decided_by_id"
                    AND x."resolution_reason" = q."decision_reason" AND x."resolved_at" IS NOT NULL
                    AND EXISTS (SELECT 1 FROM "audit_events" a
                                WHERE a."subject_type" = 'attendance_exception' AND a."subject_id" = x."id"::text
                                  AND a."action" = 'attendance.exception.resolved' AND a."outcome" = 'SUCCESS'
                                  AND a."actor_user_id" = q."decided_by_id" AND a."created_xid" = cur  -- v7.2 F5
                                  AND a."details"->>'basis' = 'correction_request_accepted'
                                  AND a."details"->>'correctionRequestId' = q."id"::text))))) THEN
    RAISE EXCEPTION 'an accepted missing clock-out resolves its session''s MISSING_CLOCK_OUT, audited' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (  -- v6.2 N6-1
       SELECT 1 FROM "attendance_correction_requests" q JOIN "attendance_events" c ON c."id" = q."result_event_id"
         JOIN "session_breaks" sb ON sb."end_event_id" = c."id" AND sb."auto_closed"
         JOIN "timed_sessions" t ON t."id" = sb."session_id"  -- v6.3 N7-1: VOID sessions too
       WHERE q."person_id" = p AND q."status" = 'ACCEPTED' AND c."created_xid" = cur AND c."type" = 'CLOCK_OUT'
         AND t."end_event_id" IS DISTINCT FROM c."id") THEN
    RAISE EXCEPTION 'an auto-closed break ends at its own session''s clock-out' USING ERRCODE = 'check_violation';
  END IF;
  -- v7 D-18 (ii): a corrected orphan CLOCK_OUT reports exactly one OPEN MISSING_CLOCK_IN, dated by its
  -- effective instant; an exception on another date is superseded and raised again under the new
  -- identity MISSING_CLOCK_IN:<root>:<head>.
  FOR e IN SELECT DISTINCT attendance_event_root(x."id") AS root FROM "attendance_events" x
             WHERE x."person_id" = p AND x."created_xid" = cur AND x."type" IN ('CORRECTION', 'VOID') LOOP  -- v7.2 F3
    IF attendance_missing_clock_in_applies(e."root") THEN
      IF (SELECT count(*) FROM "attendance_exceptions" x WHERE x."event_id" = e."root"
            AND x."type" = 'MISSING_CLOCK_IN' AND x."status" = 'OPEN') <> 1
         OR EXISTS (SELECT 1 FROM "attendance_exceptions" x WHERE x."event_id" = e."root"
              AND x."type" = 'MISSING_CLOCK_IN' AND x."status" = 'OPEN'
              AND (x."local_date" <> "attendance_local_date"((attendance_event_effective(e."root")).effective_at)
                   OR (x."created_xid" = cur AND x."dedupe_key"::text <> 'MISSING_CLOCK_IN:' || e."root"::text || ':'
                         || (attendance_event_effective(e."root")).head_id::text))) THEN
        RAISE EXCEPTION 'a corrected orphan clock-out reports one MISSING_CLOCK_IN on its effective date' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END LOOP;
  -- C3: each session reconstructed by this transaction.
  FOR r IN SELECT t.* FROM "timed_sessions" t
             WHERE t."person_id" = p AND t."created_xid" = cur AND t."origin" = 'RECONSTRUCTED' AND t."status" <> 'VOID' LOOP
    -- v6 N5-1: re-read at commit, after every later chain event of this transaction.
    IF NOT attendance_evidence_matches(r."start_event_id", r."start_at")
       OR (r."end_event_id" IS NOT NULL AND NOT attendance_evidence_matches(r."end_event_id", r."end_at"))
       OR EXISTS (SELECT 1 FROM "session_breaks" sb WHERE sb."session_id" = r."id"
                    AND (NOT attendance_evidence_matches(sb."start_event_id", sb."start_at")
                         OR (sb."end_event_id" IS NOT NULL AND NOT attendance_evidence_matches(sb."end_event_id", sb."end_at")))) THEN
      RAISE EXCEPTION 'a reconstructed session matches its live evidence at commit' USING ERRCODE = 'check_violation';
    END IF;
    IF r."replaces_session_id" IS NOT NULL THEN
      SELECT * INTO s FROM "timed_sessions" WHERE "id" = r."replaces_session_id";
      IF r."end_event_id" IS DISTINCT FROM s."end_event_id"
         OR r."unresolved_event_id" IS DISTINCT FROM s."unresolved_event_id" THEN
        RAISE EXCEPTION 'a replacement keeps its session''s end evidence' USING ERRCODE = 'check_violation';
      END IF;
      -- Breaks: exactly the old session's breaks whose start is live, each with the same end, or (N3)
      -- an auto-closed or open break given this transaction's missing-punch BREAK_END.
      IF EXISTS (  -- a live break of the old session that is missing or ends differently
           SELECT 1 FROM "session_breaks" ob
           WHERE ob."session_id" = s."id" AND NOT (attendance_event_effective(ob."start_event_id")).voided
             AND NOT EXISTS (
               SELECT 1 FROM "session_breaks" nb
               WHERE nb."session_id" = r."id" AND nb."start_event_id" = ob."start_event_id"
                 AND (nb."end_event_id" IS NOT DISTINCT FROM ob."end_event_id"
                      OR ((ob."auto_closed" OR ob."end_event_id" IS NULL) AND NOT nb."auto_closed" AND EXISTS (
                            SELECT 1 FROM "attendance_events" me WHERE me."id" = nb."end_event_id"
                              AND me."type" = 'BREAK_END' AND me."source" = 'MANUAL' AND me."created_xid" = cur)))))
         OR EXISTS (  -- a break of the replacement that is not a live break of the old session
           SELECT 1 FROM "session_breaks" nb
           WHERE nb."session_id" = r."id" AND NOT EXISTS (
             SELECT 1 FROM "session_breaks" ob
             WHERE ob."session_id" = s."id" AND ob."start_event_id" = nb."start_event_id"
               AND NOT (attendance_event_effective(ob."start_event_id")).voided)) THEN
        RAISE EXCEPTION 'a replacement carries exactly the live breaks of its session' USING ERRCODE = 'check_violation';
      END IF;
      -- N3: a missing-punch BREAK_END cause is the end this replacement gives one of those breaks.
      IF EXISTS (SELECT 1 FROM "attendance_events" c WHERE c."id" = s."voided_by_event_id" AND c."type" = 'BREAK_END')
         AND NOT EXISTS (
           SELECT 1 FROM "session_breaks" nb JOIN "session_breaks" ob
             ON ob."session_id" = s."id" AND ob."start_event_id" = nb."start_event_id"
           WHERE nb."session_id" = r."id" AND nb."end_event_id" = s."voided_by_event_id"
             AND (ob."auto_closed" OR ob."end_event_id" IS NULL)) THEN
        RAISE EXCEPTION 'a missing break end replaces an auto-closed or open break' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      -- A new session (missing-punch CLOCK_IN) starts at this transaction's evidence, and the
      -- orphan it closes no longer reports MISSING_CLOCK_IN.
      IF NOT EXISTS (SELECT 1 FROM "attendance_events" x WHERE x."id" = r."start_event_id" AND x."created_xid" = cur) THEN
        RAISE EXCEPTION 'a new reconstructed session starts at evidence recorded with it' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM "session_breaks" nb WHERE nb."session_id" = r."id" AND NOT EXISTS (
           SELECT 1 FROM "session_breaks" ob JOIN "timed_sessions" vs ON vs."id" = ob."session_id"
           WHERE vs."status" = 'VOID' AND vs."void_reason" = 'EVIDENCE_VOIDED' AND vs."end_event_id" = r."end_event_id"
             AND ob."start_event_id" = nb."start_event_id" AND ob."end_event_id" IS NOT DISTINCT FROM nb."end_event_id"
             AND ob."auto_closed" = nb."auto_closed" AND NOT (attendance_event_effective(ob."start_event_id")).voided)) THEN
        RAISE EXCEPTION 'a recovered session carries only the live breaks of the session whose orphan it closes' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM "attendance_exceptions" x WHERE x."status" = 'OPEN' AND x."type" = 'MISSING_CLOCK_IN'
                   AND x."event_id" = r."end_event_id") THEN
        RAISE EXCEPTION 'a closed orphan keeps no MISSING_CLOCK_IN' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- B-18 / v5 V4-6: evidence recorded by this transaction and used by a reconstructed session is the
    -- result of an accepted request, never recorded by an account linked to the Person.
    IF EXISTS (
         SELECT 1 FROM "attendance_events" x
         WHERE x."created_xid" = cur
           AND x."id" IN (SELECT y FROM unnest(ARRAY[r."start_event_id", r."end_event_id", r."unresolved_event_id"]) y
                          UNION SELECT sb."start_event_id" FROM "session_breaks" sb WHERE sb."session_id" = r."id"
                          UNION SELECT sb."end_event_id" FROM "session_breaks" sb WHERE sb."session_id" = r."id")
           AND (NOT EXISTS (SELECT 1 FROM "attendance_correction_requests" q
                            WHERE q."result_event_id" = x."id" AND q."status" = 'ACCEPTED')
                OR attendance_account_ever_linked(x."actor_user_id", p))) THEN
      RAISE EXCEPTION 'back-dated evidence is recorded only by accepting a correction request' USING ERRCODE = 'check_violation';
    END IF;
    IF r."replaces_session_id" IS NULL AND (r."status" <> 'CLOSED' OR EXISTS (
         SELECT 1 FROM "attendance_events" x WHERE x."id" = r."end_event_id" AND x."created_xid" = cur)) THEN
      RAISE EXCEPTION 'a new reconstructed session closes at an existing orphan clock-out' USING ERRCODE = 'check_violation';
    END IF;
    -- N6: strict absorb. No other live clock or break evidence inside the replacement.
    cover_end := coalesce(r."end_at", r."horizon_at");
    IF EXISTS (
         SELECT 1 FROM "attendance_events" x
         WHERE x."person_id" = p AND x."supersedes_event_id" IS NULL
           AND x."type" IN ('CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END')
           AND x."occurred_at" BETWEEN r."start_at" - interval '24 hours' AND cover_end + interval '24 hours'
           AND x."id" NOT IN (
             SELECT y FROM unnest(ARRAY[r."start_event_id", r."end_event_id"]) y WHERE y IS NOT NULL
             UNION SELECT sb."start_event_id" FROM "session_breaks" sb WHERE sb."session_id" = r."id"
             UNION SELECT sb."end_event_id" FROM "session_breaks" sb WHERE sb."session_id" = r."id" AND sb."end_event_id" IS NOT NULL)
           AND NOT (attendance_event_effective(x."id")).voided
           AND (attendance_event_effective(x."id")).effective_at BETWEEN r."start_at" AND cover_end
           -- v5 V4-11: a neighbouring live session's own end at R's start, or start at R's end, touches only
           AND NOT EXISTS (SELECT 1 FROM "timed_sessions" t WHERE t."id" <> r."id" AND t."status" <> 'VOID'
                             AND ((t."end_event_id" = x."id" AND t."end_at" = r."start_at")
                               OR (t."start_event_id" = x."id" AND t."start_at" = cover_end)))) THEN
      RAISE EXCEPTION 'a replacement absorbs no other live evidence' USING ERRCODE = 'check_violation';
    END IF;
    -- N3/AI18: a condition that still holds is raised again on the replacement.
    IF r."status" = 'UNRESOLVED' AND NOT EXISTS (
         SELECT 1 FROM "attendance_exceptions" x WHERE x."session_id" = r."id" AND x."type" = 'MISSING_CLOCK_OUT' AND x."status" = 'OPEN') THEN
      RAISE EXCEPTION 'an unresolved replacement reports MISSING_CLOCK_OUT' USING ERRCODE = 'check_violation';
    END IF;
    IF r."status" = 'CLOSED' AND r."long_session_minutes" IS NOT NULL
       AND floor(extract(epoch FROM r."end_at" - r."start_at") / 60) > r."long_session_minutes" AND NOT EXISTS (
         SELECT 1 FROM "attendance_exceptions" x WHERE x."session_id" = r."id" AND x."type" = 'LONG_SESSION' AND x."status" = 'OPEN') THEN
      RAISE EXCEPTION 'a long replacement reports LONG_SESSION' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "session_breaks" sb WHERE sb."session_id" = r."id" AND (sb."auto_closed" OR sb."end_at" IS NULL)
                 AND NOT EXISTS (SELECT 1 FROM "attendance_exceptions" x WHERE x."break_id" = sb."id"
                                   AND x."type" = 'BREAK_END_MISSING' AND x."status" = 'OPEN')) THEN
      RAISE EXCEPTION 'a replacement break without its end reports BREAK_END_MISSING' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION attendance_reconstruction_check_trigger() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM attendance_person_reconstruction_check(NEW."person_id");
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "attendance_events_reconstruction_check" AFTER INSERT ON "attendance_events"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_check_trigger();

CREATE CONSTRAINT TRIGGER "timed_sessions_reconstruction_check" AFTER INSERT OR UPDATE ON "timed_sessions"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_check_trigger();

CREATE CONSTRAINT TRIGGER "session_breaks_reconstruction_check" AFTER INSERT OR UPDATE ON "session_breaks"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_check_trigger();

CREATE CONSTRAINT TRIGGER "attendance_exceptions_reconstruction_check" AFTER INSERT OR UPDATE ON "attendance_exceptions"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_check_trigger();

CREATE CONSTRAINT TRIGGER "attendance_correction_requests_reconstruction_check" AFTER UPDATE ON "attendance_correction_requests"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION attendance_reconstruction_check_trigger();

-- v7 N7-6: a break auto-closed by a CLOCK_OUT ends, at commit, at its own session's clock-out
-- (capture and reconstruction alike; re-read at commit, so a later write in the transaction is seen).
CREATE FUNCTION attendance_break_auto_close_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "session_breaks" b JOIN "timed_sessions" t ON t."id" = b."session_id"
             WHERE b."id" = NEW."id" AND b."auto_closed" AND t."end_event_id" IS DISTINCT FROM b."end_event_id") THEN
    RAISE EXCEPTION 'an auto-closed break ends at its own session''s clock-out' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "session_breaks_auto_close_check" AFTER INSERT OR UPDATE ON "session_breaks"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW."auto_closed") EXECUTE FUNCTION attendance_break_auto_close_check();

-- ================================================================================================
-- 9. Invariant view: a VOID session neither owns its clock-out nor leaves an open break (T2, T4)
-- ================================================================================================

-- @@VIEW@@
CREATE OR REPLACE VIEW "attendance_invariant_violations" AS
SELECT invariant,
    entity_type,
    entity_id,
    detail
   FROM ( SELECT 'AI7'::text AS invariant,
            'attendance_policy_binding'::text AS entity_type,
            x.id AS entity_id,
            ('overlaps '::text || y.id) AS detail
           FROM (attendance_policy_bindings x
             JOIN attendance_policy_bindings y ON (((y.level = x.level) AND (y.target_id = x.target_id) AND (y.id > x.id) AND (daterange(x.effective_from, x.effective_to, '[]'::text) && daterange(y.effective_from, y.effective_to, '[]'::text)))))
        UNION ALL
         SELECT 'AI8'::text AS text,
            'attendance_policy'::text AS text,
            c.policy_id,
            (('revision '::text || c.revision) || ' breaks the chain'::text)
           FROM ( SELECT attendance_policy_revisions.policy_id,
                    attendance_policy_revisions.revision,
                    attendance_policy_revisions.effective_to,
                    lead(attendance_policy_revisions.effective_from) OVER w AS next_from,
                    row_number() OVER w AS n
                   FROM attendance_policy_revisions
                  WINDOW w AS (PARTITION BY attendance_policy_revisions.policy_id ORDER BY attendance_policy_revisions.revision)) c
          WHERE ((c.revision <> c.n) OR ((c.next_from IS NULL) AND (c.effective_to IS NOT NULL)) OR ((c.next_from IS NOT NULL) AND (c.effective_to IS DISTINCT FROM (c.next_from - 1))))
        UNION ALL
         SELECT 'AI8'::text AS text,
            'attendance_policy'::text AS text,
            p.id,
            'no revision'::text AS text
           FROM attendance_policies p
          WHERE (NOT (EXISTS ( SELECT 1
                   FROM attendance_policy_revisions r
                  WHERE (r.policy_id = p.id))))
        UNION ALL
         SELECT 'AI21'::text AS text,
            'attendance_policy_binding'::text AS text,
            c.id,
            ('chain broken for target '::text || c.target_id)
           FROM ( SELECT attendance_policy_bindings.id,
                    attendance_policy_bindings.target_id,
                    attendance_policy_bindings.effective_to,
                    attendance_policy_bindings.binding_key,
                    lead(attendance_policy_bindings.effective_from) OVER w AS next_from,
                    first_value(attendance_policy_bindings.binding_key) OVER w AS first_key
                   FROM attendance_policy_bindings
                  WINDOW w AS (PARTITION BY attendance_policy_bindings.level, attendance_policy_bindings.target_id ORDER BY attendance_policy_bindings.effective_from)) c
          WHERE ((c.binding_key <> c.first_key) OR ((c.next_from IS NULL) AND (c.effective_to IS NOT NULL)) OR ((c.next_from IS NOT NULL) AND (c.effective_to IS DISTINCT FROM (c.next_from - 1))))
        UNION ALL
         SELECT 'AI21'::text AS text,
            'attendance_policy_binding'::text AS text,
            b.id,
            (('invalid '::text || b.level) || ' target'::text)
           FROM attendance_policy_bindings b
          WHERE (NOT
                CASE b.level
                    WHEN 'ASSIGNMENT'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM assignments a
                      WHERE (a.id = b.target_id)))
                    WHEN 'POSITION'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM positions p
                      WHERE (p.id = b.target_id)))
                    WHEN 'PROGRAM'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM programs p
                      WHERE (p.id = b.target_id)))
                    WHEN 'ORGANIZATION'::attendance_binding_level THEN (EXISTS ( SELECT 1
                       FROM organizations o
                      WHERE (o.id = b.target_id)))
                    ELSE false
                END)
        UNION ALL
         SELECT 'AI21'::text AS text,
            'attendance_policy_binding'::text AS text,
            b.id,
            ('starts before policy '::text || b.policy_id)
           FROM attendance_policy_bindings b
          WHERE (NOT (EXISTS ( SELECT 1
                   FROM attendance_policy_revisions r
                  WHERE ((r.policy_id = b.policy_id) AND (r.effective_from <= b.effective_from)))))
        UNION ALL
         SELECT 'ACX'::text AS text,
            'assignment'::text AS text,
            a.id,
            'context history inconsistent'::text AS text
           FROM assignments a
          WHERE ((NOT (EXISTS ( SELECT 1
                   FROM assignment_context_history h
                  WHERE ((h.assignment_id = a.id) AND (h.valid_to IS NULL) AND h.reliable AND (h.position_id = a.position_id) AND (h.program_id = a.program_id))))) OR (NOT (EXISTS ( SELECT 1
                   FROM assignment_context_history h
                  WHERE ((h.assignment_id = a.id) AND (h.valid_from IS NULL))))) OR (EXISTS ( SELECT 1
                   FROM ( SELECT h.valid_from,
                            lag(h.valid_to) OVER w AS prev_to,
                            row_number() OVER w AS n
                           FROM assignment_context_history h
                          WHERE (h.assignment_id = a.id)
                          WINDOW w AS (ORDER BY h.valid_from NULLS FIRST)) c
                  WHERE ((c.n > 1) AND (c.valid_from IS DISTINCT FROM c.prev_to)))) OR (EXISTS ( SELECT 1
                   FROM assignment_context_history h
                  WHERE ((h.assignment_id = a.id) AND ((h.provenance)::text = 'TRANSITION'::text) AND (NOT (EXISTS ( SELECT 1
                           FROM workforce_revisions w
                          WHERE (((w.entity_type)::text = 'assignment'::text) AND (w.entity_id = a.id) AND (w.recorded_at = h.valid_from)))))))))
        UNION ALL
         SELECT 'K1'::text AS text,
            'kiosk_device'::text AS text,
            d.id,
            'credential or actions invalid'::text AS text
           FROM kiosk_devices d
          WHERE (((d.status = ANY (ARRAY['ACTIVE'::kiosk_device_status, 'SUSPENDED'::kiosk_device_status])) AND ((d.public_key IS NULL) OR (octet_length(d.public_key) <> 91) OR (d.credential_version < 1))) OR (( SELECT count(DISTINCT x.x) AS count
                   FROM unnest(d.permitted_actions) x(x)) <> cardinality(d.permitted_actions)))
        UNION ALL
         SELECT 'K2'::text AS text,
            'attendance_identity'::text AS text,
            i.person_id,
            (('number '::text || (i.attendance_number)::text) || ' not reserved'::text)
           FROM attendance_identities i
          WHERE (NOT (EXISTS ( SELECT 1
                   FROM attendance_number_reservations r
                  WHERE ((r.attendance_number = i.attendance_number) AND (r.person_id = i.person_id) AND (r.retired_at IS NULL)))))
        UNION ALL
         SELECT 'K3'::text AS text,
            'attendance_number_reservation'::text AS text,
            r.person_id,
            (('live number '::text || (r.attendance_number)::text) || ' unused'::text)
           FROM attendance_number_reservations r
          WHERE ((r.retired_at IS NULL) AND (NOT (EXISTS ( SELECT 1
                   FROM attendance_identities i
                  WHERE ((i.person_id = r.person_id) AND (i.attendance_number = r.attendance_number))))))
        UNION ALL
         SELECT 'K4'::text AS text,
            'kiosk_interaction_token'::text AS text,
            t.person_id,
            'token versions ahead of their credentials'::text AS text
           FROM ((kiosk_interaction_tokens t
             JOIN kiosk_devices d ON ((d.id = t.device_id)))
             LEFT JOIN attendance_identities i ON ((i.person_id = t.person_id)))
          WHERE ((t.credential_version > d.credential_version) OR (i.person_id IS NULL) OR (t.pin_version > i.pin_version))
        UNION ALL
         SELECT 'K5'::text AS text,
            'kiosk_nonce'::text AS text,
            n.device_id,
            'nonce credential version invalid'::text AS text
           FROM (kiosk_nonces n
             JOIN kiosk_devices d ON ((d.id = n.device_id)))
          WHERE (n.credential_version > d.credential_version)
        UNION ALL
         SELECT 'T1'::text AS text,
            'attendance_event'::text AS text,
            e.id,
            ('no recompute request for '::text || e.local_date)
           FROM attendance_events e
          WHERE (NOT (EXISTS ( SELECT 1
                   FROM attendance_recompute_requests q
                  WHERE ((q.person_id = e.person_id) AND (q.local_date = e.local_date)))))
        UNION ALL
         SELECT 'T2'::text AS text,
            'session_break'::text AS text,
            b.id,
            ('break inconsistent with session '::text || s.id)
           FROM (session_breaks b
             JOIN timed_sessions s ON ((s.id = b.session_id)))
          WHERE (((b.end_at IS NULL) AND (s.status <> ALL (ARRAY['OPEN'::timed_session_status, 'UNRESOLVED'::timed_session_status, 'VOID'::timed_session_status]))) OR (b.start_at < s.start_at) OR (COALESCE(b.end_at, b.start_at) > COALESCE(s.end_at, s.horizon_at)))
        UNION ALL
         SELECT 'T3'::text AS text,
            'timed_session'::text AS text,
            s.id,
            ('session rules do not match revision '::text || r.id)
           FROM (timed_sessions s
             JOIN attendance_policy_revisions r ON ((r.id = s.session_rules_revision_id)))
          WHERE (((r.rules -> 'session'::text) IS NULL) OR ((((r.rules -> 'session'::text) ->> 'maxSessionMinutes'::text))::integer <> s.max_session_minutes) OR ((((r.rules -> 'session'::text) ->> 'longSessionMinutes'::text))::integer IS DISTINCT FROM s.long_session_minutes))
        UNION ALL
         SELECT 'T4'::text AS text,
            'attendance_event'::text AS text,
            e.id,
            'orphan clock-out without MISSING_CLOCK_IN'::text AS text
           FROM attendance_events e
          WHERE ((e.type = 'CLOCK_OUT'::attendance_event_type) AND (NOT (EXISTS ( SELECT 1
                   FROM timed_sessions s
                  WHERE ((s.end_event_id = e.id) AND (s.status <> 'VOID'::timed_session_status))))) AND (NOT (EXISTS ( SELECT 1
                   FROM session_breaks b
                  WHERE ((b.end_event_id = e.id) AND (NOT b.auto_closed))))) AND (NOT (EXISTS ( SELECT 1
                   FROM attendance_exceptions x
                  WHERE ((x.event_id = e.id) AND (x.type = 'MISSING_CLOCK_IN'::attendance_exception_type))))))
        UNION ALL
         SELECT 'T5'::text AS text,
            'timed_session'::text AS text,
            s.id,
            'unresolved without MISSING_CLOCK_OUT'::text AS text
           FROM timed_sessions s
          WHERE ((s.status = 'UNRESOLVED'::timed_session_status) AND (NOT (EXISTS ( SELECT 1
                   FROM attendance_exceptions x
                  WHERE ((x.session_id = s.id) AND (x.type = 'MISSING_CLOCK_OUT'::attendance_exception_type))))))
        UNION ALL
         SELECT 'P1'::text AS text,
            'presence_confirmation'::text AS text,
            p.id,
            'confirmation and event disagree'::text AS text
           FROM (presence_confirmations p
             LEFT JOIN attendance_events e ON ((e.id = p.event_id)))
          WHERE ((e.id IS NULL) OR (e.type <> 'PRESENCE_CONFIRM'::attendance_event_type) OR (e.person_id <> p.person_id) OR (e.occurrence_id IS DISTINCT FROM p.occurrence_id) OR (e.occurrence_revision IS DISTINCT FROM p.occurrence_revision) OR (e.occurred_at <> p.confirmed_at))
        UNION ALL
         SELECT 'P2'::text AS text,
            'attendance_event'::text AS text,
            e.id,
            'presence event without its confirmation'::text AS text
           FROM attendance_events e
          WHERE ((e.type = 'PRESENCE_CONFIRM'::attendance_event_type) AND (e.source = 'KIOSK'::attendance_event_source) AND (NOT (EXISTS ( SELECT 1
                   FROM presence_confirmations p
                  WHERE (p.event_id = e.id)))))
        UNION ALL
         SELECT 'D1'::text AS text,
            'attendance_allocation'::text AS text,
            a.id,
            'allocation outside a closed session of its Person or owner date'::text AS text
           FROM (attendance_allocations a
             LEFT JOIN timed_sessions s ON ((s.id = a.session_id)))
          WHERE ((s.id IS NULL) OR (s.person_id <> a.person_id) OR (s.status <> 'CLOSED'::timed_session_status) OR (s.local_date <> a.owner_date) OR (a.start_at < s.start_at) OR (a.end_at > s.end_at))
        UNION ALL
         SELECT 'D2'::text AS text,
            'attendance_allocation'::text AS text,
            a.id,
            'allocation of an owner day without a valid derivation'::text AS text
           FROM (attendance_allocations a
             LEFT JOIN attendance_days d ON (((d.person_id = a.person_id) AND (d.local_date = a.owner_date))))
          WHERE ((d.person_id IS NULL) OR (d.derivation_state <> ALL (ARRAY['FULL'::attendance_day_derivation_state, 'PROVISIONAL'::attendance_day_derivation_state])))
        UNION ALL
         SELECT 'D3'::text AS text,
            'attendance_day_assignment'::text AS text,
            x.person_id,
            (('attributed time exceeds its allocations on '::text || x.local_date) || (' for '::text || x.assignment_id))
           FROM attendance_day_assignments x
          WHERE ((x.attributed_ms)::numeric > COALESCE(( SELECT sum(((date_part('epoch'::text, (a.end_at - a.start_at)) * (1000)::double precision))::bigint) AS sum
                   FROM attendance_allocations a
                  WHERE ((a.person_id = x.person_id) AND (a.local_date = x.local_date) AND (a.assignment_id = x.assignment_id))), (0)::numeric))) v;

-- ================================================================================================
-- 10. Closing assertion: every application function pinned exactly
-- ================================================================================================

DO $$
DECLARE
  missing text;
BEGIN
  -- Exactly one setting, the pin: a function carrying any other setting (for example a guard's
  -- bypass flag) is refused too. Operators are schema-qualified so the session's search_path
  -- cannot change the result.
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
