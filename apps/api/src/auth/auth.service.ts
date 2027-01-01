import { Injectable, Logger } from '@nestjs/common';
import type { ChangePasswordRequest, LoginRequest, SessionSummary } from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { approximateIp } from '../common/ip.js';
import { FixedWindowRateLimiter } from '../common/security/rate-limit.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditThrottle } from './audit-throttle.js';
import type { AuthContext, AuthenticatedUser } from './auth-context.js';
import { LoginFailureFloor } from './login-failure-floor.js';
import { LoginProtection } from './login-protection.js';
import { PasswordHasher } from './password/password-hasher.js';
import { PasswordPolicy } from './password/password-policy.js';
import { type IssuedChallenge, MfaService } from './mfa/mfa.service.js';
import { type IssuedSession, SessionService } from './session/session.service.js';
import { hashSessionToken } from './session/session-token.js';

/**
 * Result of a sign-in. Accounts that require MFA (privileged roles, or enrolled) never get a
 * session from the password alone: they get a short-lived, single-purpose challenge
 * (`VERIFY` the enrolled factor, or `ENROLL` one first), completed by MfaService.
 */
export type LoginResult =
  | {
      readonly kind: 'authenticated';
      readonly user: AuthenticatedUser;
      readonly issued: IssuedSession;
    }
  | { readonly kind: 'mfa_required'; readonly challenge: IssuedChallenge };

/** One message for every sign-in failure: never reveals whether the account exists. */
const SIGN_IN_FAILED =
  'The email or password is incorrect, or the account is temporarily locked. Please try again later.';

const anonymous = { type: 'SYSTEM', label: 'anonymous-client' } as const;

/** Account or credential state changed between verification and session issue. */
class StaleAccountStateError extends Error {
  constructor() {
    super('Account state changed concurrently');
    this.name = 'StaleAccountStateError';
  }
}

