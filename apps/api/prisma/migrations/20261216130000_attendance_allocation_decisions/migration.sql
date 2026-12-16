-- Phase 4.6C PR-1: allocation decisions (ARCHITECTURE §7.2; DATA-MODEL §6; API-CONTRACTS §5b;
-- OPEN-DECISIONS §0ac C1–C5; BATCH-4.6C-NOTES.md).
--
-- * `attendance_allocation_decisions`: append-only reviewer decisions that give unscheduled or
--   ambiguous timed attendance to one assignment. A decision covers a Person and an exact instant
--   interval; the session it names is the one it was decided against (provenance). The derivation
--   applies the current decisions to whatever unscheduled time they overlap, so a corrected or
--   replaced session keeps a still-applicable decision (B-17, AT85). A later decision for the same
--   interval supersedes the earlier one (a chain: UNIQUE supersedes_decision_id); a superseding
--   decision without an assignment revokes it. Nothing is ever updated or deleted.
-- * `attendance_allocations`: a new role `DECIDED` (formerly unscheduled time attributed through
--   a current decision), with `allocation_decision_id`. At commit, a DECIDED allocation overlaps no
--   other allocation of its Person (never two assignments, never scheduled attribution).
-- * `attendance_approval_authored` (C1): recording any allocation decision makes the recorder an
--   author of every Person-day the decision touches, so approving it needs the ORGANIZATION
--   separation-of-duties override with a reason; self-approval stays impossible (unchanged guard).
--
-- Enforced here: append-only; the decision lies inside a CLOSED session of its Person on its owner
-- date; the owner date is no later than the decision's organization date and at most 62 days before
-- it (C2); the recorder was never linked to the Person, including historical and unattributable
-- links (C1); the target is the Person's own ACTIVE, non-volunteer (C3) assignment in effect on
-- every date the interval touches; supersession of the current head of the same Person and exact
-- interval only; no two current allocating decisions overlap; a pending recompute request of the
-- owner date exists (every change is recomputed); writes at READ COMMITTED under the Person lock.
--
-- NOT enforced here (API only; a direct SQL writer is outside that boundary until B13-5, the
-- database role separation gate): that `decided_at` is the real time (the window is checked against
-- it), that the interval is currently unscheduled or ambiguous time and the target is TIMED at every
-- instant (the derivation re-checks both and never attributes otherwise: fail closed), scopes, MFA
-- and the protected-Person rules.
--
-- Forward-only. Prisma 7 sends this file as one multi-statement query, which PostgreSQL runs as one
-- implicit transaction: everything applies or nothing does. Recovery from a failed apply:
-- `prisma migrate resolve --rolled-back` for this migration, fix the cause, deploy again. Never
-- `--applied`. After a successful apply rollback is a restore of the pre-migration backup.
-- Every function created or replaced here pins `search_path = pg_catalog, public, pg_temp`; the
-- closing block refuses to finish otherwise (the PR #57 assertion).
SET LOCAL lock_timeout = '5s';

-- ================================================================================================
-- 1. Table
-- ================================================================================================
CREATE TABLE "attendance_allocation_decisions" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    -- The session the decision was made against (provenance; a replacement does not void it).
    "session_id" UUID NOT NULL,
    "owner_date" DATE NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    -- NULL: a revocation (only as a superseding decision).
    "assignment_id" UUID,
    "reason" VARCHAR(500) NOT NULL,
    "decided_by_id" UUID NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,
    "supersedes_decision_id" UUID,
    "correlation_id" VARCHAR(128),
    "created_xid" xid8,

    CONSTRAINT "attendance_allocation_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_allocation_decisions_interval_check" CHECK ("end_at" > "start_at"),
    CONSTRAINT "attendance_allocation_decisions_revocation_check" CHECK (
      "assignment_id" IS NOT NULL OR "supersedes_decision_id" IS NOT NULL),
    CONSTRAINT "attendance_allocation_decisions_supersedes_check" CHECK (
      "supersedes_decision_id" IS DISTINCT FROM "id"),
    CONSTRAINT "attendance_allocation_decisions_reason_check" CHECK (
      length(btrim("reason")) BETWEEN 5 AND 500)
);
CREATE UNIQUE INDEX "attendance_allocation_decisions_supersedes_key"
  ON "attendance_allocation_decisions"("supersedes_decision_id");
