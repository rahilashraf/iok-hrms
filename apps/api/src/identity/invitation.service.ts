import { Inject, Injectable } from '@nestjs/common';
import {
  type ActivationPreviewResponse,
  type CompleteActivationRequest,
  type CreateInvitationRequest,
  type InvitationIssuedResponse,
  type InvitationSummary,
  type ReissueInvitationRequest,
  type ScopeType,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { checkDelegation, lockAccessControl } from '../access/delegation.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { normalizeEmail } from '../auth/auth.service.js';
import { PasswordHasher } from '../auth/password/password-hasher.js';
import { PasswordPolicy } from '../auth/password/password-policy.js';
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

/** The one answer for every unusable link: never reveals whether it was unknown, used… */
export function invalidLink(): AppException {
  return new AppException('INVALID_TOKEN', {
    detail: 'This link is invalid or has expired. Ask an administrator for a new one.',
  });
}

interface RoleIntent {
  readonly roleId: string;
  readonly scopeType: ScopeType;
}

const SUMMARY_INCLUDE = {
  user: { select: { email: true, displayName: true, personId: true } },
  roles: { include: { role: { select: { key: true, name: true } } } },
} as const satisfies Prisma.InvitationInclude;

type InvitationRow = Prisma.InvitationGetPayload<{ include: typeof SUMMARY_INCLUDE }>;

export type ActivationOutcome =
  | { readonly kind: 'activated'; readonly email: string }
  | { readonly kind: 'rejected'; readonly reason: string; readonly invitationId: string };

@Injectable()
export class InvitationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly hasher: PasswordHasher,
    private readonly policy: PasswordPolicy,
    private readonly delivery: AccountLinkDeliveryFactory,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly control: AccountControl,
  ) {}

  // -------------------------------------------------------------------------
  // Administrators
  // -------------------------------------------------------------------------

  /**
   * Invite a new person. Creates an INVITED account (no credential, no grants) and an
   * invitation carrying the intended roles; grants are created only at acceptance, after
   * re-authorisation. Never touches an existing ACTIVE or DEACTIVATED account.
   */
  async create(
    auth: AuthContext,
    input: CreateInvitationRequest,
  ): Promise<InvitationIssuedResponse> {
    const email = normalizeEmail(input.email);
    const issued = await this.mutations.run(
      auth,
      ['users.manage', 'roles.assign'],
      async (tx, actorGrants) => {
        await this.assertCanInviteWith(tx, auth, actorGrants, input.roles, null);
        // B13-6 (re-review F1): inviting an email that already has an INVITED account reuses
        // that account, superseding an expired or revoked invitation. If the account is linked
        // to a Person, that is a credential recovery and needs protected-details authority.
        const existing = await tx.user.findUnique({
          where: { email },
          select: { id: true, status: true },
        });
        if (existing?.status === 'INVITED') {
          await this.control.assertRecoveryAuthority(
            tx,
            actorGrants,
            existing.id,
            'invitation_create',
            input.identityVerification,
          );
        }
        const userId = await this.prepareInvitee(tx, email, input.displayName);
        const invitation = await this.issue(tx, {
          userId,
          purpose: 'INVITE',
          invitedById: auth.user.id,
          roles: input.roles,
          issuerTrusted: holdsProtectedAuthority(actorGrants),
        });
        await this.audit.record(
          {
            action: 'identity.invitation.created',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'user', id: userId },
            ...(input.reason ? { reason: input.reason } : {}),
            details: {
              invitationId: invitation.id,
              roles: await this.describeRoles(tx, input.roles),
              expiresAt: invitation.expiresAt.toISOString(),
              issuerTrusted: holdsProtectedAuthority(actorGrants),
              ...(input.identityVerification
                ? { identityVerification: input.identityVerification.method }
                : {}),
            },
          },
          tx,
        );
        return invitation;
      },
    );
    return this.deliverInvitation(issued.id, issued.token);
  }

  /** Replace a pending invitation (lost or expired link): old token dies, new one issued. */
  async reissue(
    auth: AuthContext,
    invitationId: string,
    input: ReissueInvitationRequest = {},
  ): Promise<InvitationIssuedResponse> {
    const issued = await this.mutations.run(
      auth,
      ['users.manage', 'roles.assign'],
      async (tx, actorGrants) => {
        const old = await this.lockInvitation(tx, invitationId);
        if (!old) throw new AccessRefusal('NOT_FOUND', 'No invitation with this ID.');
        if (old.status !== 'PENDING' || old.purpose !== 'INVITE') {
          throw new AccessRefusal('CONFLICT', 'Only pending invitations can be reissued.');
        }
        const roles = await tx.invitationRole.findMany({
          where: { invitationId },
          select: { roleId: true, scopeType: true },
        });
        await this.assertCanInviteWith(tx, auth, actorGrants, roles, old.user_id);
        // B13-6: a pending account may already be linked to a Person (INVITED accounts can be
        // linked); a new activation link hands it over, so it needs protected-details authority.
        await this.control.assertRecoveryAuthority(
          tx,
          actorGrants,
          old.user_id,
          'invitation_reissue',
          input.identityVerification,
        );
        await this.endInvitation(tx, invitationId, 'SUPERSEDED', 'superseded', auth.user.id);
        const invitation = await this.issue(tx, {
          userId: old.user_id,
          purpose: 'INVITE',
          invitedById: auth.user.id,
          roles,
          issuerTrusted: holdsProtectedAuthority(actorGrants),
        });
        await this.audit.record(
          {
            action: 'identity.invitation.reissued',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'user', id: old.user_id },
            details: {
              invitationId: invitation.id,
              previousInvitationId: invitationId,
              issuerTrusted: holdsProtectedAuthority(actorGrants),
              ...(input.identityVerification
                ? { identityVerification: input.identityVerification.method }
                : {}),
            },
          },
          tx,
        );
        return invitation;
      },
    );
    return this.deliverInvitation(issued.id, issued.token);
  }

  /** Cancel a pending invitation. Symmetric with granting: only by someone who could issue it. */
  async revoke(
    auth: AuthContext,
    invitationId: string,
    reason: string,
  ): Promise<InvitationSummary> {
    await this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const invitation = await this.lockInvitation(tx, invitationId);
      if (!invitation || invitation.status !== 'PENDING') {
        throw new AccessRefusal('NOT_FOUND', 'No pending invitation with this ID.');
      }
      const roles = await tx.invitationRole.findMany({
        where: { invitationId },
        select: { roleId: true, scopeType: true },
      });
      await this.assertCanInviteWith(tx, auth, actorGrants, roles, invitation.user_id);
      await this.endInvitation(tx, invitationId, 'REVOKED', 'admin_revoked', auth.user.id);
      await this.audit.record(
        {
          action: 'identity.invitation.revoked',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: invitation.user_id },
          reason,
          details: { invitationId },
        },
        tx,
      );
    });
    return this.summary(invitationId);
  }

  async list(status?: InvitationSummary['status']): Promise<InvitationSummary[]> {
    const rows = await this.prisma.invitation.findMany({
      where: status ? { status } : {},
      include: SUMMARY_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((row) => this.toSummary(row));
  }

  // -------------------------------------------------------------------------
  // Invitees (public, authenticated only by the one-time token)
  // -------------------------------------------------------------------------

  async preview(token: string): Promise<ActivationPreviewResponse> {
    const invitation = await this.findUsable(token);
    return {
      email: maskEmail(invitation.user.email),
      displayName: invitation.user.displayName,
      expiresAt: invitation.expiresAt.toISOString(),
    };
  }

  /**
   * Accept: set the password, activate the account, create the intended grants, consume the
   * invitation. Everything is re-authorised at this moment (the invitation may be days old):
   * the inviter must still be active and still able to grant every role; a bootstrap
   * invitation is only valid while no active Owner exists. Does not sign the user in.
   */
  async accept(input: CompleteActivationRequest): Promise<{ email: string }> {
    const candidate = await this.findUsable(input.token);
    const problems = this.policy.check(input.password, {
      email: candidate.user.email,
      displayName: candidate.user.displayName,
    });
    if (problems.length > 0) throw policyError(problems);
    const passwordHash = await this.hasher.hash(input.password); // slow: before any lock

    const outcome = await this.prisma.$transaction(async (tx) =>
      this.acceptLocked(tx, candidate.id, candidate.userId, passwordHash),
    );
    if (outcome.kind === 'rejected') {
      await this.audit.record({
        action: 'identity.invitation.rejected',
        outcome: 'DENIED',
        actor: { type: 'SYSTEM', label: 'activation' },
        subject: { type: 'invitation', id: outcome.invitationId },
        details: { reason: outcome.reason },
      });
      throw invalidLink();
    }
    return { email: outcome.email };
  }

  // -------------------------------------------------------------------------
  // Internals (also used by the bootstrap service)
  // -------------------------------------------------------------------------

  /**
   * Find or prepare the INVITED account for `email`. Existing ACTIVE/DEACTIVATED accounts
   * are refused (never silently changed); a still-pending invitation must be reissued
   * instead; an expired pending one is superseded.
   */
  async prepareInvitee(
    tx: Prisma.TransactionClient,
    email: string,
    displayName: string,
  ): Promise<string> {
    const existing = await tx.user.findUnique({
      where: { email },
      select: { id: true, status: true },
    });
    if (!existing) {
      const user = await tx.user.create({
        data: { email, displayName, status: 'INVITED', credentialState: 'NONE' },
        select: { id: true },
      });
      return user.id;
    }
    if (existing.status !== 'INVITED') {
      throw new AccessRefusal('CONFLICT', 'An account with this email already exists.');
    }
    const pending = await tx.invitation.findFirst({
      where: { userId: existing.id, status: 'PENDING' },
      select: { id: true, expiresAt: true },
    });
    if (pending && pending.expiresAt > this.clock.now()) {
      throw new AccessRefusal(
        'CONFLICT',
        'An invitation for this email is already pending. Reissue it instead.',
      );
    }
    if (pending) await this.endInvitation(tx, pending.id, 'SUPERSEDED', 'expired_replaced', null);
    await tx.user.update({ where: { id: existing.id }, data: { displayName } });
    return existing.id;
  }

  /** Create an invitation; returns the raw token (for delivery only, never stored). */
  async issue(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      purpose: 'INVITE' | 'BOOTSTRAP_OWNER';
      invitedById: string | null;
      roles: readonly RoleIntent[];
      /**
       * Decision B13-8: the issuer holds organization-wide workforce.read_protected (always true
       * for the operator bootstrap command). Recorded on the account at activation.
       */
      issuerTrusted: boolean;
    },
  ): Promise<{ id: string; token: string; expiresAt: Date }> {
    const now = this.clock.now();
    const token = generateOneTimeToken();
    const invitation = await tx.invitation.create({
      data: {
        userId: input.userId,
        purpose: input.purpose,
        tokenHash: hashOneTimeToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + this.config.accounts.invitationTtlMs),
        invitedById: input.invitedById,
        issuerTrusted: input.issuerTrusted,
        roles: { create: input.roles.map((r) => ({ roleId: r.roleId, scopeType: r.scopeType })) },
      },
      select: { id: true, expiresAt: true },
    });
    return { id: invitation.id, token, expiresAt: invitation.expiresAt };
  }

  async endInvitation(
    tx: Prisma.TransactionClient,
    invitationId: string,
    status: 'REVOKED' | 'SUPERSEDED',
    reason: string,
    byUserId: string | null,
  ): Promise<void> {
    await tx.invitation.updateMany({
      where: { id: invitationId, status: 'PENDING' },
      data: {
        status,
        revokedAt: this.clock.now(),
        revokedById: byUserId,
        revocationReason: reason,
      },
    });
  }

  async summary(invitationId: string): Promise<InvitationSummary> {
    const row = await this.prisma.invitation.findUniqueOrThrow({
      where: { id: invitationId },
      include: SUMMARY_INCLUDE,
    });
    return this.toSummary(row);
  }

  private async deliverInvitation(invitationId: string, token: string) {
    const invitation = await this.summary(invitationId);
    const url = buildAccountLink(this.config.accounts.publicUrl, 'activate', token);
    const deliverer = this.delivery.create();
    const delivery = await deliverer.deliver({
      kind: 'invitation',
      to: invitation.email,
      displayName: invitation.displayName,
      url,
      expiresAt: new Date(invitation.expiresAt),
    });
    // MANUAL: the link is handed to the authorised administrator once, here, and nowhere else.
    return {
      invitation,
      delivery,
      ...(delivery.channel === 'MANUAL' ? { activationUrl: url } : {}),
    };
  }

  /** Roles must exist, be active, be grantable at the scope, and be delegable by the actor. */
  private async assertCanInviteWith(
    tx: Prisma.TransactionClient,
    auth: AuthContext,
    actorGrants: Awaited<ReturnType<AuthorizationService['loadGrants']>>,
    intents: readonly RoleIntent[],
    targetUserId: string | null,
  ): Promise<void> {
    for (const intent of intents) {
      const role = await tx.role.findUnique({
        where: { id: intent.roleId },
        select: {
          id: true,
          key: true,
          isActive: true,
          grantableScopes: true,
          permissions: { select: { permissionKey: true } },
        },
      });
      if (!role) throw new AccessRefusal('NOT_FOUND', 'No role with this ID.');
      if (!role.isActive)
        throw new AccessRefusal('CONFLICT', 'An inactive role cannot be granted.');
      if (!role.grantableScopes.includes(intent.scopeType)) {
        throw new AccessRefusal(
          'VALIDATION_FAILED',
          'A role cannot be granted at this scope.',
          undefined,
          {
            errors: [
              {
                location: 'body',
                path: 'roles',
                code: 'scope_not_grantable',
                message: `Role can be granted at: ${role.grantableScopes.join(', ')}`,
              },
            ],
          },
        );
      }
      const refusal = checkDelegation({
        actorUserId: auth.user.id,
        actorGrants,
        targetUserId,
        role: { key: role.key, permissions: role.permissions.map((p) => p.permissionKey) },
        scope: intent.scopeType,
      });
      if (refusal) {
        throw new AccessRefusal('FORBIDDEN', 'You cannot invite with this role.', {
          action: 'access.escalation_blocked',
          details: {
            reason: refusal.reason,
            operation: 'invite',
            roleId: role.id,
            roleKey: role.key,
            scopeType: intent.scopeType,
            ...(refusal.missingPermissions
              ? { missingPermissions: [...refusal.missingPermissions] }
              : {}),
          },
        });
      }
    }
  }

  private async findUsable(token: string) {
    const invitation = await this.prisma.invitation.findUnique({
      where: { tokenHash: hashOneTimeToken(token) },
      include: { user: { select: { email: true, displayName: true, status: true } } },
    });
    if (
      !invitation ||
      invitation.status !== 'PENDING' ||
      invitation.expiresAt <= this.clock.now() ||
      invitation.user.status !== 'INVITED'
    ) {
      throw invalidLink();
    }
    return invitation;
  }

  private async lockInvitation(tx: Prisma.TransactionClient, invitationId: string) {
    const rows = await tx.$queryRaw<
      {
        id: string;
        user_id: string;
        status: string;
        purpose: string;
        expires_at: Date;
        invited_by_id: string | null;
        issuer_trusted: boolean;
      }[]
    >`SELECT id, user_id, status::text AS status, purpose::text AS purpose, expires_at,
             invited_by_id, issuer_trusted
      FROM invitations WHERE id = ${invitationId}::uuid FOR UPDATE`;
    return rows[0];
  }

  /**
   * Lock order: access-control lock → users (invitee) → invitations → password_credentials →
   * grants. Returns `rejected` (after committing the revocation) instead of throwing,
   * so a stale invitation is consumed even though the activation fails.
   */
  private async acceptLocked(
    tx: Prisma.TransactionClient,
    invitationId: string,
    inviteeId: string,
    passwordHash: string,
  ): Promise<ActivationOutcome> {
    await lockAccessControl(tx);
    const now = this.clock.now();
    const users = await tx.$queryRaw<{ email: string; status: string; person_id: string | null }[]>`
      SELECT email::text AS email, status::text AS status, person_id FROM users
      WHERE id = ${inviteeId}::uuid FOR UPDATE`;
    const invitation = await this.lockInvitation(tx, invitationId);
    // Consumed, revoked or expired meanwhile: nothing to write.
    if (
      !invitation ||
      invitation.user_id !== inviteeId ||
      invitation.status !== 'PENDING' ||
      invitation.expires_at <= now
    ) {
      return { kind: 'rejected', reason: 'not_pending', invitationId };
    }
    const reject = async (reason: string): Promise<ActivationOutcome> => {
      await this.endInvitation(tx, invitationId, 'REVOKED', reason, null);
      return { kind: 'rejected', reason, invitationId };
    };

    const invitee = users[0];
    if (!invitee || invitee.status !== 'INVITED') return reject('account_unavailable');
    // Decision B13-8: the link is trusted only if its issuer held organization-wide
    // workforce.read_protected when issuing it AND still holds it now (re-checked below).
    let trustedLink = invitation.issuer_trusted;

    const intents = await tx.invitationRole.findMany({
      where: { invitationId },
      select: {
        scopeType: true,
        role: {
          select: {
            id: true,
            key: true,
            isActive: true,
            grantableScopes: true,
            permissions: { select: { permissionKey: true } },
          },
        },
      },
    });
    if (intents.some((i) => !i.role.isActive || !i.role.grantableScopes.includes(i.scopeType))) {
      return reject('role_unavailable');
    }

    if (invitation.purpose === 'BOOTSTRAP_OWNER') {
      if (await this.activeOwnerExists(tx)) return reject('owner_exists');
    } else {
      // Re-authorise with the inviter's authority *now*, not when the invitation was made.
      const inviterId = invitation.invited_by_id;
      const inviter = inviterId
        ? await tx.user.findUnique({ where: { id: inviterId }, select: { status: true } })
        : null;
      if (!inviterId || inviter?.status !== 'ACTIVE') return reject('inviter_authority_lost');
      const inviterGrants = await this.authz.loadGrants(inviterId, tx);
      trustedLink = trustedLink && holdsProtectedAuthority(inviterGrants);
      const holds = (key: string) =>
        inviterGrants.some((g) => g.scopeType === 'ORGANIZATION' && g.permissions.has(key));
      if (!holds('users.manage') || !holds('roles.assign')) return reject('inviter_authority_lost');
      for (const intent of intents) {
        const refusal = checkDelegation({
          actorUserId: inviterId,
          actorGrants: inviterGrants,
          targetUserId: invitation.user_id,
          role: {
            key: intent.role.key,
            permissions: intent.role.permissions.map((p) => p.permissionKey),
          },
          scope: intent.scopeType,
        });
        if (refusal) return reject('inviter_authority_lost');
      }
    }

    // A linked account's password may only come from a trusted link. Linking expires untrusted
    // links, so this is defence in depth (and the database CHECK enforces it).
    if (invitee.person_id !== null && !trustedLink) {
      return reject('untrusted_link_for_linked_account');
    }

    await tx.passwordCredential.create({
      data: { userId: invitation.user_id, passwordHash, changedAt: now },
    });
    await tx.user.update({
      where: { id: invitation.user_id },
      data: {
        status: 'ACTIVE',
        credentialState: 'PASSWORD_SET',
        credentialTrusted: trustedLink,
        version: { increment: 1 },
      },
    });
    const accepted = await tx.invitation.updateMany({
      where: { id: invitationId, status: 'PENDING' },
      data: { status: 'ACCEPTED', acceptedAt: now },
    });
    if (accepted.count !== 1) throw new Error('Invitation changed while locked'); // unreachable

    const grantActor =
      invitation.purpose === 'BOOTSTRAP_OWNER' || !invitation.invited_by_id
        ? ({ type: 'CLI', label: 'bootstrap-owner' } as const)
        : ({ type: 'USER', userId: invitation.invited_by_id } as const);
    for (const intent of intents) {
      const grant = await tx.userRoleGrant.create({
        data: {
          userId: invitation.user_id,
          roleId: intent.role.id,
          scopeType: intent.scopeType,
          validFrom: now,
          grantedAt: now,
          grantedById: invitation.invited_by_id,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          action: 'access.grant.created',
          actor: grantActor,
          subject: { type: 'user', id: invitation.user_id },
          details: {
            grantId: grant.id,
            roleId: intent.role.id,
            roleKey: intent.role.key,
            scopeType: intent.scopeType,
            viaInvitation: invitationId,
          },
        },
        tx,
      );
    }
    await this.audit.record(
      {
        action: 'identity.account.activated',
        actor: { type: 'USER', userId: invitation.user_id },
        subject: { type: 'user', id: invitation.user_id },
        details: {
          invitationId,
          purpose: invitation.purpose,
          trustedLink,
        },
      },
      tx,
    );
    return { kind: 'activated', email: maskEmail(invitee.email) };
  }

  async activeOwnerExists(tx: Prisma.TransactionClient): Promise<boolean> {
    const count = await tx.userRoleGrant.count({
      where: {
        revokedAt: null,
        scopeType: 'ORGANIZATION',
        role: { key: 'OWNER' },
        user: { status: 'ACTIVE' },
      },
    });
    return count > 0;
  }

  private async describeRoles(tx: Prisma.TransactionClient, intents: readonly RoleIntent[]) {
    const roles = await tx.role.findMany({
      where: { id: { in: intents.map((i) => i.roleId) } },
      select: { id: true, key: true },
    });
    return intents.map((i) => ({
      roleId: i.roleId,
      roleKey: roles.find((r) => r.id === i.roleId)?.key ?? null,
      scopeType: i.scopeType,
    }));
  }

  private toSummary(row: InvitationRow): InvitationSummary {
    return {
      id: row.id,
      userId: row.userId,
      email: row.user.email,
      displayName: row.user.displayName,
      purpose: row.purpose,
      status: row.status,
      expired: row.status === 'PENDING' && row.expiresAt <= this.clock.now(),
      linkedToPerson: row.user.personId !== null,
      roles: row.roles.map((r) => ({
        roleId: r.roleId,
        roleKey: r.role.key,
        roleName: r.role.name,
        scopeType: r.scopeType,
      })),
      invitedById: row.invitedById,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      acceptedAt: row.acceptedAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null,
    };
  }
}

export function policyError(problems: readonly string[]): AppException {
  return new AppException('VALIDATION_FAILED', {
    detail: 'The password does not meet the password policy.',
    errors: problems.map((message) => ({
      location: 'body' as const,
      path: 'password',
      code: 'password_policy',
      message: `The password ${message}`,
    })),
  });
}
