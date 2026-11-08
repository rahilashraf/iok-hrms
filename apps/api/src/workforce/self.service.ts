import { Injectable } from '@nestjs/common';
import type {
  MyAssignmentsResponse,
  PermissionKey,
  PersonDetail,
  ProtectedDetails,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { type PersonRow, PeopleService } from './people.service.js';
import { currentSupervisorsOf, minorFilter } from './supervision-projection.js';
import { NO_COVERAGE } from './scope-coverage.js';
import { loadAssignments, openOnSql } from './work-projection.js';

type Tx = Prisma.TransactionClient;

const NOT_LINKED = 'No person is linked to your account.';

/**
 * The caller's own Person (Phase 2, Batch 2.5): `/me/person`,
 * `/me/person/protected-details` and `/me/assignments`. Read-only (self-editing is Phase 8).
 *
 * - The Person is ONLY `users.person_id` of the caller's account, re-read inside the
 *   transaction; no request parameter names it, and nothing is matched by email or name.
 * - Each read runs through {@link AccessMutations} with the access-control lock SHARED: the
 *   session, MFA and grants are re-read, and an unlink (which takes the lock EXCLUSIVELY)
 *   either commits first, so the read sees no link (`404`), or waits until the read is done.
 * - The permission must be held at a scope covering that Person: SELF (via the link) or a
 *   wider grant. A link alone grants nothing.
 * - Age protection never hides a Person's own record from themselves; it still hides every
 *   other protected Person (these routes reach only the caller's own).
 * - Audited: reading one's own protected details (decision B13-1, in accordance with P31); the
 *   other own reads (`/me/person`, `/me/assignments`) are tier 1 and are not audited.
 */
@Injectable()
export class SelfService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly people: PeopleService,
    private readonly audit: AuditService,
  ) {}

  /** `GET /me/person`: tier 1 only (no age fields, no tier-2 data). */
  person(auth: AuthContext): Promise<PersonDetail> {
    return this.own(auth, 'workforce.read', async (tx, self, person, _today, grants) => {
      const readUsers = await this.authz.grantsCover(
        grants,
        self,
        'users.read',
        ORGANIZATION_TARGET,
      );
      return this.people.selfDetail(tx, person, readUsers);
    });
  }

  /** `GET /me/person/protected-details`: own tier-2 data (`workforce.read_protected`). */
  protectedDetails(auth: AuthContext): Promise<ProtectedDetails> {
    return this.own(auth, 'workforce.read_protected', async (tx, _self, person, today) => {
      const details = await this.people.selfProtected(tx, person, today);
      // B13-1 (approved 2026-11-08), in accordance with P31: successful reads of protected details
      // are audited, one's own included. The event names the Person only, never a value.
      await this.audit.record(
        {
          action: 'workforce.person.protected_viewed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'person', id: person.id },
          details: { view: 'self_protected_details' },
        },
        tx,
      );
      return details;
    });
  }

  /**
   * `GET /me/assignments`: own current and upcoming non-cancelled assignments, each with the
   * names of its current supervisors (Batch 2.7): the assignment's own and the caller's general
   * supervisors. A supervisor protected by age classification is named only to a caller holding
   * organization-wide `workforce.read_minors` (age protection still hides other Persons).
   */
  assignments(auth: AuthContext): Promise<MyAssignmentsResponse> {
    return this.own(auth, 'workforce.read', async (tx, self, person, today, grants) => {
      const items = await loadAssignments(
        tx,
        Prisma.sql`a.person_id = ${person.id}::uuid AND ${openOnSql(Prisma.raw('a'), today)}`,
        today,
      );
      const ids = [...new Set(items.map((a) => a.engagementId))];
      const engagements =
        ids.length === 0
          ? []
          : await tx.$queryRaw<
              {
                id: string;
                kind: 'EMPLOYMENT' | 'TEMPORARY_PAID' | 'VOLUNTEER';
                start_date: Date;
                end_date: Date | null;
              }[]
            >`
              SELECT id, kind::text AS kind, start_date, end_date FROM engagements
              WHERE id = ANY (${ids}::uuid[]) AND person_id = ${person.id}::uuid`;
      const byId = new Map(engagements.map((e) => [e.id, e]));
      const readMinors = await this.authz.grantsCover(
        grants,
        self,
        'workforce.read_minors',
        ORGANIZATION_TARGET,
      );
      const supervisors = await currentSupervisorsOf(
        tx,
        person.id,
        items.map((a) => a.id),
        today,
        // Own record: a protected supervisor is named only to an organization-wide
        // `workforce.read_minors` holder (unchanged from Batch 2.7).
        minorFilter({ ...NO_COVERAGE, org: readMinors }, today),
      );
      return {
        items: items.flatMap((a) => {
          const e = byId.get(a.engagementId);
          if (!e) return [];
          return [
            {
              ...a,
              supervisors: [...(supervisors.byAssignment.get(a.id) ?? []), ...supervisors.general],
              engagement: {
                id: e.id,
                kind: e.kind,
                startDate: fromDbDate(e.start_date),
                endDate: e.end_date === null ? null : fromDbDate(e.end_date),
              },
            },
          ];
        }),
      };
    });
  }

  /**
   * Resolve the caller's own Person under the shared access lock and require `permission`
   * covering it. Unlinked (or the link removed meanwhile): `404`.
   */
  private own<T>(
    auth: AuthContext,
    permission: PermissionKey,
    work: (
      tx: Tx,
      self: AuthContext,
      person: PersonRow,
      today: string,
      grants: readonly EffectiveGrant[],
    ) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const rows = await tx.$queryRaw<{ person_id: string | null }[]>`
          SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
        const personId = rows[0]?.person_id ?? null;
        if (personId === null) throw new AccessRefusal('NOT_FOUND', NOT_LINKED);
        // SELF identity as of this transaction (never the value cached at authentication).
        const self: AuthContext = { ...auth, user: { ...auth.user, personId } };
        const covered = await this.authz.grantsCover(
          grants,
          self,
          permission,
          { type: 'person', personId },
          tx,
        );
        if (!covered) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'You do not have permission to perform this action.',
            {
              action: 'access.denied',
              details: { required: [permission], where: 'self:person' },
            },
          );
        }
        const today = await this.people.today(tx);
        const person = await this.people.loadPerson(tx, personId, today, 'share');
        if (!person) throw new AccessRefusal('NOT_FOUND', NOT_LINKED);
        return work(tx, self, person, today, grants);
      },
      { lock: 'shared' },
    );
  }
}
