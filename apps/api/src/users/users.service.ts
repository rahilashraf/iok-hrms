import { Injectable } from '@nestjs/common';
import type {
  AdminMfaResetResponse,
  AdminSession,
  AdminSessionListResponse,
  DeactivateUserResponse,
  IdentityVerification,
  ReactivateUserResponse,
  RevokeUserSessionsResponse,
  UpdateUserRequest,
  UserDetail,
  UserListQuery,
  UserListResponse,
  UserRoleSummary,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AccessService, summarizePermissions } from '../access/access.service.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { SessionService } from '../auth/session/session.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { approximateIp } from '../common/ip.js';
import { Prisma } from '../generated/prisma/client.js';
import { AccountControl, holdsProtectedAuthority } from '../identity/account-control.js';
import {
  type LockedAccount,
  lockAccount,
  PasswordResetService,
  SEPARATION_OF_DUTIES_MS,
} from '../identity/password-reset.service.js';
import { mfaRequiredByGrants } from '../auth/mfa/mfa-policy.js';
import { MfaService } from '../auth/mfa/mfa.service.js';
import { PeopleService } from '../workforce/people.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const MAX_GRANTS_IN_DETAIL = 100;
const MAX_SESSIONS_LISTED = 50;

/**
 * User administration (Phase 1, Batch 6). Accounts are authentication identities, not
 * employee records (Person arrives in Phase 2).
 *
 * Every mutation runs through {@link AccessMutations} (advisory lock, fresh actor
 * authority, session still valid), locks the account row, and requires the actor to control
 * the account ({@link AccountControl}). Lock order: access-control lock → users →
 * invitations / password_reset_tokens → sessions → user_role_grants.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly access: AccessService,
    private readonly control: AccountControl,
    private readonly resets: PasswordResetService,
    private readonly mfa: MfaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    private readonly people: PeopleService,
  ) {}

  // -------------------------------------------------------------------------
  // Directory (users.read)
  // -------------------------------------------------------------------------

  /**
   * One bounded page: the matching IDs come from a single ordered, LIMIT/OFFSET query (with
   * a separate count); only that page's rows are then loaded. Search patterns are escaped,
   * so `%`, `_` and backslash match literally. Display names sort case-insensitively.
   */
  async list(query: UserListQuery): Promise<UserListResponse> {
    const now = this.clock.now();
    const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (query.status) conditions.push(Prisma.sql`u.status = ${query.status}::user_status`);
    if (query.q) {
      const pattern = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      conditions.push(
        Prisma.sql`(u.email::text ILIKE ${pattern} OR u.display_name ILIKE ${pattern})`,
      );
    }
    if (query.roleId) {
      conditions.push(Prisma.sql`EXISTS (
        SELECT 1 FROM user_role_grants g JOIN roles r ON r.id = g.role_id
        WHERE g.user_id = u.id AND g.role_id = ${query.roleId}::uuid AND r.is_active
          AND g.revoked_at IS NULL AND g.valid_from <= ${now}::timestamptz
          AND (g.valid_until IS NULL OR g.valid_until > ${now}::timestamptz))`);
    }
    const where = Prisma.join(conditions, ' AND ');
    // Column and direction come from validated enums, never from raw input.
    const column = {
      displayName: Prisma.sql`lower(u.display_name)`,
      email: Prisma.sql`u.email`,
      createdAt: Prisma.sql`u.created_at`,
      lastLoginAt: Prisma.sql`u.last_login_at`,
    }[query.sort];
    const direction = query.order === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
    const offset = (query.page - 1) * query.pageSize;

    const [page, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT u.id FROM users u WHERE ${where}
        ORDER BY ${column} ${direction} NULLS LAST, u.id ASC
        LIMIT ${query.pageSize} OFFSET ${offset}`,
      this.prisma.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM users u WHERE ${where}`,
    ]);
    const ids = page.map((r) => r.id);
    const rows = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: this.summarySelect(),
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      users: ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [this.toSummary(row)] : [];
      }),
      page: query.page,
      pageSize: query.pageSize,
      total: Number(counted[0]?.total ?? 0n),
    };
  }

  /** Authorisation (users.read covering this user) is checked by the controller. */
  async detail(auth: AuthContext, userId: string): Promise<UserDetail> {
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        ...this.summarySelect(),
        version: true,
        updatedAt: true,
        lockedUntil: true,
        personId: true,
        invitations: {
          where: { status: { in: ['PENDING', 'ACCEPTED'] } },
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true, expiresAt: true, acceptedAt: true },
        },
      },
    });
    if (!row) throw new AppException('NOT_FOUND', { detail: 'No user with this ID.' });
    const now = this.clock.now();
    const effective = row.status === 'ACTIVE' ? await this.authz.loadGrants(row.id) : [];
    const canReadGrants = await this.authz.can(auth, 'grants.read', {
      type: 'user',
      userId: row.id,
    });
    const enrolledCredential = await this.prisma.totpCredential.findFirst({
      where: { userId: row.id, status: 'ACTIVE' },
      select: { confirmedAt: true },
    });
    const pending = row.invitations.find((i) => i.status === 'PENDING');
    const accepted = row.invitations.find((i) => i.status === 'ACCEPTED');
    return {
      ...this.toSummary(row),
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      activatedAt: accepted?.acceptedAt?.toISOString() ?? null,
      lockedUntil: row.lockedUntil && row.lockedUntil > now ? row.lockedUntil.toISOString() : null,
      effectivePermissions: summarizePermissions(effective),
      grants: canReadGrants
        ? (await this.access.listUserGrants(row.id)).slice(0, MAX_GRANTS_IN_DETAIL)
        : null,
      pendingInvitation: pending
        ? {
            id: pending.id,
            expiresAt: pending.expiresAt.toISOString(),
            expired: pending.expiresAt <= now,
          }
        : null,
      // Batch 2.5: the linked Person, only if the caller may read it (else null).
      person: await this.people.personSummaryFor(auth, row.personId),
      mfa: {
        enrolled: enrolledCredential !== null,
        required: enrolledCredential !== null || mfaRequiredByGrants(effective),
        enrolledAt: enrolledCredential?.confirmedAt?.toISOString() ?? null,
        recoveryCodesRemaining: enrolledCredential ? await this.mfa.remainingCodes(row.id) : 0,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Profile (users.manage)
  // -------------------------------------------------------------------------

  /** Display name only. Email changes are deferred (verified email change; see docs). */
  async update(auth: AuthContext, userId: string, input: UpdateUserRequest): Promise<UserDetail> {
    await this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const target = await this.lockTarget(tx, userId);
      await this.control.assertControls(tx, auth, actorGrants, target, 'user_update');
      if (target.version !== input.version) {
        throw new AccessRefusal(
          'CONFLICT',
          'The account was changed by someone else. Reload it and try again.',
        );
      }
      if (target.display_name === input.displayName) return;
      await tx.user.update({
        where: { id: userId },
        data: { displayName: input.displayName, version: { increment: 1 } },
      });
      await this.audit.record(
        {
          action: 'identity.user.updated',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: userId },
          ...(input.reason ? { reason: input.reason } : {}),
          details: {
            changed: ['displayName'],
            previousDisplayName: target.display_name,
            newDisplayName: input.displayName,
          },
        },
        tx,
      );
    });
    return this.detail(auth, userId);
  }

  // -------------------------------------------------------------------------
  // Lifecycle (users.manage; deactivation also roles.assign, as it revokes grants)
  // -------------------------------------------------------------------------

  /**
   * Deactivate: the account can no longer sign in or act. Atomically revokes its sessions,
   * pending invitation and reset links, and every unrevoked role grant (ACCOUNT_DEACTIVATED),
   * so that reactivation never silently restores access. The last active Owner is protected.
   */
  async deactivate(
    auth: AuthContext,
    userId: string,
    reason: string,
  ): Promise<DeactivateUserResponse> {
    const ended = await this.mutations.run(
      auth,
      ['users.manage', 'roles.assign'],
      async (tx, actorGrants) => {
        const target = await this.lockTarget(tx, userId);
        if (target.status === 'DEACTIVATED') {
          throw new AccessRefusal('CONFLICT', 'The account is already deactivated.');
        }
        await this.control.assertControls(tx, auth, actorGrants, target, 'deactivate');
        await this.assertNotLastOwner(tx, target);

        const now = this.clock.now();
        await tx.user.update({
          where: { id: userId },
          data: {
            status: 'DEACTIVATED',
            version: { increment: 1 },
            failedLoginCount: 0,
            lockedUntil: null,
          },
        });
        const invitations = await tx.invitation.updateMany({
          where: { userId, status: 'PENDING' },
          data: {
            status: 'REVOKED',
            revokedAt: now,
            revokedById: auth.user.id,
            revocationReason: 'account_deactivated',
          },
        });
        const resets = await tx.passwordResetToken.updateMany({
          where: { userId, status: 'PENDING' },
          data: { status: 'REVOKED', revokedAt: now },
        });
        await this.mfa.revokeOpenChallenges(tx, userId, 'account_deactivated');
        const signedOut = await this.sessions.revoke(tx, { userId }, 'ACCOUNT_INACTIVE');
        const grants = await tx.userRoleGrant.findMany({
          where: { userId, revokedAt: null },
          select: { id: true, scopeType: true, role: { select: { id: true, key: true } } },
        });
        await tx.userRoleGrant.updateMany({
          where: { id: { in: grants.map((g) => g.id) }, revokedAt: null },
          data: {
            revokedAt: now,
            revokedById: auth.user.id,
            revocationReason: 'ACCOUNT_DEACTIVATED',
          },
        });
        for (const grant of grants) {
          await this.audit.record(
            {
              action: 'access.grant.revoked',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'user', id: userId },
              reason,
              details: {
                grantId: grant.id,
                roleId: grant.role.id,
                roleKey: grant.role.key,
                scopeType: grant.scopeType,
                viaDeactivation: true,
              },
            },
            tx,
          );
        }
        const counts = {
          grants: grants.length,
          signedOut,
          invitations: invitations.count,
          passwordResets: resets.count,
        };
        await this.audit.record(
          {
            action: 'identity.user.deactivated',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'user', id: userId },
            reason,
            details: {
              previousStatus: target.status,
              revokedGrants: counts.grants,
              signedOutCount: counts.signedOut,
              revokedInvitations: counts.invitations,
              revokedPasswordResets: counts.passwordResets,
            },
          },
          tx,
        );
        return counts;
      },
    );
    return { user: await this.detail(auth, userId), ended };
  }

  /**
   * Reactivate: the account becomes ACTIVE with RESET_REQUIRED and a one-time reset link (the
   * person proves control by choosing a new password; the old one never works again). No role
   * is restored: grant roles afterwards through the grants API. Requires control over the
   * roles the account held when it was deactivated.
   */
  async reactivate(
    auth: AuthContext,
    userId: string,
    reason: string,
    identityVerification?: IdentityVerification,
  ): Promise<ReactivateUserResponse> {
    const issued = await this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const target = await this.lockTarget(tx, userId);
      if (target.status !== 'DEACTIVATED') {
        throw new AccessRefusal('CONFLICT', 'Only deactivated accounts can be reactivated.');
      }
      await this.control.assertControls(
        tx,
        auth,
        actorGrants,
        target,
        'reactivate',
        identityVerification,
      );
      await tx.user.update({
        where: { id: userId },
        data: { status: 'ACTIVE', version: { increment: 1 } },
      });
      await this.audit.record(
        {
          action: 'identity.user.reactivated',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: userId },
          reason,
          details: {
            restoredGrants: 0,
            credentialState: 'RESET_REQUIRED',
            ...(identityVerification ? { identityVerification: identityVerification.method } : {}),
          },
        },
        tx,
      );
      return this.resets.issueLocked(tx, auth.user.id, target, reason, {
        issuerTrusted: holdsProtectedAuthority(actorGrants),
        ...(identityVerification ? { identityVerification } : {}),
      });
    });
    const delivered = await this.resets.deliver(issued);
    return { user: await this.detail(auth, userId), ...delivered };
  }

  // -------------------------------------------------------------------------
  // MFA recovery (users.manage)
  // -------------------------------------------------------------------------

  /**
   * Administrative MFA reset for someone who lost their authenticator and recovery codes.
   * Requires control of the account (only an Owner for an Owner), never one's own, and
   * separation of duties from a password reset of the same account. Revokes the
   * authenticator, recovery codes, open challenges and every session; the account must enrol
   * a new authenticator at its next sign-in if its roles require MFA. The password is
   * unchanged, so the reset alone gives nobody access.
   */
  async resetMfa(
    auth: AuthContext,
    userId: string,
    reason: string,
    identityVerification?: IdentityVerification,
  ): Promise<AdminMfaResetResponse> {
    return this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const target = await this.lockTarget(tx, userId);
      await this.control.assertControls(
        tx,
        auth,
        actorGrants,
        target,
        'mfa_reset',
        identityVerification,
      );
      const now = this.clock.now();
      const recentPasswordReset = await tx.passwordResetToken.count({
        where: {
          userId,
          issuedById: auth.user.id,
          createdAt: { gt: new Date(now.getTime() - SEPARATION_OF_DUTIES_MS) },
        },
      });
      if (recentPasswordReset > 0) {
        throw new AccessRefusal(
          'FORBIDDEN',
          'You reset this account’s password recently. Another administrator must reset its multi-factor authentication.',
          {
            action: 'access.escalation_blocked',
            subject: { type: 'user', id: userId },
            details: { reason: 'separation_of_duties', operation: 'mfa_reset' },
          },
        );
      }
      const revoked = await this.mfa.revokeFactors(tx, userId, auth.user.id, 'admin_reset');
      if (revoked.credentials === 0 && revoked.recoveryCodes === 0) {
        throw new AccessRefusal('CONFLICT', 'This account has no authenticator to reset.');
      }
      await tx.user.update({ where: { id: userId }, data: { version: { increment: 1 } } });
      const signedOut = await this.sessions.revoke(tx, { userId }, 'MFA_RESET');
      const enrollmentRequired = mfaRequiredByGrants(await this.authz.loadGrants(userId, tx));
      await this.audit.record(
        {
          action: 'identity.mfa.reset',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: userId },
          reason,
          details: {
            revokedAuthenticators: revoked.credentials,
            revokedRecoveryCodes: revoked.recoveryCodes,
            signedOutCount: signedOut,
            enrollmentRequired,
            ...(identityVerification ? { identityVerification: identityVerification.method } : {}),
          },
        },
        tx,
      );
      return { userId, enrollmentRequired, signedOut };
    });
  }

  // -------------------------------------------------------------------------
  // Sessions (users.manage)
  // -------------------------------------------------------------------------

  async listSessions(auth: AuthContext, userId: string): Promise<AdminSessionListResponse> {
    return this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const target = await this.findTarget(tx, userId);
      await this.control.assertControls(tx, auth, actorGrants, target, 'session_view');
      const rows = await tx.session.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MAX_SESSIONS_LISTED,
        select: SESSION_SELECT,
      });
      return { sessions: rows.map((row) => this.toAdminSession(row)) };
    });
  }

  async revokeSession(
    auth: AuthContext,
    userId: string,
    sessionId: string,
    reason: string,
  ): Promise<AdminSession> {
    return this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const target = await this.lockTarget(tx, userId);
      await this.control.assertControls(tx, auth, actorGrants, target, 'session_revoke');
      const revoked = await this.sessions.revoke(
        tx,
        { id: sessionId, userId, ...this.sessions.activeWhere() },
        'ADMIN_REVOKED',
      );
      if (revoked !== 1) {
        throw new AccessRefusal('NOT_FOUND', 'No active session with this ID for this user.');
      }
      await this.audit.record(
        {
          action: 'identity.user.session_revoked',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'session', id: sessionId },
          reason,
          details: { userId },
        },
        tx,
      );
      const row = await tx.session.findUniqueOrThrow({
        where: { id: sessionId },
        select: SESSION_SELECT,
      });
      return this.toAdminSession(row);
    });
  }

  async revokeAllSessions(
    auth: AuthContext,
    userId: string,
    reason: string,
  ): Promise<RevokeUserSessionsResponse> {
    return this.mutations.run(auth, ['users.manage'], async (tx, actorGrants) => {
      const target = await this.lockTarget(tx, userId);
      await this.control.assertControls(tx, auth, actorGrants, target, 'session_revoke');
      const revokedCount = await this.sessions.revoke(
        tx,
        { userId, ...this.sessions.activeWhere() },
        'ADMIN_REVOKED',
      );
      await this.audit.record(
        {
          action: 'identity.user.sessions_revoked',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: userId },
          reason,
          details: { signedOutCount: revokedCount },
        },
        tx,
      );
      return { revokedCount };
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async lockTarget(tx: Prisma.TransactionClient, userId: string): Promise<LockedAccount> {
    const target = await lockAccount(tx, userId);
    if (!target) throw new AccessRefusal('NOT_FOUND', 'No user with this ID.');
    return target;
  }

  private async findTarget(tx: Prisma.TransactionClient, userId: string) {
    const target = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true },
    });
    if (!target) throw new AccessRefusal('NOT_FOUND', 'No user with this ID.');
    return target;
  }

  /**
   * Defence in depth: the delegation rules already make this unreachable through the API
   * (only an Owner administers an Owner, never themselves), and a database trigger refuses
   * it as a last resort.
   */
  private async assertNotLastOwner(
    tx: Prisma.TransactionClient,
    target: LockedAccount,
  ): Promise<void> {
    if (target.status !== 'ACTIVE') return;
    const ownerGrant = {
      revokedAt: null,
      scopeType: 'ORGANIZATION',
      role: { key: 'OWNER' },
    } as const;
    const isOwner = await tx.userRoleGrant.count({ where: { userId: target.id, ...ownerGrant } });
    if (isOwner === 0) return;
    const others = await tx.userRoleGrant.count({
      where: { ...ownerGrant, userId: { not: target.id }, user: { status: 'ACTIVE' } },
    });
    if (others === 0) {
      throw new AccessRefusal('CONFLICT', 'The last active Owner cannot be deactivated.', {
        action: 'access.last_owner_blocked',
        subject: { type: 'user', id: target.id },
        details: { operation: 'deactivate' },
      });
    }
  }

  private effectiveGrantWhere(): Prisma.UserRoleGrantWhereInput {
    const now = this.clock.now();
    return {
      revokedAt: null,
      validFrom: { lte: now },
      OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      role: { isActive: true },
    };
  }

  private summarySelect() {
    return {
      id: true,
      email: true,
      displayName: true,
      status: true,
      credentialState: true,
      createdAt: true,
      lastLoginAt: true,
      roleGrants: {
        where: this.effectiveGrantWhere(),
        orderBy: { grantedAt: 'asc' },
        select: {
          id: true,
          scopeType: true,
          role: { select: { id: true, key: true, name: true } },
        },
      },
    } as const satisfies Prisma.UserSelect;
  }

  private toSummary(row: {
    id: string;
    email: string;
    displayName: string;
    status: UserDetail['status'];
    credentialState: UserDetail['credentialState'];
    createdAt: Date;
    lastLoginAt: Date | null;
    roleGrants: {
      id: string;
      scopeType: UserRoleSummary['scopeType'];
      role: { id: string; key: string | null; name: string };
    }[];
  }) {
    return {
      id: row.id,
      email: row.email,
      displayName: row.displayName,
      status: row.status,
      credentialState: row.credentialState,
      createdAt: row.createdAt.toISOString(),
      lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
      roles: row.roleGrants.map((g) => ({
        grantId: g.id,
        roleId: g.role.id,
        roleKey: g.role.key,
        roleName: g.role.name,
        scopeType: g.scopeType,
      })),
    };
  }

  private toAdminSession(row: SessionRow): AdminSession {
    const now = this.clock.now();
    const state = row.revokedAt
      ? 'REVOKED'
      : row.idleExpiresAt <= now || row.absoluteExpiresAt <= now
        ? 'EXPIRED'
        : 'ACTIVE';
    return {
      id: row.id,
      state,
      createdAt: row.createdAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      idleExpiresAt: row.idleExpiresAt.toISOString(),
      absoluteExpiresAt: row.absoluteExpiresAt.toISOString(),
      revokedAt: row.revokedAt?.toISOString() ?? null,
      revokedReason: row.revokedReason,
      userAgent: row.userAgent,
      approximateIp: approximateIp(row.ipAddress),
    };
  }
}

/** Never the token hash. */
const SESSION_SELECT = {
  id: true,
  createdAt: true,
  lastSeenAt: true,
  idleExpiresAt: true,
  absoluteExpiresAt: true,
  revokedAt: true,
  revokedReason: true,
  userAgent: true,
  ipAddress: true,
} as const satisfies Prisma.SessionSelect;

type SessionRow = Prisma.SessionGetPayload<{ select: typeof SESSION_SELECT }>;
