import { z } from 'zod';
import { calendarDateSchema, recordStatusSchema } from './organization.js';
import { engagementKindSchema } from './work.js';

/**
 * Documents, qualifications and eligibility (Phase 2, Batch 2.10). Design:
 * `docs/phase-2/ARCHITECTURE.md` §9–§10 and `docs/phase-2/API-CONTRACTS.md` §8.
 *
 * Document bytes live in a provider-independent document store (Google Drive in the intended
 * deployment); PostgreSQL keeps the structured records and verification evidence, and HRMS
 * alone decides who may see what. No response ever carries a storage provider, object key,
 * Drive file ID or link: content is only ever streamed by the API after authorization.
 *
 * Every request schema is strict: unknown fields are rejected.
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const DOCUMENT_ROUTES = {
  categories: '/organization/document-categories',
  category: (id: string) => `/organization/document-categories/${id}`,
  qualificationTypes: '/organization/qualification-types',
  qualificationType: (id: string) => `/organization/qualification-types/${id}`,
  options: '/organization/document-options',
  requirements: '/organization/eligibility-requirements',
  requirement: (id: string) => `/organization/eligibility-requirements/${id}`,
  endRequirement: (id: string) => `/organization/eligibility-requirements/${id}/end`,
  personDocuments: (personId: string) => `/people/${personId}/documents`,
  versions: (documentId: string) => `/documents/${documentId}/versions`,
  content: (documentId: string, versionId: string) =>
    `/documents/${documentId}/versions/${versionId}/content`,
  verifications: (documentId: string, versionId: string) =>
    `/documents/${documentId}/versions/${versionId}/verifications`,
  archiveDocument: (documentId: string) => `/documents/${documentId}/archive`,
  expiring: '/documents/expiring',
  personQualifications: (personId: string) => `/people/${personId}/qualifications`,
  qualification: (id: string) => `/qualifications/${id}`,
  archiveQualification: (id: string) => `/qualifications/${id}/archive`,
  qualificationVerifications: (id: string) => `/qualifications/${id}/verifications`,
  eligibility: (personId: string) => `/people/${personId}/eligibility`,
  myDocuments: '/me/documents',
  myContent: (documentId: string, versionId: string) =>
    `/me/documents/${documentId}/versions/${versionId}/content`,
} as const;

// ---------------------------------------------------------------------------
// Upload policy (decision P29)
// ---------------------------------------------------------------------------

/** 10 MB per upload (P29). */
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Accepted content, recognized by signature (magic bytes), never by the declared type. */
export const DOCUMENT_MEDIA_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const documentMediaTypeSchema = z.enum(DOCUMENT_MEDIA_TYPES);
export type DocumentMediaType = z.infer<typeof documentMediaTypeSchema>;
/** 30 uploads (new documents and new versions) per user per 10 minutes (P29). */
export const DOCUMENT_UPLOAD_RATE = { limit: 30, windowMs: 10 * 60 * 1000 } as const;

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

const version = z.number().int().min(1);
const reason = z.string().trim().min(1).max(500);
const note = z.string().trim().min(1).max(1000);
const description = z.string().trim().min(1).max(1000);
const name = z.string().trim().min(2).max(200);
const title = z.string().trim().min(1).max(200);
const isoDateTime = z.iso.datetime({ offset: true });
const pageFields = {
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  total: z.number().int().min(0),
};

/** A positive integer from a query string (no leading zeros, signs or blanks). */
function queryInt(min: number, max: number, fallback: number) {
  return z
    .string()
    .regex(/^[1-9][0-9]{0,5}$/, 'must be a positive whole number')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .optional()
    .transform((value) => value ?? fallback);
}

const expiryOrder = (body: { issuedOn?: string | null; expiresOn?: string | null }) =>
  !body.issuedOn || !body.expiresOn || body.expiresOn >= body.issuedOn;
const EXPIRY_ORDER = { message: 'must not be before the issue date', path: ['expiresOn'] };

export const archiveStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);
export type ArchiveStatus = z.infer<typeof archiveStatusSchema>;

export const documentIdParamsSchema = z.object({ id: z.uuid() }).strict();
export const documentVersionParamsSchema = z.object({ id: z.uuid(), versionId: z.uuid() }).strict();
export type DocumentVersionParams = z.infer<typeof documentVersionParamsSchema>;

/** Archive a document or a qualification (never deleted). */
export const archiveRecordRequestSchema = z.object({ version, reason }).strict();
export type ArchiveRecordRequest = z.infer<typeof archiveRecordRequestSchema>;

