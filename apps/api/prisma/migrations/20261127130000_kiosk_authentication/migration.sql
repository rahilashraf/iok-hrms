-- Phase 4, Batch 4.2: registered kiosks and PIN authentication
-- (docs/phase-4/DATA-MODEL.md §4, KIOSK-SECURITY.md, CONCURRENCY-AND-INVARIANTS.md,
-- OPEN-DECISIONS §0d; BATCH-4.2-NOTES.md).
--
-- * `kiosk_devices`: registered devices (P4-D6). Lifecycle PENDING_ENROLLMENT → ACTIVE ⇄ SUSPENDED
--   → REVOKED (terminal) enforced by trigger; a device is never deleted. Only the public key (SPKI,
--   P-256) is stored; enrollment and rotation codes only as SHA-256. The credential version changes
--   only with the key, by exactly one (4.2-Q1: rotation keeps the device identity).
-- * `kiosk_device_health`: last seen, heartbeat, app version and reported skew, in a separate row so
--   health writes never contend with the device row lock that revocation takes.
-- * `kiosk_location_networks`: the per-location allowlist (P4-D7, flag mode only).
-- * `kiosk_nonces`: single-use server nonces (hash only), bound to the credential version, ≤ 5 min.
-- * `attendance_number_reservations` / `attendance_identities`: one identity per Person (4.2-Q4):
--   a five-digit number that is never reassigned, and a peppered Argon2id PIN hash (never the PIN).
--   Administrative suspension is independent of lockouts and eligibility (4.2-Q3, P4-O1).
-- * `kiosk_person_device_locks`: per-(Person, device) lockout (P4-D5, review F15).
-- * `kiosk_interaction_tokens`: hash only; ≤ 60 s; ≤ 3 actions; bound to device, Person and both
--   versions.
-- * `kiosk_auth_attempts`: the kiosk security log (attendance number only as a peppered HMAC,
--   review F21); append-only, deletable only after 90 days (P4-D24).
-- * `kiosk_security_events`: append-only security events (4.2-Q2), independent of notifications.
-- * `notifications`: kiosk security notices join the Phase 3.5 notification centre.
-- * `audit_events`: the DEVICE actor now references a registered device; the staged refusal from
--   Batch 4.1 is dropped in this same migration.
-- * `attendance_invariant_violations`: the Batch 4.1/4.1A rows plus the Batch 4.2 checks (K1–K5).

