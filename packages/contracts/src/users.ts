import { z } from 'zod';
import { grantSchema, scopeTypeSchema } from './access.js';
import {
  deliveryResultSchema,
  identityVerificationSchema,
  passwordResetIssuedResponseSchema,
} from './identity.js';

/** Routes are relative to {@link API_BASE_PATH}. */
export const USER_ROUTES = {
  users: '/users',
  user: (id: string) => `/users/${id}`,
  deactivate: (id: string) => `/users/${id}/deactivate`,
  reactivate: (id: string) => `/users/${id}/reactivate`,
  sessions: (id: string) => `/users/${id}/sessions`,
  revokeSession: (id: string, sessionId: string) => `/users/${id}/sessions/${sessionId}/revoke`,
  revokeAllSessions: (id: string) => `/users/${id}/sessions/revoke-all`,
} as const;

const isoDateTime = z.iso.datetime({ offset: true });
const reason = z.string().trim().min(1).max(500);
const displayName = z.string().trim().min(1).max(200);

export const USER_STATUSES = ['INVITED', 'ACTIVE', 'DEACTIVATED'] as const;
export const userStatusSchema = z.enum(USER_STATUSES);
export const credentialStateSchema = z.enum(['NONE', 'PASSWORD_SET', 'RESET_REQUIRED']);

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

// ---------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------

export const USER_SORT_FIELDS = ['displayName', 'email', 'createdAt', 'lastLoginAt'] as const;
export const USER_PAGE_SIZE_MAX = 100;

/**
 * `GET /users`. Offset pagination with a stable order (the sort field, then `id`).
 * `q` matches part of the display name or email, case-insensitively.
 */
export const userListQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(100).optional(),
    status: userStatusSchema.optional(),
    /** Users holding a currently effective grant of this role (built-in or custom). */
    roleId: z.uuid().optional(),
    sort: z.enum(USER_SORT_FIELDS).default('displayName'),
    order: z.enum(['asc', 'desc']).default('asc'),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, USER_PAGE_SIZE_MAX, 25),
  })
  .strict();
export type UserListQuery = z.infer<typeof userListQuerySchema>;

/** A currently effective role of a user. */
export const userRoleSummarySchema = z
  .object({
    grantId: z.uuid(),
    roleId: z.uuid(),
    roleKey: z.string().nullable(),
    roleName: z.string(),
    scopeType: scopeTypeSchema,
  })
  .strict();
export type UserRoleSummary = z.infer<typeof userRoleSummarySchema>;

/**
 * Directory entry. Never contains credentials, token material or session values.
 * `credentialState` tells administrators whether the account can sign in or awaits a reset.
 */
export const userSummarySchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    displayName: z.string(),
    status: userStatusSchema,
    credentialState: credentialStateSchema,
    createdAt: isoDateTime,
    lastLoginAt: isoDateTime.nullable(),
    roles: z.array(userRoleSummarySchema),
  })
  .strict();
export type UserSummary = z.infer<typeof userSummarySchema>;

export const userListResponseSchema = z
  .object({
    users: z.array(userSummarySchema),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
  })
  .strict();
export type UserListResponse = z.infer<typeof userListResponseSchema>;

