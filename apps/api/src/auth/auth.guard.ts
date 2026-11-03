import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CSRF_HEADER } from '@iok/contracts';
import type { Request, Response } from 'express';
import { AppException } from '../common/errors/app-exception.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { IS_PUBLIC_ROUTE, setAuthContext } from './auth-context.js';
import { clearSessionCookie, readSessionToken } from './session/session-cookie.js';
import { deriveCsrfToken, safeEqual } from './session/session-token.js';
import { SessionService } from './session/session.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard: every route requires a valid session unless marked `@Public()`.
 *
 * Missing, malformed, unknown, revoked and expired sessions are all rejected with the same
 * 401 and the session cookie is cleared. State-changing requests must also carry the
 * session-bound CSRF token in `X-CSRF-Token`; the global Origin/Fetch-Metadata check has
 * already run before this guard.
 *
 * Batch 4 adds permission checks after this guard, using the AuthContext it attaches.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return false;

    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) return true;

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
    return true;
  }
}
