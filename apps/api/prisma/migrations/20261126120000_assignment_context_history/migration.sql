-- Phase 4, Batch 4.1A: historical assignment context (BATCH-4.1A-ARCHITECTURE; Owner decisions
-- H1, H2, H3 of 2026-11-20; corrects Batch 4.1 residuals R1 and S4).
--
-- * `assignment_context_history`: the position and program of an assignment over time, as
--   half-open instant intervals [valid_from, valid_to). `valid_from` NULL means "since the
--   assignment was created" (its creation context applies to its whole life until the first
--   transition); `valid_to` NULL marks the current context. Append-only: the single permitted
--   update closes the open interval once, at a transition.
-- * H1: a position or program change takes effect at its authoritative recorded transition
--   instant. The API passes that instant in the transaction setting
--   `iok.assignment_transition_at` (the same instant as the workforce revision and the Phase 3
--   transfer cut, owner rule TR); a change written outside the API (with the revisions the
--   existing guards require) takes the database transaction timestamp (provenance DIRECT).
-- * H3: every position change is a prospective transition (never a retroactive rewrite), and
--   now needs its revision in the same transaction, mirroring the existing program guard.
-- * Written only by the triggers on `assignments` (and this migration's reconstruction): direct
--   inserts are refused. Contiguity, a single current interval that matches the assignment, and
--   no overlaps are enforced at commit.
-- * Legacy histories are reconstructed only from complete, consistent revision chains (§3 of the
--   architecture document). Otherwise the period before this migration is recorded as UNKNOWN
--   (no position or program; never reliable) and the current values apply only from the
--   migration instant. No revision is fabricated and no effective date is invented.

CREATE TABLE "assignment_context_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "assignment_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "position_id" UUID,
    "program_id" UUID,
    "valid_from" TIMESTAMPTZ(3),
    "valid_to" TIMESTAMPTZ(3),
    "reliable" BOOLEAN NOT NULL,
    "provenance" VARCHAR(24) NOT NULL,
    "source_revision_id" UUID,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "assignment_context_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "assignment_context_history_provenance_check" CHECK (
      "provenance" IN ('CREATED', 'TRANSITION', 'DIRECT', 'RECONSTRUCTED', 'MIGRATION_BASELINE', 'UNKNOWN_LEGACY')),
    CONSTRAINT "assignment_context_history_reliable_check" CHECK (
      ("reliable" AND "position_id" IS NOT NULL AND "program_id" IS NOT NULL AND "provenance" <> 'UNKNOWN_LEGACY')
      OR (NOT "reliable" AND "position_id" IS NULL AND "program_id" IS NULL AND "provenance" = 'UNKNOWN_LEGACY')),
    CONSTRAINT "assignment_context_history_interval_check" CHECK (
      "valid_from" IS NULL OR "valid_to" IS NULL OR "valid_to" > "valid_from"),
    -- No two intervals of one assignment overlap.
    CONSTRAINT "assignment_context_history_no_overlap" EXCLUDE USING gist (
      "assignment_id" WITH =,
      tstzrange(coalesce("valid_from", '-infinity'::timestamptz), coalesce("valid_to", 'infinity'::timestamptz), '[)') WITH &&)
);
ALTER TABLE "assignment_context_history" ADD CONSTRAINT "assignment_context_history_assignment_fkey"
  FOREIGN KEY ("assignment_id", "person_id") REFERENCES "assignments"("id", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "assignment_context_history" ADD CONSTRAINT "assignment_context_history_position_id_fkey"
  FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "assignment_context_history" ADD CONSTRAINT "assignment_context_history_program_id_fkey"
  FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "assignment_context_history" ADD CONSTRAINT "assignment_context_history_source_revision_fkey"
  FOREIGN KEY ("source_revision_id") REFERENCES "workforce_revisions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "assignment_context_history_current_key"
  ON "assignment_context_history"("assignment_id") WHERE "valid_to" IS NULL;
CREATE INDEX "assignment_context_history_assignment_idx"
  ON "assignment_context_history"("assignment_id", "valid_from");

-- ---------------------------------------------------------------------------------------------
-- Guards on the history.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION "assignment_context_history_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'assignment context history is kept permanently and cannot be deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "assignment_context_history_no_delete" BEFORE DELETE ON "assignment_context_history"
  FOR EACH ROW EXECUTE FUNCTION "assignment_context_history_no_delete"();
CREATE TRIGGER "assignment_context_history_no_truncate" BEFORE TRUNCATE ON "assignment_context_history"
  FOR EACH STATEMENT EXECUTE FUNCTION "assignment_context_history_no_delete"();

-- Rows are written only by the assignment triggers below (and this migration).
CREATE FUNCTION "assignment_context_history_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('iok.assignment_context_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'assignment context history is written only by assignment changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "assignment_context_history_insert_guard" BEFORE INSERT ON "assignment_context_history"
  FOR EACH ROW EXECUTE FUNCTION "assignment_context_history_insert_guard"();

-- Immutable except the one-time close of the current interval.
CREATE FUNCTION "assignment_context_history_update_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('iok.assignment_context_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'assignment context history is immutable; only assignment changes close the current interval'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF ROW(NEW."id", NEW."assignment_id", NEW."person_id", NEW."position_id", NEW."program_id",
         NEW."valid_from", NEW."reliable", NEW."provenance", NEW."source_revision_id", NEW."recorded_at")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."assignment_id", OLD."person_id", OLD."position_id", OLD."program_id",
         OLD."valid_from", OLD."reliable", OLD."provenance", OLD."source_revision_id", OLD."recorded_at")
     OR OLD."valid_to" IS NOT NULL OR NEW."valid_to" IS NULL THEN
    RAISE EXCEPTION 'assignment context history is immutable; only the current interval is closed, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "assignment_context_history_update_guard" BEFORE UPDATE ON "assignment_context_history"
  FOR EACH ROW EXECUTE FUNCTION "assignment_context_history_update_guard"();

