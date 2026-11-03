import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import { AppException } from '../common/errors/app-exception.js';

export interface AuthenticatedUser {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
}

export interface AuthenticatedSession {
  readonly id: string;
  readonly createdAt: Date;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

/**
 * Who is making the request. Attached by the AuthGuard for protected routes.
 * `token` is the raw session token: request-scoped only, never logged, returned or stored.
 */
export interface AuthContext {
  readonly user: AuthenticatedUser;
  readonly session: AuthenticatedSession;
  readonly token: string;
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

/**
 * Marks a route (or controller) as reachable without a session. Every other route requires
 * one: the global AuthGuard denies by default, so a new route is never exposed by accident.
 */
export const Public = () => SetMetadata(IS_PUBLIC_ROUTE, true);

/** The authenticated caller. Only valid on protected (non-@Public) routes. */
export const CurrentAuth = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  const context = getAuthContext(ctx.switchToHttp().getRequest<Request>());
  if (!context) {
    // A programming error (decorator on a public route); never reveal details to clients.
    throw new AppException('UNAUTHENTICATED');
  }
  return context;
});
