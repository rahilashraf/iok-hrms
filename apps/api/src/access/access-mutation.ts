import { Injectable } from '@nestjs/common';
import type { ErrorCode, PermissionKey } from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AppException, type AppExceptionOptions } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuthorizationService } from './authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from './authorization.types.js';
import { lockAccessControl } from './delegation.js';
import { mfaRequiredByGrants } from '../auth/mfa/mfa-policy.js';

/** A refusal decided inside a transaction; audited after the rollback, then thrown. */
export class AccessRefusal extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail: string,
    readonly audit?: {
      action: string;
      details: Record<string, unknown>;
      subject?: { type: string; id: string };
    },
    readonly options: AppExceptionOptions = {},
  ) {
    super(detail);
    this.name = 'AccessRefusal';
  }
}

/**
 * Runs an access-control mutation the same way everywhere (roles, grants, invitations,
 * password resets, and from Phase 2 organization changes with a shared lock):
 * 1. take the access-control advisory lock (exclusive by default; shared for organization
 *    and workforce changes, which must not interleave with access changes);
 * 2. re-check that the actor's account and session are still active, and re-read the
 *    actor's authority inside the transaction (it may have been revoked since the request
 *    was authorised); require every listed permission organisation-wide;
 * 3. run `work`.
 * An {@link AccessRefusal} rolls everything back; its audit record is written after the
 * rollback (so it survives) and it becomes the matching API error.
 */
@Injectable()
export class AccessMutations {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  async run<T>(
    auth: AuthContext,
    permissions: readonly PermissionKey[],
    work: (tx: Prisma.TransactionClient, actorGrants: EffectiveGrant[]) => Promise<T>,
    options: {
      readonly lock?: 'exclusive' | 'shared';
      /**
       * Interactive-transaction limits (Prisma defaults: wait 2 s, run 5 s). Raised only by
       * bulk writers such as the Salah timetable (Batch 3.1B).
       */
      readonly transaction?: { readonly maxWait?: number; readonly timeout?: number };
    } = {},
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockAccessControl(tx, options.lock ?? 'exclusive');
        // The request was authenticated before the lock: its account or session may have
        // ended since (deactivation, revocation, sign-out). Re-read both now. Deactivation takes
        // this lock too, so it cannot change between this check and the commit.
        const now = this.clock.now();
        const current = await tx.$queryRaw<
          { ok: boolean; mfa_verified: boolean; mfa_enrolled: boolean }[]
        >`
          SELECT (u.status = 'ACTIVE' AND u.credential_state = 'PASSWORD_SET'
                  AND s.revoked_at IS NULL AND s.idle_expires_at > ${now}::timestamptz
                  AND s.absolute_expires_at > ${now}::timestamptz) AS ok,
                 (s.mfa_verified_at IS NOT NULL) AS mfa_verified,
                 EXISTS (SELECT 1 FROM totp_credentials t
                         WHERE t.user_id = u.id AND t.status = 'ACTIVE') AS mfa_enrolled
          FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.id = ${auth.session.id}::uuid AND s.user_id = ${auth.user.id}::uuid`;
        if (current[0]?.ok !== true) {
          throw new AccessRefusal('UNAUTHENTICATED', 'Sign in to continue.', {
            action: 'access.denied',
            details: { required: [...permissions], where: 'transaction', cause: 'session_ended' },
          });
        }
        const actorGrants = await this.authz.loadGrants(auth.user.id, tx);
        // Fresh grants may include a role granted after the guard ran: the session must meet
        // the MFA requirement of the authority actually used here.
        const session = current[0];
        if (
          session &&
          !session.mfa_verified &&
          (session.mfa_enrolled || mfaRequiredByGrants(actorGrants))
        ) {
          throw new AccessRefusal(
            'MFA_REQUIRED',
            'Multi-factor authentication is required for this account. Sign in again to complete it.',
            {
              action: 'access.denied',
              details: { required: [...permissions], where: 'transaction', cause: 'mfa_required' },
            },
          );
        }
        for (const permission of permissions) {
          if (!(await this.authz.grantsCover(actorGrants, auth, permission, ORGANIZATION_TARGET))) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'You do not have permission to perform this action.',
              {
                action: 'access.denied',
                details: { required: [...permissions], where: 'transaction' },
              },
            );
          }
        }
        return work(tx, actorGrants);
      }, options.transaction);
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      if (error.audit) {
        await this.audit.record({
          action: error.audit.action,
          outcome: 'DENIED',
          actor: { type: 'USER', userId: auth.user.id },
          ...(error.audit.subject ? { subject: error.audit.subject } : {}),
          details: error.audit.details,
        });
      }
      throw new AppException(error.code, { detail: error.detail, ...error.options });
    }
  }
}
