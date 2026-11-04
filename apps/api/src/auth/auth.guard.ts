import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CSRF_HEADER } from '@iok/contracts';
import type { Request, Response } from 'express';
import { ACCESS_REQUIREMENT, type AccessRequirement } from '../access/access-decorators.js';
import { AuthorizationService, forbidden } from '../access/authorization.service.js';
import { ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AppException } from '../common/errors/app-exception.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { AuditThrottle } from './audit-throttle.js';
import {
  ALLOW_WITHOUT_MFA,
  type AuthContext,
  IS_MFA_CHALLENGE_ROUTE,
  IS_PUBLIC_ROUTE,
  setAuthContext,
} from './auth-context.js';
import { mfaRequiredByGrants } from './mfa/mfa-policy.js';
import { clearSessionCookie, readSessionToken } from './session/session-cookie.js';
import { deriveCsrfToken, safeEqual } from './session/session-token.js';
import { SessionService } from './session/session.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The matched route pattern (e.g. `/api/v1/access/roles/:id`), never concrete ids. */
function routePath(req: Request): string {
  const route: unknown = req.route;
  if (typeof route === 'object' && route !== null && 'path' in route) {
    const { path } = route;
    if (typeof path === 'string') return path;
  }
  return '';
}

/**
 * Global guard: every route requires a valid session unless marked `@Public()`.
 *
 * Missing, malformed, unknown, revoked and expired sessions are all rejected with the same
 * 401 and the session cookie is cleared. State-changing requests must also carry the
 * session-bound CSRF token in `X-CSRF-Token`; the global Origin/Fetch-Metadata check has
 * already run before this guard.
 *
 * Then authorization: the route's declared access requirement is enforced (default deny).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private readonly logger = new Logger(AuthGuard.name);
  private readonly stepUpAudit = new AuditThrottle(15 * 60_000);

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return false;

    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) return true;
    // Sign-in MFA challenge routes: no session; the handler verifies the challenge token.
    if (this.flag(context, IS_MFA_CHALLENGE_ROUTE)) return true;

    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const cookieConfig = this.config.auth.session;

    const token = readSessionToken(req, cookieConfig);
    const check = token ? await this.sessions.authenticate(token) : { ok: false as const };
    if (!check.ok) {
      if (req.headers.cookie?.includes(cookieConfig.cookieName)) {
        clearSessionCookie(res, cookieConfig);
      }
      throw new AppException('UNAUTHENTICATED', { detail: 'Sign in to continue.' });
    }

    if (!SAFE_METHODS.has(req.method)) {
      const presented = req.get(CSRF_HEADER);
      if (!presented || !safeEqual(presented, deriveCsrfToken(check.context.token))) {
        throw new AppException('CSRF_REJECTED', {
          detail: 'Missing or invalid CSRF token.',
        });
      }
    }

    setAuthContext(req, check.context);
    if (!this.flag(context, ALLOW_WITHOUT_MFA)) await this.enforceMfa(req, check.context);
    await this.authorize(context, req, check.context);
    return true;
  }

  private flag(context: ExecutionContext, key: string): boolean {
    return (
      this.reflector.getAllAndOverride<boolean | undefined>(key, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }

  /**
   * Authentication assurance. If the account requires MFA now (it is enrolled, or a currently
   * effective grant requires it), the session must have proved the second factor. Evaluated
   * on every request from the same grants used for authorisation, so a role granted while a
   * password-only session exists can never be exercised through that session: it gets
   * 403 MFA_REQUIRED and must sign in again (which then demands the second factor).
   */
  private async enforceMfa(req: Request, auth: AuthContext): Promise<void> {
    if (auth.session.mfaVerifiedAt !== null) return;
    const required = auth.mfaEnrolled || mfaRequiredByGrants(await this.authz.grantsFor(auth));
    if (!required) return;
    if (this.stepUpAudit.shouldRecord(auth.session.id, this.clock.nowMs())) {
      await this.audit.record({
        action: 'auth.mfa.step_up_required',
        outcome: 'DENIED',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'session', id: auth.session.id },
        details: { route: `${req.method} ${routePath(req)}`, enrolled: auth.mfaEnrolled },
      });
    }
    throw new AppException('MFA_REQUIRED', {
      detail:
        'Multi-factor authentication is required for this account. Sign in again to complete it.',
    });
  }

  /**
   * Default deny: an authenticated route must declare `@RequirePermissions(...)`,
   * `@RequirePermissionsForResource(...)` or `@SelfService()`. Anything else is refused,
   * so a session alone never grants access to a new route.
   */
  private async authorize(
    context: ExecutionContext,
    req: Request,
    auth: AuthContext,
  ): Promise<void> {
    const requirement = this.reflector.getAllAndOverride<AccessRequirement | undefined>(
      ACCESS_REQUIREMENT,
      [context.getHandler(), context.getClass()],
    );
    if (requirement?.kind === 'self-service') return;
    if (!requirement) {
      this.logger.error(`Route ${req.method} ${routePath(req)} declares no access requirement`);
      throw forbidden();
    }

    if (requirement.mode === 'any') {
      for (const permission of requirement.permissions) {
        if (await this.authz.holdsAnywhere(auth, permission)) return;
      }
      await this.authz.recordDenied(
        auth,
        requirement.permissions,
        `${req.method} ${routePath(req)}`,
      );
      throw forbidden();
    }

    for (const permission of requirement.permissions) {
      const allowed =
        requirement.mode === 'organization'
          ? await this.authz.can(auth, permission, ORGANIZATION_TARGET)
          : await this.authz.holdsAnywhere(auth, permission);
      if (!allowed) {
        await this.authz.recordDenied(
          auth,
          requirement.permissions,
          `${req.method} ${routePath(req)}`,
        );
        throw forbidden();
      }
    }
  }
}