-- At commit: one contiguous chain per assignment, starting at creation (NULL), ending with one
-- reliable current interval equal to the assignment's position and program.
CREATE FUNCTION "assignment_context_history_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target UUID;
BEGIN
  IF TG_TABLE_NAME = 'assignments' THEN
    target := NEW."id";
  ELSE
    target := NEW."assignment_id";
  END IF;
  IF EXISTS (
    SELECT 1 FROM (
      SELECT h."valid_from", h."valid_to",
             lag(h."valid_to") OVER w AS prev_to, row_number() OVER w AS n,
             lead(h."id") OVER w AS next_id
      FROM "assignment_context_history" h WHERE h."assignment_id" = target
      WINDOW w AS (ORDER BY h."valid_from" NULLS FIRST)
    ) c
    WHERE (c.n = 1 AND c."valid_from" IS NOT NULL)
       OR (c.n > 1 AND c."valid_from" IS DISTINCT FROM c.prev_to)
       OR (c.next_id IS NULL AND c."valid_to" IS NOT NULL)
       OR (c.next_id IS NOT NULL AND c."valid_to" IS NULL)
  ) OR NOT EXISTS (
    SELECT 1 FROM "assignment_context_history" h JOIN "assignments" a ON a."id" = h."assignment_id"
    WHERE h."assignment_id" = target AND h."valid_to" IS NULL AND h."reliable"
      AND h."position_id" = a."position_id" AND h."program_id" = a."program_id"
  ) THEN
    RAISE EXCEPTION 'assignment context history must be one contiguous chain whose current interval matches the assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Every interval recorded at a supplied transition instant (TRANSITION) must be backed by an
  -- assignment revision recorded at exactly that instant (H1). Revisions are append-only, so
  -- this holds permanently; it covers savepoints and several transitions in one transaction.
  IF EXISTS (
    SELECT 1 FROM "assignment_context_history" h
    WHERE h."assignment_id" = target AND h."provenance" = 'TRANSITION'
      AND NOT EXISTS (
        SELECT 1 FROM "workforce_revisions" w
        WHERE w."entity_type" = 'assignment' AND w."entity_id" = h."assignment_id"
          AND w."recorded_at" = h."valid_from")
  ) THEN
    RAISE EXCEPTION 'a context transition must be recorded with a revision at the same instant'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Legacy reconstruction (before the assignment triggers exist).
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  a RECORD;
  r RECORD;
  n INTEGER;
  ok BOOLEAN;
  k INTEGER;
  prev_pos UUID;
  prev_prog UUID;
  open_from TIMESTAMPTZ;
  open_rev UUID;
  froms TIMESTAMPTZ[];
  tos TIMESTAMPTZ[];
  poss UUID[];
  progs UUID[];
  revs UUID[];
  baseline TIMESTAMPTZ := date_trunc('milliseconds', transaction_timestamp());