/** `GET /users/:id`. */
export const userDetailSchema = userSummarySchema
  .extend({
    /** Optimistic-concurrency token for `PATCH /users/:id`. */
    version: z.number().int().min(1),
    updatedAt: isoDateTime,
    /** When the account's invitation was accepted; null if never (or created otherwise). */
    activatedAt: isoDateTime.nullable(),
    /** Set while a temporary sign-in lockout is in force. */
    lockedUntil: isoDateTime.nullable(),
    /** What the account can do right now (empty unless ACTIVE). */
    effectivePermissions: z.array(
      z.object({ key: z.string(), scopes: z.array(scopeTypeSchema) }).strict(),
    ),
    /**
     * Full grant history (newest first, at most 100), including revoked grants. Present only
     * when the caller may read this user's grants (`grants.read`); otherwise null.
     */
    grants: z.array(grantSchema).nullable(),
    pendingInvitation: z
      .object({ id: z.uuid(), expiresAt: isoDateTime, expired: z.boolean() })
      .strict()
      .nullable(),
    /**
     * The linked Person (Phase 2, Batch 2.5): present only when the caller may read that
     * Person (`workforce.read` covering it, including age protection); otherwise null, which
     * is indistinguishable from an unlinked account.
     */
    person: z.object({ id: z.uuid(), displayName: z.string() }).strict().nullable(),
    /** Multi-factor state (Batch 6b). Never contains secrets or codes. */
    mfa: z
      .object({
        enrolled: z.boolean(),
        /** Required by the account's current roles (or because it is enrolled). */
        required: z.boolean(),
        enrolledAt: isoDateTime.nullable(),
        recoveryCodesRemaining: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type UserDetail = z.infer<typeof userDetailSchema>;

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

/**
 * `PATCH /users/:id`. Only the display name can be changed in Phase 1. Email changes are
 * deferred until verified email-change is available (see docs/USER-ADMINISTRATION.md), so
 * an `email` field is rejected.
 */
export const updateUserRequestSchema = z
  .object({ version: z.number().int().min(1), displayName, reason: reason.optional() })
  .strict();
export type UpdateUserRequest = z.infer<typeof updateUserRequestSchema>;

export const userLifecycleRequestSchema = z.object({ reason }).strict();
export type UserLifecycleRequest = z.infer<typeof userLifecycleRequestSchema>;

/** Reactivation hands over the account: linked accounts need an identity check (B13-7). */
export const reactivateUserRequestSchema = z
  .object({ reason, identityVerification: identityVerificationSchema.optional() })
  .strict();
export type ReactivateUserRequest = z.infer<typeof reactivateUserRequestSchema>;

export const deactivateUserResponseSchema = z
  .object({
    user: userDetailSchema,
    /** What the deactivation ended, for the administrator's confirmation. */
    ended: z
      .object({
        grants: z.number().int().min(0),
        signedOut: z.number().int().min(0),
        invitations: z.number().int().min(0),
        passwordResets: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type DeactivateUserResponse = z.infer<typeof deactivateUserResponseSchema>;

/**
 * Reactivation restores no roles and no password: the account becomes ACTIVE with
 * RESET_REQUIRED and a one-time reset link, as for an administrator reset.
 */
export const reactivateUserResponseSchema = z
  .object({
    user: userDetailSchema,
    reset: passwordResetIssuedResponseSchema.shape.reset,
    delivery: deliveryResultSchema,
    resetUrl: z.url().optional(),
  })
  .strict();
export type ReactivateUserResponse = z.infer<typeof reactivateUserResponseSchema>;

// ---------------------------------------------------------------------------
// Session administration
// ---------------------------------------------------------------------------

export const userSessionParamsSchema = z.object({ id: z.uuid(), sessionId: z.uuid() }).strict();
export type UserSessionParams = z.infer<typeof userSessionParamsSchema>;

/** Session metadata for administrators. Never contains the token or its hash. */
export const adminSessionSchema = z
  .object({
    id: z.uuid(),
    state: z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']),
    createdAt: isoDateTime,
    lastSeenAt: isoDateTime,
    idleExpiresAt: isoDateTime,
    absoluteExpiresAt: isoDateTime,
    revokedAt: isoDateTime.nullable(),
    revokedReason: z.string().nullable(),
    userAgent: z.string().nullable(),
    /** Coarsened, e.g. `203.0.113.x`. */
    approximateIp: z.string().nullable(),
  })
  .strict();
export type AdminSession = z.infer<typeof adminSessionSchema>;

/** The 50 most recent sessions, newest first. */
export const adminSessionListResponseSchema = z
  .object({ sessions: z.array(adminSessionSchema) })
  .strict();
export type AdminSessionListResponse = z.infer<typeof adminSessionListResponseSchema>;

export const revokeUserSessionsResponseSchema = z
  .object({ revokedCount: z.number().int().min(0) })
  .strict();
export type RevokeUserSessionsResponse = z.infer<typeof revokeUserSessionsResponseSchema>;
