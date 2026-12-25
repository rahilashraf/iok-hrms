import { z } from 'zod';
import { employeeIdSchema } from './kiosk.js';
import { calendarDateSchema } from './organization.js';
import { userStatusSchema } from './users.js';
import { engagementKindSchema, engagementSchema, personAssignmentSummarySchema } from './work.js';

/**
 * People (Phase 2, Batch 2.3). Design: `docs/phase-2/ARCHITECTURE.md` §4,
 * `docs/phase-2/API-CONTRACTS.md` §3, decisions P7, P8, P9, P12b, P13, P31, P32, P39.
 *
 * Information tiers (ARCHITECTURE §4.3). **No response mixes tiers**:
 * - tier 1 (`workforce.read`): names, record status, work contacts;
 * - tier 2 (`workforce.read_protected`, its own endpoint, reads audited): date of birth, age
 *   verification, personal contacts, emergency contacts;
 * - tier 3: every response about an age-protected Person (minor OR unknown age) also needs
 *   `workforce.read_minors`; otherwise the Person is hidden (`404`).
 *
 * Not collected in Phase 2 (decision P9): SIN, home or residential address, banking details,
 * medical or health information, photographs. No schema here has such a field.
 *
 * Every request schema is strict. Deferred by design (documented in BATCH-2.3-NOTES.md):
 * directory filters that need engagements, assignments, accounts or supervision (Batches
 * 2.4, 2.5, 2.7), and `GET /me/person*` (needs the account link of Batch 2.5).
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const PEOPLE_ROUTES = {
  people: '/people',
  person: (id: string) => `/people/${id}`,
  ageClassification: (id: string) => `/people/${id}/age-classification`,
  deactivate: (id: string) => `/people/${id}/deactivate`,
  reactivate: (id: string) => `/people/${id}/reactivate`,
  protectedDetails: (id: string) => `/people/${id}/protected-details`,
  contacts: (id: string) => `/people/${id}/contacts`,
  contact: (id: string, contactId: string) => `/people/${id}/contacts/${contactId}`,
  archiveContact: (id: string, contactId: string) => `/people/${id}/contacts/${contactId}/archive`,
  emergencyContacts: (id: string) => `/people/${id}/emergency-contacts`,
  emergencyContact: (id: string, contactId: string) =>
    `/people/${id}/emergency-contacts/${contactId}`,
  archiveEmergencyContact: (id: string, contactId: string) =>
    `/people/${id}/emergency-contacts/${contactId}/archive`,
  history: (id: string) => `/people/${id}/history`,
} as const;

export const AGE_CATEGORIES = ['KNOWN_ADULT', 'KNOWN_MINOR', 'UNKNOWN'] as const;
export const ageCategorySchema = z.enum(AGE_CATEGORIES);
export type AgeCategory = z.infer<typeof ageCategorySchema>;

/** Ontario age of majority (decision P7). */
export const AGE_OF_MAJORITY = 18;

export const PERSON_STATUSES = ['ACTIVE', 'INACTIVE', 'MERGED'] as const;
export const personStatusSchema = z.enum(PERSON_STATUSES);
export type PersonStatus = z.infer<typeof personStatusSchema>;

export const AGE_VERIFICATION_STATUSES = ['UNVERIFIED', 'VERIFIED'] as const;
export const AGE_VERIFICATION_METHODS = ['DOCUMENT_SIGHTED', 'DECLARATION', 'OTHER'] as const;
export const ageVerificationMethodSchema = z.enum(AGE_VERIFICATION_METHODS);

export const CONTACT_KINDS = ['EMAIL', 'PHONE'] as const;
export const contactKindSchema = z.enum(CONTACT_KINDS);
export type ContactKind = z.infer<typeof contactKindSchema>;

/** WORK contacts are tier 1; PERSONAL contacts are tier 2. */
export const CONTACT_PURPOSES = ['WORK', 'PERSONAL'] as const;
export const contactPurposeSchema = z.enum(CONTACT_PURPOSES);
export type ContactPurpose = z.infer<typeof contactPurposeSchema>;

export const ARCHIVE_STATUSES = ['ACTIVE', 'ARCHIVED'] as const;

// ---------------------------------------------------------------------------
// Normalization (shared by the API and its tests)
// ---------------------------------------------------------------------------

