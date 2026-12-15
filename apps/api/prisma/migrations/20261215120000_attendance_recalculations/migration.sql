-- Batch 4.6B PR-2: policy recalculation (ATTENDANCE-POLICY-ENGINE §6; API-CONTRACTS §10; DATA-MODEL §7;
-- OPEN-DECISIONS §0z D-1 and the Owner's PR-2 authorization, BATCH-4.6B-PR2-NOTES.md).
--
-- * `attendance_recalculations`: one immutable record per committed recalculation. It binds the
--   retroactive revision it created (the next revision of its policy, effective on a past date), the
--   organization date it was committed on, the counts the actor reviewed in the preview and the
--   number of Person-days it requested.
-- * `attendance_recalculation_days`: the Person-days the recalculation requested (at most 500), so
--   its progress can be read from the recompute queue. Immutable.
-- * A revision that takes effect on or before the date of any recorded attendance event can be
--   inserted only as part of a committed recalculation, in the same transaction (deferred check), and
--   a recalculation never changes the session rules or the mode of the revision it follows (C-1: sessions
--   snapshot them). Evidence is never re-interpreted silently, and never changed.
-- * NOT enforced here (the database has no clock it may trust and knows no scopes): that the listed
--   Person-days are complete (the candidate set is computed by the API; each listed day must have a
--   pending recompute request), that the effective
--   date is no later than the organization's today (a CHECK binds it to the recorded commit date),
--   the 62-day bound against the real date, the actor's ORGANIZATION `attendance.policies.manage`, the
--   preview token. Those are API-only; a direct SQL writer is outside that boundary until B13-5.
-- * Forward-only and additive: two tables, five functions and their triggers. No existing row is read
--   or changed. Prisma 7 sends this file as one multi-statement query, which PostgreSQL runs as one
--   implicit transaction: everything applies or nothing does. Recovery from a failed apply:
--   `prisma migrate resolve --rolled-back` for this migration, fix the cause, deploy again. Never
--   `--applied`. After a successful apply there is no down migration: rollback is a restore of the
--   pre-migration backup (DEPLOYMENT.md).
-- * Every function created here pins `search_path = pg_catalog, public, pg_temp`; the closing block
--   refuses to finish otherwise (the PR #57 assertion).
SET LOCAL lock_timeout = '5s';

-- ================================================================================================
-- 1. Tables
-- ================================================================================================
CREATE TABLE "attendance_recalculations" (
    "id" UUID NOT NULL,
    "policy_id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "committed_on" DATE NOT NULL,
    "affected_person_days" INTEGER NOT NULL,
    "previewed" JSONB NOT NULL,
    "preview_fingerprint" BYTEA NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "correlation_id" VARCHAR(128),
    "created_xid" xid8,

    CONSTRAINT "attendance_recalculations_pkey" PRIMARY KEY ("id"),
    -- D-1: on or before the commit date, at most 62 days before it; at most 500 Person-days.
    CONSTRAINT "attendance_recalculations_dates_check" CHECK (
      "effective_from" <= "committed_on" AND "effective_from" >= "committed_on" - 62),
    CONSTRAINT "attendance_recalculations_affected_check" CHECK (
      "affected_person_days" BETWEEN 0 AND 500),
    CONSTRAINT "attendance_recalculations_previewed_check" CHECK (
      jsonb_typeof("previewed") = 'object' AND octet_length("previewed"::text) <= 2048),
    CONSTRAINT "attendance_recalculations_fingerprint_check" CHECK (octet_length("preview_fingerprint") = 32),
    CONSTRAINT "attendance_recalculations_reason_check" CHECK (length(btrim("reason")) > 0)
);
CREATE UNIQUE INDEX "attendance_recalculations_revision_key" ON "attendance_recalculations"("revision_id");
CREATE INDEX "attendance_recalculations_policy_idx" ON "attendance_recalculations"("policy_id", "created_at");
ALTER TABLE "attendance_recalculations" ADD CONSTRAINT "attendance_recalculations_policy_id_fkey"
  FOREIGN KEY ("policy_id") REFERENCES "attendance_policies"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_recalculations" ADD CONSTRAINT "attendance_recalculations_revision_id_fkey"
  FOREIGN KEY ("revision_id") REFERENCES "attendance_policy_revisions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_recalculations" ADD CONSTRAINT "attendance_recalculations_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "attendance_recalculation_days" (
    "recalculation_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "local_date" DATE NOT NULL,

    CONSTRAINT "attendance_recalculation_days_pkey" PRIMARY KEY ("recalculation_id", "person_id", "local_date")
);
CREATE INDEX "attendance_recalculation_days_person_idx" ON "attendance_recalculation_days"("person_id", "local_date");
ALTER TABLE "attendance_recalculation_days" ADD CONSTRAINT "attendance_recalculation_days_recalculation_id_fkey"
  FOREIGN KEY ("recalculation_id") REFERENCES "attendance_recalculations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_recalculation_days" ADD CONSTRAINT "attendance_recalculation_days_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ================================================================================================
-- 2. Immutability
-- ================================================================================================
CREATE FUNCTION attendance_recalculation_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'attendance recalculation records are immutable'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "attendance_recalculations_immutable" BEFORE UPDATE OR DELETE ON "attendance_recalculations"
  FOR EACH ROW EXECUTE FUNCTION attendance_recalculation_immutable();
CREATE TRIGGER "attendance_recalculations_no_truncate" BEFORE TRUNCATE ON "attendance_recalculations"
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_recalculation_immutable();
CREATE TRIGGER "attendance_recalculation_days_immutable" BEFORE UPDATE OR DELETE ON "attendance_recalculation_days"
  FOR EACH ROW EXECUTE FUNCTION attendance_recalculation_immutable();
CREATE TRIGGER "attendance_recalculation_days_no_truncate" BEFORE TRUNCATE ON "attendance_recalculation_days"
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_recalculation_immutable();

-- ================================================================================================
-- 3. A record belongs to the revision created in its own transaction (D-1)
-- ================================================================================================
-- The revision is the policy's latest (no later revision), follows an earlier one, starts on the
-- recorded effective date, was inserted by this very transaction, and keeps its predecessor's session
-- rules exactly (C-1). The record's transaction id is stamped for the day rows.
CREATE FUNCTION attendance_recalculation_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r record;
  prev record;
BEGIN
  NEW."created_xid" := pg_current_xact_id();
  SELECT v."policy_id", v."revision", v."effective_from", v."effective_to", v."rules", v."mode",
         (v.xmin::text = (pg_current_xact_id()::xid)::text) AS mine
    INTO r FROM "attendance_policy_revisions" v WHERE v."id" = NEW."revision_id";
  IF r IS NULL OR r."policy_id" IS DISTINCT FROM NEW."policy_id"
     OR r."effective_from" IS DISTINCT FROM NEW."effective_from" THEN
    RAISE EXCEPTION 'a recalculation records the revision of its policy that starts on its effective date'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT r.mine THEN
    RAISE EXCEPTION 'a recalculation is recorded in the transaction that creates its revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF r."revision" < 2 OR r."effective_to" IS NOT NULL THEN
    RAISE EXCEPTION 'a recalculation creates the next revision of a policy that has no later revision'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT v."rules", v."mode" INTO prev FROM "attendance_policy_revisions" v
    WHERE v."policy_id" = NEW."policy_id" AND v."revision" = r."revision" - 1;
  IF prev."rules" -> 'session' IS DISTINCT FROM r."rules" -> 'session' THEN
    RAISE EXCEPTION 'a recalculation never changes session rules'
      USING ERRCODE = 'check_violation';
  END IF;
  IF prev."mode" IS DISTINCT FROM r."mode" THEN
    RAISE EXCEPTION 'a recalculation never changes the attendance mode'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_recalculations_insert_guard" BEFORE INSERT ON "attendance_recalculations"
  FOR EACH ROW EXECUTE FUNCTION attendance_recalculation_insert_guard();

-- Day rows are written only with their record, in the same transaction.
CREATE FUNCTION attendance_recalculation_day_insert_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "attendance_recalculations" c
                 WHERE c."id" = NEW."recalculation_id" AND c."created_xid" = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'recalculation days are written only with their recalculation'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Review L1: each listed Person-day has a pending recompute request when it is listed.
  IF NOT EXISTS (SELECT 1 FROM "attendance_recompute_requests" q
                 WHERE q."person_id" = NEW."person_id" AND q."local_date" = NEW."local_date"
                   AND q."processed_at" IS NULL) THEN
    RAISE EXCEPTION 'a recalculation lists only Person-days with a pending recompute request'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_recalculation_days_insert_guard" BEFORE INSERT ON "attendance_recalculation_days"
  FOR EACH ROW EXECUTE FUNCTION attendance_recalculation_day_insert_guard();

-- At commit: the record lists exactly the number of Person-days it states.
CREATE FUNCTION attendance_recalculation_commit_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT count(*) FROM "attendance_recalculation_days" d WHERE d."recalculation_id" = NEW."id")
     IS DISTINCT FROM NEW."affected_person_days"::bigint THEN
    RAISE EXCEPTION 'a recalculation lists exactly the Person-days it requested'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "attendance_recalculations_commit_check"
  AFTER INSERT ON "attendance_recalculations"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION attendance_recalculation_commit_check();

-- ================================================================================================
-- 4. A revision that reaches recorded evidence needs a recalculation (D-1)
-- ================================================================================================
-- At commit: a revision whose first day is on or before the date of any recorded attendance event
-- must have been created by a committed recalculation (which also enforces unchanged session rules).
-- A prospective revision (after every recorded event) is unaffected.
CREATE FUNCTION attendance_policy_revision_evidence_check() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "attendance_events" e WHERE e."local_date" >= NEW."effective_from")
     AND NOT EXISTS (SELECT 1 FROM "attendance_recalculations" c WHERE c."revision_id" = NEW."id") THEN
    RAISE EXCEPTION 'a policy revision effective on or before recorded attendance needs a recalculation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "attendance_policy_revisions_evidence_check"
  AFTER INSERT ON "attendance_policy_revisions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION attendance_policy_revision_evidence_check();

-- ================================================================================================
-- 5. Closing assertion: every application function carries exactly the search_path pin (PR #57)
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