BEGIN
  PERFORM set_config('iok.assignment_context_writer', 'on', true);
  FOR a IN SELECT "id", "person_id", "position_id", "program_id", "version" FROM "assignments" LOOP
    -- A chain is reliable only if it is complete and consistent: revisions 1..n with no gap, the
    -- first a creation, every snapshot naming a position and a program, instants never going
    -- backwards, the latest snapshot equal to the assignment, and one revision per version
    -- (every API mutation increments the version once and writes one revision, so a version
    -- without its revision reveals a change made outside the recorded history).
    SELECT count(*) INTO n FROM "workforce_revisions"
      WHERE "entity_type" = 'assignment' AND "entity_id" = a."id";
    ok := n > 0 AND n = a."version";
    IF ok THEN
      ok := NOT EXISTS (
        SELECT 1 FROM (
          SELECT w."revision", w."change_kind", w."recorded_at",
                 w."snapshot"->>'positionId' AS pos, w."snapshot"->>'programId' AS prog,
                 row_number() OVER o AS k, lag(w."recorded_at") OVER o AS prev_at
          FROM "workforce_revisions" w
          WHERE w."entity_type" = 'assignment' AND w."entity_id" = a."id"
          WINDOW o AS (ORDER BY w."revision")
        ) c
        WHERE c."revision" <> c.k
           OR (c.k = 1 AND c."change_kind" <> 'created')
           OR c.pos IS NULL OR c.prog IS NULL
           OR c.pos !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR c.prog !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR (c.prev_at IS NOT NULL AND c."recorded_at" < c.prev_at)
           OR c."recorded_at" > baseline
      ) AND EXISTS (
        SELECT 1 FROM "workforce_revisions" w
        WHERE w."entity_type" = 'assignment' AND w."entity_id" = a."id" AND w."revision" = n
          AND lower(w."snapshot"->>'positionId') = a."position_id"::text
          AND lower(w."snapshot"->>'programId') = a."program_id"::text
      );
    END IF;

    -- Build the intervals in memory; write them only if the whole chain is usable (two context
    -- changes recorded at the same instant cannot be ordered in time, so the chain is unusable).
    froms := '{}'; tos := '{}'; poss := '{}'; progs := '{}'; revs := '{}';
    IF ok THEN
      prev_pos := NULL; prev_prog := NULL; open_from := NULL; open_rev := NULL;
      FOR r IN
        SELECT w."id", w."recorded_at", (w."snapshot"->>'positionId')::uuid AS pos,
               (w."snapshot"->>'programId')::uuid AS prog
        FROM "workforce_revisions" w
        WHERE w."entity_type" = 'assignment' AND w."entity_id" = a."id" ORDER BY w."revision"
      LOOP
        IF open_rev IS NULL THEN
          prev_pos := r.pos; prev_prog := r.prog; open_rev := r."id";
        ELSIF r.pos <> prev_pos OR r.prog <> prev_prog THEN
          IF open_from IS NOT NULL AND r."recorded_at" <= open_from THEN
            ok := FALSE; EXIT;
          END IF;
          froms := froms || open_from; tos := tos || r."recorded_at";
          poss := poss || prev_pos; progs := progs || prev_prog; revs := revs || open_rev;
          open_from := r."recorded_at"; prev_pos := r.pos; prev_prog := r.prog; open_rev := r."id";
        END IF;
      END LOOP;
    END IF;

    -- The last reconstructed context ends at the migration instant; from then on the context is
    -- the verified baseline (4.1A-Q1: reconstructed legacy context is kept apart from verified
    -- post-migration context).
    IF ok AND open_from IS NOT NULL AND open_from >= baseline THEN
      ok := FALSE;
    END IF;
    IF ok THEN
      froms := froms || open_from; tos := tos || baseline;
      poss := poss || prev_pos; progs := progs || prev_prog; revs := revs || open_rev;
      FOR k IN 1 .. array_length(revs, 1) LOOP
        INSERT INTO "assignment_context_history" ("assignment_id", "person_id", "position_id",
          "program_id", "valid_from", "valid_to", "reliable", "provenance", "source_revision_id")
        VALUES (a."id", a."person_id", poss[k], progs[k], froms[k], tos[k], TRUE, 'RECONSTRUCTED',
                revs[k]);
      END LOOP;
      INSERT INTO "assignment_context_history" ("assignment_id", "person_id", "position_id",
        "program_id", "valid_from", "valid_to", "reliable", "provenance")
      VALUES (a."id", a."person_id", a."position_id", a."program_id", baseline, NULL, TRUE,
              'MIGRATION_BASELINE');
    ELSE
      -- Unknown before this migration: no position or program is asserted for that period and
      -- the current values apply only from the migration instant.
      INSERT INTO "assignment_context_history" ("assignment_id", "person_id", "position_id",
        "program_id", "valid_from", "valid_to", "reliable", "provenance")
      VALUES (a."id", a."person_id", NULL, NULL, NULL, baseline, FALSE, 'UNKNOWN_LEGACY'),
             (a."id", a."person_id", a."position_id", a."program_id", baseline, NULL, TRUE,
              'MIGRATION_BASELINE');
    END IF;
  END LOOP;
  PERFORM set_config('iok.assignment_context_writer', '', true);