-- ---------------------------------------------------------------------------------------------
-- Devices.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "kiosk_devices" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "work_location_id" UUID NOT NULL,
    "status" "kiosk_device_status" NOT NULL DEFAULT 'PENDING_ENROLLMENT',
    "permitted_actions" "kiosk_action"[] NOT NULL,
    "network_mode" "kiosk_network_mode" NOT NULL DEFAULT 'FLAG',
    "credential_version" INTEGER NOT NULL DEFAULT 0,
    "public_key" BYTEA,
    "enrollment_code_hash" BYTEA,
    "enrollment_expires_at" TIMESTAMPTZ(3),
    "rotation_code_hash" BYTEA,
    "rotation_expires_at" TIMESTAMPTZ(3),
    "enrolled_at" TIMESTAMPTZ(3),
    "credential_rotated_at" TIMESTAMPTZ(3),
    "suspended_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "kiosk_devices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kiosk_devices_name_check" CHECK (char_length("name") BETWEEN 1 AND 100),
    CONSTRAINT "kiosk_devices_actions_check" CHECK (
      cardinality("permitted_actions") BETWEEN 1 AND 3
      AND array_position("permitted_actions", NULL) IS NULL),
    -- P4-D7: refuse mode needs separate Owner authorization.
    CONSTRAINT "kiosk_devices_network_mode_check" CHECK ("network_mode" = 'FLAG'),
    CONSTRAINT "kiosk_devices_key_check" CHECK (
      "public_key" IS NULL OR octet_length("public_key") = 91),
    CONSTRAINT "kiosk_devices_code_hash_check" CHECK (
      ("enrollment_code_hash" IS NULL OR octet_length("enrollment_code_hash") = 32)
      AND ("rotation_code_hash" IS NULL OR octet_length("rotation_code_hash") = 32)
      AND (("enrollment_code_hash" IS NULL) = ("enrollment_expires_at" IS NULL))
      AND (("rotation_code_hash" IS NULL) = ("rotation_expires_at" IS NULL))),
    CONSTRAINT "kiosk_devices_state_check" CHECK (
      ("status" = 'PENDING_ENROLLMENT' AND "public_key" IS NULL AND "credential_version" = 0
        AND "rotation_code_hash" IS NULL AND "enrolled_at" IS NULL AND "revoked_at" IS NULL)
      OR ("status" = 'ACTIVE' AND "public_key" IS NOT NULL AND "credential_version" >= 1
        AND "enrollment_code_hash" IS NULL AND "enrolled_at" IS NOT NULL AND "revoked_at" IS NULL
        AND "suspended_at" IS NULL)
      OR ("status" = 'SUSPENDED' AND "public_key" IS NOT NULL AND "credential_version" >= 1
        AND "enrollment_code_hash" IS NULL AND "rotation_code_hash" IS NULL
        AND "enrolled_at" IS NOT NULL AND "suspended_at" IS NOT NULL AND "revoked_at" IS NULL)
      OR ("status" = 'REVOKED' AND "enrollment_code_hash" IS NULL AND "rotation_code_hash" IS NULL
        AND "revoked_at" IS NOT NULL)),
    CONSTRAINT "kiosk_devices_version_check" CHECK ("credential_version" >= 0 AND "version" >= 1)
);
CREATE UNIQUE INDEX "kiosk_devices_name_key" ON "kiosk_devices"("name");
CREATE INDEX "kiosk_devices_location_idx" ON "kiosk_devices"("work_location_id");
CREATE INDEX "kiosk_devices_status_idx" ON "kiosk_devices"("status");
-- One live enrollment or rotation code value at a time (a code never addresses two devices).
CREATE UNIQUE INDEX "kiosk_devices_enrollment_code_key" ON "kiosk_devices"("enrollment_code_hash")
  WHERE "enrollment_code_hash" IS NOT NULL;
CREATE UNIQUE INDEX "kiosk_devices_rotation_code_key" ON "kiosk_devices"("rotation_code_hash")
  WHERE "rotation_code_hash" IS NOT NULL;