CREATE INDEX "attendance_allocation_decisions_person_idx"
  ON "attendance_allocation_decisions"("person_id", "owner_date");
CREATE INDEX "attendance_allocation_decisions_interval_idx"
  ON "attendance_allocation_decisions"("person_id", "start_at", "end_at");
ALTER TABLE "attendance_allocation_decisions" ADD CONSTRAINT "attendance_allocation_decisions_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_allocation_decisions" ADD CONSTRAINT "attendance_allocation_decisions_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "timed_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_allocation_decisions" ADD CONSTRAINT "attendance_allocation_decisions_assignment_id_fkey"
  FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_allocation_decisions" ADD CONSTRAINT "attendance_allocation_decisions_decided_by_id_fkey"
  FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_allocation_decisions" ADD CONSTRAINT "attendance_allocation_decisions_supersedes_fkey"
  FOREIGN KEY ("supersedes_decision_id") REFERENCES "attendance_allocation_decisions"("id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ================================================================================================
-- 2. Append-only
-- ================================================================================================
CREATE FUNCTION attendance_allocation_decision_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'attendance allocation decisions are append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "attendance_allocation_decisions_immutable" BEFORE UPDATE OR DELETE ON "attendance_allocation_decisions"
  FOR EACH ROW EXECUTE FUNCTION attendance_allocation_decision_immutable();
CREATE TRIGGER "attendance_allocation_decisions_no_truncate" BEFORE TRUNCATE ON "attendance_allocation_decisions"
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_allocation_decision_immutable();

-- ================================================================================================
-- 3. Insert guard
-- ================================================================================================
CREATE FUNCTION attendance_allocation_decision_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  prev record;
  decided_on date;
BEGIN
  -- The checks below read after the Person lock: only READ COMMITTED gives a snapshot after the wait.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'allocation decisions are written at READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM 1 FROM "persons" WHERE "id" = NEW."person_id" FOR NO KEY UPDATE;
  NEW."created_xid" := pg_current_xact_id();

  -- An allocating decision lies inside a CLOSED session of the same Person, owned by the
  -- decision's date. A revocation keeps its predecessor's session and owner date, so a decision
  -- whose session was later voided or replaced can still be revoked.
  IF NEW."assignment_id" IS NOT NULL THEN
    SELECT t."person_id", t."status", t."local_date", t."start_at", t."end_at" INTO s
      FROM "timed_sessions" t WHERE t."id" = NEW."session_id";
    IF NOT FOUND OR s."person_id" <> NEW."person_id" OR s."status" <> 'CLOSED'
       OR s."local_date" <> NEW."owner_date"
       OR NEW."start_at" < s."start_at" OR NEW."end_at" > s."end_at" THEN
      RAISE EXCEPTION 'an allocation decision lies inside a closed session of its Person on its owner date'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- C2: owner dates up to 62 days before the decision's organization date, never later.
  decided_on := "attendance_local_date"(NEW."decided_at");
  IF NEW."owner_date" > decided_on OR NEW."owner_date" < decided_on - 62 THEN
    RAISE EXCEPTION 'CORRECTION_OUT_OF_RANGE: an allocation decision is for the last 62 days only'
      USING ERRCODE = 'check_violation';
  END IF;

  -- C1: never by an account linked to the Person now, earlier, or unattributably (no override).
  IF attendance_account_ever_linked(NEW."decided_by_id", NEW."person_id") THEN
    RAISE EXCEPTION 'SELF_ALLOCATION: an account linked to the Person cannot allocate its attendance'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The Person's own ACTIVE, non-volunteer (C3) assignment, in effect on every date touched.
  IF NEW."assignment_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "assignments" a JOIN "engagements" g ON g."id" = a."engagement_id"
       WHERE a."id" = NEW."assignment_id" AND a."person_id" = NEW."person_id"
         AND a."status" = 'ACTIVE' AND g."kind" <> 'VOLUNTEER'
         AND a."start_date" <= "attendance_local_date"(NEW."start_at")
         AND (a."end_date" IS NULL
              OR a."end_date" >= "attendance_local_date"(NEW."end_at" - interval '1 millisecond'))) THEN
    RAISE EXCEPTION 'an allocation decision targets an eligible assignment of its Person'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Supersession: the current head of the same Person and exact interval.
  IF NEW."supersedes_decision_id" IS NOT NULL THEN
    SELECT d."person_id", d."start_at", d."end_at", d."session_id", d."owner_date" INTO prev
      FROM "attendance_allocation_decisions" d WHERE d."id" = NEW."supersedes_decision_id";
    IF NOT FOUND OR prev."person_id" <> NEW."person_id"
       OR prev."start_at" <> NEW."start_at" OR prev."end_at" <> NEW."end_at"
       OR (NEW."assignment_id" IS NULL
           AND (prev."session_id" <> NEW."session_id" OR prev."owner_date" <> NEW."owner_date")) THEN
      RAISE EXCEPTION 'a superseding decision has its predecessor''s Person and interval'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "attendance_allocation_decisions" n
               WHERE n."supersedes_decision_id" = NEW."supersedes_decision_id") THEN
      RAISE EXCEPTION 'ALREADY_SUPERSEDED: only the current decision can be superseded'
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  -- No two current allocating decisions of the Person overlap (never two assignments at once).
  IF NEW."assignment_id" IS NOT NULL AND EXISTS (
       SELECT 1 FROM "attendance_allocation_decisions" d
       WHERE d."person_id" = NEW."person_id" AND d."assignment_id" IS NOT NULL
         AND d."start_at" < NEW."end_at" AND NEW."start_at" < d."end_at"
         AND d."id" IS DISTINCT FROM NEW."supersedes_decision_id"
         AND NOT EXISTS (SELECT 1 FROM "attendance_allocation_decisions" n
                         WHERE n."supersedes_decision_id" = d."id")) THEN
    RAISE EXCEPTION 'ALLOCATION_DECISION_OVERLAP: the interval overlaps a current allocation decision'
      USING ERRCODE = 'exclusion_violation';
  END IF;

  -- Every change is recomputed: the owner date has a pending recompute request.
  IF NOT EXISTS (SELECT 1 FROM "attendance_recompute_requests" q
                 WHERE q."person_id" = NEW."person_id" AND q."local_date" = NEW."owner_date"
                   AND q."processed_at" IS NULL) THEN
    RAISE EXCEPTION 'an allocation decision is recorded with a pending recompute request of its owner date'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_allocation_decisions_guard" BEFORE INSERT ON "attendance_allocation_decisions"
  FOR EACH ROW EXECUTE FUNCTION attendance_allocation_decision_guard();

