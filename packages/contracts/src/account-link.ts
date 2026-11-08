import { z } from 'zod';
import { calendarDateSchema } from './organization.js';
import { personStatusSchema } from './people.js';
import { userStatusSchema } from './users.js';
import { assignmentSchema, engagementKindSchema } from './work.js';

/**
 * Phase 2, Batch 2.5: the explicit, optional one-to-one link between a User (authentication
 * identity) and a Person (personnel identity). Never automatic: suggestions are exact email
 * matches offered to an administrator, who links with a reason. See BATCH-2.5-NOTES.md.
 */

const version = z.number().int().min(1);
/** Required for link and unlink; redacted before storage (API-CONVENTIONS). */
const reason = z.string().trim().min(1).max(1000);

export const ACCOUNT_LINK_ROUTES = {
  suggestions: (personId: string) => `/people/${personId}/account-link/suggestions`,
  link: (personId: string) => `/people/${personId}/account-link`,
  unlink: (personId: string) => `/people/${personId}/account-link/remove`,
  mePerson: '/me/person',
  meProtectedDetails: '/me/person/protected-details',
  meAssignments: '/me/assignments',
} as const;

/** What an exact email match was found on. Never a name, phone or partial match. */
export const ACCOUNT_MATCH_SOURCES = ['work_email', 'personal_email'] as const;
export const accountMatchSourceSchema = z.enum(ACCOUNT_MATCH_SOURCES);

/** Upper bound on suggestions returned (exact matches; normally zero or one). */
export const ACCOUNT_LINK_SUGGESTIONS_MAX = 20;

/**
 * One suggested account: unlinked, not deactivated, whose email equals (case-insensitively)
 * one of the Person's active work emails, or personal emails for callers holding
 * `workforce.read_protected` organization-wide. A suggestion is NOT a verified identity
 * match. Never carries credentials, MFA state or session data.
 */
export const accountLinkSuggestionSchema = z
  .object({
    userId: z.uuid(),
    displayName: z.string(),
    email: z.string(),
    status: userStatusSchema,
    matchedOn: accountMatchSourceSchema,
  })
  .strict();
export type AccountLinkSuggestion = z.infer<typeof accountLinkSuggestionSchema>;

/** `GET /people/:id/account-link/suggestions` (the project's `{items}` list envelope). */
export const accountLinkSuggestionsResponseSchema = z
  .object({ items: z.array(accountLinkSuggestionSchema).max(ACCOUNT_LINK_SUGGESTIONS_MAX) })
  .strict();
export type AccountLinkSuggestionsResponse = z.infer<typeof accountLinkSuggestionsResponseSchema>;

/** `POST /people/:id/account-link`: both expected versions and a reason are required. */
export const linkAccountRequestSchema = z
  .object({ userId: z.uuid(), personVersion: version, userVersion: version, reason })
  .strict();
export type LinkAccountRequest = z.infer<typeof linkAccountRequestSchema>;

/** `POST /people/:id/account-link/remove`: the account is the one currently linked. */
export const unlinkAccountRequestSchema = z
  .object({ personVersion: version, userVersion: version, reason })
  .strict();
export type UnlinkAccountRequest = z.infer<typeof unlinkAccountRequestSchema>;

/** The Person side of a link change (tier 1 only), with its new version. */
export const linkedPersonSummarySchema = z
  .object({ id: z.uuid(), displayName: z.string(), status: personStatusSchema, version })
  .strict();
export type LinkedPersonSummary = z.infer<typeof linkedPersonSummarySchema>;

/** The account side of a link change, with its new version and current link. */
export const linkedUserSummarySchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    displayName: z.string(),
    status: userStatusSchema,
    personId: z.uuid().nullable(),
    version,
  })
  .strict();
export type LinkedUserSummary = z.infer<typeof linkedUserSummarySchema>;

export const linkAccountResponseSchema = z
  .object({
    person: linkedPersonSummarySchema,
    user: linkedUserSummarySchema,
    /**
     * Decision B13-8: what linking ended. Every session ends. When the account's password was
     * not established through a trusted link, it stops working (`credentialResetRequired`), and
     * the holder recovers the account with an Owner or HR Officer after an identity check.
     */
    security: z
      .object({
        signedOut: z.number().int().min(0),
        credentialResetRequired: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type LinkAccountResponse = z.infer<typeof linkAccountResponseSchema>;

export const unlinkAccountResponseSchema = z
  .object({
    person: linkedPersonSummarySchema,
    user: linkedUserSummarySchema,
    /** Identity-dependent (ASSIGNED_PEOPLE) grants revoked with reason ACCOUNT_UNLINKED. */
    revokedGrantCount: z.number().int().min(0),
  })
  .strict();
export type UnlinkAccountResponse = z.infer<typeof unlinkAccountResponseSchema>;

/**
 * `GET /me/assignments`: the caller's own current and upcoming assignments, each with the
 * kind and dates of its engagement and (Batch 2.7) the names of its current supervisors: the
 * assignment's own (`scope: 'assignment'`) and the caller's general supervisors
 * (`scope: 'general'`). Supervisors protected by age classification are not named. No pay or
 * compensation field exists.
 */
export const mySupervisorSchema = z
  .object({
    displayName: z.string(),
    kind: z.enum(['PRIMARY', 'SECONDARY']),
    scope: z.enum(['assignment', 'general']),
  })
  .strict();
export type MySupervisor = z.infer<typeof mySupervisorSchema>;

export const myAssignmentSchema = assignmentSchema
  .extend({
    supervisors: z.array(mySupervisorSchema),
    engagement: z
      .object({
        id: z.uuid(),
        kind: engagementKindSchema,
        startDate: calendarDateSchema,
        endDate: calendarDateSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type MyAssignment = z.infer<typeof myAssignmentSchema>;

export const myAssignmentsResponseSchema = z
  .object({ items: z.array(myAssignmentSchema) })
  .strict();
export type MyAssignmentsResponse = z.infer<typeof myAssignmentsResponseSchema>;
