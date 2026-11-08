import { z } from 'zod';
import { activeScopeTypeSchema, scopeTypeSchema } from './access.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './auth.js';

/** Routes are relative to {@link API_BASE_PATH}. */
export const IDENTITY_ROUTES = {
  invitations: '/invitations',
  revokeInvitation: (id: string) => `/invitations/${id}/revoke`,
  reissueInvitation: (id: string) => `/invitations/${id}/reissue`,
  verifyActivation: '/activation/verify',
  completeActivation: '/activation/complete',
  passwordResets: '/password-resets',
  verifyPasswordReset: '/password-reset/verify',
  completePasswordReset: '/password-reset/complete',
} as const;

/**
 * Paths in the web app where the one-time link lands. The token travels in the URL
 * *fragment* (`#token=…`), which browsers never send to servers, proxies or Referer headers;
 * the page posts it in a JSON body.
 */
export const WEB_LINK_PATHS = { activate: '/activate', resetPassword: '/reset-password' } as const;

const isoDateTime = z.iso.datetime({ offset: true });
const reason = z.string().trim().min(1).max(500);
/** One-time tokens are 256-bit, base64url (43 characters). */
const oneTimeToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'must be a valid link token');
const newPassword = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

/**
 * Decisions B13-7 and B13-8 (approved 2026-11-08): recovering an account linked to a Person
 * (password reset, MFA reset, reactivation, invitation reissue or a new invitation) requires the
 * operator to record how the account holder's identity was verified **before** the recovery.
 * The method is recorded in the audit log; never an ID number or other protected value.
 */
export const IDENTITY_VERIFICATION_METHODS = ['IN_PERSON', 'VIDEO_WITH_PHOTO_ID'] as const;
export const identityVerificationSchema = z
  .object({ method: z.enum(IDENTITY_VERIFICATION_METHODS) })
  .strict();
export type IdentityVerification = z.infer<typeof identityVerificationSchema>;

// ---------------------------------------------------------------------------
// Delivery: creating an invitation is not the same as delivering it
// ---------------------------------------------------------------------------

/**
 * - MANUAL: nothing was sent. The one-time link is returned once, in this response only,
 *   for the administrator to hand over securely. (Default until an email provider exists.)
 * - DEV_MAILBOX: written to a local development mailbox directory (never in production).
 * - EMAIL: sent through an email provider (not implemented yet).
 */
export const deliveryResultSchema = z
  .object({
    channel: z.enum(['MANUAL', 'DEV_MAILBOX', 'EMAIL']),
    delivered: z.boolean(),
  })
  .strict();
export type DeliveryResult = z.infer<typeof deliveryResultSchema>;

// ---------------------------------------------------------------------------
// Invitations (administrators)
// ---------------------------------------------------------------------------

export const invitationRoleSchema = z
  .object({ roleId: z.uuid(), scopeType: activeScopeTypeSchema })
  .strict();

export const createInvitationRequestSchema = z
  .object({
    email: z.string().trim().pipe(z.email().max(254)),
    displayName: z.string().trim().min(1).max(200),
    roles: z
      .array(invitationRoleSchema)
      .min(1)
      .max(10)
      .refine(
        (roles) => new Set(roles.map((r) => `${r.roleId}|${r.scopeType}`)).size === roles.length,
        'must not contain duplicates',
      ),
    reason: reason.optional(),
    /** Required when the email's pending account is linked to a Person (B13-7). */
    identityVerification: identityVerificationSchema.optional(),
  })
  .strict();
export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;

/** Optional body of `POST /invitations/:id/reissue` (an absent body is the same as `{}`). */
export const reissueInvitationRequestSchema = z.preprocess(
  (body) => body ?? {},
  z
    .object({
      /** Required when the pending account is linked to a Person (B13-7). */
      identityVerification: identityVerificationSchema.optional(),
    })
    .strict(),
);
export type ReissueInvitationRequest = z.infer<typeof reissueInvitationRequestSchema>;

export const invitationSummarySchema = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    email: z.string(),
    displayName: z.string(),
    purpose: z.enum(['INVITE', 'BOOTSTRAP_OWNER']),
    status: z.enum(['PENDING', 'ACCEPTED', 'REVOKED', 'SUPERSEDED']),
    /** True when PENDING but past `expiresAt` (it can no longer be accepted). */
    expired: z.boolean(),
    /** The pending account is linked to a Person: reissuing needs protected-details authority. */
    linkedToPerson: z.boolean(),
    roles: z.array(
      z
        .object({
          roleId: z.uuid(),
          roleKey: z.string().nullable(),
          roleName: z.string(),
          scopeType: scopeTypeSchema,
        })
        .strict(),
    ),
    invitedById: z.uuid().nullable(),
    createdAt: isoDateTime,
    expiresAt: isoDateTime,
    acceptedAt: isoDateTime.nullable(),
    revokedAt: isoDateTime.nullable(),
  })
  .strict();