-- ================================================================================================
-- 4. DECIDED allocations
-- ================================================================================================
ALTER TABLE "attendance_allocations" ADD COLUMN "allocation_decision_id" UUID;
ALTER TABLE "attendance_allocations" ADD CONSTRAINT "attendance_allocations_decision_fkey"
  FOREIGN KEY ("allocation_decision_id") REFERENCES "attendance_allocation_decisions"("id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "attendance_allocations_decision_idx" ON "attendance_allocations"("allocation_decision_id")
  WHERE "allocation_decision_id" IS NOT NULL;

-- The earlier two shapes unchanged (with no decision); DECIDED: assignment, program and policy
-- revision, no occurrence, coverage or segment, no overlap, a decision.
ALTER TABLE "attendance_allocations" DROP CONSTRAINT "attendance_allocations_role_check";
ALTER TABLE "attendance_allocations" ADD CONSTRAINT "attendance_allocations_role_check" CHECK (
  (
    "role" = 'UNSCHEDULED'
    AND num_nulls("assignment_id", "program_id", "occurrence_id", "occurrence_revision",
                  "coverage_assignment_id", "coverage_revision", "segment_start_at",
                  "segment_end_at", "segment_fingerprint", "fingerprint_version",
                  "policy_revision_id", "allocation_decision_id") = 12
    AND "overlap_status" = 'NONE' AND cardinality("overlap_authorization_ids") = 0
    AND "release_requests" = '[]'::jsonb
  ) OR (
    "role" IN ('ORIGINAL', 'COVERAGE')
    AND num_nonnulls("assignment_id", "program_id", "occurrence_id", "occurrence_revision",
                     "segment_start_at", "segment_end_at", "segment_fingerprint",
                     "fingerprint_version", "policy_revision_id") = 9
    AND "allocation_decision_id" IS NULL
    AND ("role" = 'COVERAGE') = ("coverage_assignment_id" IS NOT NULL)
    AND ("coverage_assignment_id" IS NULL) = ("coverage_revision" IS NULL)
    AND "segment_end_at" > "segment_start_at"
    AND "start_at" >= "segment_start_at" AND "end_at" <= "segment_end_at"
    AND octet_length("segment_fingerprint") = 32
    AND NOT "ambiguous" AND "declared_assignment_id" IS NULL
    AND "unclassified_break_ms" = 0
    AND ("overlap_status" = 'AUTHORIZED') = (cardinality("overlap_authorization_ids") > 0)
    AND jsonb_typeof("release_requests") = 'array'
  ) OR (
    "role" = 'DECIDED'
    AND num_nonnulls("assignment_id", "program_id", "policy_revision_id", "allocation_decision_id") = 4
    AND num_nulls("occurrence_id", "occurrence_revision", "coverage_assignment_id", "coverage_revision",
                  "segment_start_at", "segment_end_at", "segment_fingerprint", "fingerprint_version") = 8
    AND "overlap_status" = 'NONE' AND cardinality("overlap_authorization_ids") = 0
    AND "release_requests" = '[]'::jsonb
  ));

-- The derivation's allocation guard, with the DECIDED branch added (the rest unchanged).
CREATE OR REPLACE FUNCTION "attendance_allocation_guard"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'attendance allocations are never truncated' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(current_setting('iok.attendance_derivation', true), '') <> 'on' THEN
    RAISE EXCEPTION 'attendance allocations are written only by the derivation'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'an attendance allocation is replaced, never updated'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  -- The piece lies inside a CLOSED session of the same Person, attributed to the owner date.
  IF NOT EXISTS (SELECT 1 FROM "timed_sessions" s
                 WHERE s."id" = NEW."session_id" AND s."person_id" = NEW."person_id"
                   AND s."status" = 'CLOSED' AND s."local_date" = NEW."owner_date"
                   AND NEW."start_at" >= s."start_at" AND NEW."end_at" <= s."end_at") THEN
    RAISE EXCEPTION 'an allocation lies inside a closed session of its own Person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."role" = 'UNSCHEDULED' THEN
    IF NEW."local_date" <> NEW."owner_date" THEN
      RAISE EXCEPTION 'unscheduled time counts for its session''s date' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- AI14: never another Person's assignment or occurrence, never an UNCOVERED interval (an
  -- ORIGINAL allocation needs the published holder; a COVERAGE one the published substitute).
  IF NOT EXISTS (SELECT 1 FROM "assignments" a
                 WHERE a."id" = NEW."assignment_id" AND a."person_id" = NEW."person_id") THEN
    RAISE EXCEPTION 'an allocation targets the Person''s own assignment' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."role" = 'DECIDED' THEN
    -- Phase 4.6C: inside the interval of the Person's current decision for this assignment, on
    -- one local date, for an ACTIVE non-volunteer assignment in effect then, under a TIMED revision.
    IF NOT EXISTS (
         SELECT 1 FROM "attendance_allocation_decisions" d
         WHERE d."id" = NEW."allocation_decision_id" AND d."person_id" = NEW."person_id"
           AND d."assignment_id" = NEW."assignment_id"
           AND NEW."start_at" >= d."start_at" AND NEW."end_at" <= d."end_at"
           AND NOT EXISTS (SELECT 1 FROM "attendance_allocation_decisions" n
                           WHERE n."supersedes_decision_id" = d."id")) THEN
      RAISE EXCEPTION 'a DECIDED allocation applies the Person''s current decision'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."local_date" <> "attendance_local_date"(NEW."start_at")
       OR NEW."local_date" <> "attendance_local_date"(NEW."end_at" - interval '1 millisecond') THEN
      RAISE EXCEPTION 'a DECIDED allocation counts for its own local date' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM "assignments" a JOIN "engagements" g ON g."id" = a."engagement_id"
         WHERE a."id" = NEW."assignment_id" AND a."status" = 'ACTIVE' AND g."kind" <> 'VOLUNTEER'
           AND a."start_date" <= NEW."local_date"
           AND (a."end_date" IS NULL OR a."end_date" >= NEW."local_date")) THEN
      RAISE EXCEPTION 'a DECIDED allocation targets an eligible assignment' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" v
                   WHERE v."id" = NEW."policy_revision_id" AND v."mode" = 'TIMED') THEN
      RAISE EXCEPTION 'a DECIDED allocation is under a TIMED policy revision' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."role" = 'ORIGINAL' AND NOT EXISTS (
       SELECT 1 FROM "shift_occurrences" o
       JOIN "shift_occurrence_revisions" r ON r."occurrence_id" = o."id" AND r."revision" = NEW."occurrence_revision"
       WHERE o."id" = NEW."occurrence_id" AND o."person_id" = NEW."person_id"
         AND r."assignment_id" = NEW."assignment_id" AND r."local_date" = NEW."local_date"
         AND r."program_id" = NEW."program_id") THEN
    RAISE EXCEPTION 'an ORIGINAL allocation targets the Person''s own published duty'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."role" = 'COVERAGE' AND NOT EXISTS (
       SELECT 1 FROM "coverage_assignments" c
       JOIN "shift_occurrence_revisions" r ON r."occurrence_id" = c."occurrence_id" AND r."revision" = NEW."occurrence_revision"
       WHERE c."id" = NEW."coverage_assignment_id" AND c."occurrence_id" = NEW."occurrence_id"
         AND c."substitute_person_id" = NEW."person_id"
         AND c."substitute_assignment_id" = NEW."assignment_id"
         AND r."local_date" = NEW."local_date" AND r."program_id" = NEW."program_id") THEN
    RAISE EXCEPTION 'a COVERAGE allocation targets the Person''s own coverage'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- At commit: a DECIDED allocation overlaps no other allocation of its Person (an instant is never
-- given to two assignments, and decided time never overlaps scheduled attribution). Checked at
-- commit because a derivation replaces a day's allocations as a set, in one statement.
CREATE FUNCTION attendance_allocation_decided_overlap_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "attendance_allocations" a WHERE a."id" = NEW."id")
     AND EXISTS (SELECT 1 FROM "attendance_allocations" o
                 WHERE o."person_id" = NEW."person_id" AND o."id" <> NEW."id"
                   AND o."start_at" < NEW."end_at" AND NEW."start_at" < o."end_at") THEN
    RAISE EXCEPTION 'a DECIDED allocation overlaps another allocation of its Person'
      USING ERRCODE = 'exclusion_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "attendance_allocations_decided_overlap_check"
  AFTER INSERT ON "attendance_allocations"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW."role" = 'DECIDED')
  EXECUTE FUNCTION attendance_allocation_decided_overlap_check();

