-- Phase 4, Batch 4.1: attendance domain and policy foundation (docs/phase-4: DATA-MODEL §2, §9,
-- §10, §11 step 1; ATTENDANCE-POLICY-ENGINE; PERMISSIONS-AND-SCOPES; CONCURRENCY-AND-INVARIANTS
-- AI7, AI8, AI21; OPEN-DECISIONS P4-D1, P4-D2, P4-D18, P4-D21, P4-D29, P4-D31, P4-D34).
--
-- * `attendance_policies`: a named policy (case-insensitive unique name), ACTIVE or ARCHIVED.
--   Never deleted. Only its status and version change.
-- * `attendance_policy_revisions`: immutable revisions. Numbered 1..n per policy, gap-free and
--   non-overlapping; only the latest is open-ended. The single permitted change is the one-time
--   closing of the previous revision's `effective_to` when its successor is inserted.
-- * `attendance_policy_bindings`: a policy bound to ONE target (ASSIGNMENT, POSITION, PROGRAM or
--   ORGANIZATION; DEPARTMENT is reserved and refused, P35) for a date range. Append-only: a
--   change closes the current row once and inserts its successor with the same `binding_key`.
--   Per target, rows never overlap (exclusion) and are contiguous (commit-time check). The
--   ORGANIZATION target is the organization's id, never null (review F11).
-- * Time-relative rules (an effective date after "today", P4-D34) are enforced by the API with
--   its injected clock in the organization time zone, not by the database.
-- * `attendance_invariant_violations`: the read-only invariant view for this batch (AI7, AI8,
--   AI21). Later batches add rows for their own invariants, keeping the columns.
-- * `audit_events`: the DEVICE actor foundation (`actor_device_id`). A staged CHECK refuses
--   every DEVICE row until Batch 4.2 adds the kiosk device table and its foreign key.
-- * Permissions: activate `attendance.read`, `attendance.manage`, `attendance.approve` and
--   `kiosks.manage` with the approved scopes, sensitivity and P4-D31 descriptions; add
--   `attendance.manage_pins`, `attendance.reopen` and `attendance.policies.manage`. OWNER gets
--   every organization-wide attendance permission; ADMIN gets `manage_pins` and
--   `policies.manage` (not `reopen`, P4-D18); PAYROLL_STAFF nothing (P4-D21).

-- ---------------------------------------------------------------------------------------------
-- Preflight: activation must not make an unreviewed custom-role permission effective.
-- A custom role that already lists a reserved attendance or kiosk permission was created
-- before those permissions were enforced; stop so the Owner reviews it explicitly.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  offending TEXT;
BEGIN
  SELECT string_agg(DISTINCT r."name"::text || ' (' || rp."permission_key" || ')', ', ')
    INTO offending
  FROM "role_permissions" rp JOIN "roles" r ON r."id" = rp."role_id"
  WHERE r."kind" <> 'SYSTEM'
    AND rp."permission_key" IN ('attendance.read', 'attendance.manage', 'attendance.approve',
                                'kiosks.manage');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'Batch 4.1 activation stopped: custom roles already list reserved attendance permissions (%). Review and remove them, then rerun the migration.', offending
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Audit: DEVICE actor foundation (staged).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "audit_events" ADD COLUMN "actor_device_id" UUID;
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_actor_check";
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_check" CHECK (
  ("actor_type" = 'USER' AND "actor_user_id" IS NOT NULL AND "actor_device_id" IS NULL)
  OR ("actor_type" IN ('SYSTEM', 'CLI') AND "actor_user_id" IS NULL AND "actor_label" IS NOT NULL
      AND "actor_device_id" IS NULL)
  OR ("actor_type" = 'DEVICE' AND "actor_device_id" IS NOT NULL AND "actor_user_id" IS NULL)
);
-- Staged until Batch 4.2: no kiosk device exists, so no DEVICE actor can be recorded. Batch 4.2
-- drops this constraint in the same migration that adds the foreign key to `kiosk_devices`.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_device_actor_staged_check" CHECK (
  "actor_type" <> 'DEVICE'
);