END;
$$;

CREATE CONSTRAINT TRIGGER "assignment_context_history_commit_check"
  AFTER INSERT OR UPDATE ON "assignment_context_history"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assignment_context_history_commit_check"();

-- ---------------------------------------------------------------------------------------------
-- Writing the history with every assignment creation and position/program change.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION "assignment_context_created"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('iok.assignment_context_writer', 'on', true);
  INSERT INTO "assignment_context_history" ("assignment_id", "person_id", "position_id",
    "program_id", "valid_from", "valid_to", "reliable", "provenance")
  VALUES (NEW."id", NEW."person_id", NEW."position_id", NEW."program_id", NULL, NULL, TRUE, 'CREATED');
  PERFORM set_config('iok.assignment_context_writer', '', true);
  RETURN NULL;
END;
$$;
CREATE TRIGGER "assignments_context_created" AFTER INSERT ON "assignments"
  FOR EACH ROW EXECUTE FUNCTION "assignment_context_created"();

CREATE FUNCTION "assignment_context_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  supplied TEXT := nullif(current_setting('iok.assignment_transition_at', true), '');
  at TIMESTAMPTZ := date_trunc('milliseconds', coalesce(supplied::timestamptz, transaction_timestamp()));
  current_row RECORD;
BEGIN
  SELECT "id", "valid_from" INTO current_row FROM "assignment_context_history"
    WHERE "assignment_id" = NEW."id" AND "valid_to" IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'assignment % has no current context', NEW."id" USING ERRCODE = 'check_violation';
  END IF;
  IF current_row."valid_from" IS NOT NULL AND at <= current_row."valid_from" THEN
    RAISE EXCEPTION 'a context transition must be later than the current context start'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('iok.assignment_context_writer', 'on', true);
  UPDATE "assignment_context_history" SET "valid_to" = at WHERE "id" = current_row."id";
  INSERT INTO "assignment_context_history" ("assignment_id", "person_id", "position_id",
    "program_id", "valid_from", "valid_to", "reliable", "provenance")
  VALUES (NEW."id", NEW."person_id", NEW."position_id", NEW."program_id", at, NULL, TRUE,
          CASE WHEN supplied IS NULL THEN 'DIRECT' ELSE 'TRANSITION' END);
  PERFORM set_config('iok.assignment_context_writer', '', true);
  RETURN NULL;
END;
$$;
CREATE TRIGGER "assignments_context_transition" AFTER UPDATE OF "position_id", "program_id" ON "assignments"
  FOR EACH ROW
  WHEN (OLD."position_id" IS DISTINCT FROM NEW."position_id" OR OLD."program_id" IS DISTINCT FROM NEW."program_id")
  EXECUTE FUNCTION "assignment_context_transition"();

CREATE CONSTRAINT TRIGGER "assignments_context_commit_check"
  AFTER INSERT OR UPDATE OF "position_id", "program_id" ON "assignments"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assignment_context_history_commit_check"();

-- H3: a position change, like a program change, needs its revision in the same transaction.
CREATE FUNCTION "assignments_position_revision_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "assignments" a JOIN "workforce_revisions" w
      ON w."entity_type" = 'assignment' AND w."entity_id" = a."id"
    WHERE a."id" = NEW."id" AND w."xmin" = a."xmin"
      AND w."snapshot"->>'positionId' = a."position_id"::text
  ) THEN
    RAISE EXCEPTION 'an assignment''s position changes only with its revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER "assignments_position_revision_guard"
  AFTER UPDATE OF "position_id" ON "assignments"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD."position_id" IS DISTINCT FROM NEW."position_id")
  EXECUTE FUNCTION "assignments_position_revision_check"();