/** `GET /organization/{document-categories|qualification-types}`. */
export const configListQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(100).optional(),
    status: recordStatusSchema.optional(),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, 100, 25),
  })
  .strict();
export type ConfigListQuery = z.infer<typeof configListQuerySchema>;

// ---------------------------------------------------------------------------
// Document categories (configuration)
// ---------------------------------------------------------------------------

export const SELF_SERVICE_VISIBILITIES = ['HIDDEN', 'VISIBLE'] as const;
export const selfServiceVisibilitySchema = z.enum(SELF_SERVICE_VISIBILITIES);
export type SelfServiceVisibility = z.infer<typeof selfServiceVisibilitySchema>;

export const documentCategorySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    /** Restricted: organization-wide `documents.read_restricted` only (P23). */
    restricted: z.boolean(),
    /** Whether the Person may see their own documents of this category (`/me/documents`). */
    selfServiceVisibility: selfServiceVisibilitySchema,
    /** Whether program and supervisor readers may see PERSON-level documents of it. */
    programVisible: z.boolean(),
    requiresExpiry: z.boolean(),
    status: recordStatusSchema,
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type DocumentCategory = z.infer<typeof documentCategorySchema>;

export const documentCategoryListResponseSchema = z
  .object({ items: z.array(documentCategorySchema), ...pageFields })
  .strict();
export type DocumentCategoryListResponse = z.infer<typeof documentCategoryListResponseSchema>;

const noProgramForRestricted = (b: { restricted?: boolean; programVisible?: boolean }) =>
  !(b.restricted === true && b.programVisible === true);
const RESTRICTED_PROGRAM = {
  message: 'a restricted category cannot be visible to program or supervisor readers',
  path: ['programVisible'],
};

/**
 * Create a category. Defaults are the least permissive: not program-visible, and hidden from
 * self-service (P23; for a restricted category self-visibility must be chosen explicitly).
 */
export const createDocumentCategoryRequestSchema = z
  .object({
    name,
    description: description.optional(),
    restricted: z.boolean().default(false),
    selfServiceVisibility: selfServiceVisibilitySchema.default('HIDDEN'),
    programVisible: z.boolean().default(false),
    requiresExpiry: z.boolean().default(false),
  })
  .strict()
  .refine(noProgramForRestricted, RESTRICTED_PROGRAM);
export type CreateDocumentCategoryRequest = z.infer<typeof createDocumentCategoryRequestSchema>;

/** Every change names a reason: it can change who sees existing documents. */
export const updateDocumentCategoryRequestSchema = z
  .object({
    version,
    reason,
    name: name.optional(),
    description: description.nullable().optional(),
    restricted: z.boolean().optional(),
    selfServiceVisibility: selfServiceVisibilitySchema.optional(),
    programVisible: z.boolean().optional(),
    requiresExpiry: z.boolean().optional(),
  })
  .strict()
  .refine(
    (b) => Object.keys(b).some((k) => k !== 'version' && k !== 'reason'),
    'must change at least one field',
  );
export type UpdateDocumentCategoryRequest = z.infer<typeof updateDocumentCategoryRequestSchema>;

// ---------------------------------------------------------------------------
// Qualification types (configuration)
// ---------------------------------------------------------------------------

export const qualificationTypeSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    /** Suggested validity from the issue date, when the record names no expiry. */
    defaultValidityMonths: z.number().int().nullable(),
    requiresExpiry: z.boolean(),
    status: recordStatusSchema,
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type QualificationType = z.infer<typeof qualificationTypeSchema>;

export const qualificationTypeListResponseSchema = z
  .object({ items: z.array(qualificationTypeSchema), ...pageFields })
  .strict();
export type QualificationTypeListResponse = z.infer<typeof qualificationTypeListResponseSchema>;

const validityMonths = z.number().int().min(1).max(600);

export const createQualificationTypeRequestSchema = z
  .object({
    name,
    description: description.optional(),
    defaultValidityMonths: validityMonths.optional(),
    requiresExpiry: z.boolean().default(false),
  })
  .strict();
export type CreateQualificationTypeRequest = z.infer<typeof createQualificationTypeRequestSchema>;

export const updateQualificationTypeRequestSchema = z
  .object({
    version,
    name: name.optional(),
    description: description.nullable().optional(),
    defaultValidityMonths: validityMonths.nullable().optional(),
    requiresExpiry: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== 'version'), 'must change at least one field');