/** Lower-cased, trimmed email address, or null when it is not a plausible address. */
export function normalizeEmail(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (value.length > 320) return null;
  return z.email().safeParse(value).success ? value : null;
}

/**
 * E.164 phone number (`+15195550123`), or null. Accepts spaces, dots, dashes and brackets.
 * Without a leading `+`, a 10-digit number (or 11 digits starting with 1) is read as a
 * North American number (+1). Extensions and letters are refused.
 */
export function normalizePhone(raw: string): string | null {
  const value = raw.trim();
  if (!/^\+?[0-9 ().-]{7,25}$/.test(value)) return null;
  const digits = value.replace(/\D/g, '');
  if (value.startsWith('+')) return /^[1-9][0-9]{7,14}$/.test(digits) ? `+${digits}` : null;
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return /^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(national) ? `+1${national}` : null;
}

/** The name shown everywhere: the preferred name, else the legal names. */
export function personDisplayName(person: {
  legalGivenNames: string;
  legalFamilyName: string | null;
  preferredName: string | null;
}): string {
  return (
    person.preferredName ??
    [person.legalGivenNames, person.legalFamilyName].filter((part) => part !== null).join(' ')
  );
}

// ---------------------------------------------------------------------------
// Field rules
// ---------------------------------------------------------------------------

const isoDateTime = z.iso.datetime({ offset: true });
const version = z.number().int().min(1);
/** An administrative reason (redacted like every audit reason). */
const reason = z.string().trim().min(1).max(1000);
const personName = z.string().trim().min(1).max(200).regex(/\p{L}/u, 'must contain a letter');

const emailValue = z
  .string()
  .max(320)
  .transform((value, ctx) => {
    const normalized = normalizeEmail(value);
    if (normalized === null) {
      ctx.addIssue({ code: 'custom', message: 'must be a valid email address' });
      return z.NEVER;
    }
    return normalized;
  });

const phoneValue = z
  .string()
  .max(32)
  .transform((value, ctx) => {
    const normalized = normalizePhone(value);
    if (normalized === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'must be a phone number in international (+…) or North American format',
      });
      return z.NEVER;
    }
    return normalized;
  });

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

const pageFields = {
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  total: z.number().int().min(0),
};

// ---------------------------------------------------------------------------
// Tier 1: directory and profile (workforce.read)
// ---------------------------------------------------------------------------

/** A WORK contact point (tier 1). */
export const workContactSchema = z
  .object({
    id: z.uuid(),
    kind: contactKindSchema,
    value: z.string(),
    isPrimary: z.boolean(),
    version,
  })
  .strict();
export type WorkContact = z.infer<typeof workContactSchema>;

/** One directory row. `total` counts only the rows the caller may see. */
export const personSummarySchema = z
  .object({
    id: z.uuid(),
    displayName: z.string(),
    status: personStatusSchema,
    /**
     * The permanent employee ID (ID-1: the attendance number), or null for a profile created
     * before employee IDs that still needs one (EMPLOYEE-ID.md, remediation). Not secret.
     */
    employeeId: z.string().nullable(),
    primaryWorkEmail: z.string().nullable(),
    /** Current and upcoming non-cancelled assignments (Batch 2.4; narrowed from Batch 2.8). */
    assignments: z.array(personAssignmentSummarySchema),
    /** Whether a User account is linked (Batch 2.5). No account detail in the directory. */
    hasAccount: z.boolean(),
  })
  .strict();
export type PersonSummary = z.infer<typeof personSummarySchema>;

export const PEOPLE_PAGE_SIZE_MAX = 100;
export const PERSON_SORT_FIELDS = ['name', 'createdAt'] as const;

/**
 * `GET /people`. Available in Batch 2.3: `q` (part of a name, or a work email; an exact employee ID,
 * leading zeros ignored, ID-1), `status`
 * (default ACTIVE), `sort`, `order`, `page`, `pageSize`; from Batch 2.4 also `programId`,
 * `positionId`, `workLocationId` and `engagementKind`; from Batch 2.5 `hasAccount`.
 * from Batch 2.7 `supervisedByMe=true`: Persons the caller's own linked Person currently supervises
 * (generally, or through one of their assignments); without a linked Person it matches nothing.
 */
