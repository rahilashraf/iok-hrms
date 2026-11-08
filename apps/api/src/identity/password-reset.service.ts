import { Inject, Injectable } from '@nestjs/common';
import type {
  CompletePasswordResetRequest,
  IdentityVerification,
  IssuePasswordResetRequest,
  PasswordResetIssuedResponse,
  PasswordResetPreviewResponse,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { lockAccessControl } from '../access/delegation.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { PasswordHasher } from '../auth/password/password-hasher.js';
import { PasswordPolicy } from '../auth/password/password-policy.js';
import { SessionService } from '../auth/session/session.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AccountControl, holdsProtectedAuthority } from './account-control.js';
import { AccountLinkDeliveryFactory } from './account-link-delivery.js';
import {
  buildAccountLink,
  generateOneTimeToken,
  hashOneTimeToken,
  maskEmail,
} from './account-links.js';
import { invalidLink, policyError } from './invitation.service.js';

/**
 * Administrator-initiated password reset (decision Q10). There is no self-service "forgot
 * password" endpoint: the only public endpoints take a one-time token an administrator issued.
 *
 * Issuing a reset immediately blocks the old password (credential state RESET_REQUIRED),
 * signs the account out everywhere and supersedes any earlier reset link. The existing
 * password is never revealed or returned: it is replaced when the user completes the reset.
 */
export interface LockedAccount {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly status: string;
  readonly credential_state: string;
  readonly version: number;
}

/** `SELECT … FOR UPDATE` of one account (lock order: users first, after the advisory lock). */
export async function lockAccount(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<LockedAccount | undefined> {
  const rows = await tx.$queryRaw<LockedAccount[]>`
    SELECT id, email::text AS email, display_name, status::text AS status,
           credential_state::text AS credential_state, version
    FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  return rows[0];
}

/** How long one administrator may not both reset a person's password and their MFA. */
export const SEPARATION_OF_DUTIES_MS = 24 * 3_600_000;

/**
 * Separation of duties: resetting both the password and the second factor hands over an
 * account completely, so the same administrator may not do both within 24 hours (a second
 * authorised administrator must do the other).
 */
export async function assertSeparateFromMfaReset(
  tx: Prisma.TransactionClient,
  actorId: string,
  targetId: string,
  now: Date,
): Promise<void> {
  const recentMfaReset = await tx.totpCredential.count({
    where: {
      userId: targetId,
      revokedById: actorId,
      // B13-8 confirmation review: revoking factors at link (untrusted credential) counts as an
      // MFA reset for separation of duties, so the person who linked cannot also reset alone.
      revocationReason: { in: ['admin_reset', 'account_linked_untrusted'] },
      revokedAt: { gt: new Date(now.getTime() - SEPARATION_OF_DUTIES_MS) },
    },
  });
  if (recentMfaReset > 0) {
    throw new AccessRefusal(
      'FORBIDDEN',
      'You reset this account’s multi-factor authentication recently (or removed it by linking the account). Another administrator must reset its password.',
      {
        action: 'access.escalation_blocked',
        subject: { type: 'user', id: targetId },
        details: { reason: 'separation_of_duties', operation: 'password_reset' },
      },
    );
  }
}

export interface IssuedReset {
  readonly reset: { id: string; userId: string; createdAt: Date; expiresAt: Date };
  readonly token: string;
  readonly email: string;
  readonly displayName: string;
}

@Injectable()
export class PasswordResetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly control: AccountControl,
    private readonly audit: AuditService,
    private readonly hasher: PasswordHasher,
    private readonly policy: PasswordPolicy,
    private readonly sessions: SessionService,
    private readonly delivery: AccountLinkDeliveryFactory,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly authz: AuthorizationService,
  ) {}

  async issue(
    auth: AuthContext,
    input: IssuePasswordResetRequest,
  ): Promise<PasswordResetIssuedResponse> {
    const issued = await this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      if (input.userId === auth.user.id) {
        throw new AccessRefusal(
          'FORBIDDEN',
          'You cannot reset your own password here. Use change password instead.',
          {
            action: 'access.escalation_blocked',
            subject: { type: 'user', id: input.userId },
            details: { reason: 'own_account', operation: 'password_reset' },
          },
        );
      }
      // Lock order: access-control lock (taken by run) → users → reset tokens → sessions.
      const target = await lockAccount(tx, input.userId);
      if (!target) throw new AccessRefusal('NOT_FOUND', 'No user with this ID.');
      if (
        target.status !== 'ACTIVE' ||
        (target.credential_state !== 'PASSWORD_SET' && target.credential_state !== 'RESET_REQUIRED')
      ) {
        throw new AccessRefusal(
          'CONFLICT',
          'Only active accounts with a password can be reset. Pending accounts need their invitation reissued.',
        );
      }
      // Resetting a password hands over the account: only someone who could grant every role
      // the target holds may do it (an Admin cannot take over an Owner or Payroll Staff).
      await this.control.assertControls(
        tx,
        auth,
        actorGrants,
        target,
        'password_reset',
        input.identityVerification,
      );
      return this.issueLocked(tx, auth.user.id, target, input.reason, {
        issuerTrusted: holdsProtectedAuthority(actorGrants),
        ...(input.identityVerification ? { identityVerification: input.identityVerification } : {}),
      });
    });
    return this.deliver(issued);
  }

  /**
   * Issue a reset for an account the caller has locked (`SELECT … FOR UPDATE`) and authorised:
   * RESET_REQUIRED, sessions revoked, earlier links revoked, new link, audit. Also used by
   * reactivation.
   */
  async issueLocked(
    tx: Prisma.TransactionClient,
    actorId: string,
    target: LockedAccount,
    reason: string,
    provenance: {
      /** Decision B13-8: the issuer holds organization-wide workforce.read_protected. */
      readonly issuerTrusted: boolean;
      readonly identityVerification?: IdentityVerification;
    },
  ): Promise<IssuedReset> {
    const now = this.clock.now();
    await assertSeparateFromMfaReset(tx, actorId, target.id, now);
    await tx.user.update({
      where: { id: target.id },
      data: {
        credentialState: 'RESET_REQUIRED',
        version: { increment: 1 },
        failedLoginCount: 0,
        lockedUntil: null,
      },
    });
    const superseded = await tx.passwordResetToken.updateMany({
      where: { userId: target.id, status: 'PENDING' },
      data: { status: 'REVOKED', revokedAt: now },
    });
    // Sign-in challenges started with the old password die too (the version bump alone
    // would already void them; revoking makes it explicit).
    await tx.mfaChallenge.updateMany({
      where: { userId: target.id, consumedAt: null, revokedAt: null },
      data: { revokedAt: now, revocationReason: 'password_reset' },
    });
    const revokedSessions = await this.sessions.revoke(tx, { userId: target.id }, 'PASSWORD_RESET');
    const token = generateOneTimeToken();
    const reset = await tx.passwordResetToken.create({
      data: {
        userId: target.id,
        tokenHash: hashOneTimeToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + this.config.accounts.passwordResetTtlMs),
        issuedById: actorId,
        issuerTrusted: provenance.issuerTrusted,
      },
      select: { id: true, userId: true, createdAt: true, expiresAt: true },
    });
    await this.audit.record(
      {
        action: 'identity.password_reset.issued',
        actor: { type: 'USER', userId: actorId },
        subject: { type: 'user', id: target.id },
        reason,
        details: {
          resetId: reset.id,
          expiresAt: reset.expiresAt.toISOString(),
          signedOutCount: revokedSessions,
          supersededResets: superseded.count,
          issuerTrusted: provenance.issuerTrusted,
          ...(provenance.identityVerification
            ? { identityVerification: provenance.identityVerification.method }
            : {}),
        },
      },
      tx,
    );
    return { reset, token, email: target.email, displayName: target.display_name };
  }

  /** Hand the link to the delivery channel (after commit); the link is returned only for MANUAL. */
  async deliver(issued: IssuedReset): Promise<PasswordResetIssuedResponse> {
    const url = buildAccountLink(this.config.accounts.publicUrl, 'resetPassword', issued.token);
    const delivery = await this.delivery.create().deliver({
      kind: 'password_reset',
      to: issued.email,
      displayName: issued.displayName,
      url,
      expiresAt: issued.reset.expiresAt,
    });
    return {
      reset: {
        id: issued.reset.id,
        userId: issued.reset.userId,
        createdAt: issued.reset.createdAt.toISOString(),
        expiresAt: issued.reset.expiresAt.toISOString(),
      },
      delivery,
      ...(delivery.channel === 'MANUAL' ? { resetUrl: url } : {}),
    };
  }

  async preview(token: string): Promise<PasswordResetPreviewResponse> {
    const reset = await this.findUsable(token);
    return { email: maskEmail(reset.user.email), expiresAt: reset.expiresAt.toISOString() };
  }

  /** Set the new password; consumes the token, revokes sessions. Does not sign the user in. */
  async complete(input: CompletePasswordResetRequest): Promise<{ email: string }> {
    const candidate = await this.findUsable(input.token);
    const problems = this.policy.check(input.password, {
      email: candidate.user.email,
      displayName: candidate.user.displayName,
    });
    if (problems.length > 0) throw policyError(problems);
    const current = await this.prisma.passwordCredential.findUnique({
      where: { userId: candidate.userId },
      select: { passwordHash: true },
    });
    if (current && (await this.hasher.verify(current.passwordHash, input.password))) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'Choose a new password that differs from the previous one.',
        errors: [
          {
            location: 'body',
            path: 'password',
            code: 'password_reused',
            message: 'The new password must differ from the previous one.',
          },
        ],
      });
    }
    const passwordHash = await this.hasher.hash(input.password); // slow: before any lock

    const email = await this.prisma.$transaction(async (tx) => {
      const now = this.clock.now();
      // Lock order: access-control lock (shared; the issuer's authority is re-read below) →
      // users → password_credentials → sessions → reset tokens.
      await lockAccessControl(tx, 'shared');
      const rows = await tx.$queryRaw<
        {
          email: string;
          status: string;
          credential_state: string;
          person_id: string | null;
        }[]
      >`
        SELECT email::text AS email, status::text AS status,
               credential_state::text AS credential_state, person_id
        FROM users WHERE id = ${candidate.userId}::uuid FOR UPDATE`;
      const user = rows[0];
      const reset = await tx.passwordResetToken.findUnique({
        where: { id: candidate.id },
        select: { status: true, expiresAt: true, issuerTrusted: true, issuedById: true },
      });
      if (
        user?.status !== 'ACTIVE' ||
        user.credential_state !== 'RESET_REQUIRED' ||
        reset?.status !== 'PENDING' ||
        reset.expiresAt <= now
      ) {
        return null;
      }
      // Decision B13-8: the link is trusted only if its issuer held organization-wide
      // workforce.read_protected when issuing it AND still does now (active, same authority).
      const issuer = reset.issuerTrusted
        ? await tx.user.findUnique({ where: { id: reset.issuedById }, select: { status: true } })
        : null;
      const trustedLink =
        reset.issuerTrusted &&
        issuer?.status === 'ACTIVE' &&
        holdsProtectedAuthority(await this.authz.loadGrants(reset.issuedById, tx));
      // A linked account's password may only come from a trusted link. Linking revokes untrusted
      // links, so this is defence in depth (and the database CHECK enforces it).
      if (user.person_id !== null && !trustedLink) return null;
      await tx.passwordCredential.upsert({
        where: { userId: candidate.userId },
        create: { userId: candidate.userId, passwordHash, changedAt: now },
        update: { passwordHash, changedAt: now },
      });
      await tx.user.update({
        where: { id: candidate.userId },
        data: {
          credentialState: 'PASSWORD_SET',
          credentialTrusted: trustedLink,
          version: { increment: 1 },
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });
      const revokedSessions = await this.sessions.revoke(
        tx,
        { userId: candidate.userId },
        'PASSWORD_RESET',
      );
      const used = await tx.passwordResetToken.updateMany({
        where: { id: candidate.id, status: 'PENDING' },
        data: { status: 'USED', usedAt: now },
      });
      if (used.count !== 1) throw new Error('Reset token changed while locked'); // unreachable
      await this.audit.record(
        {
          action: 'identity.password_reset.completed',
          actor: { type: 'USER', userId: candidate.userId },
          subject: { type: 'user', id: candidate.userId },
          details: {
            resetId: candidate.id,
            signedOutCount: revokedSessions,
            trustedLink,
          },
        },
        tx,
      );
      return maskEmail(user.email);
    });
    if (email === null) throw invalidLink();
    return { email };
  }

  private async findUsable(token: string) {
    const reset = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashOneTimeToken(token) },
      include: {
        user: { select: { email: true, displayName: true, status: true, credentialState: true } },
      },
    });
    if (
      !reset ||
      reset.status !== 'PENDING' ||
      reset.expiresAt <= this.clock.now() ||
      reset.user.status !== 'ACTIVE' ||
      reset.user.credentialState !== 'RESET_REQUIRED'
    ) {
      throw invalidLink();
    }
    return reset;
  }
}