-- ---------------------------------------------------------------------------------------------
-- Policies.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_policies" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "status" "attendance_policy_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "correlation_id" VARCHAR(128),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "attendance_policies_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_policies_name_check" CHECK (
      length(btrim("name"::text)) BETWEEN 1 AND 120 AND "name"::text = btrim("name"::text)),
    CONSTRAINT "attendance_policies_version_check" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "attendance_policies_name_key" ON "attendance_policies"("name");
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_updated_by_id_fkey"
  FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "attendance_policy_revisions" (
    "id" UUID NOT NULL,
    "policy_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "mode" "attendance_mode" NOT NULL,
    "rules" JSONB NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "correlation_id" VARCHAR(128),

    CONSTRAINT "attendance_policy_revisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attendance_policy_revisions_revision_check" CHECK ("revision" >= 1),
    CONSTRAINT "attendance_policy_revisions_dates_check" CHECK (
      "effective_to" IS NULL OR "effective_to" >= "effective_from"),
    CONSTRAINT "attendance_policy_revisions_rules_check" CHECK (
      jsonb_typeof("rules") = 'object' AND octet_length("rules"::text) <= 16384),
    CONSTRAINT "attendance_policy_revisions_reason_check" CHECK (length(btrim("reason")) > 0),
    -- AI8: revisions of one policy never overlap.
    CONSTRAINT "attendance_policy_revisions_no_overlap" EXCLUDE USING gist (
      "policy_id" WITH =,
      daterange("effective_from", "effective_to", '[]') WITH &&)
);
CREATE UNIQUE INDEX "attendance_policy_revisions_number_key" ON "attendance_policy_revisions"("policy_id", "revision");
ALTER TABLE "attendance_policy_revisions" ADD CONSTRAINT "attendance_policy_revisions_policy_id_fkey"
  FOREIGN KEY ("policy_id") REFERENCES "attendance_policies"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_policy_revisions" ADD CONSTRAINT "attendance_policy_revisions_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "attendance_policy_bindings" (
    "id" UUID NOT NULL,
    "binding_key" UUID NOT NULL,
    "policy_id" UUID NOT NULL,
    "level" "attendance_binding_level" NOT NULL,
    "target_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "supersedes_id" UUID,
    "reason" VARCHAR(500) NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "correlation_id" VARCHAR(128),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "attendance_policy_bindings_pkey" PRIMARY KEY ("id"),
    -- DEPARTMENT is reserved and inactive (P35; ATTENDANCE-POLICY-ENGINE §3).
    CONSTRAINT "attendance_policy_bindings_level_check" CHECK ("level" <> 'DEPARTMENT'),
    CONSTRAINT "attendance_policy_bindings_dates_check" CHECK (
      "effective_to" IS NULL OR "effective_to" >= "effective_from"),
    CONSTRAINT "attendance_policy_bindings_reason_check" CHECK (length(btrim("reason")) > 0),
    CONSTRAINT "attendance_policy_bindings_version_check" CHECK ("version" IN (1, 2)),
    -- AI7: at most one binding per (level, target) on any date (equal-specificity conflicts
    -- are impossible by construction).
    CONSTRAINT "attendance_policy_bindings_no_overlap" EXCLUDE USING gist (
      "level" WITH =,
      "target_id" WITH =,
      daterange("effective_from", "effective_to", '[]') WITH &&)
);
ALTER TABLE "attendance_policy_bindings" ADD CONSTRAINT "attendance_policy_bindings_policy_id_fkey"
  FOREIGN KEY ("policy_id") REFERENCES "attendance_policies"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_policy_bindings" ADD CONSTRAINT "attendance_policy_bindings_supersedes_id_fkey"
  FOREIGN KEY ("supersedes_id") REFERENCES "attendance_policy_bindings"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_policy_bindings" ADD CONSTRAINT "attendance_policy_bindings_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "attendance_policy_bindings_supersedes_key" ON "attendance_policy_bindings"("supersedes_id");
CREATE INDEX "attendance_policy_bindings_target_idx"
  ON "attendance_policy_bindings"("level", "target_id", "effective_from");
CREATE INDEX "attendance_policy_bindings_policy_idx" ON "attendance_policy_bindings"("policy_id");
CREATE INDEX "attendance_policy_bindings_key_idx" ON "attendance_policy_bindings"("binding_key");

-- ---------------------------------------------------------------------------------------------
-- Guards.
-- ---------------------------------------------------------------------------------------------

