import { z } from 'zod';

/** Routes are relative to {@link API_BASE_PATH}. */
export const AUTH_ROUTES = {
  login: '/auth/login',
  logout: '/auth/logout',
  me: '/auth/me',
  changePassword: '/auth/password/change',
  sessions: '/auth/sessions',
  session: (id: string) => `/auth/sessions/${id}`,
  revokeOtherSessions: '/auth/sessions/revoke-others',
} as const;

/** Request header carrying the session-bound CSRF token on state-changing requests. */
export const CSRF_HEADER = 'x-csrf-token';

/** Password length limits, counted in Unicode code points. */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** Surrounding whitespace (common when pasting) is trimmed before validation. */
const email = z.string().trim().pipe(z.email().max(254));

/**
 * Login credentials. The password is only length-bounded here (no policy): policy applies
 * when a password is set, and a login must not reveal which rules a password would break.
 */
export const loginRequestSchema = z
  .object({
    email,
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** Password change. The full policy (common passwords, identity) is enforced by the API. */
export const changePasswordRequestSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  })
  .strict();
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const sessionIdParamsSchema = z.object({ id: z.uuid() }).strict();
export type SessionIdParams = z.infer<typeof sessionIdParamsSchema>;

/** The signed-in user as the API exposes it. Never includes credentials or counters. */
export const authUserSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    displayName: z.string(),
  })
  .strict();
export type AuthUser = z.infer<typeof authUserSchema>;

const isoDateTime = z.iso.datetime({ offset: true });

/** The current session. Its token travels only in the HttpOnly cookie, never in a body. */
export const currentSessionSchema = z
  .object({
    id: z.uuid(),
    createdAt: isoDateTime,
    idleExpiresAt: isoDateTime,
    absoluteExpiresAt: isoDateTime,
  })
  .strict();
export type CurrentSession = z.infer<typeof currentSessionSchema>;

/**
 * Response of login, `GET /auth/me` and password change. `csrfToken` must be sent back in
 * the `X-CSRF-Token` header on every state-changing request made with this session.
 */
export const authSessionResponseSchema = z
  .object({
    user: authUserSchema,
    session: currentSessionSchema,
    csrfToken: z.string().min(1),
    /** Multi-factor state of this account and session (Batch 6b). */
    mfa: z
      .object({
        /** MFA is required for this account now (privileged role, or enrolled voluntarily). */
        required: z.boolean(),
        enrolled: z.boolean(),
        /** This session proved the second factor. */
        verified: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

/** One of the user's own active sessions. IP addresses are coarsened for privacy. */
export const sessionSummarySchema = z
  .object({
    id: z.uuid(),
    current: z.boolean(),
    createdAt: isoDateTime,
    lastSeenAt: isoDateTime,
    idleExpiresAt: isoDateTime,
    absoluteExpiresAt: isoDateTime,
    userAgent: z.string().nullable(),
    /** e.g. `203.0.113.x` or `2001:db8:1::/48`. */
    approximateIp: z.string().nullable(),
  })
  .strict();
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const sessionListResponseSchema = z
  .object({ sessions: z.array(sessionSummarySchema) })
  .strict();
export type SessionListResponse = z.infer<typeof sessionListResponseSchema>;

export const revokeOtherSessionsResponseSchema = z
  .object({ revokedCount: z.number().int().min(0) })
  .strict();
export type RevokeOtherSessionsResponse = z.infer<typeof revokeOtherSessionsResponseSchema>;