-- A key belongs to one device, ever (a revoked device's key is never accepted again).
CREATE UNIQUE INDEX "kiosk_devices_public_key_key" ON "kiosk_devices"("public_key")
  WHERE "public_key" IS NOT NULL;
ALTER TABLE "kiosk_devices" ADD CONSTRAINT "kiosk_devices_work_location_id_fkey"
  FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_devices" ADD CONSTRAINT "kiosk_devices_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_devices" ADD CONSTRAINT "kiosk_devices_updated_by_id_fkey"
  FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Lifecycle: allowed transitions; REVOKED is terminal; the key and its version move together.
CREATE FUNCTION "kiosk_device_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" <> OLD."id" OR NEW."created_by_id" <> OLD."created_by_id"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'kiosk device identity is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."status" = 'REVOKED' THEN
    RAISE EXCEPTION 'a revoked kiosk device is never changed again'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'PENDING_ENROLLMENT' AND NEW."status" IN ('ACTIVE', 'REVOKED'))
    OR (OLD."status" = 'ACTIVE' AND NEW."status" IN ('SUSPENDED', 'REVOKED'))
    OR (OLD."status" = 'SUSPENDED' AND NEW."status" IN ('ACTIVE', 'REVOKED'))) THEN
    RAISE EXCEPTION 'kiosk device transition % -> % is not allowed', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."credential_version" < OLD."credential_version" THEN
    RAISE EXCEPTION 'a kiosk credential version never decreases' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."public_key" IS DISTINCT FROM OLD."public_key")
     <> (NEW."credential_version" <> OLD."credential_version") THEN
    RAISE EXCEPTION 'a kiosk key changes exactly with its credential version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."credential_version" NOT IN (OLD."credential_version", OLD."credential_version" + 1) THEN
    RAISE EXCEPTION 'a kiosk credential version advances by one' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."public_key" IS NULL AND OLD."public_key" IS NOT NULL THEN
    RAISE EXCEPTION 'a kiosk key is never removed' USING ERRCODE = 'check_violation';
  END IF;
  -- 4.2-Q1: a new key on an enrolled device is a rotation, which keeps the device ACTIVE.
  IF OLD."public_key" IS NOT NULL AND NEW."public_key" IS DISTINCT FROM OLD."public_key"
     AND NOT (OLD."status" = 'ACTIVE' AND NEW."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'only an ACTIVE kiosk device can rotate its key' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "kiosk_devices_guard" BEFORE UPDATE ON "kiosk_devices"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_device_guard"();

CREATE FUNCTION "kiosk_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are kept for history and never deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "kiosk_devices_no_delete" BEFORE DELETE ON "kiosk_devices"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_no_delete"();
CREATE TRIGGER "kiosk_devices_no_truncate" BEFORE TRUNCATE ON "kiosk_devices"
  FOR EACH STATEMENT EXECUTE FUNCTION "kiosk_no_delete"();

CREATE TABLE "kiosk_device_health" (
    "device_id" UUID NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3),
    "last_heartbeat_at" TIMESTAMPTZ(3),
    "app_version" VARCHAR(64),
    "last_skew_ms" INTEGER,
    "last_source_ip" INET,

    CONSTRAINT "kiosk_device_health_pkey" PRIMARY KEY ("device_id")
);
ALTER TABLE "kiosk_device_health" ADD CONSTRAINT "kiosk_device_health_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "kiosk_location_networks" (
    "work_location_id" UUID NOT NULL,
    -- A network (address with prefix length, host bits zero), stored as INET.
    "cidr" INET NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kiosk_location_networks_pkey" PRIMARY KEY ("work_location_id", "cidr"),
    CONSTRAINT "kiosk_location_networks_cidr_check" CHECK (
      "cidr" = set_masklen(network("cidr")::inet, masklen("cidr")))
);
ALTER TABLE "kiosk_location_networks" ADD CONSTRAINT "kiosk_location_networks_work_location_id_fkey"
  FOREIGN KEY ("work_location_id") REFERENCES "work_locations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_location_networks" ADD CONSTRAINT "kiosk_location_networks_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------------------------
-- Nonces (single use; hash only; bound to the credential version).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "kiosk_nonces" (
    "device_id" UUID NOT NULL,
    "nonce_hash" BYTEA NOT NULL,
    "credential_version" INTEGER NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "kiosk_nonces_pkey" PRIMARY KEY ("device_id", "nonce_hash"),
    CONSTRAINT "kiosk_nonces_check" CHECK (
      octet_length("nonce_hash") = 32 AND "credential_version" >= 1
      AND "expires_at" > "issued_at" AND "expires_at" <= "issued_at" + interval '5 minutes')
);
CREATE INDEX "kiosk_nonces_expires_idx" ON "kiosk_nonces"("expires_at");
ALTER TABLE "kiosk_nonces" ADD CONSTRAINT "kiosk_nonces_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "kiosk_nonce_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'kiosk nonces are inserted and consumed, never changed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "kiosk_nonces_no_update" BEFORE UPDATE ON "kiosk_nonces"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_nonce_guard"();

-- ---------------------------------------------------------------------------------------------
-- Attendance identities (4.2-Q4, P4-D3, P4-D4, 4.2-Q3).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "attendance_number_reservations" (
    "attendance_number" CHAR(5) NOT NULL,
    "person_id" UUID NOT NULL,
    "reserved_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retired_at" TIMESTAMPTZ(3),

    CONSTRAINT "attendance_number_reservations_pkey" PRIMARY KEY ("attendance_number"),
    CONSTRAINT "attendance_number_reservations_number_check" CHECK ("attendance_number" ~ '^[0-9]{5}$'),
    CONSTRAINT "attendance_number_reservations_retired_check" CHECK (
      "retired_at" IS NULL OR "retired_at" >= "reserved_at")
);
CREATE UNIQUE INDEX "attendance_number_reservations_number_person_key"
  ON "attendance_number_reservations"("attendance_number", "person_id");