export const personListQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(100).optional(),
    status: personStatusSchema.default('ACTIVE'),
    /** Batch 2.4: Persons with a current or upcoming non-cancelled assignment matching these. */
    programId: z.uuid().optional(),
    positionId: z.uuid().optional(),
    workLocationId: z.uuid().optional(),
    /** Batch 2.4: Persons with a current or upcoming non-cancelled engagement of this kind. */
    engagementKind: engagementKindSchema.optional(),
    /** Batch 2.5: Persons with (`true`) or without (`false`) a linked account. */
    hasAccount: z.enum(['true', 'false']).optional(),
    /** Persons with (`true`) or without (`false`) an employee ID (remediation, EMPLOYEE-ID.md). */
    hasEmployeeId: z.enum(['true', 'false']).optional(),
    /** Batch 2.7: Persons the caller's own linked Person currently supervises. */
    supervisedByMe: z.enum(['true', 'false']).optional(),
    sort: z.enum(PERSON_SORT_FIELDS).default('name'),
    order: z.enum(['asc', 'desc']).default('asc'),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, PEOPLE_PAGE_SIZE_MAX, 25),
  })
  .strict();
export type PersonListQuery = z.infer<typeof personListQuerySchema>;

export const personListResponseSchema = z
  .object({ items: z.array(personSummarySchema), ...pageFields })
  .strict();
export type PersonListResponse = z.infer<typeof personListResponseSchema>;

/**
 * `GET /people/:id` (tier 1). `ageCategory` and `ageProtected` are present only for callers
 * holding `workforce.read_minors` (organization-wide); otherwise they are omitted.
 * `account` (Batch 2.5): `hasAccount` for every reader; `user` only for callers holding
 * `users.read` organization-wide (omitted otherwise, and when no account is linked).
 */
