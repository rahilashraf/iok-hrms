-- Phase 2, Batch 2.5 (part 2 of 2): the explicit, optional one-to-one link between an
-- authentication identity (users) and a personnel identity (persons).
--
-- - Nullable, no default, NO BACKFILL: every existing account stays unlinked and keeps
--   working exactly as before (adding a nullable column without a default is metadata-only).
-- - Unique: one account per Person and one Person per account.
-- - ON DELETE RESTRICT / ON UPDATE RESTRICT (Persons are never deleted anyway).
-- - No personnel field is copied into users; no version or other column changes.

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "person_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "users_person_id_key" ON "users"("person_id");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- Defence in depth for the link rules the API enforces (BATCH-2.5-NOTES.md). On any path:
-- - a new link needs an ACTIVE Person (read FOR SHARE, so a concurrent Person deactivation or
--   merge either commits first and is seen, or waits) and an account that is not DEACTIVATED;
-- - an account is never re-pointed from one Person to another directly: unlink first, so the
--   unlink clean-up (identity-dependent grants) always runs.
-- Unlinking (setting NULL) is always allowed here; the API decides who may do it.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "user_person_link_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  person_status text;
BEGIN
  IF NEW."person_id" IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."person_id" IS NOT DISTINCT FROM NEW."person_id" THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."person_id" IS NOT NULL THEN
    RAISE EXCEPTION 'an account linked to a person must be unlinked before it is linked again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'DEACTIVATED' THEN
    RAISE EXCEPTION 'a deactivated account cannot be linked to a person'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "status"::text INTO person_status FROM "persons" WHERE "id" = NEW."person_id" FOR SHARE;
  IF person_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'an account can be linked only to an active person'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "users_person_link_guard" BEFORE INSERT OR UPDATE OF "person_id" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "user_person_link_guard"();