-- At most one live (unretired) number per Person.
CREATE UNIQUE INDEX "attendance_number_reservations_live_key"
  ON "attendance_number_reservations"("person_id") WHERE "retired_at" IS NULL;
CREATE INDEX "attendance_number_reservations_person_idx" ON "attendance_number_reservations"("person_id");
ALTER TABLE "attendance_number_reservations" ADD CONSTRAINT "attendance_number_reservations_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- A reservation is permanent: only `retired_at` may be set, once (numbers are never reassigned).
CREATE FUNCTION "attendance_number_reservation_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."attendance_number" <> OLD."attendance_number" OR NEW."person_id" <> OLD."person_id"
     OR NEW."reserved_at" <> OLD."reserved_at"
     OR (OLD."retired_at" IS NOT NULL AND NEW."retired_at" IS DISTINCT FROM OLD."retired_at") THEN
    RAISE EXCEPTION 'attendance number reservations are permanent (4.2-Q4)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_number_reservations_guard" BEFORE UPDATE ON "attendance_number_reservations"
  FOR EACH ROW EXECUTE FUNCTION "attendance_number_reservation_guard"();
CREATE TRIGGER "attendance_number_reservations_no_delete" BEFORE DELETE ON "attendance_number_reservations"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_no_delete"();
CREATE TRIGGER "attendance_number_reservations_no_truncate" BEFORE TRUNCATE ON "attendance_number_reservations"
  FOR EACH STATEMENT EXECUTE FUNCTION "kiosk_no_delete"();