export type InvitationSummary = z.infer<typeof invitationSummarySchema>;

export const invitationListResponseSchema = z
  .object({ invitations: z.array(invitationSummarySchema) })
  .strict();
export type InvitationListResponse = z.infer<typeof invitationListResponseSchema>;

export const invitationListQuerySchema = z
  .object({ status: z.enum(['PENDING', 'ACCEPTED', 'REVOKED', 'SUPERSEDED']).optional() })
  .strict();
export type InvitationListQuery = z.infer<typeof invitationListQuerySchema>;

/**
 * Response to creating or reissuing an invitation. `activationUrl` is present only when the
 * delivery channel is MANUAL, and only in this response: it is never stored or retrievable.
 */
export const invitationIssuedResponseSchema = z
  .object({
    invitation: invitationSummarySchema,
    delivery: deliveryResultSchema,
    activationUrl: z.url().optional(),
  })
  .strict();
export type InvitationIssuedResponse = z.infer<typeof invitationIssuedResponseSchema>;

export const revokeInvitationRequestSchema = z.object({ reason }).strict();
export type RevokeInvitationRequest = z.infer<typeof revokeInvitationRequestSchema>;

// ---------------------------------------------------------------------------
// Activation (public, token-authenticated)
// ---------------------------------------------------------------------------

export const tokenRequestSchema = z.object({ token: oneTimeToken }).strict();
export type TokenRequest = z.infer<typeof tokenRequestSchema>;

export const activationPreviewResponseSchema = z
  .object({
    /** Partially masked, e.g. `a••••@example.org`. */
    email: z.string(),
    displayName: z.string(),
    expiresAt: isoDateTime,
  })
  .strict();
export type ActivationPreviewResponse = z.infer<typeof activationPreviewResponseSchema>;

export const completeActivationRequestSchema = z
  .object({ token: oneTimeToken, password: newPassword })
  .strict();
export type CompleteActivationRequest = z.infer<typeof completeActivationRequestSchema>;

/** Activation never signs the user in: they sign in normally afterwards. Email is masked. */
export const activationCompletedResponseSchema = z
  .object({ activated: z.literal(true), email: z.string() })
  .strict();
export type ActivationCompletedResponse = z.infer<typeof activationCompletedResponseSchema>;

// ---------------------------------------------------------------------------
// Administrator-assisted password reset (decision Q10)
// ---------------------------------------------------------------------------

export const issuePasswordResetRequestSchema = z
  .object({
    userId: z.uuid(),
    reason,
    /** Required when the account is linked to a Person (B13-7). */
    identityVerification: identityVerificationSchema.optional(),
  })
  .strict();
export type IssuePasswordResetRequest = z.infer<typeof issuePasswordResetRequestSchema>;

/** `resetUrl` only when delivery is MANUAL, only in this response. */
export const passwordResetIssuedResponseSchema = z
  .object({
    reset: z
      .object({ id: z.uuid(), userId: z.uuid(), expiresAt: isoDateTime, createdAt: isoDateTime })
      .strict(),
    delivery: deliveryResultSchema,
    resetUrl: z.url().optional(),
  })
  .strict();
export type PasswordResetIssuedResponse = z.infer<typeof passwordResetIssuedResponseSchema>;

export const passwordResetPreviewResponseSchema = z
  .object({ email: z.string(), expiresAt: isoDateTime })
  .strict();
export type PasswordResetPreviewResponse = z.infer<typeof passwordResetPreviewResponseSchema>;

export const completePasswordResetRequestSchema = z
  .object({ token: oneTimeToken, password: newPassword })
  .strict();
export type CompletePasswordResetRequest = z.infer<typeof completePasswordResetRequestSchema>;

/** Completing a reset never signs the user in. Email is masked. */
export const passwordResetCompletedResponseSchema = z
  .object({ reset: z.literal(true), email: z.string() })
  .strict();
export type PasswordResetCompletedResponse = z.infer<typeof passwordResetCompletedResponseSchema>;