export type UpdateQualificationTypeRequest = z.infer<typeof updateQualificationTypeRequestSchema>;

// ---------------------------------------------------------------------------
// Eligibility requirements (configuration; effective-dated, ended rather than deactivated)
// ---------------------------------------------------------------------------

export const REQUIREMENT_PHASES = ['UPCOMING', 'CURRENT', 'ENDED'] as const;

/**
 * Batch 3.4A (R11.2, S34): how scheduling treats a requirement the holder does not meet.
 * `UNCLASSIFIED` exists only for requirements created before the 3.4A migration (treated as
 * blocking, with an explained reason, once enforcement is active); the API never accepts it.
 */
export const REQUIREMENT_ENFORCEMENTS = ['UNCLASSIFIED', 'BLOCKING', 'ADVISORY'] as const;
export const requirementEnforcementSchema = z.enum(REQUIREMENT_ENFORCEMENTS);
export type RequirementEnforcement = z.infer<typeof requirementEnforcementSchema>;
export const CLASSIFIED_ENFORCEMENTS = ['BLOCKING', 'ADVISORY'] as const;
export const classifiedEnforcementSchema = z.enum(CLASSIFIED_ENFORCEMENTS);

export const eligibilityRequirementSchema = z
  .object({
    id: z.uuid(),
    qualificationType: z
      .object({ id: z.uuid(), name: z.string(), status: recordStatusSchema })
      .strict(),
    program: z.object({ id: z.uuid(), name: z.string() }).strict().nullable(),
    position: z.object({ id: z.uuid(), title: z.string() }).strict().nullable(),
    engagementKind: engagementKindSchema.nullable(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: z.enum(REQUIREMENT_PHASES),
    /** Batch 3.4A: changed only through `POST …/:id/classify` (audited, S43). */
    enforcement: requirementEnforcementSchema,
    note: z.string().nullable(),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type EligibilityRequirement = z.infer<typeof eligibilityRequirementSchema>;

export const eligibilityRequirementListQuerySchema = z
  .object({
    qualificationTypeId: z.uuid().optional(),
    programId: z.uuid().optional(),
    positionId: z.uuid().optional(),
    phase: z.enum(REQUIREMENT_PHASES).optional(),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, 100, 25),
  })
  .strict();
export type EligibilityRequirementListQuery = z.infer<typeof eligibilityRequirementListQuerySchema>;

export const eligibilityRequirementListResponseSchema = z
  .object({ items: z.array(eligibilityRequirementSchema), ...pageFields })
  .strict();
export type EligibilityRequirementListResponse = z.infer<
  typeof eligibilityRequirementListResponseSchema
>;

/**
 * A requirement applies to assignments matching EVERY named dimension (program, position,
 * engagement kind); a dimension left out matches any value.
 */
export const createEligibilityRequirementRequestSchema = z
  .object({
    qualificationTypeId: z.uuid(),
    programId: z.uuid().optional(),
    positionId: z.uuid().optional(),
    engagementKind: engagementKindSchema.optional(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.optional(),
    /** Batch 3.4A (R11.5): an explicit choice; there is no default and `UNCLASSIFIED` is refused. */
    enforcement: classifiedEnforcementSchema,
    note: note.optional(),
  })
  .strict()
  .refine((b) => !b.endDate || b.endDate >= b.startDate, {
    message: 'must not be before the start date',
    path: ['endDate'],
  });
export type CreateEligibilityRequirementRequest = z.infer<
  typeof createEligibilityRequirementRequestSchema
>;

/** End a requirement (never deactivated or deleted). */
export const endEligibilityRequirementRequestSchema = z
  .object({ version, endDate: calendarDateSchema, reason })
  .strict();
export type EndEligibilityRequirementRequest = z.infer<
  typeof endEligibilityRequirementRequestSchema
>;

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/** Malware scanning is not implemented (P30): every version is `NOT_SCANNED`. */
export const SCAN_STATUSES = ['NOT_SCANNED', 'PENDING', 'CLEAN', 'INFECTED', 'FAILED'] as const;
export const scanStatusSchema = z.enum(SCAN_STATUSES);
export type ScanStatus = z.infer<typeof scanStatusSchema>;

export const VERIFICATION_DECISIONS = ['VERIFIED', 'REJECTED', 'REVOKED'] as const;
export const verificationDecisionSchema = z.enum(VERIFICATION_DECISIONS);
export type VerificationDecision = z.infer<typeof verificationDecisionSchema>;

export const VERIFICATION_METHODS = [
  'ORIGINAL_SIGHTED',
  'COPY_REVIEWED',
  'ISSUER_CONFIRMED',
  'DIGITAL_CHECK',
  'OTHER',
] as const;
export const verificationMethodSchema = z.enum(VERIFICATION_METHODS);
export type VerificationMethod = z.infer<typeof verificationMethodSchema>;

/** Expiry relative to the organization's date today (EXPIRING_SOON: within 30 days). */
export const EXPIRY_STATES = ['NONE', 'VALID', 'EXPIRING_SOON', 'EXPIRED'] as const;
export const expiryStateSchema = z.enum(EXPIRY_STATES);
export type ExpiryState = z.infer<typeof expiryStateSchema>;
export const EXPIRING_SOON_DAYS = 30;

export const documentVerificationSchema = z
  .object({
    id: z.uuid(),
    decision: verificationDecisionSchema,
    method: verificationMethodSchema,
    note: z.string().nullable(),
    decidedById: z.uuid(),
    decidedAt: isoDateTime,
  })
  .strict();
export type DocumentVerification = z.infer<typeof documentVerificationSchema>;

export const documentVersionSchema = z
  .object({
    id: z.uuid(),
    documentId: z.uuid(),
    versionNumber: z.number().int().min(1),
    mediaType: documentMediaTypeSchema,
    sizeBytes: z.number().int().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** Sanitized; used only for the download's file name. */
    filename: z.string(),
    issuedOn: calendarDateSchema.nullable(),
    expiresOn: calendarDateSchema.nullable(),
    expiryState: expiryStateSchema,
    scanStatus: scanStatusSchema,
    uploadedById: z.uuid(),
    uploadedAt: isoDateTime,
    /** The latest decision for this exact version, if any. */
    verification: documentVerificationSchema.nullable(),
  })
  .strict();
export type DocumentVersion = z.infer<typeof documentVersionSchema>;

export const workforceDocumentSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    category: z.object({ id: z.uuid(), name: z.string(), restricted: z.boolean() }).strict(),
    assignmentId: z.uuid().nullable(),
    title: z.string(),
    status: archiveStatusSchema,
    currentVersion: documentVersionSchema,
    versionCount: z.number().int().min(1),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    archivedAt: isoDateTime.nullable(),
  })
  .strict();
export type WorkforceDocument = z.infer<typeof workforceDocumentSchema>;

export const documentListQuerySchema = z
  .object({
    status: archiveStatusSchema.optional(),
    categoryId: z.uuid().optional(),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, 100, 25),
  })
  .strict();