export const personDetailSchema = z
  .object({
    id: z.uuid(),
    legalGivenNames: z.string(),
    legalFamilyName: z.string().nullable(),
    preferredName: z.string().nullable(),
    displayName: z.string(),
    status: personStatusSchema,
    /** The permanent employee ID, or null while one still needs to be assigned (remediation). */
    employeeId: z.string().nullable(),
    ageCategory: ageCategorySchema.optional(),
    ageProtected: z.boolean().optional(),
    workContacts: z.array(workContactSchema),
    /** Non-cancelled engagements with their non-cancelled assignments (Batch 2.4). */
    engagements: z.array(engagementSchema),
    account: z
      .object({
        hasAccount: z.boolean(),
        user: z
          .object({ id: z.uuid(), displayName: z.string(), status: userStatusSchema })
          .strict()
          .optional(),
      })
      .strict(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
  })
  .strict();
export type PersonDetail = z.infer<typeof personDetailSchema>;

/**
 * `POST /people` (`workforce.manage`, organization-wide). `ageCategory` is required, with no
 * default (P39). No account is needed. A resubmission after `409 POSSIBLE_DUPLICATE` carries
 * the single-use confirmation token and a reason (recorded as a duplicate review).
 */
export const createPersonRequestSchema = z
  .object({
    legalGivenNames: personName,
    legalFamilyName: personName.optional(),
    preferredName: personName.optional(),
    ageCategory: ageCategorySchema,
    /**
     * ID-3, ID-5: the permanent employee ID, chosen by the administrator creating the profile
     * (5-10 digits, not all zeros, as entered). Reserved in the same transaction as the profile.
     */
    employeeId: employeeIdSchema,
    workEmail: emailValue.optional(),
    workPhone: phoneValue.optional(),
    duplicateConfirmationToken: z.string().min(1).max(2000).optional(),
    duplicateConfirmationReason: reason.optional(),
  })
  .strict()
  .refine(
    (b) =>
      (b.duplicateConfirmationToken === undefined) ===
      (b.duplicateConfirmationReason === undefined),
    {
      message: 'a duplicate confirmation needs both the token and a reason',
      path: ['duplicateConfirmationReason'],
    },
  );
export type CreatePersonRequest = z.infer<typeof createPersonRequestSchema>;

/**
 * `201` response. `person` is null when the new Person is age-protected and the creator does
 * not hold `workforce.read_minors`: the record then leaves the creator's view (design §3), and
 * no name is echoed (or stored for idempotent replay).
 */
export const personCreatedResponseSchema = z
  .object({ id: z.uuid(), person: personDetailSchema.nullable() })
  .strict();
export type PersonCreatedResponse = z.infer<typeof personCreatedResponseSchema>;

const hasChange = (body: Record<string, unknown>) =>
  Object.keys(body).some(
    (key) => key !== 'version' && key !== 'reason' && key !== 'slotResolution',
  );

/**
 * `PATCH /people/:id`: names only. A legal-name change requires a reason. The age category
 * never changes here (only through age reclassification).
 */
export const updatePersonRequestSchema = z
  .object({
    version,
    legalGivenNames: personName.optional(),
    legalFamilyName: personName.nullable().optional(),
    preferredName: personName.nullable().optional(),
    reason: reason.optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['legalGivenNames'] })
  .refine(
    (b) =>
      (b.legalGivenNames === undefined && b.legalFamilyName === undefined) ||
      b.reason !== undefined,
    { message: 'a legal-name change needs a reason', path: ['reason'] },
  );
export type UpdatePersonRequest = z.infer<typeof updatePersonRequestSchema>;

/** `POST /people/:id/age-classification` (`workforce.manage` + `workforce.read_minors`). */
/**
 * Batch 3.1B, owner decision RM3-A: how an age correction that makes a Person protected
 * resolves the Person's future program-managed Salah slots in the same transaction.
 * `CLASSIFY_ORGANIZATION` classifies those slots as organization-managed (audited). Without it
 * such a correction is refused with `409 SLOT_CLASSIFICATION_REQUIRED` and nothing changes.
 */
export const SLOT_RESOLUTIONS = ['CLASSIFY_ORGANIZATION'] as const;
export const slotResolutionSchema = z.enum(SLOT_RESOLUTIONS);
export type SlotResolution = z.infer<typeof slotResolutionSchema>;

export const ageReclassificationRequestSchema = z
  .object({
    version,
    ageCategory: ageCategorySchema,
    reason,
    slotResolution: slotResolutionSchema.optional(),
  })
  .strict();
export type AgeReclassificationRequest = z.infer<typeof ageReclassificationRequestSchema>;

/** Deactivate or reactivate. */
export const personLifecycleRequestSchema = z.object({ version, reason }).strict();
export type PersonLifecycleRequest = z.infer<typeof personLifecycleRequestSchema>;

/**
 * `POST /people/:id/employee-id` (Owner decisions ID-2, ID-3, ID-5; EMPLOYEE-ID.md). The ID is
 * always chosen by a person (never generated). A Person without one (a profile created before
 * employee IDs) gets it from anyone who may create workforce profiles; correcting an existing ID
 * is Owner-only, and the previous ID is retired permanently. `version` is the Person's version;
 * the reason is recorded in the audit log and the profile history.
 */
export const setEmployeeIdRequestSchema = z
  .object({ employeeId: employeeIdSchema, version, reason })
  .strict();
export type SetEmployeeIdRequest = z.infer<typeof setEmployeeIdRequestSchema>;

/**
 * Lifecycle response. `warnings` contains `linked_account_active` when a Person is deactivated
 * while linked to an account that is not deactivated (Batch 2.5); the account is not changed.
 */
export const personLifecycleResponseSchema = z
  .object({ person: personDetailSchema, warnings: z.array(z.enum(['linked_account_active'])) })
  .strict();
export type PersonLifecycleResponse = z.infer<typeof personLifecycleResponseSchema>;

// ---------------------------------------------------------------------------
// Tier 2: protected details (workforce.read_protected; reads audited)
// ---------------------------------------------------------------------------

/** A PERSONAL contact point (tier 2). */
export const personalContactSchema = workContactSchema;
export type PersonalContact = z.infer<typeof personalContactSchema>;

/** An emergency contact (tier 2, third-party data; decision P8). */
export const emergencyContactSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    relationship: z.string().nullable(),
    phone: z.string(),
    priority: z.number().int().min(1).max(9),
    version,
  })
  .strict();
export type EmergencyContact = z.infer<typeof emergencyContactSchema>;

/**
 * `GET`/`PUT /people/:id/protected-details`. `effectiveAge` is the result of the shared
 * age-protection predicate (`ageConflict`: a recorded date of birth contradicts the category;
 * the protective answer wins).
 */
export const protectedDetailsSchema = z
  .object({
    personId: z.uuid(),
    dateOfBirth: calendarDateSchema.nullable(),
    ageVerification: z
      .object({
        status: z.enum(AGE_VERIFICATION_STATUSES),
        method: ageVerificationMethodSchema.nullable(),
        verifiedAt: isoDateTime.nullable(),
        verifiedBy: z.object({ id: z.uuid() }).strict().nullable(),
      })
      .strict(),
    effectiveAge: z
      .object({
        ageCategory: ageCategorySchema,
        ageProtected: z.boolean(),
        ageConflict: z.boolean(),
      })
      .strict(),
    personalContacts: z.array(personalContactSchema),
    emergencyContacts: z.array(emergencyContactSchema),
    version,
  })
  .strict();
