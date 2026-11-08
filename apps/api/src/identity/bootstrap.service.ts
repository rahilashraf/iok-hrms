import { Inject, Injectable } from '@nestjs/common';
import { lockAccessControl } from '../access/delegation.js';
import { AuditService } from '../audit/audit.service.js';
import { normalizeEmail } from '../auth/auth.service.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { buildAccountLink } from './account-links.js';
import { InvitationService } from './invitation.service.js';

export type BootstrapRefusalReason =
  'already_initialized' | 'invitation_pending' | 'account_exists';

export class BootstrapRefusal extends Error {
  constructor(
    readonly reason: BootstrapRefusalReason,
    message: string,
  ) {
    super(message);
    this.name = 'BootstrapRefusal';
  }
}

export interface BootstrapOwnerInput {
  readonly email: string;
  readonly displayName: string;
  /** Who ran the command (recorded in the audit trail). */
  readonly operator: string;
  /** Replace a still-pending bootstrap invitation (lost link). */
  readonly reissue: boolean;
}

export interface BootstrapOwnerResult {
  readonly invitationId: string;
  readonly userId: string;
  readonly expiresAt: Date;
  /** Contains the one-time token. Shown once to the operator; never stored or logged. */
  readonly activationUrl: string;
}

/**
 * First-Owner bootstrap (operator command only; there is no HTTP endpoint).
 *
 * Creates an INVITED account and a BOOTSTRAP_OWNER invitation for the Owner role. No
 * password is set here: the Owner chooses one through the normal activation flow, and the
 * invitation is only accepted while still no active Owner exists. Once any Owner is active,
 * the command refuses: it can never be used to take over or add to an initialised system
 * (further Owners and Payroll Staff are invited by an Owner through the API).
 *
 * Concurrency: runs under the access-control advisory lock; simultaneous runs serialise and
 * the second sees the first's pending invitation (or Owner). A partial unique index also
 * allows only one pending invitation per account.
 */
@Injectable()
export class BootstrapService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invitations: InvitationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async inviteFirstOwner(input: BootstrapOwnerInput): Promise<BootstrapOwnerResult> {
    const email = normalizeEmail(input.email);
    const actor = { type: 'CLI', label: `bootstrap-owner by ${input.operator}` } as const;
    try {
      const issued = await this.prisma.$transaction(async (tx) => {
        await lockAccessControl(tx);
        if (await this.invitations.activeOwnerExists(tx)) {
          throw new BootstrapRefusal(
            'already_initialized',
            'An active Owner already exists. Bootstrap is only for a new installation; ' +
              'Owners invite further Owners and Payroll Staff through the application.',
          );
        }
        const replaced = await this.endPendingBootstrap(tx, input.reissue);
        const userId = await this.prepareOwnerAccount(tx, email, input.displayName);
        const ownerRole = await tx.role.findUniqueOrThrow({
          where: { key: 'OWNER' },
          select: { id: true },
        });
        const invitation = await this.invitations.issue(tx, {
          userId,
          purpose: 'BOOTSTRAP_OWNER',
          invitedById: null,
          roles: [{ roleId: ownerRole.id, scopeType: 'ORGANIZATION' }],
          // B13-8: the operator command's own link; the Owner it creates holds
          // organization-wide workforce.read_protected anyway. Never a linked account (below).
          issuerTrusted: true,
        });
        await this.audit.record(
          {
            action: 'identity.bootstrap.owner_invited',
            actor,
            source: 'CLI',
            subject: { type: 'user', id: userId },
            details: {
              invitationId: invitation.id,
              expiresAt: invitation.expiresAt.toISOString(),
              ...(replaced ? { replacedInvitationId: replaced } : {}),
            },
          },
          tx,
        );
        return { ...invitation, userId };
      });
      return {
        invitationId: issued.id,
        userId: issued.userId,
        expiresAt: issued.expiresAt,
        activationUrl: buildAccountLink(this.config.accounts.publicUrl, 'activate', issued.token),
      };
    } catch (error) {
      if (error instanceof BootstrapRefusal) {
        await this.audit.record({
          action: 'identity.bootstrap.refused',
          outcome: 'DENIED',
          actor,
          source: 'CLI',
          details: { reason: error.reason },
        });
      }
      throw error;
    }
  }

  /** Returns the id of the replaced invitation, if any. */
  private async endPendingBootstrap(
    tx: Prisma.TransactionClient,
    reissue: boolean,
  ): Promise<string | null> {
    const pending = await tx.invitation.findFirst({
      where: { purpose: 'BOOTSTRAP_OWNER', status: 'PENDING' },
      select: { id: true, expiresAt: true },
    });
    if (!pending) return null;
    const expired = pending.expiresAt <= this.clock.now();
    if (!expired && !reissue) {
      throw new BootstrapRefusal(
        'invitation_pending',
        'A bootstrap invitation is already pending. Use it, or run again with --reissue to ' +
          'replace it (the old link stops working).',
      );
    }
    await this.invitations.endInvitation(
      tx,
      pending.id,
      'SUPERSEDED',
      expired ? 'expired_replaced' : 'reissued',
      null,
    );
    return pending.id;
  }

  /**
   * A new INVITED account, or the existing INVITED one with no other pending invitation that is
   * not linked to a Person.
   */
  private async prepareOwnerAccount(
    tx: Prisma.TransactionClient,
    email: string,
    displayName: string,
  ): Promise<string> {
    const existing = await tx.user.findUnique({
      where: { email },
      select: { id: true, status: true, personId: true },
    });
    if (!existing) {
      const user = await tx.user.create({
        data: { email, displayName, status: 'INVITED', credentialState: 'NONE' },
        select: { id: true },
      });
      return user.id;
    }
    const otherPending = await tx.invitation.count({
      where: { userId: existing.id, status: 'PENDING' },
    });
    // B13-6/B13-8 (re-review Low-1): never hand a link for an account that belongs to a Person
    // on record to the operator; that is recovery, which needs an Owner or HR Officer.
    if (existing.status !== 'INVITED' || otherPending > 0 || existing.personId !== null) {
      // Never converts or takes over an existing account.
      throw new BootstrapRefusal(
        'account_exists',
        'An account with this email already exists. Use a different email address.',
      );
    }
    await tx.user.update({ where: { id: existing.id }, data: { displayName } });
    return existing.id;
  }
}