-- ---------------------------------------------------------------------------------------------
-- Invariant view: the Batch 4.1 rows plus the context invariant (ACX).
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE VIEW "attendance_invariant_violations" AS
SELECT v."invariant", v."entity_type", v."entity_id", v."detail" FROM (
  SELECT 'AI7'::text AS "invariant", 'attendance_policy_binding'::text AS "entity_type",
         x."id" AS "entity_id", ('overlaps ' || y."id")::text AS "detail"
  FROM "attendance_policy_bindings" x JOIN "attendance_policy_bindings" y
    ON y."level" = x."level" AND y."target_id" = x."target_id" AND y."id" > x."id"
   AND daterange(x."effective_from", x."effective_to", '[]') && daterange(y."effective_from", y."effective_to", '[]')
  UNION ALL
  SELECT 'AI8', 'attendance_policy', c."policy_id", 'revision ' || c."revision" || ' breaks the chain'
  FROM (
    SELECT "policy_id", "revision", "effective_to",
           lead("effective_from") OVER w AS next_from, row_number() OVER w AS n
    FROM "attendance_policy_revisions" WINDOW w AS (PARTITION BY "policy_id" ORDER BY "revision")
  ) c
  WHERE c."revision" <> c.n
     OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
     OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
  UNION ALL
  SELECT 'AI8', 'attendance_policy', p."id", 'no revision'
  FROM "attendance_policies" p
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" r WHERE r."policy_id" = p."id")
  UNION ALL
  SELECT 'AI21', 'attendance_policy_binding', c."id", 'chain broken for target ' || c."target_id"
  FROM (
    SELECT "id", "target_id", "effective_to", "binding_key",
           lead("effective_from") OVER w AS next_from,
           first_value("binding_key") OVER w AS first_key
    FROM "attendance_policy_bindings"
    WINDOW w AS (PARTITION BY "level", "target_id" ORDER BY "effective_from")
  ) c
  WHERE c."binding_key" <> c.first_key
     OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
     OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
  UNION ALL
  SELECT 'AI21', 'attendance_policy_binding', b."id", 'invalid ' || b."level" || ' target'
  FROM "attendance_policy_bindings" b
  WHERE NOT CASE b."level"
      WHEN 'ASSIGNMENT' THEN EXISTS (SELECT 1 FROM "assignments" a WHERE a."id" = b."target_id")
      WHEN 'POSITION' THEN EXISTS (SELECT 1 FROM "positions" p WHERE p."id" = b."target_id")
      WHEN 'PROGRAM' THEN EXISTS (SELECT 1 FROM "programs" p WHERE p."id" = b."target_id")
      WHEN 'ORGANIZATION' THEN EXISTS (SELECT 1 FROM "organizations" o WHERE o."id" = b."target_id")
      ELSE FALSE
    END
  UNION ALL
  SELECT 'AI21', 'attendance_policy_binding', b."id", 'starts before policy ' || b."policy_id"
  FROM "attendance_policy_bindings" b
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" r
                    WHERE r."policy_id" = b."policy_id" AND r."effective_from" <= b."effective_from")
  UNION ALL
  -- ACX: an assignment's context history is missing, broken, or its current interval does not
  -- match the assignment.
  SELECT 'ACX', 'assignment', a."id", 'context history inconsistent'
  FROM "assignments" a
  WHERE NOT EXISTS (
      SELECT 1 FROM "assignment_context_history" h
      WHERE h."assignment_id" = a."id" AND h."valid_to" IS NULL AND h."reliable"
        AND h."position_id" = a."position_id" AND h."program_id" = a."program_id")
     OR NOT EXISTS (SELECT 1 FROM "assignment_context_history" h
                    WHERE h."assignment_id" = a."id" AND h."valid_from" IS NULL)
     OR EXISTS (
      SELECT 1 FROM (
        SELECT h."valid_from", lag(h."valid_to") OVER w AS prev_to, row_number() OVER w AS n
        FROM "assignment_context_history" h WHERE h."assignment_id" = a."id"
        WINDOW w AS (ORDER BY h."valid_from" NULLS FIRST)) c
      WHERE c.n > 1 AND c."valid_from" IS DISTINCT FROM c.prev_to)
     OR EXISTS (
      SELECT 1 FROM "assignment_context_history" h
      WHERE h."assignment_id" = a."id" AND h."provenance" = 'TRANSITION'
        AND NOT EXISTS (SELECT 1 FROM "workforce_revisions" w
                        WHERE w."entity_type" = 'assignment' AND w."entity_id" = a."id"
                          AND w."recorded_at" = h."valid_from"))
) v;