-- ================================================================================================
-- 5. C1: allocation decisions make their recorder an author of the Person-days they touch
-- ================================================================================================
CREATE OR REPLACE FUNCTION attendance_approval_authored(p_user uuid, p_person uuid, p_date date)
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
                                 WHERE b."session_id" = s."id")))
    -- Phase 4.6C (C1): any allocation decision of theirs (current, superseded or revoking) whose
    -- owner date or interval touches the date, widened by the day before (a corrected clock-in
    -- can move the session that holds the time to the previous owner date, review M2) ...
    OR EXISTS (SELECT 1 FROM "attendance_allocation_decisions" d
               WHERE d."person_id" = p_person AND d."decided_by_id" = p_user
                 AND least(d."owner_date", "attendance_local_date"(d."start_at")) - 1 <= p_date
                 AND "attendance_local_date"(d."end_at" - interval '1 millisecond') >= p_date)
    -- ... and any date whose stored derivation applies one of their decisions.
    OR EXISTS (SELECT 1 FROM "attendance_allocations" al
               JOIN "attendance_allocation_decisions" d ON d."id" = al."allocation_decision_id"
               WHERE al."person_id" = p_person AND d."decided_by_id" = p_user
                 AND p_date IN (al."owner_date", al."local_date")));
$$;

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
