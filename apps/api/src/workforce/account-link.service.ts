import { Injectable } from '@nestjs/common';
import {
  ACCOUNT_LINK_SUGGESTIONS_MAX,
  type AccountLinkSuggestionsResponse,
  type LinkAccountRequest,
  type LinkAccountResponse,
  type LinkedPersonSummary,
  type LinkedUserSummary,
  personDisplayName,
  type UnlinkAccountRequest,
  type UnlinkAccountResponse,
  type USER_STATUSES,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { MfaService } from '../auth/mfa/mfa.service.js';
import { SessionService } from '../auth/session/session.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { redactFreeText } from '../common/redaction.js';
import type { Prisma } from '../generated/prisma/client.js';
import { AccountControl } from '../identity/account-control.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type PersonRow, PeopleService } from './people.service.js';

type Tx = Prisma.TransactionClient;
type UserStatus = (typeof USER_STATUSES)[number];

interface LockedUser {
  id: string;
  email: string;
  display_name: string;
  status: UserStatus;
  version: number;
  person_id: string | null;
  credential_state: string;
  credential_trusted: boolean;
}

const PERSON_NOT_FOUND = 'No person with this ID.';
const STALE = 'The person or the account was changed by someone else. Reload and try again.';

/**
 * Linking a User account (authentication identity) to a Person (personnel identity), Phase 2
 * Batch 2.5 (ARCHITECTURE §4.6, API-CONTRACTS §4).
 *
 * The link is explicit, optional and one-to-one (`users.person_id`, unique). It is never made
 * automatically: suggestions are exact email matches for an administrator to review. Linking
 * defines what SELF means for Person records, so link and unlink are access-control changes:
 *
 * - they run through {@link AccessMutations} with the access-control lock held EXCLUSIVELY
 *   (no SELF read or other access change interleaves), re-reading the actor's session, MFA
 *   and organization-wide `workforce.manage` + `users.manage` + `workforce.read_protected`
 *   inside the transaction. `workforce.read_protected` (decision B13-1, 2026-11-08, closing
 *   security finding H1): a link decides whose protected details and self-visible documents an
 *   account reads through `/me`, so only someone already allowed to read protected details
 *   organization-wide may make or remove one. An Administrator who controls an account (for
 *   example one they invited and activated) can therefore no longer link it;
 * - lock order: access lock → users row(s) → persons row → that account's grants (by id);
 * - account control is the Phase 1 rule ({@link AccountControl}): the actor must be able to
 *   grant every role the account holds, so an Admin cannot link an Owner or Payroll Staff;
 * - nobody links or unlinks their own account or their own Person (`403`, audited
 *   `access.escalation_blocked` / `own_account_link`);
 * - the Person must be visible to the actor (age protection included), else `404`;
 * - both versions are compared and bumped (bumping the account version voids pending MFA
 *   challenges, as in Phase 1); a database trigger and unique index back the rules up.
 *
 * Linking grants nothing and changes no role, engagement or assignment. Unlinking revokes, in
 * the same transaction, every grant that depends on the Person identity (ASSIGNED_PEOPLE,
 * reason `ACCOUNT_UNLINKED`); nothing else about the account changes.
 */
@Injectable()
export class AccountLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly control: AccountControl,
    private readonly sessions: SessionService,
    private readonly mfa: MfaService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------
  // Suggestions (read-only)
  // -------------------------------------------------------------------------

  /**
   * Unlinked, non-deactivated accounts whose email equals one of the Person's ACTIVE work
   * emails (case-insensitive: contact values are stored lower-case and `users.email` is
   * citext), or personal emails when the caller holds `workforce.read_protected`
   * organization-wide. Exact matches only: never names, phones or partial emails. The guard
   * requires `workforce.manage` and `users.read` organization-wide.
   */
  async suggestions(auth: AuthContext, personId: string): Promise<AccountLinkSuggestionsResponse> {
    const access = await this.people.accessFrom(auth, await this.authz.grantsFor(auth));
    const today = await this.people.today(this.prisma);
    const person = await this.people.loadPerson(this.prisma, personId, today);
    if (!person || !(await this.people.canSee(access, person))) {
      throw new AppException('NOT_FOUND', { detail: PERSON_NOT_FOUND });
    }
    const purposes = access.readProtected ? ['WORK', 'PERSONAL'] : ['WORK'];
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        display_name: string;
        email: string;
        status: UserStatus;
        matched_on: 'work_email' | 'personal_email';
      }[]
    >`
      SELECT u.id, u.display_name, u.email::text AS email, u.status::text AS status,
             CASE WHEN bool_or(c.purpose = 'WORK') THEN 'work_email' ELSE 'personal_email' END
               AS matched_on
      FROM person_contact_points c
      JOIN users u ON u.email = c.value::citext
      WHERE c.person_id = ${personId}::uuid AND c.kind = 'EMAIL' AND c.status = 'ACTIVE'
        AND c.purpose::text = ANY (${purposes}::text[])
        AND u.person_id IS NULL AND u.status <> 'DEACTIVATED'
      GROUP BY u.id
      ORDER BY bool_or(c.purpose = 'WORK') DESC, lower(u.display_name), u.id
      LIMIT ${ACCOUNT_LINK_SUGGESTIONS_MAX}`;
    return {
      items: rows.map((r) => ({
        userId: r.id,
        displayName: r.display_name,
        email: r.email,
        status: r.status,
        matchedOn: r.matched_on,
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Link
  // -------------------------------------------------------------------------

  async link(
    auth: AuthContext,
    personId: string,
    input: LinkAccountRequest,
  ): Promise<LinkAccountResponse> {
    return this.mutations.run(
      auth,
      ['workforce.manage', 'users.manage', 'workforce.read_protected'],
      async (tx, grants) => {
        // Lock order: (access lock) → users → persons → the Person's current account, if any.
        const user = await this.lockUser(tx, input.userId);
        const person = await this.visiblePerson(tx, auth, grants, personId);
        if (!user) throw new AccessRefusal('NOT_FOUND', 'No user with this ID.');
        await this.assertNotSelf(tx, auth, user.id, personId, 'link');
        await this.control.assertControls(tx, auth, grants, user, 'account_link');
        if (user.status === 'DEACTIVATED') {
          throw new AccessRefusal('CONFLICT', 'A deactivated account cannot be linked.');
        }
        if (person.status !== 'ACTIVE') {
          throw new AccessRefusal('CONFLICT', 'Only an active person can be linked to an account.');
        }
        if (user.person_id === personId) {
          throw new AccessRefusal('CONFLICT', 'This account is already linked to this person.');
        }
        if (user.person_id !== null) {
          throw new AccessRefusal('CONFLICT', 'This account is already linked to another person.');
        }
        const current = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM users WHERE person_id = ${personId}::uuid FOR UPDATE`;
        if (current.length > 0) {
          throw new AccessRefusal('CONFLICT', 'This person is already linked to another account.');
        }
        if (user.version !== input.userVersion || person.version !== input.personVersion) {
          throw new AccessRefusal('CONFLICT', STALE);
        }
        const reason = redactFreeText(input.reason);
        // Decision B13-8 (approved 2026-11-08): credentials and sessions from before the link
        // must not open this Person's protected self-service information.
        //  - A password not established through a trusted link (issued by someone with
        //    organization-wide workforce.read_protected) stops working: RESET_REQUIRED, in the
        //    same statement as the link (the database CHECK forbids a linked account with an
        //    untrusted usable password). Unknown provenance is untrusted (fail closed).
        //  - Every session and open sign-in challenge ends; the holder signs in again.
        const credentialResetRequired =
          user.credential_state === 'PASSWORD_SET' && !user.credential_trusted;
        await tx.user.update({
          where: { id: user.id },
          data: {
            personId,
            version: { increment: 1 },
            ...(credentialResetRequired ? { credentialState: 'RESET_REQUIRED' as const } : {}),
          },
        });
        const now = this.clock.now();
        const signedOut = await this.sessions.revoke(tx, { userId: user.id }, 'ACCOUNT_LINKED');
        // An authenticator or recovery codes enrolled under an untrusted password are untrusted
        // too (re-review of B13-8): revoke them, so the legitimate holder re-enrols after recovery
        // instead of meeting someone else's authenticator. This applies to any untrusted
        // credential, usable or awaiting a reset. For separation of duties it counts as an MFA
        // reset by the person linking ('account_linked_untrusted', see assertSeparateFromMfaReset):
        // that person cannot also issue the password reset.
        const untrustedCredential = user.credential_state !== 'NONE' && !user.credential_trusted;
        const mfaFactorsRevoked = untrustedCredential
          ? (await this.mfa.revokeFactors(tx, user.id, auth.user.id, 'account_linked_untrusted'))
              .credentials
          : 0;
        await tx.mfaChallenge.updateMany({
          where: { userId: user.id, consumedAt: null, revokedAt: null },
          data: { revokedAt: now, revocationReason: 'account_linked' },
        });
        // B13-6 (approved 2026-11-08): a reset link or activation link issued before the link
        // (possibly by someone without protected-details authority) must not become a way into
        // the now-linked account. Pending password resets are revoked; a pending invitation is
        // expired (it stays reissuable, and reissuing it now needs protected-details authority).
        const revokedResets = await tx.passwordResetToken.updateMany({
          where: { userId: user.id, status: 'PENDING' },
          data: { status: 'REVOKED', revokedAt: now },
        });
        const expiredInvitations = await tx.invitation.updateMany({
          where: { userId: user.id, status: 'PENDING', expiresAt: { gt: now } },
          data: { expiresAt: now },
        });
        const updated = await this.people.reviseAccountLink(
          tx,
          auth,
          personId,
          'account_linked',
          reason,
        );
        await this.audit.record(
          {
            action: 'workforce.account.linked',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'person', id: personId },
            reason,
            details: {
              operation: 'link',
              userId: user.id,
              personId,
              previous: { userPersonId: null, personUserId: null },
              result: { userPersonId: personId, personUserId: user.id },
              revokedResets: revokedResets.count,
              expiredInvitations: expiredInvitations.count,
              signedOut,
              // Audit keys avoid words the redactor masks (credential, password, session).
              signInBlocked: credentialResetRequired,
              mfaFactorsRevoked,
              ...(credentialResetRequired ? { provenance: 'untrusted' } : {}),
            },
          },
          tx,
        );
        return {
          person: personSummary(updated),
          user: await this.userSummary(tx, user.id),
          security: { signedOut, credentialResetRequired },
        };
      },
      { lock: 'exclusive' },
    );
  }

  // -------------------------------------------------------------------------
  // Unlink
  // -------------------------------------------------------------------------

  async unlink(
    auth: AuthContext,
    personId: string,
    input: UnlinkAccountRequest,
  ): Promise<UnlinkAccountResponse> {
    return this.mutations.run(
      auth,
      ['workforce.manage', 'users.manage', 'workforce.read_protected'],
      async (tx, grants) => {
        // The account is the one currently linked; never one named by the caller.
        const linked = await tx.$queryRaw<LockedUser[]>`
          SELECT id, email::text AS email, display_name, status::text AS status, version, person_id
          FROM users WHERE person_id = ${personId}::uuid FOR UPDATE`;
        const person = await this.visiblePerson(tx, auth, grants, personId);
        const user = linked[0];
        if (!user) {
          throw new AccessRefusal('CONFLICT', 'No account is linked to this person.');
        }
        await this.assertNotSelf(tx, auth, user.id, personId, 'unlink');
        await this.control.assertControls(tx, auth, grants, user, 'account_unlink');
        if (user.version !== input.userVersion || person.version !== input.personVersion) {
          throw new AccessRefusal('CONFLICT', STALE);
        }
        const reason = redactFreeText(input.reason);
        const revoked = await this.revokeIdentityGrants(tx, auth, user.id, personId, reason);
        await tx.user.update({
          where: { id: user.id },
          data: { personId: null, version: { increment: 1 } },
        });
        const updated = await this.people.reviseAccountLink(
          tx,
          auth,
          personId,
          'account_unlinked',
          reason,
        );
        await this.audit.record(
          {
            action: 'workforce.account.unlinked',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'person', id: personId },
            reason,
            details: {
              operation: 'unlink',
              userId: user.id,
              personId,
              previous: { userPersonId: personId, personUserId: user.id },
              result: { userPersonId: null, personUserId: null },
              revokedGrantIds: revoked,
            },
          },
          tx,
        );
        return {
          person: personSummary(updated),
          user: await this.userSummary(tx, user.id),
          revokedGrantCount: revoked.length,
        };
      },
      { lock: 'exclusive' },
    );
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async lockUser(tx: Tx, userId: string): Promise<LockedUser | undefined> {
    const rows = await tx.$queryRaw<LockedUser[]>`
      SELECT id, email::text AS email, display_name, status::text AS status, version, person_id,
             credential_state::text AS credential_state, credential_trusted
      FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    return rows[0];
  }

  /**
   * The Person row locked FOR UPDATE, visible to the actor under the grants re-read in this
   * transaction (`workforce.read` organization-wide and, if age-protected, `read_minors`).
   * Hidden and nonexistent Persons are the same `404`.
   */
  private async visiblePerson(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    personId: string,
  ): Promise<PersonRow> {
    const access = await this.people.accessFrom(auth, grants, tx);
    const person = await this.people.loadPerson(
      tx,
      personId,
      await this.people.today(tx),
      'update',
    );
    if (!person || !(await this.people.canSee(access, person))) {
      throw new AccessRefusal('NOT_FOUND', PERSON_NOT_FOUND);
    }
    return person;
  }

  /**
   * Nobody links or unlinks their own account, or the Person their account is linked to. The
   * actor's own link is re-read here (current state, under the exclusive lock).
   */
  private async assertNotSelf(
    tx: Tx,
    auth: AuthContext,
    userId: string,
    personId: string,
    operation: 'link' | 'unlink',
  ): Promise<void> {
    const actor = await tx.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    const ownPerson = actor[0]?.person_id ?? null;
    if (userId === auth.user.id || ownPerson === personId) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot link or unlink your own account or your own person record.',
        {
          action: 'access.escalation_blocked',
          subject: { type: 'person', id: personId },
          details: {
            reason: 'own_account_link',
            operation: operation === 'link' ? 'account_link' : 'account_unlink',
            userId,
            ownAccount: userId === auth.user.id,
            ownPerson: ownPerson === personId,
          },
        },
      );
    }
  }

  /**
   * Revoke every unrevoked grant that depends on the Person identity: the account's
   * ASSIGNED_PEOPLE grants (anchored to its own linked Person, Batch 2.8), and defensively any
   * ASSIGNED_PEOPLE grant anchored to this Person. Locked in id order; one audit event each.
   */
  private async revokeIdentityGrants(
    tx: Tx,
    auth: AuthContext,
    userId: string,
    personId: string,
    reason: string,
  ): Promise<string[]> {
    const grants = await tx.$queryRaw<
      {
        id: string;
        user_id: string;
        role_id: string;
        role_key: string | null;
        scope_id: string | null;
      }[]
    >`
      SELECT g.id, g.user_id, g.role_id, r.key AS role_key, g.scope_id
      FROM user_role_grants g JOIN roles r ON r.id = g.role_id
      WHERE g.revoked_at IS NULL AND g.scope_type = 'ASSIGNED_PEOPLE'
        AND (g.user_id = ${userId}::uuid OR g.scope_id = ${personId}::uuid)
      ORDER BY g.id
      FOR UPDATE OF g`;
    if (grants.length === 0) return [];
    const now = this.clock.now();
    for (const grant of grants) {
      await tx.userRoleGrant.update({
        where: { id: grant.id },
        data: { revokedAt: now, revokedById: auth.user.id, revocationReason: 'ACCOUNT_UNLINKED' },
      });
      await this.audit.record(
        {
          action: 'access.grant.revoked',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: grant.user_id },
          reason,
          details: {
            grantId: grant.id,
            roleId: grant.role_id,
            roleKey: grant.role_key,
            scopeType: 'ASSIGNED_PEOPLE',
            scopeId: grant.scope_id,
            revocationReason: 'ACCOUNT_UNLINKED',
            personId,
          },
        },
        tx,
      );
    }
    return grants.map((g) => g.id);
  }

  private async userSummary(tx: Tx, userId: string): Promise<LinkedUserSummary> {
    const rows = await tx.$queryRaw<LockedUser[]>`
      SELECT id, email::text AS email, display_name, status::text AS status, version, person_id
      FROM users WHERE id = ${userId}::uuid`;
    const user = rows[0];
    if (!user) throw new Error('account disappeared inside its transaction');
    return {
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      status: user.status,
      personId: user.person_id,
      version: user.version,
    };
  }
}

function personSummary(person: PersonRow): LinkedPersonSummary {
  return {
    id: person.id,
    displayName: personDisplayName({
      legalGivenNames: person.legal_given_names,
      legalFamilyName: person.legal_family_name,
      preferredName: person.preferred_name,
    }),
    status: person.status,
    version: person.version,
  };
}