-- History is never deleted (policies, revisions, bindings).
CREATE FUNCTION "attendance_policy_history_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'attendance policy history is kept permanently and cannot be deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "attendance_policies_no_delete" BEFORE DELETE ON "attendance_policies"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_history_no_delete"();
CREATE TRIGGER "attendance_policies_no_truncate" BEFORE TRUNCATE ON "attendance_policies"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_policy_history_no_delete"();
CREATE TRIGGER "attendance_policy_revisions_no_delete" BEFORE DELETE ON "attendance_policy_revisions"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_history_no_delete"();
CREATE TRIGGER "attendance_policy_revisions_no_truncate" BEFORE TRUNCATE ON "attendance_policy_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_policy_history_no_delete"();
CREATE TRIGGER "attendance_policy_bindings_no_delete" BEFORE DELETE ON "attendance_policy_bindings"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_history_no_delete"();
CREATE TRIGGER "attendance_policy_bindings_no_truncate" BEFORE TRUNCATE ON "attendance_policy_bindings"
  FOR EACH STATEMENT EXECUTE FUNCTION "attendance_policy_history_no_delete"();

-- A policy's identity, name and creation metadata never change; only its status and version.
CREATE FUNCTION "attendance_policies_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."name" IS DISTINCT FROM OLD."name"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'a policy''s identity, name and creation metadata are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'a policy change must increment its version by one'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_policies_guard" BEFORE UPDATE ON "attendance_policies"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policies_guard"();

-- AI8: a revision's content never changes. The only update is the one-time closing of an
-- open revision when its successor is created (checked again at commit).
CREATE FUNCTION "attendance_policy_revisions_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."id", NEW."policy_id", NEW."revision", NEW."effective_from", NEW."mode", NEW."rules",
         NEW."reason", NEW."created_by_id", NEW."created_at", NEW."correlation_id")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."policy_id", OLD."revision", OLD."effective_from", OLD."mode", OLD."rules",
         OLD."reason", OLD."created_by_id", OLD."created_at", OLD."correlation_id") THEN
    RAISE EXCEPTION 'attendance policy revisions are immutable'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."effective_to" IS NOT NULL OR NEW."effective_to" IS NULL THEN
    RAISE EXCEPTION 'a policy revision''s end date is set once, when its successor is created'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_policy_revisions_guard" BEFORE UPDATE ON "attendance_policy_revisions"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_revisions_guard"();

-- AI8: revisions are inserted open-ended, in sequence, starting the day after the previous
-- revision was closed, into an ACTIVE policy. The policy row is locked so concurrent writers
-- serialize even outside the API.
CREATE FUNCTION "attendance_policy_revisions_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  policy_status TEXT;
  latest RECORD;
BEGIN
  SELECT "status"::text INTO policy_status FROM "attendance_policies"
    WHERE "id" = NEW."policy_id" FOR UPDATE;
  IF policy_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'revisions can be added only to an active policy'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."effective_to" IS NOT NULL THEN
    RAISE EXCEPTION 'a new policy revision is open-ended'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "revision", "effective_to" INTO latest FROM "attendance_policy_revisions"
    WHERE "policy_id" = NEW."policy_id" ORDER BY "revision" DESC LIMIT 1;
  IF latest IS NULL THEN
    IF NEW."revision" <> 1 THEN
      RAISE EXCEPTION 'the first revision of a policy is revision 1'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."revision" <> latest."revision" + 1
     OR latest."effective_to" IS DISTINCT FROM NEW."effective_from" - 1 THEN
    RAISE EXCEPTION 'a policy revision must follow the previous one without a gap or overlap'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_policy_revisions_insert_guard" BEFORE INSERT ON "attendance_policy_revisions"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_revisions_insert_guard"();

-- AI8 at commit: the policy's chain is 1..n, contiguous, and only the latest revision is open.
CREATE FUNCTION "attendance_policy_revisions_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (
      SELECT "revision", "effective_from", "effective_to",
             lead("effective_from") OVER w AS next_from,
             row_number() OVER w AS n, count(*) OVER () AS total
      FROM "attendance_policy_revisions" WHERE "policy_id" = NEW."policy_id"
      WINDOW w AS (ORDER BY "revision")
    ) c
    WHERE c."revision" <> c.n
       OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
       OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
  ) THEN
    RAISE EXCEPTION 'a policy''s revisions must be numbered in order, contiguous, and only the latest open-ended'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "attendance_policy_revisions_commit_check"
  AFTER INSERT OR UPDATE ON "attendance_policy_revisions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_revisions_commit_check"();

