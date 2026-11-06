-- Phase 2 / Batch 2.8 review amendment (decision Q3, approved 2026-11-06, PR #21 review):
-- a Person cannot leave ACTIVE status (deactivation or merge) while an unrevoked, unexpired
-- ASSIGNED_PEOPLE grant is anchored to them. Nothing is revoked automatically: an authorized
-- account administrator revokes the grants first (POST /access/grants/:id/revoke), so
-- reactivating the Person never brings supervisor access back by itself.
--
-- * Pre-flight: refuses to apply (changing nothing) if a Person who is not ACTIVE already
--   anchors such a grant. Revoke those grants first.
-- * `persons_anchor_grants_guard` (BEFORE UPDATE OF status ON persons). Race safety: an
--   ASSIGNED_PEOPLE grant insert reads the anchor Person FOR SHARE (user_role_grants_scope_ref,
--   20261110120000), and this status UPDATE takes the row lock, so whichever commits first
--   is seen by the other: a grant committed first makes this trigger refuse; a deactivation
--   committed first makes the grant insert refuse (inactive anchor).
--
-- Forward-only: no column, index, permission, role or existing grant changes; earlier
-- migrations are untouched.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "user_role_grants" g JOIN "persons" p ON p."id" = g."scope_id"
    WHERE g."scope_type" = 'ASSIGNED_PEOPLE' AND g."revoked_at" IS NULL
      AND (g."valid_until" IS NULL OR g."valid_until" > now())
      AND p."status" <> 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'unrevoked ASSIGNED_PEOPLE grants are anchored to persons who are not active; revoke them before applying this migration';
  END IF;
END
$$;

CREATE FUNCTION "persons_anchor_grants_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = 'ACTIVE' AND NEW."status" IS DISTINCT FROM 'ACTIVE' AND EXISTS (
    SELECT 1 FROM "user_role_grants" g
    WHERE g."scope_type" = 'ASSIGNED_PEOPLE' AND g."scope_id" = NEW."id"
      AND g."revoked_at" IS NULL
      AND (g."valid_until" IS NULL OR g."valid_until" > now())
  ) THEN
    RAISE EXCEPTION 'person anchors unrevoked ASSIGNED_PEOPLE grants' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "persons_anchor_grants_guard" BEFORE UPDATE OF "status" ON "persons"
  FOR EACH ROW EXECUTE FUNCTION "persons_anchor_grants_guard"();