CREATE TABLE "attendance_identities" (
    "person_id" UUID NOT NULL,
    "attendance_number" CHAR(5) NOT NULL,
    "pin_hash" TEXT,
    "pin_pepper_version" SMALLINT,
    "pin_version" INTEGER NOT NULL DEFAULT 0,
    "pin_set_at" TIMESTAMPTZ(3),
    "pin_set_by_id" UUID,
    "pin_set_method" "attendance_pin_method",
    "suspended_at" TIMESTAMPTZ(3),
    "suspended_by_id" UUID,
    -- Person-wide failures are counted from this instant (reset on success, reset and unlock).
    "failure_epoch_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(3),
    "lock_level" SMALLINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "attendance_identities_pkey" PRIMARY KEY ("person_id"),
    CONSTRAINT "attendance_identities_number_check" CHECK ("attendance_number" ~ '^[0-9]{5}$'),
    CONSTRAINT "attendance_identities_pin_check" CHECK (
      ("pin_hash" IS NULL) = ("pin_set_at" IS NULL)
      AND ("pin_hash" IS NULL) = ("pin_pepper_version" IS NULL)
      AND ("pin_hash" IS NULL) = ("pin_set_method" IS NULL)
      AND ("pin_set_method" IS DISTINCT FROM 'ADMIN_ISSUED' OR "pin_set_by_id" IS NOT NULL)
      AND ("pin_hash" IS NULL OR "pin_hash" LIKE '$argon2id$%')
      AND ("pin_pepper_version" IS NULL OR "pin_pepper_version" >= 1)
      AND "pin_version" >= 0),
    CONSTRAINT "attendance_identities_suspension_check" CHECK (
      ("suspended_at" IS NULL) = ("suspended_by_id" IS NULL)),
    CONSTRAINT "attendance_identities_lock_check" CHECK ("lock_level" BETWEEN 0 AND 10),
    CONSTRAINT "attendance_identities_version_check" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "attendance_identities_number_key" ON "attendance_identities"("attendance_number");
ALTER TABLE "attendance_identities" ADD CONSTRAINT "attendance_identities_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- The number must be this Person's reservation (live: checked by trigger).
ALTER TABLE "attendance_identities" ADD CONSTRAINT "attendance_identities_number_fkey"
  FOREIGN KEY ("attendance_number", "person_id")
  REFERENCES "attendance_number_reservations"("attendance_number", "person_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_identities" ADD CONSTRAINT "attendance_identities_pin_set_by_id_fkey"
  FOREIGN KEY ("pin_set_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "attendance_identities" ADD CONSTRAINT "attendance_identities_suspended_by_id_fkey"
  FOREIGN KEY ("suspended_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "attendance_identity_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."person_id" <> OLD."person_id" OR NEW."created_at" <> OLD."created_at" THEN
      RAISE EXCEPTION 'an attendance identity belongs to one Person'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."pin_version" < OLD."pin_version" THEN
      RAISE EXCEPTION 'a PIN version never decreases' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."pin_hash" IS DISTINCT FROM OLD."pin_hash" AND NEW."pin_version" <> OLD."pin_version" + 1 THEN
      RAISE EXCEPTION 'a new PIN advances the PIN version by one' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."pin_hash" IS NULL AND OLD."pin_hash" IS NOT NULL THEN
      RAISE EXCEPTION 'a PIN is replaced, never removed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "attendance_number_reservations" r
                 WHERE r."attendance_number" = NEW."attendance_number"
                   AND r."person_id" = NEW."person_id" AND r."retired_at" IS NULL) THEN
    RAISE EXCEPTION 'the attendance number is not this Person''s live reservation (4.2-Q4)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "attendance_identities_guard" BEFORE INSERT OR UPDATE ON "attendance_identities"
  FOR EACH ROW EXECUTE FUNCTION "attendance_identity_guard"();
CREATE TRIGGER "attendance_identities_no_delete" BEFORE DELETE ON "attendance_identities"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_no_delete"();
CREATE TRIGGER "attendance_identities_no_truncate" BEFORE TRUNCATE ON "attendance_identities"
  FOR EACH STATEMENT EXECUTE FUNCTION "kiosk_no_delete"();

CREATE TABLE "kiosk_person_device_locks" (
    "person_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "consecutive_failures" SMALLINT NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "last_locked_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kiosk_person_device_locks_pkey" PRIMARY KEY ("person_id", "device_id"),
    CONSTRAINT "kiosk_person_device_locks_check" CHECK (
      "consecutive_failures" BETWEEN 0 AND 5
      AND ("locked_until" IS NULL OR "last_locked_at" IS NOT NULL))
);
CREATE INDEX "kiosk_person_device_locks_device_idx" ON "kiosk_person_device_locks"("device_id");
ALTER TABLE "kiosk_person_device_locks" ADD CONSTRAINT "kiosk_person_device_locks_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_person_device_locks" ADD CONSTRAINT "kiosk_person_device_locks_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------------------------
-- Interaction tokens (KIOSK-SECURITY §4.5; review F14).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "kiosk_interaction_tokens" (
    "token_hash" BYTEA NOT NULL,
    "device_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "pin_version" INTEGER NOT NULL,
    "credential_version" INTEGER NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "actions_remaining" SMALLINT NOT NULL DEFAULT 3,

    CONSTRAINT "kiosk_interaction_tokens_pkey" PRIMARY KEY ("token_hash"),
    CONSTRAINT "kiosk_interaction_tokens_check" CHECK (
      octet_length("token_hash") = 32 AND "pin_version" >= 1 AND "credential_version" >= 1
      AND "expires_at" > "issued_at" AND "expires_at" <= "issued_at" + interval '60 seconds'
      AND "actions_remaining" BETWEEN 0 AND 3)
);
CREATE INDEX "kiosk_interaction_tokens_device_idx" ON "kiosk_interaction_tokens"("device_id");
CREATE INDEX "kiosk_interaction_tokens_person_idx" ON "kiosk_interaction_tokens"("person_id");
CREATE INDEX "kiosk_interaction_tokens_expires_idx" ON "kiosk_interaction_tokens"("expires_at");
ALTER TABLE "kiosk_interaction_tokens" ADD CONSTRAINT "kiosk_interaction_tokens_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_interaction_tokens" ADD CONSTRAINT "kiosk_interaction_tokens_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Only consumption: `actions_remaining` decreases by exactly one; nothing else changes.
CREATE FUNCTION "kiosk_interaction_token_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."token_hash" <> OLD."token_hash" OR NEW."device_id" <> OLD."device_id"
     OR NEW."person_id" <> OLD."person_id" OR NEW."pin_version" <> OLD."pin_version"
     OR NEW."credential_version" <> OLD."credential_version" OR NEW."issued_at" <> OLD."issued_at"
     OR NEW."expires_at" <> OLD."expires_at"
     OR NEW."actions_remaining" <> OLD."actions_remaining" - 1 THEN
    RAISE EXCEPTION 'an interaction token is only consumed, one action at a time'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "kiosk_interaction_tokens_guard" BEFORE UPDATE ON "kiosk_interaction_tokens"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_interaction_token_guard"();

-- ---------------------------------------------------------------------------------------------
-- Security log and events.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "kiosk_auth_attempts" (
    "id" UUID NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "device_id" UUID,
    "person_id" UUID,
    "number_hmac" BYTEA,
    "pepper_version" SMALLINT,
    "outcome" "kiosk_auth_outcome" NOT NULL,
    "source_ip" INET,

    CONSTRAINT "kiosk_auth_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kiosk_auth_attempts_check" CHECK (
      ("number_hmac" IS NULL) = ("pepper_version" IS NULL)
      AND ("number_hmac" IS NULL OR octet_length("number_hmac") = 32)
      AND (("outcome" = 'ENROLLMENT_FAILED') = ("device_id" IS NULL))
      AND ("outcome" NOT IN ('ENROLLMENT_FAILED', 'ROTATION_FAILED', 'THROTTLED', 'DEVICE_REFUSED')
           OR ("number_hmac" IS NULL AND "person_id" IS NULL))
      AND ("outcome" <> 'UNKNOWN_NUMBER' OR "person_id" IS NULL))
);
CREATE INDEX "kiosk_auth_attempts_device_idx" ON "kiosk_auth_attempts"("device_id", "occurred_at");
CREATE INDEX "kiosk_auth_attempts_person_idx" ON "kiosk_auth_attempts"("person_id", "occurred_at");
CREATE INDEX "kiosk_auth_attempts_occurred_idx" ON "kiosk_auth_attempts"("occurred_at");
CREATE INDEX "kiosk_auth_attempts_enrollment_idx" ON "kiosk_auth_attempts"("source_ip", "occurred_at")
  WHERE "outcome" = 'ENROLLMENT_FAILED';
ALTER TABLE "kiosk_auth_attempts" ADD CONSTRAINT "kiosk_auth_attempts_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_auth_attempts" ADD CONSTRAINT "kiosk_auth_attempts_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Append-only; a row may be deleted only after the approved 90-day retention (P4-D24).
CREATE FUNCTION "kiosk_auth_attempt_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'kiosk authentication attempts are append-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD."occurred_at" > now() - interval '90 days' THEN
    RAISE EXCEPTION 'kiosk authentication attempts are kept for 90 days (P4-D24)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "kiosk_auth_attempts_guard" BEFORE UPDATE OR DELETE ON "kiosk_auth_attempts"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_auth_attempt_guard"();
CREATE TRIGGER "kiosk_auth_attempts_no_truncate" BEFORE TRUNCATE ON "kiosk_auth_attempts"
  FOR EACH STATEMENT EXECUTE FUNCTION "kiosk_no_delete"();

CREATE TABLE "kiosk_security_events" (
    "id" UUID NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" "kiosk_security_event_type" NOT NULL,
    "device_id" UUID,
    "person_id" UUID,
    "source_ip" INET,
    "details" JSONB NOT NULL DEFAULT '{}',
    -- Whether this event generated notices (false: deduplicated or no recipient).
    "notified" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "kiosk_security_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kiosk_security_events_details_check" CHECK (
      jsonb_typeof("details") = 'object' AND octet_length("details"::text) <= 2048),
    CONSTRAINT "kiosk_security_events_subject_check" CHECK (
      ("type" IN ('PERSON_DEVICE_LOCKED', 'PERSON_REPEATED_DEVICE_LOCKS', 'PERSON_LOCKED')
        AND "person_id" IS NOT NULL)
      OR ("type" IN ('DEVICE_THROTTLED', 'DEVICE_REFUSAL_SPIKE', 'NETWORK_UNEXPECTED')
        AND "device_id" IS NOT NULL AND "person_id" IS NULL)
      OR ("type" IN ('ENROLLMENT_IP_LIMIT', 'ENROLLMENT_GLOBAL_LIMIT', 'ORGANIZATION_FAILURE_THRESHOLD')
        AND "device_id" IS NULL AND "person_id" IS NULL))
);
CREATE INDEX "kiosk_security_events_type_idx" ON "kiosk_security_events"("type", "occurred_at");
CREATE INDEX "kiosk_security_events_device_idx" ON "kiosk_security_events"("device_id", "occurred_at");
CREATE INDEX "kiosk_security_events_person_idx" ON "kiosk_security_events"("person_id", "occurred_at");
ALTER TABLE "kiosk_security_events" ADD CONSTRAINT "kiosk_security_events_device_id_fkey"
  FOREIGN KEY ("device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "kiosk_security_events" ADD CONSTRAINT "kiosk_security_events_person_id_fkey"
  FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "kiosk_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER "kiosk_security_events_append_only" BEFORE UPDATE OR DELETE ON "kiosk_security_events"
  FOR EACH ROW EXECUTE FUNCTION "kiosk_append_only"();
CREATE TRIGGER "kiosk_security_events_no_truncate" BEFORE TRUNCATE ON "kiosk_security_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "kiosk_append_only"();

-- ---------------------------------------------------------------------------------------------
-- Notifications: kiosk security notices (4.2-Q2) in the Phase 3.5 notification centre.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "notifications" ALTER COLUMN "occurrence_id" DROP NOT NULL;
ALTER TABLE "notifications" ALTER COLUMN "local_date" DROP NOT NULL;
ALTER TABLE "notifications" ALTER COLUMN "publication_id" DROP NOT NULL;
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_subject_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_subject_check" CHECK (
  ("subject_type" = 'OCCURRENCE' AND "subject_id" = "occurrence_id"
    AND "occurrence_id" IS NOT NULL AND "local_date" IS NOT NULL AND "publication_id" IS NOT NULL
    AND "kind" IN ('DUTY_PUBLISHED', 'DUTY_CHANGED', 'DUTY_CANCELLED', 'DUTY_COVERED'))
  OR ("subject_type" = 'COVERAGE'
    AND "occurrence_id" IS NOT NULL AND "local_date" IS NOT NULL AND "publication_id" IS NOT NULL
    AND "kind" IN ('COVERAGE_ASSIGNED', 'COVERAGE_RELEASED'))
  OR ("subject_type" = 'KIOSK_SECURITY_EVENT'
    AND "occurrence_id" IS NULL AND "local_date" IS NULL AND "publication_id" IS NULL
    AND "kind" IN ('KIOSK_SECURITY_NOTICE', 'KIOSK_PIN_LOCKOUT_NOTICE')));
-- One notice per recipient and security event.
CREATE UNIQUE INDEX "notifications_kiosk_event_recipient_key"
  ON "notifications"("subject_id", "recipient_person_id")
  WHERE "subject_type" = 'KIOSK_SECURITY_EVENT';

CREATE OR REPLACE FUNCTION "notification_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  c RECORD;
  ch "schedule_publication_change";
  ev "kiosk_security_event_type";
BEGIN
  IF NEW."subject_type" = 'KIOSK_SECURITY_EVENT' THEN
    -- Batch 4.2 (4.2-Q2): the subject is an existing security event, and the kind follows it:
    -- Person-related lockouts are PIN lockout notices; everything else is a security notice.
    SELECT "type" INTO ev FROM "kiosk_security_events" WHERE "id" = NEW."subject_id";
    IF NOT FOUND THEN
      RAISE EXCEPTION 'notification: the kiosk security event does not exist'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW."kind" = 'KIOSK_PIN_LOCKOUT_NOTICE')
       <> (ev IN ('PERSON_DEVICE_LOCKED', 'PERSON_REPEATED_DEVICE_LOCKS', 'PERSON_LOCKED')) THEN
      RAISE EXCEPTION 'notification: a kiosk notice''s kind follows its event'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW."created_at" := CURRENT_TIMESTAMP;
    NEW."read_at" := NULL;
    RETURN NEW;
  END IF;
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

-- Null-safe comparison now that three columns are nullable (a null could otherwise be changed).
CREATE OR REPLACE FUNCTION "notification_update_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" <> OLD."id" OR NEW."recipient_person_id" <> OLD."recipient_person_id"
     OR NEW."delivery_state" <> OLD."delivery_state" OR NEW."kind" <> OLD."kind"
     OR NEW."subject_type" <> OLD."subject_type" OR NEW."subject_id" <> OLD."subject_id"
     OR NEW."occurrence_id" IS DISTINCT FROM OLD."occurrence_id"
     OR NEW."local_date" IS DISTINCT FROM OLD."local_date"
     OR NEW."publication_id" IS DISTINCT FROM OLD."publication_id"
     OR NEW."created_at" <> OLD."created_at" THEN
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

-- ---------------------------------------------------------------------------------------------
-- Audit: the DEVICE actor references a registered device (Batch 4.1 staged refusal removed).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_device_id_fkey"
  FOREIGN KEY ("actor_device_id") REFERENCES "kiosk_devices"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_device_actor_staged_check";
CREATE INDEX "audit_events_actor_device_idx" ON "audit_events"("actor_device_id", "occurred_at" DESC);

-- ---------------------------------------------------------------------------------------------
-- Invariant view: the Batch 4.1/4.1A rows plus K1–K5 (Batch 4.2).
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
  UNION ALL
  -- K1: an enrolled device's key is not a P-256 SPKI of the expected size, or its permitted
  -- actions repeat a value.
  SELECT 'K1', 'kiosk_device', d."id", 'credential or actions invalid'
  FROM "kiosk_devices" d
  WHERE (d."status" IN ('ACTIVE', 'SUSPENDED')
         AND (d."public_key" IS NULL OR octet_length(d."public_key") <> 91 OR d."credential_version" < 1))
     OR (SELECT count(DISTINCT x) FROM unnest(d."permitted_actions") x) <> cardinality(d."permitted_actions")
  UNION ALL
  -- K2: an identity's number is not its Person's single live reservation.
  SELECT 'K2', 'attendance_identity', i."person_id", 'number ' || i."attendance_number" || ' not reserved'
  FROM "attendance_identities" i
  WHERE NOT EXISTS (SELECT 1 FROM "attendance_number_reservations" r
                    WHERE r."attendance_number" = i."attendance_number"
                      AND r."person_id" = i."person_id" AND r."retired_at" IS NULL)
  UNION ALL
  -- K3: a live reservation without the matching identity number.
  SELECT 'K3', 'attendance_number_reservation', r."person_id", 'live number ' || r."attendance_number" || ' unused'
  FROM "attendance_number_reservations" r
  WHERE r."retired_at" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "attendance_identities" i
                    WHERE i."person_id" = r."person_id" AND i."attendance_number" = r."attendance_number")
  UNION ALL
  -- K4: an interaction token bound to versions that never existed.
  SELECT 'K4', 'kiosk_interaction_token', t."person_id", 'token versions ahead of their credentials'
  FROM "kiosk_interaction_tokens" t
  JOIN "kiosk_devices" d ON d."id" = t."device_id"
  LEFT JOIN "attendance_identities" i ON i."person_id" = t."person_id"
  WHERE t."credential_version" > d."credential_version"
     OR i."person_id" IS NULL OR t."pin_version" > i."pin_version"
  UNION ALL
  -- K5: a nonce bound to a credential version the device never had.
  SELECT 'K5', 'kiosk_nonce', n."device_id", 'nonce credential version invalid'
  FROM "kiosk_nonces" n JOIN "kiosk_devices" d ON d."id" = n."device_id"
  WHERE n."credential_version" > d."credential_version"
) v;