export type ProtectedDetails = z.infer<typeof protectedDetailsSchema>;

/**
 * `PUT /people/:id/protected-details`. `dateOfBirth`: omitted = unchanged, null = cleared
 * (1900-01-01 to today). Changing the effective age status needs `workforce.read_minors`.
 */
export const updateProtectedDetailsRequestSchema = z
  .object({
    version,
    dateOfBirth: calendarDateSchema.nullable().optional(),
    ageVerification: z
      .object({
        status: z.enum(AGE_VERIFICATION_STATUSES),
        method: ageVerificationMethodSchema.optional(),
      })
      .strict()
      .refine((v) => (v.status === 'VERIFIED') === (v.method !== undefined), {
        message: 'a method is required for VERIFIED and not allowed for UNVERIFIED',
        path: ['method'],
      })
      .optional(),
    reason,
    /** Batch 3.1B RM3-A: see {@link slotResolutionSchema}. */
    slotResolution: slotResolutionSchema.optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['dateOfBirth'] });
export type UpdateProtectedDetailsRequest = z.infer<typeof updateProtectedDetailsRequestSchema>;

// ---------------------------------------------------------------------------
// Contact points and emergency contacts
// ---------------------------------------------------------------------------

/**
 * `POST /people/:id/contacts`. PERSONAL contacts also need `workforce.read_protected`.
 * The value is normalized per kind (lower-case email; E.164 phone).
 */
export const createContactRequestSchema = z
  .object({
    kind: contactKindSchema,
    purpose: contactPurposeSchema,
    value: z.string().max(320),
    isPrimary: z.boolean().default(false),
  })
  .strict()
  .transform((body, ctx) => {
    const value = body.kind === 'EMAIL' ? normalizeEmail(body.value) : normalizePhone(body.value);
    if (value === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message:
          body.kind === 'EMAIL' ? 'must be a valid email address' : 'must be a valid phone number',
      });
      return z.NEVER;
    }
    return { ...body, value };
  });
export type CreateContactRequest = z.infer<typeof createContactRequestSchema>;

/**
 * `PATCH /people/:id/contacts/:contactId`. Kind and purpose (the privacy tier) never change:
 * archive the contact and add a new one instead. The value is normalized by the API using
 * the stored kind.
 */
export const updateContactRequestSchema = z
  .object({ version, value: z.string().max(320).optional(), isPrimary: z.boolean().optional() })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['value'] });
export type UpdateContactRequest = z.infer<typeof updateContactRequestSchema>;

/** Archive a contact point or an emergency contact (kept as history). */
export const archiveContactRequestSchema = z
  .object({ version, reason: reason.optional() })
  .strict();
export type ArchiveContactRequest = z.infer<typeof archiveContactRequestSchema>;

/** A contact point as returned by the contact routes (the tier follows `purpose`). */
export const contactPointSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    kind: contactKindSchema,
    purpose: contactPurposeSchema,
    value: z.string(),
    isPrimary: z.boolean(),
    status: z.enum(ARCHIVE_STATUSES),
    version,
  })
  .strict();
export type ContactPoint = z.infer<typeof contactPointSchema>;

const emergencyName = z.string().trim().min(1).max(200);
const relationship = z.string().trim().min(1).max(100);
const priority = z.number().int().min(1).max(9);

/** `POST /people/:id/emergency-contacts` (decision P8: name, relationship, phone, priority). */
export const createEmergencyContactRequestSchema = z
  .object({
    name: emergencyName,
    relationship: relationship.optional(),
    phone: phoneValue,
    priority: priority.default(1),
  })
  .strict();
export type CreateEmergencyContactRequest = z.infer<typeof createEmergencyContactRequestSchema>;

export const updateEmergencyContactRequestSchema = z
  .object({
    version,
    name: emergencyName.optional(),
    relationship: relationship.nullable().optional(),
    phone: phoneValue.optional(),
    priority: priority.optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['name'] });
export type UpdateEmergencyContactRequest = z.infer<typeof updateEmergencyContactRequestSchema>;