-- AI21: a binding's content never changes; the single update closes an open binding once,
-- when its successor is created (version 1 -> 2).
CREATE FUNCTION "attendance_policy_bindings_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."id", NEW."binding_key", NEW."policy_id", NEW."level", NEW."target_id",
         NEW."effective_from", NEW."supersedes_id", NEW."reason", NEW."created_by_id",
         NEW."created_at", NEW."correlation_id")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."binding_key", OLD."policy_id", OLD."level", OLD."target_id",
         OLD."effective_from", OLD."supersedes_id", OLD."reason", OLD."created_by_id",
         OLD."created_at", OLD."correlation_id") THEN
    RAISE EXCEPTION 'attendance policy bindings are append-only: replace a binding instead'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."effective_to" IS NOT NULL OR NEW."effective_to" IS NULL
     OR OLD."version" <> 1 OR NEW."version" <> 2 THEN
    RAISE EXCEPTION 'a binding''s end date is set once, when its successor is created'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_policy_bindings_guard" BEFORE UPDATE ON "attendance_policy_bindings"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_bindings_guard"();

-- AI21: a new binding is open-ended, names a valid target of its level (the ORGANIZATION target
-- is the organization's id), an ACTIVE policy that is already in force on its start date, and
-- continues the target's previous binding without a gap. Concurrent writers for one target
-- serialize on an advisory lock (class 7102), and the policy row is locked FOR SHARE.
CREATE FUNCTION "attendance_policy_bindings_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  policy_status TEXT;
  target_ok BOOLEAN;
  previous RECORD;
BEGIN
  IF NEW."level" = 'DEPARTMENT' THEN
    RAISE EXCEPTION 'DEPARTMENT is a reserved, inactive binding level'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(7102, hashtext(NEW."level"::text || ':' || NEW."target_id"::text));
  SELECT "status"::text INTO policy_status FROM "attendance_policies"
    WHERE "id" = NEW."policy_id" FOR SHARE;
  IF policy_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'only an active policy can be bound'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions"
                 WHERE "policy_id" = NEW."policy_id" AND "effective_from" <= NEW."effective_from") THEN
    RAISE EXCEPTION 'a binding cannot start before its policy''s first revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."effective_to" IS NOT NULL OR NEW."version" <> 1 THEN
    RAISE EXCEPTION 'a new binding is open-ended'
      USING ERRCODE = 'check_violation';
  END IF;
  target_ok := CASE NEW."level"
    WHEN 'ASSIGNMENT' THEN EXISTS (SELECT 1 FROM "assignments"
                                   WHERE "id" = NEW."target_id" AND "status" <> 'CANCELLED')
    WHEN 'POSITION' THEN EXISTS (SELECT 1 FROM "positions" WHERE "id" = NEW."target_id")
    WHEN 'PROGRAM' THEN EXISTS (SELECT 1 FROM "programs" WHERE "id" = NEW."target_id")
    WHEN 'ORGANIZATION' THEN EXISTS (SELECT 1 FROM "organizations" WHERE "id" = NEW."target_id")
    ELSE FALSE
  END;
  IF NOT target_ok THEN
    RAISE EXCEPTION 'the binding target does not exist for its level'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT "id", "binding_key", "effective_to" INTO previous FROM "attendance_policy_bindings"
    WHERE "level" = NEW."level" AND "target_id" = NEW."target_id"
    ORDER BY "effective_from" DESC LIMIT 1;
  IF previous IS NULL THEN
    IF NEW."supersedes_id" IS NOT NULL THEN
      RAISE EXCEPTION 'the first binding of a target supersedes nothing'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW."supersedes_id" IS DISTINCT FROM previous."id"
     OR NEW."binding_key" IS DISTINCT FROM previous."binding_key"
     OR previous."effective_to" IS DISTINCT FROM NEW."effective_from" - 1 THEN
    RAISE EXCEPTION 'a binding must replace the target''s current binding without a gap or overlap'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_policy_bindings_insert_guard" BEFORE INSERT ON "attendance_policy_bindings"
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_bindings_insert_guard"();

-- AI21 at commit: per target, one chain (one binding key), contiguous, only the latest open.
CREATE FUNCTION "attendance_policy_bindings_commit_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (
      SELECT "binding_key", "effective_to",
             lead("effective_from") OVER w AS next_from,
             first_value("binding_key") OVER w AS first_key
      FROM "attendance_policy_bindings"
      WHERE "level" = NEW."level" AND "target_id" = NEW."target_id"
      WINDOW w AS (ORDER BY "effective_from")
    ) c
    WHERE c."binding_key" <> c.first_key
       OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
       OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
  ) THEN
    RAISE EXCEPTION 'a target''s bindings must form one contiguous chain whose latest binding is open-ended'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "attendance_policy_bindings_commit_check"
  AFTER INSERT OR UPDATE ON "attendance_policy_bindings"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "attendance_policy_bindings_commit_check"();

