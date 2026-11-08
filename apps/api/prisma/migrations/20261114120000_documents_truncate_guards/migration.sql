-- Phase 2, Batch 2.13 (security review M1): statement-level TRUNCATE guards for the Batch 2.10
-- tables, matching every earlier undeletable or append-only table (API-CONVENTIONS: the
-- triggers reject TRUNCATE for every role). Row-level DELETE and UPDATE guards do not fire on
-- TRUNCATE, so without these a single statement could erase verification history.
-- Additive only: no data, column or row-level behaviour changes.

CREATE TRIGGER document_categories_no_truncate BEFORE TRUNCATE ON "document_categories"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER qualification_types_no_truncate BEFORE TRUNCATE ON "qualification_types"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER eligibility_requirements_no_truncate BEFORE TRUNCATE ON "eligibility_requirements"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER document_storage_objects_no_truncate BEFORE TRUNCATE ON "document_storage_objects"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER workforce_documents_no_truncate BEFORE TRUNCATE ON "workforce_documents"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER workforce_document_versions_no_truncate BEFORE TRUNCATE ON "workforce_document_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER person_qualifications_no_truncate BEFORE TRUNCATE ON "person_qualifications"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_no_delete();
CREATE TRIGGER document_verifications_no_truncate BEFORE TRUNCATE ON "document_verifications"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_append_only();
CREATE TRIGGER person_qualification_revisions_no_truncate BEFORE TRUNCATE ON "person_qualification_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_append_only();
CREATE TRIGGER qualification_verifications_no_truncate BEFORE TRUNCATE ON "qualification_verifications"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_append_only();
CREATE TRIGGER qualification_evidence_no_truncate BEFORE TRUNCATE ON "qualification_evidence"
  FOR EACH STATEMENT EXECUTE FUNCTION documents_append_only();
