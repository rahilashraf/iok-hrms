import { Controller, Delete, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import {
  type AuthSessionResponse,
  type LoginResponse,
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
import { AuthorizationService } from '../access/authorization.service.js';
import { AllowWithoutMfa, type AuthContext, CurrentAuth, Public } from './auth-context.js';
import { mfaRequiredByGrants } from './mfa/mfa-policy.js';
import { sessionResponse } from './session-response.js';
import { SelfService } from '../access/access-decorators.js';
import { AuthService } from './auth.service.js';
import {
  clearSessionCookie,
  readSessionToken,
  setSessionCookie,
} from './session/session-cookie.js';

/**
 * Sign-in is public; every other route acts only on the caller's own account and session,
 * so it is self-service (no permission needed beyond a valid session).
 */
@SelfService()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly authz: AuthorizationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** MFA state of the caller's account, from its currently effective grants. */
  private async mfaState(auth: AuthContext) {
    const required = auth.mfaEnrolled || mfaRequiredByGrants(await this.authz.grantsFor(auth));
    return { required, enrolled: auth.mfaEnrolled };
  }

  /**
   * Public: protected by the Origin/Fetch-Metadata check, JSON-only bodies and rate limits.
   * 200 with a session, or 202 with an MFA challenge (no cookie) when the account requires a
   * second factor.
   */
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @ValidatedBody(loginRequestSchema) body: LoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponse> {
    const presented = readSessionToken(req, this.config.auth.session);
    const result = await this.auth.login(body, presented);
    if (result.kind === 'mfa_required') {
      res.status(202);
      const { challenge } = result;
      return {
        mfaChallenge: {
          token: challenge.token,
          purpose: challenge.purpose,
          expiresAt: challenge.expiresAt.toISOString(),
          attemptsAllowed: challenge.attemptsAllowed,
        },
      };
    }
    const { token, session } = result.issued;
    setSessionCookie(res, this.config.auth.session, token, session.absoluteExpiresAt);
    return sessionResponse(result.user, session, token, { required: false, enrolled: false });
  }

  @Post('logout')
  @HttpCode(204)
  @AllowWithoutMfa()
  async logout(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(auth);
    clearSessionCookie(res, this.config.auth.session);
  }

  /** Allowed before a required second factor is satisfied, so clients can see the state. */
  @Get('me')
  @AllowWithoutMfa()
  async me(@CurrentAuth() auth: AuthContext): Promise<AuthSessionResponse> {
    return sessionResponse(auth.user, auth.session, auth.token, await this.mfaState(auth));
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
    return sessionResponse(auth.user, session, token, await this.mfaState(auth));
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
