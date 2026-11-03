import { Controller, Delete, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import {
  type AuthSessionResponse,
  type ChangePasswordRequest,
  changePasswordRequestSchema,
  type LoginRequest,
  loginRequestSchema,
  type RevokeOtherSessionsResponse,
  type SessionIdParams,
  sessionIdParamsSchema,
  type SessionListResponse,
} from '@iok/contracts';
import type { Request, Response } from 'express';
import { ValidatedBody, ValidatedParams } from '../common/validation/zod-validation.pipe.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import {
  type AuthContext,
  type AuthenticatedSession,
  type AuthenticatedUser,
  CurrentAuth,
  Public,
} from './auth-context.js';
import { SelfService } from '../access/access-decorators.js';
import { AuthService } from './auth.service.js';
import {
  clearSessionCookie,
  readSessionToken,
  setSessionCookie,
} from './session/session-cookie.js';
import { deriveCsrfToken } from './session/session-token.js';

function sessionResponse(
  user: AuthenticatedUser,
  session: AuthenticatedSession,
  token: string,
): AuthSessionResponse {
  return {
    user: { id: user.id, email: user.email, displayName: user.displayName },
    session: {
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      idleExpiresAt: session.idleExpiresAt.toISOString(),
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
    },
    csrfToken: deriveCsrfToken(token),
  };
}

/**
 * Sign-in is public; every other route acts only on the caller's own account and session,
 * so it is self-service (no permission needed beyond a valid session).
 */
@SelfService()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Public: protected by the Origin/Fetch-Metadata check, JSON-only bodies and rate limits. */
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @ValidatedBody(loginRequestSchema) body: LoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponse> {
    const presented = readSessionToken(req, this.config.auth.session);
    const result = await this.auth.login(body, presented);
    const { token, session } = result.issued;
    setSessionCookie(res, this.config.auth.session, token, session.absoluteExpiresAt);
    return sessionResponse(result.user, session, token);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(auth);
    clearSessionCookie(res, this.config.auth.session);
  }

  @Get('me')
  me(@CurrentAuth() auth: AuthContext): AuthSessionResponse {
    return sessionResponse(auth.user, auth.session, auth.token);
  }

  @Post('password/change')
  @HttpCode(200)
  async changePassword(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(changePasswordRequestSchema) body: ChangePasswordRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponse> {
    const { token, session } = await this.auth.changePassword(auth, body);
    setSessionCookie(res, this.config.auth.session, token, session.absoluteExpiresAt);
    return sessionResponse(auth.user, session, token);
  }

  @Get('sessions')
  async sessions(@CurrentAuth() auth: AuthContext): Promise<SessionListResponse> {
    return { sessions: await this.auth.listSessions(auth) };
  }

  @Post('sessions/revoke-others')
  @HttpCode(200)
  async revokeOthers(@CurrentAuth() auth: AuthContext): Promise<RevokeOtherSessionsResponse> {
    return { revokedCount: await this.auth.revokeOtherSessions(auth) };
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  async revokeSession(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(sessionIdParamsSchema) params: SessionIdParams,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const endedCurrent = await this.auth.revokeSession(auth, params.id);
    if (endedCurrent) clearSessionCookie(res, this.config.auth.session);
  }
}