-- ---------------------------------------------------------------------------------------------
-- Owner decision 4.1A-Q2 (2026-11-20): the Phase 3 deferred guards evaluate "not yet started"
-- for a transfer at the validated authoritative transition instant, consistently with the
-- workforce revision and the TR cut, instead of the transaction start.
--
-- The instant T (`iok.assignment_transition_at`) is used only when ALL hold; otherwise the guard
-- keeps the transaction start, exactly as before:
--   * the assignment's current context interval is a TRANSITION recorded at T and written with
--     the current assignment row (same xmin: this transaction, not a savepoint or another row);
--   * an assignment revision recorded at exactly T was written with that row (same xmin);
--   * T lies inside this transaction's own database time: transaction start <= T <= now.
-- A duty that starts at or before T has therefore really started by the time the guard runs, so
-- the guard is never weaker than the truth: a historical or future substituted instant is never
-- used (no tunable window, no new rule). An application clock outside the transaction's database
-- time (skew, or a test clock) keeps the previous, fail-closed behaviour.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION "assignment_transition_cut"(target UUID) RETURNS TIMESTAMPTZ
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  supplied TEXT := nullif(current_setting('iok.assignment_transition_at', true), '');
  t TIMESTAMPTZ;
BEGIN
  IF supplied IS NULL THEN
    RETURN now();
  END IF;
  BEGIN
    t := date_trunc('milliseconds', supplied::timestamptz);
  EXCEPTION WHEN OTHERS THEN
    RETURN now();
  END;
  IF t < transaction_timestamp() OR t > clock_timestamp() THEN
    RETURN now();
  END IF;
  IF EXISTS (
    SELECT 1 FROM "assignments" a
    JOIN "assignment_context_history" h ON h."assignment_id" = a."id"
    WHERE a."id" = target AND h."valid_to" IS NULL AND h."provenance" = 'TRANSITION'
      AND h."valid_from" = t AND h."xmin" = a."xmin"
      AND EXISTS (SELECT 1 FROM "workforce_revisions" w
                  WHERE w."entity_type" = 'assignment' AND w."entity_id" = a."id"
                    AND w."recorded_at" = t AND w."xmin" = a."xmin")
  ) THEN
    RETURN t;
  END IF;
  RETURN now();
END;
$$;

CREATE OR REPLACE FUNCTION "assignment_schedule_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
BEGIN
  SELECT "id", "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
  WHERE "id" = NEW."id";
  IF EXISTS (
    SELECT 1 FROM "shift_occurrences" o
    WHERE o."assignment_id" = a."id" AND (o."status" <> 'CANCELLED' OR o."published_live")
      AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
           OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
           OR (o."program_id" <> a."program_id"
           AND least(o."start_at", coalesce(o."published_start_at", o."start_at")) > "assignment_transition_cut"(a."id"))))
  OR EXISTS (
    SELECT 1 FROM "schedule_templates" t
    WHERE t."assignment_id" = a."id" AND t."status" IN ('DRAFT', 'ACTIVE')
      AND (a."status" <> 'ACTIVE' OR t."start_date" < a."start_date"
           OR (a."end_date" IS NOT NULL AND (t."end_date" IS NULL OR t."end_date" > a."end_date"))
           OR t."program_id" <> a."program_id")) THEN
    RAISE EXCEPTION 'schedule_impact: the assignment change would leave scheduled duties or templates outside it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION "assignment_coverage_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
BEGIN
  SELECT "id", "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
  WHERE "id" = NEW."id";
  IF EXISTS (
    SELECT 1 FROM "coverage_assignments" c JOIN "shift_occurrences" o ON o."id" = c."occurrence_id"
    WHERE c."substitute_assignment_id" = a."id"
      AND (c."status" IN ('PROPOSED', 'DRAFT', 'CONFIRMED') OR c."published_status" = 'CONFIRMED')
      AND (a."status" <> 'ACTIVE' OR o."local_date" < a."start_date"
           OR (a."end_date" IS NOT NULL AND o."local_date" > a."end_date")
           OR (a."program_id" <> c."program_id" AND c."start_at" > "assignment_transition_cut"(a."id")))) THEN
    RAISE EXCEPTION 'schedule_impact: the assignment change would leave coverage it provides outside it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION "coverage_assignment_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
  q RECORD;
  r RECORD;
  a RECORD;
  d DATE;
