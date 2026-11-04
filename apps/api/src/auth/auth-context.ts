import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import { AppException } from '../common/errors/app-exception.js';

export interface AuthenticatedUser {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  /**
   * The Person this account is explicitly linked to (Phase 2, Batch 2.5), read with the
   * session on every request; null or absent when unlinked. The ONLY source of SELF identity
   * for Person records: never an email, name or contact match.
   */
  readonly personId?: string | null;
}

export interface AuthenticatedSession {
  readonly id: string;
  readonly createdAt: Date;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
  /** When this session proved the second factor; null for password-only sessions. */
  readonly mfaVerifiedAt: Date | null;
}

/**
 * Who is making the request. Attached by the AuthGuard for protected routes.
 * `token` is the raw session token: request-scoped only, never logged, returned or stored.
 */
export interface AuthContext {
  readonly user: AuthenticatedUser;
  readonly session: AuthenticatedSession;
  readonly token: string;
  /** The account has an active authenticator (as of session validation). */
  readonly mfaEnrolled: boolean;
}

// A WeakMap (not a request property) so the context can never be serialised into logs.
const contexts = new WeakMap<Request, AuthContext>();

export function setAuthContext(req: Request, context: AuthContext): void {
  contexts.set(req, context);
}

export function getAuthContext(req: Request): AuthContext | undefined {
  return contexts.get(req);
}

export const IS_PUBLIC_ROUTE = 'iok:isPublicRoute';
export const IS_MFA_CHALLENGE_ROUTE = 'iok:isMfaChallengeRoute';
export const ALLOW_WITHOUT_MFA = 'iok:allowWithoutMfa';

/**
 * Marks a route (or controller) as reachable without a session. Every other route requires
 * one: the global AuthGuard denies by default, so a new route is never exposed by accident.
 */
export const Public = () => SetMetadata(IS_PUBLIC_ROUTE, true);

/**
 * Reachable without a session, but only with a valid sign-in MFA challenge token, which the
 * handler must verify (password already proved; second factor pending). Distinct from
 * `@Public()` so these routes are listed and reviewed separately.
 */
export const MfaChallengeRoute = () => SetMetadata(IS_MFA_CHALLENGE_ROUTE, true);

/**
 * Reachable with a session that has not (yet) satisfied a required second factor: only
 * what such a session needs (who am I, sign out, MFA status). Everything else answers
 * 403 MFA_REQUIRED.
 */
export const AllowWithoutMfa = () => SetMetadata(ALLOW_WITHOUT_MFA, true);

/** The authenticated caller. Only valid on protected (non-@Public) routes. */
export const CurrentAuth = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  const context = getAuthContext(ctx.switchToHttp().getRequest<Request>());
  if (!context) {
    // A programming error (decorator on a public route); never reveal details to clients.
    throw new AppException('UNAUTHENTICATED');
  }
  return context;
});
