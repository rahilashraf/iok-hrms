import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  ChallengeEnrollmentConfirmRequest,
  ChallengeRecoverRequest,
  ChallengeVerifyRequest,
  DisableMfaRequest,
  EnrollmentConfirmRequest,
  EnrollmentStartRequest,
  MfaEnrollmentSetup,
  MfaStatusResponse,
  RegenerateRecoveryCodesRequest,
} from '@iok/contracts';
import { AuthorizationService } from '../../access/authorization.service.js';
import { AuditService } from '../../audit/audit.service.js';
import { Clock } from '../../common/clock.js';
import { getRequestContext } from '../../common/context/request-context.js';
import { AppException } from '../../common/errors/app-exception.js';
import { FixedWindowRateLimiter } from '../../common/security/rate-limit.js';
import { APP_CONFIG, type AppConfig } from '../../config/app-config.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { AuthContext, AuthenticatedUser } from '../auth-context.js';
import { LoginProtection } from '../login-protection.js';
import { PasswordHasher } from '../password/password-hasher.js';
import { type IssuedSession, SessionService } from '../session/session.service.js';
import {
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
} from '../session/session-token.js';
import { mfaRequiredByGrants } from './mfa-policy.js';
import {
  generateRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_COUNT,
} from './recovery-codes.js';
import { SecretBox } from './secret-box.js';
import {
  generateTotpSecret,
  matchTotpStep,
  provisioningUri,
  TOTP_PARAMETERS,
  toBase32,
} from './totp.js';

export type ChallengePurpose = 'VERIFY' | 'ENROLL';

export interface IssuedChallenge {
  readonly token: string;
  readonly purpose: ChallengePurpose;
  readonly expiresAt: Date;
  readonly attemptsAllowed: number;
}

/** A completed sign-in: the session (with MFA assurance) and the account it belongs to. */
export interface MfaSignIn {
  readonly user: AuthenticatedUser;
  readonly issued: IssuedSession;
  readonly recoveryCodes?: readonly string[];
}

interface LockedAccount {
  id: string;
  email: string;
  display_name: string;
  status: string;
  credential_state: string;
  version: number;
}

interface CredentialRow {
  id: string;
  status: string;
  secret_ciphertext: Uint8Array | null;
  key_id: string | null;
  expires_at: Date | null;
  last_used_step: bigint | null;
}

type Outcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'wrong_code' }
  | { readonly kind: 'challenge_invalid'; readonly reason: string };

const SYSTEM_MFA = { type: 'SYSTEM', label: 'mfa' } as const;

function challengeInvalid(): AppException {
  return new AppException('MFA_CHALLENGE_INVALID', {
    detail: 'This sign-in step has expired or was already used. Sign in again.',
  });
}

function codeInvalid(attemptsRemaining?: number): AppException {
  return new AppException('MFA_CODE_INVALID', {
    detail:
      attemptsRemaining === undefined
        ? 'The code is incorrect, or the account is temporarily locked.'
        : `The code is incorrect. Attempts remaining for this sign-in: ${attemptsRemaining}.`,
  });
}

/**
 * TOTP multi-factor authentication (Phase 1, Batch 6b).
 *
 * Secrets are AES-256-GCM encrypted at rest; recovery codes and challenge tokens are stored
 * as SHA-256 hashes. Every completion re-checks the account under its row lock (lock order:
 * users → totp_credentials / recovery_codes / mfa_challenges → sessions), consumes the
 * challenge with a conditional update, and records the accepted TOTP time step so a code can
 * never be used twice, even concurrently.
 */
