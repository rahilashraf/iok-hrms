-- Phase 2, Batch 2.10: documents, qualifications and eligibility (ARCHITECTURE §9–§10;
-- decisions D4, D6, P12c, P23, P26, P29, P43, P44; approved 2026-11-07).
--
-- Bytes live in the document store (Google Drive in the intended deployment); these tables hold
-- structure and evidence. Nothing is seeded (P26). Forward-only; no earlier migration changes.
--
-- Database guards (beyond foreign keys and checks):
--   * document versions are immutable (only scan_status may change) and never deleted;
--   * verification decisions, qualification revisions and evidence are append-only;
--   * a version can only be backed by a COMMITTED storage object with the same digest and size;
--   * evidence and versions are tied to the same Person by composite foreign keys;
--   * separation of duties: never the uploader, the record's creator, the version's author or
--     the Person (through the account link) verifies; REVOKED only follows VERIFIED;
--   * a qualification change must leave exactly one revision for its new version.

-- CreateEnum
CREATE TYPE "self_service_visibility" AS ENUM ('HIDDEN', 'VISIBLE');

-- CreateEnum
CREATE TYPE "storage_object_state" AS ENUM ('PENDING', 'COMMITTED', 'ORPHANED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "scan_status" AS ENUM ('NOT_SCANNED', 'PENDING', 'CLEAN', 'INFECTED', 'FAILED');

-- CreateEnum
CREATE TYPE "verification_decision" AS ENUM ('VERIFIED', 'REJECTED', 'REVOKED');

-- CreateEnum
CREATE TYPE "verification_method" AS ENUM ('ORIGINAL_SIGHTED', 'COPY_REVIEWED', 'ISSUER_CONFIRMED', 'DIGITAL_CHECK', 'OTHER');

-- CreateTable
CREATE TABLE "document_categories" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "description" VARCHAR(1000),
    "restricted" BOOLEAN NOT NULL DEFAULT false,
    "self_service_visibility" "self_service_visibility" NOT NULL DEFAULT 'HIDDEN',
    "program_visible" BOOLEAN NOT NULL DEFAULT false,
    "requires_expiry" BOOLEAN NOT NULL DEFAULT false,
    "status" "record_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "document_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "qualification_types" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "description" VARCHAR(1000),
    "default_validity_months" INTEGER,
    "requires_expiry" BOOLEAN NOT NULL DEFAULT false,
    "status" "record_status" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "qualification_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eligibility_requirements" (
    "id" UUID NOT NULL,
    "qualification_type_id" UUID NOT NULL,
    "program_id" UUID,
    "position_id" UUID,
    "engagement_kind" "engagement_kind",
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "note" VARCHAR(1000),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "eligibility_requirements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_storage_objects" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(30) NOT NULL,
    "object_key" VARCHAR(100) NOT NULL,
    "provider_ref" VARCHAR(200),
    "sha256" CHAR(64) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "media_type" VARCHAR(50) NOT NULL,
    "state" "storage_object_state" NOT NULL DEFAULT 'PENDING',
    "failure" VARCHAR(200),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "document_storage_objects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workforce_documents" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "assignment_id" UUID,
    "title" VARCHAR(200) NOT NULL,
    "status" "archive_status" NOT NULL DEFAULT 'ACTIVE',
    "version_count" INTEGER NOT NULL DEFAULT 0,
    "archived_at" TIMESTAMPTZ(3),
    "archived_by_id" UUID,
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "workforce_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workforce_document_versions" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "storage_object_id" UUID NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "media_type" VARCHAR(50) NOT NULL,
    "filename" VARCHAR(255) NOT NULL,
    "issued_on" DATE,
    "expires_on" DATE,
    "scan_status" "scan_status" NOT NULL DEFAULT 'NOT_SCANNED',
    "uploaded_by_id" UUID NOT NULL,
    "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workforce_document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_verifications" (
    "id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "decision" "verification_decision" NOT NULL,
    "method" "verification_method" NOT NULL,
    "note" VARCHAR(1000),
    "decided_by_id" UUID NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "person_qualifications" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "qualification_type_id" UUID NOT NULL,
    "issuer" VARCHAR(200),
    "issued_on" DATE,
    "expires_on" DATE,
    "status" "archive_status" NOT NULL DEFAULT 'ACTIVE',
    "archived_at" TIMESTAMPTZ(3),
    "archived_by_id" UUID,
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "person_qualifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "person_qualification_revisions" (
    "id" UUID NOT NULL,
    "qualification_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "change_kind" VARCHAR(30) NOT NULL,
    "issuer" VARCHAR(200),
    "issued_on" DATE,
    "expires_on" DATE,
    "status" "archive_status" NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_qualification_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "qualification_verifications" (
    "id" UUID NOT NULL,
    "qualification_id" UUID NOT NULL,
    "qualification_version" INTEGER NOT NULL,
    "person_id" UUID NOT NULL,
    "decision" "verification_decision" NOT NULL,
    "method" "verification_method" NOT NULL,
    "expires_on_at_decision" DATE,
    "note" VARCHAR(1000),
    "decided_by_id" UUID NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "qualification_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "qualification_evidence" (
    "verification_id" UUID NOT NULL,
    "document_version_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,

    CONSTRAINT "qualification_evidence_pkey" PRIMARY KEY ("verification_id","document_version_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "document_categories_name_key" ON "document_categories"("name");

-- CreateIndex
CREATE UNIQUE INDEX "qualification_types_name_key" ON "qualification_types"("name");

-- CreateIndex
CREATE INDEX "eligibility_requirements_type_idx" ON "eligibility_requirements"("qualification_type_id");

-- CreateIndex
CREATE INDEX "eligibility_requirements_program_idx" ON "eligibility_requirements"("program_id");

-- CreateIndex
CREATE INDEX "eligibility_requirements_position_idx" ON "eligibility_requirements"("position_id");

-- CreateIndex
CREATE UNIQUE INDEX "document_storage_objects_object_key_key" ON "document_storage_objects"("object_key");

-- CreateIndex
CREATE INDEX "document_storage_objects_state_idx" ON "document_storage_objects"("state", "created_at");

-- CreateIndex
CREATE INDEX "workforce_documents_person_idx" ON "workforce_documents"("person_id", "status");

-- CreateIndex
CREATE INDEX "workforce_documents_category_idx" ON "workforce_documents"("category_id");

-- CreateIndex
CREATE INDEX "workforce_documents_assignment_idx" ON "workforce_documents"("assignment_id");

-- CreateIndex
CREATE UNIQUE INDEX "workforce_documents_id_person_key" ON "workforce_documents"("id", "person_id");

-- CreateIndex
CREATE UNIQUE INDEX "workforce_document_versions_storage_object_key" ON "workforce_document_versions"("storage_object_id");

-- CreateIndex
CREATE INDEX "workforce_document_versions_expires_idx" ON "workforce_document_versions"("expires_on");

-- CreateIndex
CREATE UNIQUE INDEX "workforce_document_versions_number_key" ON "workforce_document_versions"("document_id", "version_number");

-- CreateIndex
CREATE UNIQUE INDEX "workforce_document_versions_id_person_key" ON "workforce_document_versions"("id", "person_id");

-- CreateIndex
CREATE UNIQUE INDEX "workforce_document_versions_id_document_key" ON "workforce_document_versions"("id", "document_id");

-- CreateIndex
CREATE INDEX "document_verifications_version_idx" ON "document_verifications"("version_id", "decided_at");

-- CreateIndex
CREATE INDEX "person_qualifications_person_idx" ON "person_qualifications"("person_id", "status");

-- CreateIndex
CREATE INDEX "person_qualifications_type_idx" ON "person_qualifications"("qualification_type_id");

-- CreateIndex
CREATE UNIQUE INDEX "person_qualifications_id_person_key" ON "person_qualifications"("id", "person_id");

-- CreateIndex
CREATE UNIQUE INDEX "person_qualification_revisions_version_key" ON "person_qualification_revisions"("qualification_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "person_qualification_revisions_version_person_key" ON "person_qualification_revisions"("qualification_id", "version", "person_id");

-- CreateIndex
CREATE INDEX "qualification_verifications_qualification_idx" ON "qualification_verifications"("qualification_id", "decided_at");

-- CreateIndex
CREATE UNIQUE INDEX "qualification_verifications_id_person_key" ON "qualification_verifications"("id", "person_id");

-- CreateIndex
CREATE INDEX "qualification_evidence_version_idx" ON "qualification_evidence"("document_version_id");

-- AddForeignKey
ALTER TABLE "eligibility_requirements" ADD CONSTRAINT "eligibility_requirements_qualification_type_id_fkey" FOREIGN KEY ("qualification_type_id") REFERENCES "qualification_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eligibility_requirements" ADD CONSTRAINT "eligibility_requirements_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "programs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eligibility_requirements" ADD CONSTRAINT "eligibility_requirements_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workforce_documents" ADD CONSTRAINT "workforce_documents_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workforce_documents" ADD CONSTRAINT "workforce_documents_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "document_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workforce_documents" ADD CONSTRAINT "workforce_documents_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workforce_document_versions" ADD CONSTRAINT "workforce_document_versions_document_person_fkey" FOREIGN KEY ("document_id", "person_id") REFERENCES "workforce_documents"("id", "person_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workforce_document_versions" ADD CONSTRAINT "workforce_document_versions_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workforce_document_versions" ADD CONSTRAINT "workforce_document_versions_storage_object_id_fkey" FOREIGN KEY ("storage_object_id") REFERENCES "document_storage_objects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_verifications" ADD CONSTRAINT "document_verifications_version_document_fkey" FOREIGN KEY ("version_id", "document_id") REFERENCES "workforce_document_versions"("id", "document_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_qualifications" ADD CONSTRAINT "person_qualifications_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "persons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_qualifications" ADD CONSTRAINT "person_qualifications_qualification_type_id_fkey" FOREIGN KEY ("qualification_type_id") REFERENCES "qualification_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_qualification_revisions" ADD CONSTRAINT "person_qualification_revisions_qualification_person_fkey" FOREIGN KEY ("qualification_id", "person_id") REFERENCES "person_qualifications"("id", "person_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "qualification_verifications" ADD CONSTRAINT "qualification_verifications_revision_fkey" FOREIGN KEY ("qualification_id", "qualification_version", "person_id") REFERENCES "person_qualification_revisions"("qualification_id", "version", "person_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "qualification_evidence" ADD CONSTRAINT "qualification_evidence_verification_person_fkey" FOREIGN KEY ("verification_id", "person_id") REFERENCES "qualification_verifications"("id", "person_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "qualification_evidence" ADD CONSTRAINT "qualification_evidence_version_person_fkey" FOREIGN KEY ("document_version_id", "person_id") REFERENCES "workforce_document_versions"("id", "person_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─── Checks ──────────────────────────────────────────────────────────────────────────────

ALTER TABLE "document_categories"
  ADD CONSTRAINT "document_categories_name_check" CHECK (char_length("name") BETWEEN 2 AND 200),
  -- P23: restricted documents are never reachable through program or supervisor scopes.
  ADD CONSTRAINT "document_categories_restricted_program_check" CHECK (NOT ("restricted" AND "program_visible")),
  ADD CONSTRAINT "document_categories_version_check" CHECK ("version" >= 1);

ALTER TABLE "qualification_types"
  ADD CONSTRAINT "qualification_types_name_check" CHECK (char_length("name") BETWEEN 2 AND 200),
  ADD CONSTRAINT "qualification_types_validity_check" CHECK ("default_validity_months" IS NULL OR "default_validity_months" BETWEEN 1 AND 600),
  ADD CONSTRAINT "qualification_types_version_check" CHECK ("version" >= 1);

ALTER TABLE "eligibility_requirements"
  ADD CONSTRAINT "eligibility_requirements_dates_check" CHECK ("end_date" IS NULL OR "end_date" >= "start_date"),
  ADD CONSTRAINT "eligibility_requirements_version_check" CHECK ("version" >= 1);

ALTER TABLE "document_storage_objects"
  ADD CONSTRAINT "document_storage_objects_provider_check" CHECK ("provider" IN ('memory', 'local', 'google_drive')),
  ADD CONSTRAINT "document_storage_objects_key_check" CHECK ("object_key" ~ '^[a-z0-9-]{16,100}$'),
  ADD CONSTRAINT "document_storage_objects_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "document_storage_objects_size_check" CHECK ("size_bytes" BETWEEN 1 AND 10485760),
  ADD CONSTRAINT "document_storage_objects_media_check" CHECK ("media_type" IN ('application/pdf', 'image/jpeg', 'image/png')),
  ADD CONSTRAINT "document_storage_objects_resolved_check" CHECK (("state" = 'RESOLVED') = ("resolved_at" IS NOT NULL AND "resolved_by_id" IS NOT NULL)),
  -- A committed object always records where it is (security review L4).
  ADD CONSTRAINT "document_storage_objects_committed_ref_check" CHECK ("state" <> 'COMMITTED' OR "provider_ref" IS NOT NULL);

ALTER TABLE "workforce_documents"
  ADD CONSTRAINT "workforce_documents_title_check" CHECK (char_length("title") BETWEEN 1 AND 200),
  ADD CONSTRAINT "workforce_documents_count_check" CHECK ("version_count" >= 0),
  ADD CONSTRAINT "workforce_documents_archive_check" CHECK (("status" = 'ARCHIVED') = ("archived_at" IS NOT NULL AND "archived_by_id" IS NOT NULL)),
  ADD CONSTRAINT "workforce_documents_version_check" CHECK ("version" >= 1);

ALTER TABLE "workforce_document_versions"
  ADD CONSTRAINT "workforce_document_versions_number_check" CHECK ("version_number" >= 1),
  ADD CONSTRAINT "workforce_document_versions_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "workforce_document_versions_size_check" CHECK ("size_bytes" BETWEEN 1 AND 10485760),
  ADD CONSTRAINT "workforce_document_versions_media_check" CHECK ("media_type" IN ('application/pdf', 'image/jpeg', 'image/png')),
  ADD CONSTRAINT "workforce_document_versions_filename_check" CHECK (char_length("filename") BETWEEN 1 AND 255 AND "filename" !~ '[/\\[:cntrl:]]'),
  ADD CONSTRAINT "workforce_document_versions_dates_check" CHECK ("expires_on" IS NULL OR "issued_on" IS NULL OR "expires_on" >= "issued_on");

ALTER TABLE "document_verifications"
  ADD CONSTRAINT "document_verifications_note_check" CHECK ("decision" = 'VERIFIED' OR "note" IS NOT NULL);

ALTER TABLE "person_qualifications"
  ADD CONSTRAINT "person_qualifications_dates_check" CHECK ("expires_on" IS NULL OR "issued_on" IS NULL OR "expires_on" >= "issued_on"),
  ADD CONSTRAINT "person_qualifications_archive_check" CHECK (("status" = 'ARCHIVED') = ("archived_at" IS NOT NULL AND "archived_by_id" IS NOT NULL)),
  ADD CONSTRAINT "person_qualifications_version_check" CHECK ("version" >= 1);

ALTER TABLE "person_qualification_revisions"
  ADD CONSTRAINT "person_qualification_revisions_kind_check" CHECK ("change_kind" IN ('created', 'corrected', 'archived')),
  ADD CONSTRAINT "person_qualification_revisions_version_check" CHECK ("version" >= 1);

ALTER TABLE "qualification_verifications"
  ADD CONSTRAINT "qualification_verifications_note_check" CHECK ("decision" = 'VERIFIED' OR "note" IS NOT NULL);

-- Expiry reports filter on the version's expiry; documents are listed per Person.
CREATE INDEX "workforce_documents_person_category_idx" ON "workforce_documents" ("person_id", "category_id", "status");

-- ─── Shared guard helpers ────────────────────────────────────────────────────────────────

-- Refuse every UPDATE or DELETE (append-only tables).
CREATE FUNCTION documents_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

-- Refuse DELETE (records are archived or ended, never deleted).
CREATE FUNCTION documents_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER document_categories_no_delete BEFORE DELETE ON "document_categories"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER qualification_types_no_delete BEFORE DELETE ON "qualification_types"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER eligibility_requirements_no_delete BEFORE DELETE ON "eligibility_requirements"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER document_storage_objects_no_delete BEFORE DELETE ON "document_storage_objects"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER workforce_documents_no_delete BEFORE DELETE ON "workforce_documents"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER workforce_document_versions_no_delete BEFORE DELETE ON "workforce_document_versions"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER person_qualifications_no_delete BEFORE DELETE ON "person_qualifications"
  FOR EACH ROW EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER document_verifications_append_only BEFORE UPDATE OR DELETE ON "document_verifications"
  FOR EACH ROW EXECUTE FUNCTION documents_append_only();
CREATE TRIGGER person_qualification_revisions_append_only BEFORE UPDATE OR DELETE ON "person_qualification_revisions"
  FOR EACH ROW EXECUTE FUNCTION documents_append_only();
CREATE TRIGGER qualification_verifications_append_only BEFORE UPDATE OR DELETE ON "qualification_verifications"
  FOR EACH ROW EXECUTE FUNCTION documents_append_only();
CREATE TRIGGER qualification_evidence_append_only BEFORE UPDATE OR DELETE ON "qualification_evidence"
  FOR EACH ROW EXECUTE FUNCTION documents_append_only();

-- ─── Eligibility requirements: only the end date and note change; ended only earlier ─────

CREATE FUNCTION eligibility_requirements_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.qualification_type_id IS DISTINCT FROM OLD.qualification_type_id
     OR NEW.program_id IS DISTINCT FROM OLD.program_id
     OR NEW.position_id IS DISTINCT FROM OLD.position_id
     OR NEW.engagement_kind IS DISTINCT FROM OLD.engagement_kind
     OR NEW.start_date IS DISTINCT FROM OLD.start_date
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id THEN
    RAISE EXCEPTION 'an eligibility requirement''s type, dimensions and start date are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.end_date IS NOT NULL AND (NEW.end_date IS NULL OR NEW.end_date > OLD.end_date) THEN
    RAISE EXCEPTION 'an eligibility requirement can only be ended earlier, never extended'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER eligibility_requirements_guard BEFORE UPDATE ON "eligibility_requirements"
  FOR EACH ROW EXECUTE FUNCTION eligibility_requirements_guard();

-- ─── Storage objects: forward-only state; identity immutable ─────────────────────────────

CREATE FUNCTION document_storage_objects_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provider IS DISTINCT FROM OLD.provider OR NEW.object_key IS DISTINCT FROM OLD.object_key
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
     OR NEW.media_type IS DISTINCT FROM OLD.media_type
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.provider_ref IS NOT NULL AND NEW.provider_ref IS DISTINCT FROM OLD.provider_ref) THEN
    RAISE EXCEPTION 'a stored object''s identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
       (OLD.state = 'PENDING' AND NEW.state IN ('COMMITTED', 'ORPHANED'))
    OR (OLD.state = 'ORPHANED' AND NEW.state = 'RESOLVED')) THEN
    RAISE EXCEPTION 'stored object state cannot change from % to %', OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state IN ('COMMITTED', 'RESOLVED') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a % stored object cannot be changed', lower(OLD.state::text)
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER document_storage_objects_guard BEFORE UPDATE ON "document_storage_objects"
  FOR EACH ROW EXECUTE FUNCTION document_storage_objects_guard();

-- ─── Documents ───────────────────────────────────────────────────────────────────────────

CREATE FUNCTION workforce_documents_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.assignment_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM assignments a WHERE a.id = NEW.assignment_id AND a.person_id = NEW.person_id) THEN
    RAISE EXCEPTION 'a document''s assignment must belong to the same person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.person_id IS DISTINCT FROM OLD.person_id OR NEW.category_id IS DISTINCT FROM OLD.category_id
       OR NEW.assignment_id IS DISTINCT FROM OLD.assignment_id
       OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'a document''s person, category, assignment and creator are immutable'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'ARCHIVED' THEN
      RAISE EXCEPTION 'an archived document is kept as history and cannot be changed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.version_count <> OLD.version_count AND NEW.version_count <> OLD.version_count + 1 THEN
      RAISE EXCEPTION 'document versions are added one at a time' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status <> 'ACTIVE' OR NEW.version_count <> 0 THEN
    RAISE EXCEPTION 'a document starts active with no versions' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workforce_documents_guard BEFORE INSERT OR UPDATE ON "workforce_documents"
  FOR EACH ROW EXECUTE FUNCTION workforce_documents_guard();

-- A committed document has at least one version, and its count matches (deferred).
CREATE FUNCTION workforce_documents_count_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d record;
  n integer;
BEGIN
  SELECT version_count INTO d FROM workforce_documents WHERE id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT coalesce(max(version_number), 0) INTO n FROM workforce_document_versions WHERE document_id = NEW.id;
  IF d.version_count < 1 OR n <> d.version_count THEN
    RAISE EXCEPTION 'a document must have exactly its counted versions' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER workforce_documents_versions_counted
  AFTER INSERT OR UPDATE ON "workforce_documents" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION workforce_documents_count_check();

CREATE FUNCTION workforce_document_versions_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  doc record;
  obj record;
BEGIN
  SELECT status, version_count INTO doc FROM workforce_documents WHERE id = NEW.document_id FOR UPDATE;
  IF doc.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'an archived document cannot gain versions' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version_number <> doc.version_count + 1 THEN
    RAISE EXCEPTION 'a document version must follow the current version' USING ERRCODE = 'check_violation';
  END IF;
  SELECT state, sha256, size_bytes, media_type INTO obj
  FROM document_storage_objects WHERE id = NEW.storage_object_id FOR UPDATE;
  IF obj.state IS DISTINCT FROM 'COMMITTED' OR obj.sha256 <> NEW.sha256
     OR obj.size_bytes <> NEW.size_bytes OR obj.media_type <> NEW.media_type THEN
    RAISE EXCEPTION 'a document version needs its committed stored object' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.scan_status NOT IN ('NOT_SCANNED', 'PENDING') THEN
    RAISE EXCEPTION 'a new version starts unscanned' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workforce_document_versions_insert_guard BEFORE INSERT ON "workforce_document_versions"
  FOR EACH ROW EXECUTE FUNCTION workforce_document_versions_insert_guard();

-- Versions are immutable evidence: only the scan status may change.
CREATE FUNCTION workforce_document_versions_update_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'scan_status') IS DISTINCT FROM (to_jsonb(OLD) - 'scan_status') THEN
    RAISE EXCEPTION 'a document version is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workforce_document_versions_update_guard BEFORE UPDATE ON "workforce_document_versions"
  FOR EACH ROW EXECUTE FUNCTION workforce_document_versions_update_guard();

-- The latest decision on a document version, or NULL.
CREATE FUNCTION document_latest_decision(version_id uuid) RETURNS verification_decision
LANGUAGE sql STABLE AS $$
  SELECT decision FROM document_verifications WHERE document_verifications.version_id = $1
  ORDER BY decided_at DESC, id DESC LIMIT 1
$$;

CREATE FUNCTION document_verifications_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v record;
  latest verification_decision;
BEGIN
  -- Serialize decisions on one version (concurrent verifiers).
  SELECT dv.uploaded_by_id, dv.person_id, d.status INTO v
  FROM workforce_document_versions dv JOIN workforce_documents d ON d.id = dv.document_id
  WHERE dv.id = NEW.version_id FOR UPDATE OF dv;
  IF v.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'an archived document cannot be verified' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.decided_by_id = v.uploaded_by_id THEN
    RAISE EXCEPTION 'the uploader cannot verify their own upload' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.decided_by_id AND u.person_id = v.person_id) THEN
    RAISE EXCEPTION 'a person cannot verify their own documents' USING ERRCODE = 'check_violation';
  END IF;
  latest := document_latest_decision(NEW.version_id);
  IF latest = 'VERIFIED' AND NEW.decision <> 'REVOKED' THEN
    RAISE EXCEPTION 'a verified version can only be revoked' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.decision = 'REVOKED' AND latest IS DISTINCT FROM 'VERIFIED' THEN
    RAISE EXCEPTION 'only a verified version can be revoked' USING ERRCODE = 'check_violation';
  END IF;
  IF latest = NEW.decision THEN
    RAISE EXCEPTION 'the version already has this decision' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER document_verifications_guard BEFORE INSERT ON "document_verifications"
  FOR EACH ROW EXECUTE FUNCTION document_verifications_guard();

-- ─── Qualifications ──────────────────────────────────────────────────────────────────────

CREATE FUNCTION person_qualifications_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 OR NEW.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'a qualification starts active at version 1' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.qualification_type_id IS DISTINCT FROM OLD.qualification_type_id
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a qualification''s person, type and creator are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'ARCHIVED' THEN
    RAISE EXCEPTION 'an archived qualification is kept as history and cannot be changed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'every qualification change creates the next version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER person_qualifications_guard BEFORE INSERT OR UPDATE ON "person_qualifications"
  FOR EACH ROW EXECUTE FUNCTION person_qualifications_guard();

-- Every committed version has its revision, recording exactly the committed values (deferred).
CREATE FUNCTION person_qualifications_revision_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  q record;
BEGIN
  SELECT * INTO q FROM person_qualifications WHERE id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT EXISTS (
       SELECT 1 FROM person_qualification_revisions r
       WHERE r.qualification_id = q.id AND r.version = q.version AND r.person_id = q.person_id
         AND r.issuer IS NOT DISTINCT FROM q.issuer AND r.issued_on IS NOT DISTINCT FROM q.issued_on
         AND r.expires_on IS NOT DISTINCT FROM q.expires_on AND r.status = q.status) THEN
    RAISE EXCEPTION 'a qualification change must record its revision' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER person_qualifications_revision_recorded
  AFTER INSERT OR UPDATE ON "person_qualifications" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION person_qualifications_revision_check();

CREATE FUNCTION qualification_verifications_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  q record;
  r record;
  latest verification_decision;
BEGIN
  -- Serialize decisions on one qualification (concurrent verifiers, corrections).
  SELECT person_id, version, status, created_by_id INTO q
  FROM person_qualifications WHERE id = NEW.qualification_id FOR UPDATE;
  IF q.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'an archived qualification cannot be verified' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.qualification_version <> q.version THEN
    RAISE EXCEPTION 'only the current qualification version can be verified' USING ERRCODE = 'check_violation';
  END IF;
  SELECT recorded_by_id, expires_on INTO r FROM person_qualification_revisions
  WHERE qualification_id = NEW.qualification_id AND version = NEW.qualification_version;
  IF NEW.decided_by_id = q.created_by_id OR NEW.decided_by_id = r.recorded_by_id THEN
    RAISE EXCEPTION 'the qualification''s recorder cannot verify it' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.decided_by_id AND u.person_id = q.person_id) THEN
    RAISE EXCEPTION 'a person cannot verify their own qualification' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.expires_on_at_decision IS DISTINCT FROM r.expires_on THEN
    RAISE EXCEPTION 'a decision records the decided version''s expiry' USING ERRCODE = 'check_violation';
  END IF;
  SELECT decision INTO latest FROM qualification_verifications
  WHERE qualification_id = NEW.qualification_id AND qualification_version = NEW.qualification_version
  ORDER BY decided_at DESC, id DESC LIMIT 1;
  IF latest = 'VERIFIED' AND NEW.decision <> 'REVOKED' THEN
    RAISE EXCEPTION 'a verified version can only be revoked' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.decision = 'REVOKED' AND latest IS DISTINCT FROM 'VERIFIED' THEN
    RAISE EXCEPTION 'only a verified version can be revoked' USING ERRCODE = 'check_violation';
  END IF;
  IF latest = NEW.decision THEN
    RAISE EXCEPTION 'the version already has this decision' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER qualification_verifications_guard BEFORE INSERT ON "qualification_verifications"
  FOR EACH ROW EXECUTE FUNCTION qualification_verifications_guard();

-- Evidence is attached only with its decision (same transaction), from an active document.
CREATE FUNCTION qualification_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM qualification_verifications v
                 WHERE v.id = NEW.verification_id AND v.xmin = pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'evidence can only be attached when the decision is recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM workforce_document_versions dv JOIN workforce_documents d ON d.id = dv.document_id
                 WHERE dv.id = NEW.document_version_id AND d.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'evidence must come from an active document' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER qualification_evidence_guard BEFORE INSERT ON "qualification_evidence"
  FOR EACH ROW EXECUTE FUNCTION qualification_evidence_guard();

-- ─── Permissions (P12c, P23; EMPLOYEE SELF read approved 2026-11-07) ─────────────────────

INSERT INTO "permissions" ("key", "resource", "action", "description", "allowed_scopes", "sensitivity", "delegable", "status") VALUES
  ('documents.read', 'documents', 'read', 'View non-restricted documents, qualifications, verification history and eligibility (SELF: one’s own, self-visible categories only)', ARRAY['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('documents.read_restricted', 'documents', 'read_restricted', 'View documents in restricted categories (organization-wide only)', ARRAY['ORGANIZATION']::scope_type[], 'RESTRICTED'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('documents.manage', 'documents', 'manage', 'Upload documents and new versions, archive documents, record qualifications', ARRAY['ORGANIZATION', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status),
  ('documents.verify', 'documents', 'verify', 'Verify, reject or revoke documents and qualifications (never one’s own, one’s own upload or one’s own record)', ARRAY['ORGANIZATION', 'PROGRAM']::scope_type[], 'SENSITIVE'::permission_sensitivity, true, 'ACTIVE'::permission_status)
ON CONFLICT ("key") DO NOTHING;

-- OWNER: all four (every organization-level permission). ADMIN: read and manage only (P12c).
-- EMPLOYEE: read, effective at SELF scope through /me/documents only.
DO $$
BEGIN
  PERFORM set_config('iok.allow_system_role_change', 'on', true);
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r,
    unnest(ARRAY['documents.read', 'documents.read_restricted', 'documents.manage', 'documents.verify']::varchar[]) AS k
  WHERE r."key" = 'OWNER'
  ON CONFLICT DO NOTHING;
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", k FROM "roles" r, unnest(ARRAY['documents.read', 'documents.manage']::varchar[]) AS k
  WHERE r."key" = 'ADMIN'
  ON CONFLICT DO NOTHING;
  INSERT INTO "role_permissions" ("role_id", "permission_key")
  SELECT r."id", 'documents.read' FROM "roles" r WHERE r."key" = 'EMPLOYEE'
  ON CONFLICT DO NOTHING;
  PERFORM set_config('iok.allow_system_role_change', '', true);
END;
$$;