-- ---------------------------------------------------------------------------------------------
-- Invariant view (Batch 4.1 rows; must always be empty). Read-only.
-- ---------------------------------------------------------------------------------------------
CREATE VIEW "attendance_invariant_violations" AS
-- AI7: two bindings of one target overlap.
SELECT 'AI7'::text AS "invariant", 'attendance_policy_binding'::text AS "entity_type",
       x."id" AS "entity_id", ('overlaps ' || y."id")::text AS "detail"
FROM "attendance_policy_bindings" x JOIN "attendance_policy_bindings" y
  ON y."level" = x."level" AND y."target_id" = x."target_id" AND y."id" > x."id"
 AND daterange(x."effective_from", x."effective_to", '[]') && daterange(y."effective_from", y."effective_to", '[]')
UNION ALL
-- AI8: a policy's revisions are not numbered 1..n, not contiguous, or not exactly one open.
SELECT 'AI8', 'attendance_policy', c."policy_id",
       'revision ' || c."revision" || ' breaks the chain'
FROM (
  SELECT "policy_id", "revision", "effective_to",
         lead("effective_from") OVER w AS next_from, row_number() OVER w AS n
  FROM "attendance_policy_revisions" WINDOW w AS (PARTITION BY "policy_id" ORDER BY "revision")
) c
WHERE c."revision" <> c.n
   OR (c.next_from IS NULL AND c."effective_to" IS NOT NULL)
   OR (c.next_from IS NOT NULL AND c."effective_to" IS DISTINCT FROM c.next_from - 1)
UNION ALL
-- AI8: a policy without any revision.
SELECT 'AI8', 'attendance_policy', p."id", 'no revision'
FROM "attendance_policies" p
WHERE NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" r WHERE r."policy_id" = p."id")
UNION ALL
-- AI21: a target's bindings are not one contiguous chain with only the latest open.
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
-- AI21: a binding names no valid target of its level, uses DEPARTMENT, or (ORGANIZATION) is not
-- the organization's id.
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
-- AI21: a binding starts before its policy's first revision (resolution would find no revision).
SELECT 'AI21', 'attendance_policy_binding', b."id", 'starts before policy ' || b."policy_id"
FROM "attendance_policy_bindings" b
WHERE NOT EXISTS (SELECT 1 FROM "attendance_policy_revisions" r
                  WHERE r."policy_id" = b."policy_id" AND r."effective_from" <= b."effective_from");

-- ---------------------------------------------------------------------------------------------
-- Permissions (PERMISSIONS-AND-SCOPES §2; P4-D2, P4-D18, P4-D21, P4-D31).
-- ---------------------------------------------------------------------------------------------
UPDATE "permissions" SET
  "status" = 'ACTIVE'::permission_status,
  "allowed_scopes" = ARRAY['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[],
  "sensitivity" = 'STANDARD'::permission_sensitivity,
  "description" = 'View attendance (SELF: one’s own)'
WHERE "key" = 'attendance.read';
UPDATE "permissions" SET
  "status" = 'ACTIVE'::permission_status,
  "allowed_scopes" = ARRAY['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[],
  "sensitivity" = 'SENSITIVE'::permission_sensitivity,
  "description" = 'Record manual attendance and correct attendance records in scope (never one’s own)'
WHERE "key" = 'attendance.manage';
UPDATE "permissions" SET
  "status" = 'ACTIVE'::permission_status,
  "allowed_scopes" = ARRAY['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE']::scope_type[],
  "sensitivity" = 'SENSITIVE'::permission_sensitivity,
  "description" = 'Approve attendance days (never one’s own)'
WHERE "key" = 'attendance.approve';
UPDATE "permissions" SET
  "status" = 'ACTIVE'::permission_status
WHERE "key" = 'kiosks.manage';
INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('attendance.manage_pins', 'attendance', 'manage_pins', 'Assign attendance numbers, issue and reset kiosk PINs, and unlock them', ARRAY['ORGANIZATION', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('attendance.reopen', 'attendance', 'reopen', 'Reopen approved attendance days and resolved exceptions (with a reason)', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('attendance.policies.manage', 'attendance.policies', 'manage', 'Manage attendance policies, their revisions and bindings', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r,
    unnest(ARRAY['attendance.manage_pins', 'attendance.reopen', 'attendance.policies.manage']::varchar[]) AS k
  WHERE r."key" = 'OWNER'
  ON CONFLICT DO NOTHING;
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r,
    unnest(ARRAY['attendance.manage_pins', 'attendance.policies.manage']::varchar[]) AS k
  WHERE r."key" = 'ADMIN'
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