/** An emergency contact as returned by its routes (tier 2). */
export const emergencyContactRecordSchema = emergencyContactSchema
  .extend({ personId: z.uuid(), status: z.enum(ARCHIVE_STATUSES) })
  .strict();
export type EmergencyContactRecord = z.infer<typeof emergencyContactRecordSchema>;

// ---------------------------------------------------------------------------
// Record history (append-only revisions)
// ---------------------------------------------------------------------------

export const REVISION_ENTITY_TYPES = [
  'person',
  'person_protected_details',
  'person_contact_point',
  'person_emergency_contact',
  'engagement',
  'assignment',
  'supervision_relationship',
  'program_oversight',
] as const;
export type RevisionEntityType = (typeof REVISION_ENTITY_TYPES)[number];

/** `GET /people/:id/history`: keyset pagination, newest first. */
export const personHistoryQuerySchema = z
  .object({
    cursor: z.string().min(1).max(200).optional(),
    limit: queryInt(1, 100, 25),
    entityType: z.enum(REVISION_ENTITY_TYPES).optional(),
  })
  .strict();
export type PersonHistoryQuery = z.infer<typeof personHistoryQuerySchema>;

const snapshotValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/**
 * One revision. `snapshot` holds tier-1 fields only. Revisions of tier-2 records (protected
 * details, PERSONAL contacts, emergency contacts) and `protectedSnapshot` are returned only to
 * holders of organization-wide `workforce.read_protected` (and such reads are audited).
 * Revisions written while the Person was age-protected need `workforce.read_minors`.
 */
export const personRevisionSchema = z
  .object({
    id: z.uuid(),
    revision: z.number().int().min(1),
    entityType: z.enum(REVISION_ENTITY_TYPES),
    entityId: z.uuid(),
    changeKind: z.string(),
    recordedAt: isoDateTime,
    actor: z.object({ id: z.uuid(), displayName: z.string() }).strict().nullable(),
    reason: z.string().nullable(),
    snapshot: z.record(z.string(), snapshotValue),
    protectedSnapshot: z.record(z.string(), snapshotValue).optional(),
  })
  .strict();
export type PersonRevision = z.infer<typeof personRevisionSchema>;

export const personHistoryResponseSchema = z
  .object({ items: z.array(personRevisionSchema), nextCursor: z.string().nullable() })
  .strict();
export type PersonHistoryResponse = z.infer<typeof personHistoryResponseSchema>;

// ---------------------------------------------------------------------------
// Duplicate detection (409 POSSIBLE_DUPLICATE; decision P13)
// ---------------------------------------------------------------------------

/** Deterministic rule identifiers. Never the matched values. */
export const DUPLICATE_RULES = ['legal_name', 'work_email', 'work_phone'] as const;
export const duplicateRuleSchema = z.enum(DUPLICATE_RULES);
export type DuplicateRule = z.infer<typeof duplicateRuleSchema>;

/** A candidate the caller is allowed to see (tier 1 only). */
export const duplicateCandidateSchema = z
  .object({
    id: z.uuid(),
    displayName: z.string(),
    status: personStatusSchema,
    matchedRules: z.array(duplicateRuleSchema).min(1),
  })
  .strict();
export type DuplicateCandidate = z.infer<typeof duplicateCandidateSchema>;

// ---------------------------------------------------------------------------
// Privacy tiers: field names that must never appear in a tier-1 response
// ---------------------------------------------------------------------------

/** Tier-2 field names (checked recursively against every tier-1 schema by a contract test). */
export const TIER_2_FIELD_NAMES = [
  'dateOfBirth',
  'ageVerification',
  'effectiveAge',
  'ageConflict',
  'personalContacts',
  'emergencyContacts',
  'relationship',
  'phone',
  'protectedSnapshot',
] as const;

/** Never collected in Phase 2 (decision P9): checked against every people schema. */
export const EXCLUDED_FIELD_NAMES = [
  'sin',
  'socialInsuranceNumber',
  'homeAddress',
  'address',
  'addressLine1',
  'bankAccount',
  'banking',
  'medical',
  'health',
  'photo',
  'photograph',
] as const;

/** `:id/contacts/:contactId` and `:id/emergency-contacts/:contactId`. */
export const personContactParamsSchema = z.object({ id: z.uuid(), contactId: z.uuid() }).strict();