export type DocumentListQuery = z.infer<typeof documentListQuerySchema>;

export const documentListResponseSchema = z
  .object({ items: z.array(workforceDocumentSchema), ...pageFields })
  .strict();
export type DocumentListResponse = z.infer<typeof documentListResponseSchema>;

/**
 * The `metadata` part of `POST /people/:id/documents` (multipart/form-data), as a JSON string.
 * The `file` part carries the bytes.
 */
export const uploadDocumentMetadataSchema = z
  .object({
    categoryId: z.uuid(),
    title,
    assignmentId: z.uuid().optional(),
    issuedOn: calendarDateSchema.optional(),
    expiresOn: calendarDateSchema.optional(),
  })
  .strict()
  .refine(expiryOrder, EXPIRY_ORDER);
export type UploadDocumentMetadata = z.infer<typeof uploadDocumentMetadataSchema>;

/** The `metadata` part of `POST /documents/:id/versions`. `version` is the document's. */
export const uploadVersionMetadataSchema = z
  .object({
    version,
    issuedOn: calendarDateSchema.optional(),
    expiresOn: calendarDateSchema.optional(),
  })
  .strict()
  .refine(expiryOrder, EXPIRY_ORDER);
export type UploadVersionMetadata = z.infer<typeof uploadVersionMetadataSchema>;

export const documentVersionListQuerySchema = z
  .object({
    cursor: z.string().min(1).max(200).optional(),
    limit: queryInt(1, 100, 25),
  })
  .strict();
export type DocumentVersionListQuery = z.infer<typeof documentVersionListQuerySchema>;

