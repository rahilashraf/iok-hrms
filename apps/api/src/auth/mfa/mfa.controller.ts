import { Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import {
  type ChallengeEnrollmentConfirmedResponse,
  type ChallengeEnrollmentConfirmRequest,
  challengeEnrollmentConfirmRequestSchema,
  type ChallengeEnrollmentStartRequest,
  challengeEnrollmentStartRequestSchema,
  type AuthSessionResponse,
  type ChallengeRecoverRequest,
  challengeRecoverRequestSchema,
  type ChallengeVerifyRequest,
  challengeVerifyRequestSchema,
  type DisableMfaRequest,
  disableMfaRequestSchema,
  type EnrollmentConfirmRequest,
  enrollmentConfirmRequestSchema,
  type EnrollmentStartRequest,
  enrollmentStartRequestSchema,
  type MfaEnrollmentSetup,
  type MfaStatusResponse,
  type RecoveryCodesResponse,
  type RegenerateRecoveryCodesRequest,
  regenerateRecoveryCodesRequestSchema,
} from '@iok/contracts';
import type { Request, Response } from 'express';
import { SelfService } from '../../access/access-decorators.js';
import { ValidatedBody } from '../../common/validation/zod-validation.pipe.js';
import { APP_CONFIG, type AppConfig } from '../../config/app-config.js';
import {
  AllowWithoutMfa,
  type AuthContext,
  CurrentAuth,
  MfaChallengeRoute,
} from '../auth-context.js';
import { sessionResponse } from '../session-response.js';
import { readSessionToken, setSessionCookie } from '../session/session-cookie.js';
import { type MfaSignIn, MfaService } from './mfa.service.js';

/**
 * Multi-factor authentication.
 *
 * - `challenge/*` routes have no session: they are authorised only by the sign-in challenge
 *   token (password already verified) and are rate limited and attempt limited. `ENROLL`
 *   challenges permit enrollment only; neither kind permits anything else.
 * - Every other route needs a full session (self-service). A session that has not satisfied
 *   a required second factor can reach only `GET /auth/mfa` (see AuthGuard).
 * Every response is `Cache-Control: no-store` (global middleware).
 */
@SelfService()
@Controller('auth/mfa')
export class MfaController {
  constructor(
    private readonly mfa: MfaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ---- Sign-in challenge (no session) -------------------------------------------------

  @MfaChallengeRoute()
  @Post('challenge/verify')
  @HttpCode(200)
  async verify(
    @ValidatedBody(challengeVerifyRequestSchema) body: ChallengeVerifyRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponse> {
    return this.signedIn(res, await this.mfa.completeWithCode(body, this.presented(req)));
  }

  @MfaChallengeRoute()
  @Post('challenge/recover')
  @HttpCode(200)
  async recover(
    @ValidatedBody(challengeRecoverRequestSchema) body: ChallengeRecoverRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthSessionResponse> {
    return this.signedIn(res, await this.mfa.completeWithRecoveryCode(body, this.presented(req)));
  }

  @MfaChallengeRoute()
  @Post('challenge/enrollment')
  @HttpCode(200)
  startChallengeEnrollment(
    @ValidatedBody(challengeEnrollmentStartRequestSchema) body: ChallengeEnrollmentStartRequest,
  ): Promise<MfaEnrollmentSetup> {
    return this.mfa.startChallengeEnrollment(body.challengeToken);
  }

  @MfaChallengeRoute()
  @Post('challenge/enrollment/confirm')
  @HttpCode(200)
  async confirmChallengeEnrollment(
    @ValidatedBody(challengeEnrollmentConfirmRequestSchema) body: ChallengeEnrollmentConfirmRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChallengeEnrollmentConfirmedResponse> {
    const signIn = await this.mfa.confirmChallengeEnrollment(body, this.presented(req));
    return { ...this.signedIn(res, signIn), recoveryCodes: [...(signIn.recoveryCodes ?? [])] };
  }

  // ---- Session (self-service) ---------------------------------------------------------

  @Get()
  @AllowWithoutMfa()
  status(@CurrentAuth() auth: AuthContext): Promise<MfaStatusResponse> {
    return this.mfa.status(auth);
  }

  @Post('enrollment')
  @HttpCode(200)
  startEnrollment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(enrollmentStartRequestSchema) body: EnrollmentStartRequest,
  ): Promise<MfaEnrollmentSetup> {
    return this.mfa.startSessionEnrollment(auth, body);
  }

  @Post('enrollment/confirm')
  @HttpCode(200)
  confirmEnrollment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(enrollmentConfirmRequestSchema) body: EnrollmentConfirmRequest,
  ): Promise<RecoveryCodesResponse> {
    return this.mfa.confirmSessionEnrollment(auth, body);
  }

  @Post('recovery-codes')
  @HttpCode(200)
  regenerate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(regenerateRecoveryCodesRequestSchema) body: RegenerateRecoveryCodesRequest,
  ): Promise<RecoveryCodesResponse> {
    return this.mfa.regenerateRecoveryCodes(auth, body);
  }

  @Post('disable')
  @HttpCode(204)
  async disable(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(disableMfaRequestSchema) body: DisableMfaRequest,
  ): Promise<void> {
    await this.mfa.disable(auth, body);
  }

  private presented(req: Request): string | undefined {
    return readSessionToken(req, this.config.auth.session);
  }

  private signedIn(res: Response, signIn: MfaSignIn): AuthSessionResponse {
    const { token, session } = signIn.issued;
    setSessionCookie(res, this.config.auth.session, token, session.absoluteExpiresAt);
    return sessionResponse(signIn.user, session, token, { required: true, enrolled: true });
  }
}