BEGIN
  SELECT * INTO c FROM "coverage_assignments" WHERE "id" = NEW."id";
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO r FROM "coverage_assignment_revisions"
  WHERE "coverage_id" = c."id" AND "revision" = c."revision";
  IF NOT FOUND OR r."requirement_id" <> c."requirement_id"
     OR r."substitute_assignment_id" <> c."substitute_assignment_id"
     OR r."substitute_person_id" <> c."substitute_person_id"
     OR r."start_at" <> c."start_at" OR r."end_at" <> c."end_at"
     OR r."pay_arrangement" <> c."pay_arrangement" OR r."status" <> c."status"
     OR r."self_prepared" <> c."self_prepared"
     OR r."released_reason_category" IS DISTINCT FROM c."released_reason_category" THEN
    RAISE EXCEPTION 'schedule_revision: a coverage must equal its current revision snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  IF c."published_revision" IS NOT NULL THEN
    SELECT "status" INTO r FROM "coverage_assignment_revisions"
    WHERE "coverage_id" = c."id" AND "revision" = c."published_revision";
    IF NOT FOUND OR r."status" <> c."published_status" THEN
      RAISE EXCEPTION 'schedule_revision: a coverage''s published status must equal its published revision'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM "schedule_publication_items" i
         WHERE i."subject_type" = 'COVERAGE' AND i."subject_id" = c."id"
           AND i."subject_revision" = c."published_revision") THEN
      RAISE EXCEPTION 'schedule_publication: a coverage''s published revision must come from a publication'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- The request's state allows this coverage (R12.2, R12.4; DATA-MODEL §6.3).
  SELECT * INTO q FROM "coverage_requirements" WHERE "id" = c."requirement_id" FOR SHARE;
  IF (c."status" = 'PROPOSED' AND q."release_state" NOT IN ('EXPLORING', 'RELEASED'))
     OR (c."status" IN ('DRAFT', 'CONFIRMED') AND q."release_state" <> 'RELEASED')
     OR (c."published_status" = 'CONFIRMED' AND q."published_release_state" IS DISTINCT FROM 'RELEASED') THEN
    RAISE EXCEPTION 'coverage_not_released: coverage can be confirmed only for a released request (R12)'
      USING ERRCODE = 'check_violation';
  END IF;
  -- I4 containment (the request's interval is immutable).
  IF c."start_at" < q."start_at" OR c."end_at" > q."end_at" THEN
    RAISE EXCEPTION 'coverage_outside_duty: a coverage must lie within its request'
      USING ERRCODE = 'check_violation';
  END IF;
  -- I6 for coverage (S12): the substitute assignment is ACTIVE, current on the duty's date and,
  -- until the coverage has started, in the duty's program (the 3.2 transfer rule for duties).
  IF c."status" IN ('PROPOSED', 'DRAFT', 'CONFIRMED') OR c."published_status" = 'CONFIRMED' THEN
    SELECT "local_date" INTO d FROM "shift_occurrences" WHERE "id" = c."occurrence_id";
    SELECT "status", "start_date", "end_date", "program_id" INTO a FROM "assignments"
    WHERE "id" = c."substitute_assignment_id" FOR SHARE;
    IF a."status" <> 'ACTIVE' OR d < a."start_date"
       OR (a."end_date" IS NOT NULL AND d > a."end_date")
       OR (a."program_id" <> c."program_id" AND c."start_at" > "assignment_transition_cut"(c."substitute_assignment_id")) THEN
      RAISE EXCEPTION 'coverage_substitute_assignment: the substitute must work under an active assignment in the duty''s program on its date (S12)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  PERFORM "coverage_free_of_duties"(c."id");
  RETURN NULL;
END;
$$;

-- The reconstruction ran before the commit-time checks existed: verify it once here.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "attendance_invariant_violations" WHERE "invariant" = 'ACX') THEN
    RAISE EXCEPTION 'assignment context reconstruction left an inconsistent history';
  END IF;
END;
$$;