@Injectable()
export class MfaService {
  private readonly box: SecretBox;
  /** Re-authentication attempts on session MFA management, per user. */
  private readonly managementLimiter: FixedWindowRateLimiter;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly authz: AuthorizationService,
    private readonly sessions: SessionService,
    private readonly protection: LoginProtection,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.box = new SecretBox(config.mfa.encryptionKeys);
    this.managementLimiter = new FixedWindowRateLimiter(clock, 5, 15 * 60_000);
  }

  // -------------------------------------------------------------------------
  // Policy and status
  // -------------------------------------------------------------------------

  async isEnrolled(reader: Prisma.TransactionClient, userId: string): Promise<boolean> {
    return (await reader.totpCredential.count({ where: { userId, status: 'ACTIVE' } })) > 0;
  }

  /** Required = enrolled (voluntarily or not) or required by currently effective grants. */
  async requirement(
    reader: Prisma.TransactionClient,
    userId: string,
  ): Promise<{ required: boolean; enrolled: boolean; byRoles: boolean }> {
    const enrolled = await this.isEnrolled(reader, userId);
    const byRoles = mfaRequiredByGrants(await this.authz.loadGrants(userId, reader));
    return { required: enrolled || byRoles, enrolled, byRoles };
  }

  async status(auth: AuthContext): Promise<MfaStatusResponse> {
    const now = this.clock.now();
    const req = await this.requirement(this.prisma, auth.user.id);
    const active = await this.prisma.totpCredential.findFirst({
      where: { userId: auth.user.id, status: 'ACTIVE' },
      select: { confirmedAt: true },
    });
    const pending = await this.prisma.totpCredential.findFirst({
      where: { userId: auth.user.id, status: 'PENDING', expiresAt: { gt: now } },
      select: { expiresAt: true },
    });
    return {
      required: req.required,
      enrolled: req.enrolled,
      verified: auth.session.mfaVerifiedAt !== null,
      enrolledAt: active?.confirmedAt?.toISOString() ?? null,
      recoveryCodesRemaining: req.enrolled ? await this.remainingCodes(auth.user.id) : 0,
      pendingEnrollmentExpiresAt: pending?.expiresAt?.toISOString() ?? null,
    };
  }

  async remainingCodes(userId: string): Promise<number> {
    return this.prisma.recoveryCode.count({
      where: { userId, usedAt: null, revokedAt: null },
    });
  }

  // -------------------------------------------------------------------------
  // Sign-in challenges
  // -------------------------------------------------------------------------

  /**
   * Called by sign-in after the password was verified, inside its transaction (the account
   * row is locked). Earlier open challenges of the account are revoked.
   */
  async issueChallenge(
    tx: Prisma.TransactionClient,
    user: { id: string; version: number },
    purpose: ChallengePurpose,
  ): Promise<IssuedChallenge> {
    const now = this.clock.now();
    await this.revokeOpenChallenges(tx, user.id, 'superseded');
    const ttl =
      purpose === 'ENROLL' ? this.config.mfa.enrollmentTtlMs : this.config.mfa.challengeTtlMs;
    const token = generateSessionToken();
    const challenge = await tx.mfaChallenge.create({
      data: {
        userId: user.id,
        purpose,
        tokenHash: hashSessionToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + ttl),
        maxAttempts: this.config.mfa.challengeMaxAttempts,
        userVersion: user.version,
      },
      select: { id: true, expiresAt: true, maxAttempts: true },
    });
    await this.audit.record(
      {
        action: 'auth.mfa.challenge_issued',
        actor: { type: 'USER', userId: user.id },
        subject: { type: 'mfa_challenge', id: challenge.id },
        details: { purpose, expiresAt: challenge.expiresAt.toISOString() },
      },
      tx,
    );
    return {
      token,
      purpose,
      expiresAt: challenge.expiresAt,
      attemptsAllowed: challenge.maxAttempts,
    };
  }

  async revokeOpenChallenges(
    tx: Prisma.TransactionClient,
    userId: string,
    reason: string,
  ): Promise<number> {
    const result = await tx.mfaChallenge.updateMany({
      where: { userId, consumedAt: null, revokedAt: null },
      data: { revokedAt: this.clock.now(), revocationReason: reason },
    });
    return result.count;
  }

  /** Second factor: a TOTP code. */
  async completeWithCode(
    input: ChallengeVerifyRequest,
    presentedToken: string | undefined,
  ): Promise<MfaSignIn> {
    return this.completeChallenge(
      input.challengeToken,
      'VERIFY',
      'totp',
      presentedToken,
      (tx, account) => this.acceptTotp(tx, account.id, input.code),
    );
  }

  /** Second factor: a one-time recovery code (consumed only if the sign-in completes). */
  async completeWithRecoveryCode(
    input: ChallengeRecoverRequest,
    presentedToken: string | undefined,
  ): Promise<MfaSignIn> {
    return this.completeChallenge(
      input.challengeToken,
      'VERIFY',
      'recovery_code',
      presentedToken,
      async (tx, account) => {
        const normalized = normalizeRecoveryCode(input.recoveryCode);
        if (!normalized) return false;
        const used = await tx.recoveryCode.updateMany({
          where: {
            userId: account.id,
            codeHash: hashRecoveryCode(normalized),
            usedAt: null,
            revokedAt: null,
          },
          data: { usedAt: this.clock.now() },
        });
        if (used.count !== 1) return false;
        const remaining = await tx.recoveryCode.count({
          where: { userId: account.id, usedAt: null, revokedAt: null },
        });
        await this.audit.record(
          {
            action: 'auth.mfa.recovery_code_used',
            actor: { type: 'USER', userId: account.id },
            subject: { type: 'user', id: account.id },
            details: { remaining },
          },
          tx,
        );
        return true;
      },
    );
  }

  /** ENROLL challenge: create (or replace) the pending authenticator; returns setup data. */
  async startChallengeEnrollment(challengeToken: string): Promise<MfaEnrollmentSetup> {
    this.protection.enforceIpRateLimit(getRequestContext()?.ipAddress);
    const challenge = await this.findOpenChallenge(challengeToken, 'ENROLL');
    return this.prisma.$transaction(async (tx) => {
      const account = await this.lockAccount(tx, challenge.userId);
      if (!this.accountUsable(account, challenge.userVersion)) throw challengeInvalid();
      if (await this.isEnrolled(tx, account.id)) throw challengeInvalid();
      const expiresAt = new Date(
        Math.min(
          this.clock.nowMs() + this.config.mfa.enrollmentTtlMs,
          challenge.expiresAt.getTime(),
        ),
      );
      return this.createPending(tx, account, expiresAt, 'sign_in');
    });
  }

  /**
   * ENROLL challenge: prove possession of the new authenticator. Activates it, generates
   * recovery codes and issues the session (MFA verified) in one transaction.
   */
  async confirmChallengeEnrollment(
    input: ChallengeEnrollmentConfirmRequest,
    presentedToken: string | undefined,
  ): Promise<MfaSignIn> {
    let recoveryCodes: string[] = [];
    const signIn = await this.completeChallenge(
      input.challengeToken,
      'ENROLL',
      'enrollment',
      presentedToken,
      async (tx, account) => {
        const step = await this.verifyPending(tx, account.id, input.code);
        if (step === null) return false;
        await this.activatePending(tx, account.id, step, 'sign_in');
        recoveryCodes = await this.replaceRecoveryCodes(tx, account.id, 'enrollment');
        return true;
      },
    );
    return { ...signIn, recoveryCodes };
  }

  // -------------------------------------------------------------------------
  // Session (self-service) management
  // -------------------------------------------------------------------------

  /**
   * Start enrollment from a full session (voluntary enrollment, or replacing an
   * authenticator). Requires the current password, and a current code when an authenticator
   * is already active, so a hijacked session cannot bind the attacker's authenticator.
   */
  async startSessionEnrollment(
    auth: AuthContext,
    input: EnrollmentStartRequest,
  ): Promise<MfaEnrollmentSetup> {
    this.limitManagement(auth.user.id);
    await this.assertPassword(auth, input.currentPassword, 'enrollment_start');
    return this.prisma.$transaction(async (tx) => {
      const account = await this.lockAccount(tx, auth.user.id);
      if (await this.isEnrolled(tx, account.id)) {
        if (!input.code || (await this.acceptTotp(tx, account.id, input.code)) === false) {
          await this.recordFailure(auth.user.id, 'enrollment_start', 'totp');
          throw codeInvalid();
        }
      }
      const expiresAt = new Date(this.clock.nowMs() + this.config.mfa.enrollmentTtlMs);
      return this.createPending(tx, account, expiresAt, 'session');
    });
  }

  /** Confirm session enrollment: activates (replacing any active authenticator). */
  async confirmSessionEnrollment(
    auth: AuthContext,
    input: EnrollmentConfirmRequest,
  ): Promise<{ recoveryCodes: string[] }> {
    this.limitManagement(auth.user.id);
    const result = await this.prisma.$transaction(async (tx) => {
      const account = await this.lockAccount(tx, auth.user.id);
      const step = await this.verifyPending(tx, account.id, input.code);
      if (step === null) return null;
      const replaced = await this.activatePending(tx, account.id, step, 'session');
      const recoveryCodes = await this.replaceRecoveryCodes(tx, account.id, 'enrollment');
      // The code just verified proves the factor for this session.
      await tx.session.updateMany({
        where: { id: auth.session.id, revokedAt: null },
        data: { mfaVerifiedAt: this.clock.now() },
      });
      return { recoveryCodes, replaced };
    });
    if (!result) {
      await this.recordFailure(auth.user.id, 'enrollment_confirm', 'totp');
      throw codeInvalid();
    }
    return { recoveryCodes: result.recoveryCodes };
  }

  /** New recovery codes (the previous set stops working). Requires a current TOTP code. */
  async regenerateRecoveryCodes(
    auth: AuthContext,
    input: RegenerateRecoveryCodesRequest,
  ): Promise<{ recoveryCodes: string[] }> {
    this.limitManagement(auth.user.id);
    const codes = await this.prisma.$transaction(async (tx) => {
      const account = await this.lockAccount(tx, auth.user.id);
      if (!(await this.isEnrolled(tx, account.id))) {
        throw new AppException('CONFLICT', { detail: 'No authenticator is enrolled.' });
      }
      if (!(await this.acceptTotp(tx, account.id, input.code))) return null;
      return this.replaceRecoveryCodes(tx, account.id, 'regenerated');
    });
    if (!codes) {
      await this.recordFailure(auth.user.id, 'recovery_codes_regenerate', 'totp');
      throw codeInvalid();
    }
    return { recoveryCodes: codes };
  }

  /**
   * Batch 4.2 (P4-D4, review F15): step-up for a sensitive self-service change (the employee's own
   * kiosk PIN). A valid session alone is not enough: the current password AND a fresh TOTP code
   * are verified server-side in this same request, with the existing management rate limit,
   * failure auditing and TOTP replay protection (a code's step is accepted once). `work` runs in
   * the transaction that accepted the code, holding the account row lock, so the change commits
   * only together with the code's consumption. No authenticator enrolled: refused.
   */
  async withStepUp<T>(
    auth: AuthContext,
    input: { currentPassword: string; code: string },
    operation: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    this.limitManagement(auth.user.id);
    await this.assertPassword(auth, input.currentPassword, operation);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const account = await this.lockAccount(tx, auth.user.id);
      if (account.status !== 'ACTIVE' || !(await this.isEnrolled(tx, account.id))) {
        throw new AppException('MFA_REQUIRED', {
          detail: 'Set up an authenticator app before changing your kiosk PIN.',
        });
      }
      if (!(await this.acceptTotp(tx, account.id, input.code))) return { ok: false as const };
      return { ok: true as const, value: await work(tx) };
    });
    if (!outcome.ok) {
      await this.recordFailure(auth.user.id, operation, 'totp');
      throw codeInvalid();
    }
    return outcome.value;
  }

  /** Turn MFA off. Only when no current role requires it; needs password and a code. */
  async disable(auth: AuthContext, input: DisableMfaRequest): Promise<void> {
    this.limitManagement(auth.user.id);
    await this.assertPassword(auth, input.currentPassword, 'disable');
    const ok = await this.prisma.$transaction(async (tx) => {
      const account = await this.lockAccount(tx, auth.user.id);
      const req = await this.requirement(tx, account.id);
      if (req.byRoles) {
        throw new AppException('CONFLICT', {
          detail:
            'Multi-factor authentication is required for your roles and cannot be turned off.',
        });
      }
      if (!req.enrolled) {
        throw new AppException('CONFLICT', { detail: 'No authenticator is enrolled.' });
      }
      if (!(await this.acceptTotp(tx, account.id, input.code))) return false;
      await this.revokeFactors(tx, account.id, null, 'user_disabled');
      await this.audit.record(
        {
          action: 'auth.mfa.disabled',
          actor: { type: 'USER', userId: account.id },
          subject: { type: 'user', id: account.id },
        },
        tx,
      );
      return true;
    });
    if (!ok) {
      await this.recordFailure(auth.user.id, 'disable', 'totp');
      throw codeInvalid();
    }
  }

  // -------------------------------------------------------------------------
  // Used by administration (reset) and lifecycle operations
  // -------------------------------------------------------------------------

  /**
   * Revoke every factor of an account: active and pending authenticators (secrets erased),
   * unused recovery codes, open challenges. Caller holds the account row lock.
   */
  async revokeFactors(
    tx: Prisma.TransactionClient,
    userId: string,
    byUserId: string | null,
    reason: string,
  ): Promise<{ credentials: number; recoveryCodes: number; challenges: number }> {
    const now = this.clock.now();
    const credentials = await tx.totpCredential.updateMany({
      where: { userId, status: { in: ['ACTIVE', 'PENDING'] } },
      data: {
        status: 'REVOKED',
        secretCiphertext: null,
        keyId: null,
        revokedAt: now,
        revokedById: byUserId,
        revocationReason: reason,
      },
    });
    const codes = await tx.recoveryCode.updateMany({
      where: { userId, usedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    const challenges = await this.revokeOpenChallenges(tx, userId, reason);
    return { credentials: credentials.count, recoveryCodes: codes.count, challenges };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Common completion of a sign-in challenge:
   * 1. per-IP limit; the challenge must be open and of the right purpose;
   * 2. one attempt is claimed atomically on the challenge (bounded) and counted on the
   *    account's progressive lockout counter *before* checking the factor, so concurrent
   *    guesses cannot exceed the limits and every failure lengthens the next lockout;
   * 3. under the account lock: account still active, unchanged since the password step
   *    (version), factor accepted, challenge consumed exactly once, session issued.
   */
  private async completeChallenge(
    token: string,
    purpose: ChallengePurpose,
    method: 'totp' | 'recovery_code' | 'enrollment',
    presentedToken: string | undefined,
    acceptFactor: (tx: Prisma.TransactionClient, account: LockedAccount) => Promise<boolean>,
  ): Promise<MfaSignIn> {
    this.protection.enforceIpRateLimit(getRequestContext()?.ipAddress);
    const challenge = await this.findOpenChallenge(token, purpose);
    const now = this.clock.now();

    const claimed = await this.prisma.$queryRaw<{ attempts: number; max_attempts: number }[]>`
      UPDATE mfa_challenges SET attempts = attempts + 1
      WHERE id = ${challenge.id}::uuid AND consumed_at IS NULL AND revoked_at IS NULL
        AND expires_at > ${now}::timestamptz AND attempts < max_attempts
      RETURNING attempts, max_attempts`;
    const attempt = claimed[0];
    if (!attempt) throw challengeInvalid();
    const lockout = await this.protection.countSecondFactorAttempt(challenge.userId);

    const outcome: Outcome<MfaSignIn> = await this.prisma
      .$transaction(async (tx): Promise<Outcome<MfaSignIn>> => {
        const account = await this.lockAccount(tx, challenge.userId);
        if (!this.accountUsable(account, challenge.userVersion)) {
          await this.revokeOpenChallenges(tx, account.id, 'account_changed');
          return { kind: 'challenge_invalid', reason: 'account_changed' };
        }
        if (!(await acceptFactor(tx, account))) return { kind: 'wrong_code' };
        const consumed = await tx.mfaChallenge.updateMany({
          where: { id: challenge.id, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
          data: { consumedAt: now },
        });
        if (consumed.count !== 1) {
          // Consumed, revoked or expired concurrently: roll back the factor use as well.
          throw new ChallengeRaceError();
        }
        await tx.user.update({
          where: { id: account.id },
          data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now },
        });
        if (presentedToken && isWellFormedSessionToken(presentedToken)) {
          await this.sessions.revoke(
            tx,
            { tokenHash: hashSessionToken(presentedToken) },
            'SUPERSEDED',
          );
        }
        const issued = await this.sessions.issue(tx, account.id, { mfaVerifiedAt: now });
        await this.audit.record(
          {
            action: 'auth.mfa.verified',
            actor: { type: 'USER', userId: account.id },
            subject: { type: 'mfa_challenge', id: challenge.id },
            details: { method, purpose },
          },
          tx,
        );
        await this.audit.record(
          {
            action: 'auth.login.succeeded',
            actor: { type: 'USER', userId: account.id },
            subject: { type: 'session', id: issued.session.id },
            details: { mfa: method },
          },
          tx,
        );
        return {
          kind: 'ok',
          value: {
            user: { id: account.id, email: account.email, displayName: account.display_name },
            issued,
          },
        };
      })
      .catch((error: unknown) => {
        if (error instanceof ChallengeRaceError) {
          return { kind: 'challenge_invalid', reason: 'concurrent_use' } as const;
        }
        throw error;
      });

    if (outcome.kind === 'ok') return outcome.value;
    if (outcome.kind === 'challenge_invalid') {
      await this.recordChallengeFailure(
        challenge.id,
        challenge.userId,
        method,
        outcome.reason,
        attempt,
      );
      throw challengeInvalid();
    }
    await this.recordChallengeFailure(
      challenge.id,
      challenge.userId,
      method,
      'wrong_code',
      attempt,
    );
    if (lockout.lockedUntil) {
      await this.audit.record({
        action: 'auth.login.locked',
        outcome: 'DENIED',
        actor: SYSTEM_MFA,
        subject: { type: 'user', id: challenge.userId },
        details: { consecutiveFailures: lockout.failedCount, step: 'mfa' },
      });
    }
    const remaining = attempt.max_attempts - attempt.attempts;
    if (remaining <= 0) {
      await this.prisma.mfaChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null, revokedAt: null },
        data: { revokedAt: this.clock.now(), revocationReason: 'attempts_exhausted' },
      });
      throw challengeInvalid();
    }
    throw codeInvalid(remaining);
  }

  private async findOpenChallenge(token: string, purpose: ChallengePurpose) {
    if (!isWellFormedSessionToken(token)) throw challengeInvalid();
    const challenge = await this.prisma.mfaChallenge.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      select: {
        id: true,
        userId: true,
        purpose: true,
        expiresAt: true,
        userVersion: true,
        consumedAt: true,
        revokedAt: true,
        attempts: true,
        maxAttempts: true,
      },
    });
    if (
      !challenge ||
      challenge.purpose !== purpose ||
      challenge.consumedAt ||
      challenge.revokedAt ||
      challenge.expiresAt <= this.clock.now() ||
      challenge.attempts >= challenge.maxAttempts
    ) {
      throw challengeInvalid();
    }
    return challenge;
  }

  private async lockAccount(tx: Prisma.TransactionClient, userId: string): Promise<LockedAccount> {
    const rows = await tx.$queryRaw<LockedAccount[]>`
      SELECT id, email::text AS email, display_name, status::text AS status,
             credential_state::text AS credential_state, version
      FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const account = rows[0];
    if (!account) throw challengeInvalid();
    return account;
  }

  /** Active, signs in with a password, and unchanged since the password step. */
  private accountUsable(account: LockedAccount, version: number): boolean {
    return (
      account.status === 'ACTIVE' &&
      account.credential_state === 'PASSWORD_SET' &&
      account.version === version
    );
  }

  private async lockCredential(
    tx: Prisma.TransactionClient,
    userId: string,
    status: 'ACTIVE' | 'PENDING',
  ): Promise<CredentialRow | undefined> {
    const rows = await tx.$queryRaw<CredentialRow[]>`
      SELECT id, status::text AS status, secret_ciphertext, key_id, expires_at, last_used_step
      FROM totp_credentials
      WHERE user_id = ${userId}::uuid AND status = ${status}::totp_credential_status
      FOR UPDATE`;
    return rows[0];
  }

  private secretOf(userId: string, credential: CredentialRow): Buffer {
    if (!credential.secret_ciphertext || !credential.key_id) throw new Error('Secret missing');
    return this.box.open(
      { ciphertext: credential.secret_ciphertext, keyId: credential.key_id },
      associatedData(userId, credential.id),
    );
  }

  /**
   * Accept a code for the ACTIVE authenticator: the step must be newer than the last accepted
   * step (single use, including against concurrent requests: the row is locked).
   */
  private async acceptTotp(
    tx: Prisma.TransactionClient,
    userId: string,
    code: string,
  ): Promise<boolean> {
    const credential = await this.lockCredential(tx, userId, 'ACTIVE');
    if (!credential) return false;
    const secret = this.secretOf(userId, credential);
    const step = matchTotpStep(secret, code, this.clock.nowMs());
    if (step === null) return false;
    if (credential.last_used_step !== null && BigInt(step) <= credential.last_used_step) {
      return false; // replay
    }
    const rotated = this.box.isStale(credential.key_id ?? '')
      ? this.box.seal(secret, associatedData(userId, credential.id))
      : null;
    await tx.totpCredential.update({
      where: { id: credential.id },
      data: {
        lastUsedStep: BigInt(step),
        ...(rotated ? { secretCiphertext: rotated.ciphertext, keyId: rotated.keyId } : {}),
      },
    });
    return true;
  }

  /** The accepted step for the PENDING authenticator, or null (wrong, expired or none). */
  private async verifyPending(
    tx: Prisma.TransactionClient,
    userId: string,
    code: string,
  ): Promise<number | null> {
    const pending = await this.lockCredential(tx, userId, 'PENDING');
    if (!pending || !pending.expires_at || pending.expires_at <= this.clock.now()) return null;
    return matchTotpStep(this.secretOf(userId, pending), code, this.clock.nowMs());
  }

  private async createPending(
    tx: Prisma.TransactionClient,
    account: LockedAccount,
    expiresAt: Date,
    via: 'sign_in' | 'session',
  ): Promise<MfaEnrollmentSetup> {
    const now = this.clock.now();
    // At most one pending enrollment: a new start replaces (and erases) the previous one.
    await tx.totpCredential.updateMany({
      where: { userId: account.id, status: 'PENDING' },
      data: {
        status: 'REVOKED',
        secretCiphertext: null,
        keyId: null,
        revokedAt: now,
        revocationReason: 'superseded',
      },
    });
    const id = randomUUID();
    const secret = generateTotpSecret();
    const sealed = this.box.seal(secret, associatedData(account.id, id));
    await tx.totpCredential.create({
      data: {
        id,
        userId: account.id,
        status: 'PENDING',
        secretCiphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        createdAt: now,
        expiresAt,
      },
    });
    await this.audit.record(
      {
        action: 'auth.mfa.enrollment_started',
        actor: { type: 'USER', userId: account.id },
        subject: { type: 'user', id: account.id },
        details: { via, expiresAt: expiresAt.toISOString() },
      },
      tx,
    );
    return {
      secret: toBase32(secret),
      otpauthUri: provisioningUri(secret, this.config.mfa.issuer, account.email),
      algorithm: TOTP_PARAMETERS.algorithm,
      digits: TOTP_PARAMETERS.digits,
      period: TOTP_PARAMETERS.period,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /** PENDING → ACTIVE (any previous ACTIVE is revoked). Returns whether one was replaced. */
  private async activatePending(
    tx: Prisma.TransactionClient,
    userId: string,
    step: number,
    via: 'sign_in' | 'session',
  ): Promise<boolean> {
    const now = this.clock.now();
    const replaced = await tx.totpCredential.updateMany({
      where: { userId, status: 'ACTIVE' },
      data: {
        status: 'REVOKED',
        secretCiphertext: null,
        keyId: null,
        revokedAt: now,
        revokedById: userId,
        revocationReason: 'replaced',
      },
    });
    const activated = await tx.totpCredential.updateMany({
      where: { userId, status: 'PENDING', expiresAt: { gt: now } },
      data: { status: 'ACTIVE', confirmedAt: now, expiresAt: null, lastUsedStep: BigInt(step) },
    });
    if (activated.count !== 1) throw new Error('Pending authenticator changed while locked');
    await this.audit.record(
      {
        action: 'auth.mfa.enrollment_confirmed',
        actor: { type: 'USER', userId },
        subject: { type: 'user', id: userId },
        details: { via, replacedPrevious: replaced.count > 0 },
      },
      tx,
    );
    return replaced.count > 0;
  }

  private async replaceRecoveryCodes(
    tx: Prisma.TransactionClient,
    userId: string,
    reason: 'enrollment' | 'regenerated',
  ): Promise<string[]> {
    const now = this.clock.now();
    const revoked = await tx.recoveryCode.updateMany({
      where: { userId, usedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    await tx.recoveryCode.createMany({
      data: codes.map((code) => ({
        userId,
        codeHash: hashRecoveryCode(normalizeRecoveryCode(code) ?? ''),
        createdAt: now,
      })),
    });
    await this.audit.record(
      {
        action: 'auth.mfa.recovery_codes_generated',
        actor: { type: 'USER', userId },
        subject: { type: 'user', id: userId },
        details: { reason, count: codes.length, previousRevoked: revoked.count },
      },
      tx,
    );
    return codes;
  }

  private limitManagement(userId: string): void {
    const decision = this.managementLimiter.hit(userId);
    if (!decision.allowed) {
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many attempts. Please wait before trying again.',
        headers: { 'Retry-After': String(decision.resetSeconds) },
      });
    }
  }

  private async assertPassword(auth: AuthContext, password: string, operation: string) {
    const credential = await this.prisma.passwordCredential.findUnique({
      where: { userId: auth.user.id },
      select: { passwordHash: true },
    });
    if (!credential || !(await this.hasher.verify(credential.passwordHash, password))) {
      await this.recordFailure(auth.user.id, operation, 'password');
      throw new AppException('VALIDATION_FAILED', {
        detail: 'Re-authentication failed.',
        errors: [
          {
            location: 'body',
            path: 'currentPassword',
            code: 'incorrect',
            message: 'The current password is incorrect',
          },
        ],
      });
    }
  }

  private async recordFailure(userId: string, operation: string, factor: string): Promise<void> {
    await this.audit.record({
      action: 'auth.mfa.verification_failed',
      outcome: 'FAILURE',
      actor: { type: 'USER', userId },
      subject: { type: 'user', id: userId },
      details: { operation, factor },
    });
  }

  private async recordChallengeFailure(
    challengeId: string,
    userId: string,
    method: string,
    reason: string,
    attempt: { attempts: number; max_attempts: number },
  ): Promise<void> {
    await this.audit.record({
      action: 'auth.mfa.verification_failed',
      outcome: 'FAILURE',
      actor: SYSTEM_MFA,
      subject: { type: 'mfa_challenge', id: challengeId },
      details: {
        userId,
        method,
        reason,
        attempt: attempt.attempts,
        maxAttempts: attempt.max_attempts,
      },
    });
  }
}

class ChallengeRaceError extends Error {
  constructor() {
    super('Challenge consumed concurrently');
    this.name = 'ChallengeRaceError';
  }
}

/** Binds a ciphertext to its owner and row (a copied ciphertext fails authentication). */
function associatedData(userId: string, credentialId: string): string {
  return `iok-hrms/totp/v1:${userId}:${credentialId}`;
}