export function normalizeEmail(email: string): string {
  return email.normalize('NFKC').trim().toLowerCase();
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly blockedAttemptAudit = new AuditThrottle(5 * 60_000);
  private readonly passwordChangeLimiter: FixedWindowRateLimiter;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
    private readonly hasher: PasswordHasher,
    private readonly policy: PasswordPolicy,
    private readonly protection: LoginProtection,
    private readonly mfa: MfaService,
    private readonly clock: Clock,
    private readonly failureFloor: LoginFailureFloor,
  ) {
    this.passwordChangeLimiter = new FixedWindowRateLimiter(clock, 5, 15 * 60_000);
  }

  /**
   * Password sign-in. Every failure path costs one Argon2 verification and ends in the same
   * INVALID_CREDENTIALS response, so neither the message nor the timing distinguishes an
   * unknown email, an inactive or locked account, or a wrong password.
   *
   * SF-2 option A: once the rate limiter has admitted the attempt, every outcome other than a
   * session or an MFA challenge is held until at least `LOGIN_FAILURE_MIN_MS` after the attempt
   * started, which hides the remaining few-millisecond difference in database work between the
   * paths. 429 is decided before any account lookup, is the same for every email, and is not
   * held; neither are successful sign-ins.
   */
  async login(input: LoginRequest, presentedToken: string | undefined): Promise<LoginResult> {
    const startedAt = this.failureFloor.start();
    const email = normalizeEmail(input.email);
    this.protection.enforceRateLimits(getRequestContext()?.ipAddress, email);
    try {
      return await this.verifyAndSignIn(email, input, presentedToken);
    } catch (error) {
      await this.failureFloor.hold(startedAt);
      throw error;
    }
  }

  private async verifyAndSignIn(
    email: string,
    input: LoginRequest,
    presentedToken: string | undefined,
  ): Promise<LoginResult> {
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        displayName: true,
        status: true,
        credentialState: true,
        passwordCredential: { select: { passwordHash: true } },
      },
    });

    if (!user) {
      await this.hasher.verifyDummy(input.password);
      await this.recordFailure(undefined, 'unknown_account');
      throw this.signInFailed();
    }

    // INVITED/DEACTIVATED accounts, accounts without a password, and accounts whose password
    // an administrator has invalidated (RESET_REQUIRED) cannot sign in with a password.
    if (
      user.status !== 'ACTIVE' ||
      user.credentialState !== 'PASSWORD_SET' ||
      !user.passwordCredential
    ) {
      await this.hasher.verifyDummy(input.password);
      await this.recordFailure(user.id, 'account_unavailable');
      throw this.signInFailed();
    }

    const claim = await this.protection.claimAttempt(user.id);
    if (!claim.allowed) {
      await this.hasher.verifyDummy(input.password);
      if (this.blockedAttemptAudit.shouldRecord(user.id, this.clock.nowMs())) {
        await this.audit.record({
          action: 'auth.login.blocked',
          outcome: 'DENIED',
          actor: anonymous,
          subject: { type: 'user', id: user.id },
          details: { reason: 'account_locked' },
        });
      }
      throw this.signInFailed();
    }

    const storedHash = user.passwordCredential.passwordHash;
    if (!(await this.hasher.verify(storedHash, input.password))) {
      await this.recordFailure(user.id, 'invalid_password', claim.failedCount);
      if (claim.lockedUntil) {
        await this.audit.record({
          action: 'auth.login.locked',
          outcome: 'DENIED',
          actor: { type: 'SYSTEM', label: 'auth' },
          subject: { type: 'user', id: user.id },
          details: {
            consecutiveFailures: claim.failedCount,
            lockedSeconds: Math.round((claim.lockedUntil.getTime() - this.clock.nowMs()) / 1000),
          },
        });
      }
      throw this.signInFailed();
    }

    // Parameters changed since this hash was made: upgrade it now that we know the password.
    const upgradedHash = this.hasher.needsRehash(storedHash)
      ? await this.hasher.hash(input.password)
      : undefined;

    let result: IssuedSession | IssuedChallenge;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const now = this.clock.now();
        // The password was verified outside this transaction (Argon2 is slow and must not
        // hold locks). Re-check, under the account lock, that nothing changed meanwhile.
        const version = await this.lockAccountAndConfirmCredential(tx, user.id, storedHash);
        if (version === null) {
          throw new StaleAccountStateError();
        }
        if (upgradedHash) {
          await tx.passwordCredential.update({
            where: { userId: user.id },
            data: { passwordHash: upgradedHash },
          });
        }
        // MFA is decided from the account's currently effective grants, under its lock.
        const mfa = await this.mfa.requirement(tx, user.id);
        if (mfa.required) {
          // No session yet. The failure counter is NOT reset here: it is reset only when the
          // second factor succeeds, so password + MFA guesses share one progressive lockout.
          return this.mfa.issueChallenge(
            tx,
            { id: user.id, version },
            mfa.enrolled ? 'VERIFY' : 'ENROLL',
          );
        }
        await tx.user.update({
          where: { id: user.id },
          data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now },
        });
        // A browser that signs in again drops its previous session.
        if (presentedToken) {
          await this.sessions.revoke(
            tx,
            { tokenHash: hashSessionToken(presentedToken) },
            'SUPERSEDED',
          );
        }
        const session = await this.sessions.issue(tx, user.id);
        await this.audit.record(
          {
            action: 'auth.login.succeeded',
            actor: { type: 'USER', userId: user.id },
            subject: { type: 'session', id: session.session.id },
            details: { parametersUpgraded: upgradedHash !== undefined },
          },
          tx,
        );
        return session;
      });
    } catch (error) {
      if (!(error instanceof StaleAccountStateError)) throw error;
      // Same response as any other failure: no account-state or enumeration signal.
      await this.recordFailure(user.id, 'account_changed');
      throw this.signInFailed();
    }

    if ('purpose' in result) return { kind: 'mfa_required', challenge: result };
    return {
      kind: 'authenticated',
      user: { id: user.id, email: user.email, displayName: user.displayName },
      issued: result,
    };
  }

  async logout(auth: AuthContext): Promise<void> {
    await this.endSession(auth, auth.session.id, 'LOGOUT', 'auth.logout.succeeded');
  }

  /**
   * Change the signed-in user's password.
   *
   * Every other session is revoked, and the current session is *rotated*: revoked and
   * replaced by a new one (new cookie and CSRF token) in the same transaction. The user stays
   * signed in on this device, and a copy of the old cookie becomes useless.
   */
  async changePassword(auth: AuthContext, input: ChangePasswordRequest): Promise<IssuedSession> {
    const limit = this.passwordChangeLimiter.hit(auth.user.id);
    if (!limit.allowed) {
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many password change attempts. Please wait before trying again.',
        headers: { 'Retry-After': String(limit.resetSeconds) },
      });
    }

    const credential = await this.prisma.passwordCredential.findUnique({
      where: { userId: auth.user.id },
      select: { passwordHash: true },
    });
    if (
      !credential ||
      !(await this.hasher.verify(credential.passwordHash, input.currentPassword))
    ) {
      await this.audit.record({
        action: 'auth.password.change_failed',
        outcome: 'FAILURE',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'user', id: auth.user.id },
        details: { reason: 'current_password_incorrect' },
      });
      throw new AppException('VALIDATION_FAILED', {
        detail: 'The password could not be changed.',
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

    const problems = this.policy.check(input.newPassword, {
      email: auth.user.email,
      displayName: auth.user.displayName,
      currentPassword: input.currentPassword,
    });
    if (problems.length > 0) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'The new password does not meet the password policy.',
        errors: problems.map((message) => ({
          location: 'body' as const,
          path: 'newPassword',
          code: 'password_policy',
          message: `The new password ${message}`,
        })),
      });
    }

    const newHash = await this.hasher.hash(input.newPassword);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const now = this.clock.now();
        // Lock order (everywhere): users → password_credentials → sessions.
        if (
          (await this.lockAccountAndConfirmCredential(
            tx,
            auth.user.id,
            credential.passwordHash,
          )) === null
        ) {
          throw new StaleAccountStateError();
        }
        await tx.user.update({
          where: { id: auth.user.id },
          data: { credentialState: 'PASSWORD_SET', version: { increment: 1 } },
        });
        await tx.passwordCredential.update({
          where: { userId: auth.user.id },
          data: { passwordHash: newHash, changedAt: now },
        });
        const revokedOthers = await this.sessions.revoke(
          tx,
          { userId: auth.user.id, id: { not: auth.session.id } },
          'PASSWORD_CHANGED',
        );
        // The session making this request must still be active (not revoked meanwhile).
        if ((await this.sessions.revoke(tx, { id: auth.session.id }, 'PASSWORD_CHANGED')) !== 1) {
          throw new StaleAccountStateError();
        }
        const issued = await this.sessions.issue(tx, auth.user.id, {
          mfaVerifiedAt: auth.session.mfaVerifiedAt,
        });
        await this.audit.record(
          {
            action: 'auth.password.changed',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'user', id: auth.user.id },
            details: { revokedOthers, rotatedCurrent: true },
          },
          tx,
        );
        return issued;
      });
    } catch (error) {
      if (!(error instanceof StaleAccountStateError)) throw error;
      // The account, credential or this session changed concurrently: nothing was written.
      throw new AppException('UNAUTHENTICATED', { detail: 'Sign in to continue.' });
    }
  }

  async listSessions(auth: AuthContext): Promise<SessionSummary[]> {
    const sessions = await this.prisma.session.findMany({
      where: { userId: auth.user.id, ...this.sessions.activeWhere() },
      orderBy: { lastSeenAt: 'desc' },
      select: {
        id: true,
        createdAt: true,
        lastSeenAt: true,
        idleExpiresAt: true,
        absoluteExpiresAt: true,
        userAgent: true,
        ipAddress: true,
      },
    });
    return sessions.map((session) => ({
      id: session.id,
      current: session.id === auth.session.id,
      createdAt: session.createdAt.toISOString(),
      lastSeenAt: session.lastSeenAt.toISOString(),
      idleExpiresAt: session.idleExpiresAt.toISOString(),
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
      userAgent: session.userAgent,
      approximateIp: approximateIp(session.ipAddress),
    }));
  }

  /**
   * Revoke one of the caller's own sessions. Someone else's session, or an unknown or
   * already-ended one, gets the same 404, so session IDs cannot be probed.
   * Returns true when the caller ended their current session (the cookie must be cleared).
   */
  async revokeSession(auth: AuthContext, sessionId: string): Promise<boolean> {
    const ended = await this.endSession(auth, sessionId, 'USER_REVOKED', 'auth.session.revoked');
    if (!ended) {
      throw new AppException('NOT_FOUND', { detail: 'No active session with this ID.' });
    }
    return sessionId === auth.session.id;
  }

  async revokeOtherSessions(auth: AuthContext): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const revoked = await this.sessions.revoke(
        tx,
        { userId: auth.user.id, id: { not: auth.session.id }, ...this.sessions.activeWhere() },
        'USER_REVOKED',
      );
      await this.audit.record(
        {
          action: 'auth.session.revoked_others',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: auth.user.id },
          details: { revokedCount: revoked },
        },
        tx,
      );
      return revoked;
    });
  }

  private async endSession(
    auth: AuthContext,
    sessionId: string,
    reason: 'LOGOUT' | 'USER_REVOKED',
    action: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const revoked = await this.sessions.revoke(
        tx,
        { id: sessionId, userId: auth.user.id },
        reason,
      );
      if (revoked === 0) return false;
      await this.audit.record(
        {
          action,
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'session', id: sessionId },
          details: { current: sessionId === auth.session.id },
        },
        tx,
      );
      return true;
    });
  }

  /**
   * Inside a transaction: lock the account row (FOR UPDATE), then confirm, with a fresh
   * statement, that the account is still active with a password and that the stored hash is
   * exactly the one the caller verified against. Every account-state or credential change
   * also writes the users row in its own transaction, so it either committed before this lock
   * was granted (and is seen here) or waits until this transaction commits (and then sees, and
   * revokes, the session issued here). Never call this with Argon2 work pending.
   */
  /**
   * Lock the account row and confirm it is still ACTIVE with the verified password hash.
   * Returns the account version (null if anything changed).
   */
  private async lockAccountAndConfirmCredential(
    tx: Prisma.TransactionClient,
    userId: string,
    verifiedHash: string,
  ): Promise<number | null> {
    const rows = await tx.$queryRaw<
      { status: string; credential_state: string; version: number }[]
    >`
      SELECT status::text AS status, credential_state::text AS credential_state, version
      FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const account = rows[0];
    if (account?.status !== 'ACTIVE' || account.credential_state !== 'PASSWORD_SET') return null;
    const credential = await tx.passwordCredential.findUnique({
      where: { userId },
      select: { passwordHash: true },
    });
    return credential?.passwordHash === verifiedHash ? account.version : null;
  }

  private async recordFailure(
    userId: string | undefined,
    reason: 'unknown_account' | 'account_unavailable' | 'invalid_password' | 'account_changed',
    consecutiveFailures?: number,
  ): Promise<void> {
    // The attempted email is never stored: people sometimes type a password into it.
    await this.audit.record({
      action: 'auth.login.failed',
      outcome: 'FAILURE',
      actor: anonymous,
      ...(userId ? { subject: { type: 'user', id: userId } } : {}),
      details: {
        reason,
        ...(consecutiveFailures === undefined ? {} : { consecutiveFailures }),
      },
    });
  }

  private signInFailed(): AppException {
    this.logger.debug('Sign-in rejected');
    return new AppException('INVALID_CREDENTIALS', { detail: SIGN_IN_FAILED });
  }
}