export const documentVersionListResponseSchema = z
  .object({
    items: z.array(documentVersionSchema.extend({ history: z.array(documentVerificationSchema) })),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type DocumentVersionListResponse = z.infer<typeof documentVersionListResponseSchema>;

/** A note is required unless the decision is `VERIFIED`. */
export const verifyDocumentRequestSchema = z
  .object({
    decision: verificationDecisionSchema,
    method: verificationMethodSchema,
    note: note.optional(),
  })
  .strict()
  .refine((b) => b.decision === 'VERIFIED' || b.note !== undefined, {
    message: 'is required unless the decision is VERIFIED',
    path: ['note'],
  });
export type VerifyDocumentRequest = z.infer<typeof verifyDocumentRequestSchema>;

export const expiringDocumentsQuerySchema = z
  .object({
    withinDays: queryInt(1, 180, 30),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, 100, 25),
  })
  .strict();
export type ExpiringDocumentsQuery = z.infer<typeof expiringDocumentsQuerySchema>;

export const expiringDocumentSchema = z
  .object({
    /** A document's current version, or a qualification's current record. */
    kind: z.enum(['document', 'qualification']),
    /** The document or qualification id. */
    id: z.uuid(),
    /** The expiring document version (documents only). */
    versionId: z.uuid().nullable(),
    person: z.object({ id: z.uuid(), displayName: z.string() }).strict(),
    /** Document title, or the qualification type's name. */
    title: z.string(),
    category: z
      .object({ id: z.uuid(), name: z.string(), restricted: z.boolean() })
      .strict()
      .nullable(),
    expiresOn: calendarDateSchema,
    daysRemaining: z.number().int().min(0),
  })
  .strict();
export type ExpiringDocument = z.infer<typeof expiringDocumentSchema>;

export const expiringDocumentsResponseSchema = z
  .object({
    asOf: calendarDateSchema,
    withinDays: z.number().int(),
    items: z.array(expiringDocumentSchema),
    ...pageFields,
  })
  .strict();
export type ExpiringDocumentsResponse = z.infer<typeof expiringDocumentsResponseSchema>;

/** `GET /me/documents`: own documents of self-visible categories; no reviewer details. */
export const myDocumentSchema = z
  .object({
    id: z.uuid(),
    category: z.object({ id: z.uuid(), name: z.string() }).strict(),
    title: z.string(),
    currentVersion: z
      .object({
        id: z.uuid(),
        versionNumber: z.number().int(),
        mediaType: documentMediaTypeSchema,
        sizeBytes: z.number().int(),
        filename: z.string(),
        issuedOn: calendarDateSchema.nullable(),
        expiresOn: calendarDateSchema.nullable(),
        expiryState: expiryStateSchema,
        uploadedAt: isoDateTime,
        verificationDecision: verificationDecisionSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type MyDocument = z.infer<typeof myDocumentSchema>;

export const myDocumentListResponseSchema = z.object({ items: z.array(myDocumentSchema) }).strict();
export type MyDocumentListResponse = z.infer<typeof myDocumentListResponseSchema>;

// ---------------------------------------------------------------------------
// Qualifications
// ---------------------------------------------------------------------------

export const qualificationVerificationSchema = z
  .object({
    id: z.uuid(),
    /** The exact qualification version decided. */
    qualificationVersion: z.number().int().min(1),
    decision: verificationDecisionSchema,
    method: verificationMethodSchema,
    /** Exact document versions relied on (the same Person's). */
    evidenceVersionIds: z.array(z.uuid()),
    /** The expiry recorded on the decided version, at decision time. */
    expiresOnAtDecision: calendarDateSchema.nullable(),
    note: z.string().nullable(),
    decidedById: z.uuid(),
    decidedAt: isoDateTime,
  })
  .strict();
export type QualificationVerification = z.infer<typeof qualificationVerificationSchema>;

export const personQualificationSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    qualificationType: z
      .object({ id: z.uuid(), name: z.string(), status: recordStatusSchema })
      .strict(),
    issuer: z.string().nullable(),
    issuedOn: calendarDateSchema.nullable(),
    expiresOn: calendarDateSchema.nullable(),
    expiryState: expiryStateSchema,
    status: archiveStatusSchema,
    version: z.number().int(),
    createdById: z.uuid(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    archivedAt: isoDateTime.nullable(),
    /** The latest decision for the CURRENT version (a correction needs a fresh one). */
    currentVerification: qualificationVerificationSchema.nullable(),
    /** Every decision, newest first, on any version. */
    verifications: z.array(qualificationVerificationSchema),
  })
  .strict();
export type PersonQualification = z.infer<typeof personQualificationSchema>;

export const qualificationListQuerySchema = z
  .object({ status: archiveStatusSchema.optional() })
  .strict();
export type QualificationListQuery = z.infer<typeof qualificationListQuerySchema>;

export const qualificationListResponseSchema = z
  .object({ items: z.array(personQualificationSchema) })
  .strict();
export type QualificationListResponse = z.infer<typeof qualificationListResponseSchema>;

const issuer = z.string().trim().min(1).max(200);

export const createQualificationRequestSchema = z
  .object({
    qualificationTypeId: z.uuid(),
    issuer: issuer.optional(),
    issuedOn: calendarDateSchema.optional(),
    expiresOn: calendarDateSchema.optional(),
  })
  .strict()
  .refine(expiryOrder, EXPIRY_ORDER);
export type CreateQualificationRequest = z.infer<typeof createQualificationRequestSchema>;

/** A correction: bumps the version; earlier decisions stay attached to earlier versions. */
export const updateQualificationRequestSchema = z
  .object({
    version,
    reason,
    issuer: issuer.nullable().optional(),
    issuedOn: calendarDateSchema.nullable().optional(),
    expiresOn: calendarDateSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (b) => Object.keys(b).some((k) => k !== 'version' && k !== 'reason'),
    'must change at least one field',
  );
export type UpdateQualificationRequest = z.infer<typeof updateQualificationRequestSchema>;

export const verifyQualificationRequestSchema = z
  .object({
    qualificationVersion: z.number().int().min(1),
    decision: verificationDecisionSchema,
    method: verificationMethodSchema,
    evidenceVersionIds: z
      .array(z.uuid())
      .max(10)
      .refine((ids) => new Set(ids).size === ids.length, 'must not repeat a version')
      .default([]),
    note: note.optional(),
  })
  .strict()
  .refine((b) => b.decision === 'VERIFIED' || b.note !== undefined, {
    message: 'is required unless the decision is VERIFIED',
    path: ['note'],
  });
export type VerifyQualificationRequest = z.infer<typeof verifyQualificationRequestSchema>;

// ---------------------------------------------------------------------------
// Eligibility (derived, display only)
// ---------------------------------------------------------------------------

export const ELIGIBILITY_STATES = [
  'MET',
  'EXPIRING_SOON',
  'UNVERIFIED',
  'EXPIRED',
  'MISSING',
] as const;
export const eligibilityStateSchema = z.enum(ELIGIBILITY_STATES);
export type EligibilityState = z.infer<typeof eligibilityStateSchema>;

/** EXPIRING_SOON: a verified qualification expiring within this many days. */
export const ELIGIBILITY_EXPIRING_DAYS = 30;

export const eligibilityItemSchema = z
  .object({
    requirementId: z.uuid(),
    qualificationType: z.object({ id: z.uuid(), name: z.string() }).strict(),
    /** The visible current or upcoming assignments the requirement applies to. */
    assignmentIds: z.array(z.uuid()),
    state: eligibilityStateSchema,
    /** The qualification that decides the state, if any. */
    qualificationId: z.uuid().nullable(),
    /** The decision behind MET or EXPIRING_SOON (or an expired verified record). */
    verificationId: z.uuid().nullable(),
    expiresOn: calendarDateSchema.nullable(),
  })
  .strict();
export type EligibilityItem = z.infer<typeof eligibilityItemSchema>;

export const eligibilityResponseSchema = z
  .object({
    personId: z.uuid(),
    asOf: calendarDateSchema,
    /** Display only: Phase 2 makes no eligibility decisions (P44). */
    derived: z.literal(true),
    items: z.array(eligibilityItemSchema),
  })
  .strict();
export type EligibilityResponse = z.infer<typeof eligibilityResponseSchema>;

// ---------------------------------------------------------------------------
// Picker options (Batch 2.11): ACTIVE categories and qualification types, minimal fields
// ---------------------------------------------------------------------------

/**
 * `GET /organization/document-options` (Batch 2.11): the active categories and qualification
 * types, for upload and qualification forms. Open to organization-wide `organization.read`
 * or `documents.manage` at any scope (program-scoped managers cannot read the configuration
 * pages). Names and form rules only: no descriptions, counts or documents.
 */
export const documentOptionsResponseSchema = z
  .object({
    categories: z.array(
      z
        .object({
          id: z.uuid(),
          name: z.string(),
          restricted: z.boolean(),
          programVisible: z.boolean(),
          requiresExpiry: z.boolean(),
        })
        .strict(),
    ),
    qualificationTypes: z.array(
      z
        .object({
          id: z.uuid(),
          name: z.string(),
          requiresExpiry: z.boolean(),
          defaultValidityMonths: z.number().int().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type DocumentOptionsResponse = z.infer<typeof documentOptionsResponseSchema>;
