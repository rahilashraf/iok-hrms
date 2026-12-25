import { Inject, Injectable } from '@nestjs/common';
import {
  type AgeCategory,
  type AgeReclassificationRequest,
  type ArchiveContactRequest,
  type ContactPoint,
  type CreateContactRequest,
  type CreateEmergencyContactRequest,
  type CreatePersonRequest,
  type DuplicateRule,
  EMPLOYEE_ID_PATTERN,
  type EmergencyContactRecord,
  normalizeEmail,
  normalizePhone,
  type PermissionKey,
  type PersonCreatedResponse,
  personCreatedResponseSchema,
  type PersonDetail,
  personDisplayName,
  type PersonHistoryQuery,
  type PersonHistoryResponse,
  type PersonLifecycleRequest,
  type PersonLifecycleResponse,
  type PersonListQuery,
  type PersonListResponse,
  type PersonRevision,
  type PersonStatus,
  USER_STATUSES,
  type ProtectedDetails,
  type RevisionEntityType,
  type SetEmployeeIdRequest,
  type UpdateContactRequest,
  type UpdateEmergencyContactRequest,
  type UpdatePersonRequest,
  type UpdateProtectedDetailsRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService, forbidden } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import {
  mapSlotProtectionErrors,
  protectedByDatabase,
  resolveSlotsForProtection,
} from '../scheduling/slot-safeguarding.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  DAY_BOUNDARY_RETRY,
  ANCHOR_GRANT_GUARD,
  OPEN_WORK_GUARDS,
  withDatabaseGuard,
} from '../common/errors/database-guard.js';
import { getRequestContext } from '../common/context/request-context.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate, toDbDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Prisma } from '../generated/prisma/client.js';
import { selfBasis, selfLinks, unattributedPersons } from '../attendance-review/self-links.js';
import { correctEmployeeId, createEmployeeIdentity } from '../kiosk/employee-id.js';
import { OrganizationService } from '../organization/organization.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ageProtectedSql, hasAgeConflict } from './age-protection.js';
import { DUPLICATE_TOKEN_TTL_MS, DuplicateTokens, sha256Hex } from './duplicate-token.js';
import { personNameKey } from './person-name.js';
import {
  assignmentVisibleSql,
  type Coverage,
  coverageFor,
  nonSelf,
  personVisibleSql,
  reaches,
} from './scope-coverage.js';
import {
  keptAfterTransferSql,
  nameFilter,
  personSupervisedBySql,
} from './supervision-projection.js';
import { assignmentSummaries, loadEngagements, openOnSql } from './work-projection.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

/** What the caller holds ORGANIZATION-wide (the scope these routes evaluate). */
/**
 * A caller's workforce authority for one request or transaction. The booleans are the
 * ORGANIZATION-wide holdings (used where the design requires organization scope: management,
 * cancelled and ended records, protected snapshots in history). `scope` adds PROGRAM and
 * ASSIGNED_PEOPLE coverage (Batch 2.8); visibility always goes through {@link
 * PeopleService.canSee} (covers) or the SQL predicates in `scope-coverage.ts` (lists).
 */
export interface PersonAccess {
  readonly read: boolean;
  readonly readProtected: boolean;
  readonly readMinors: boolean;
  readonly manage: boolean;
  /** `users.read` organization-wide: may see which account a Person is linked to (2.5). */
  readonly readUsers: boolean;
  readonly scope: {
    readonly read: Coverage;
    readonly readMinors: Coverage;
    readonly readProtected: Coverage;
    readonly manageAssignments: Coverage;
  };
  readonly auth: AuthContext;
  readonly grants: readonly EffectiveGrant[];
  /** The reader the access was evaluated with (the transaction for mutations). */
  readonly reader: Reader;
}

export interface PersonRow {
  id: string;
  legal_given_names: string;
  legal_family_name: string | null;
  preferred_name: string | null;
  age_category: AgeCategory;
  status: PersonStatus;
  version: number;
  created_at: Date;
  updated_at: Date;
  age_protected: boolean;
}

interface ContactRow {
  id: string;
  person_id: string;
  kind: 'EMAIL' | 'PHONE';
  purpose: 'WORK' | 'PERSONAL';
  value: string;
  is_primary: boolean;
  status: 'ACTIVE' | 'ARCHIVED';
  version: number;
}

interface EmergencyRow {
  id: string;
  person_id: string;
  name: string;
  relationship: string | null;
  phone: string;
  priority: number;
  status: 'ACTIVE' | 'ARCHIVED';
  version: number;
}

interface DetailsRow {
  date_of_birth: Date | null;
  age_verification_status: 'UNVERIFIED' | 'VERIFIED';
  age_verification_method: 'DOCUMENT_SIGHTED' | 'DECLARATION' | 'OTHER' | null;
  age_verified_by_id: string | null;
  age_verified_at: Date | null;
  version: number;
}

const NOT_FOUND = 'No person with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';
/** Advisory-lock class for duplicate identity keys (two-key form: class, hashtext(key)). */
const IDENTITY_LOCK_CLASS = 7_100_430;

/**
 * People (Phase 2, Batch 2.3): the directory, profiles, protected details, contacts,
 * emergency contacts, age classification, duplicate detection and record history.
 *
 * Authorization (ARCHITECTURE §4.3, §4.4, §8):
 * - These routes evaluate ORGANIZATION grants only and fail closed for every other scope.
 *   SELF reaches the caller's own linked Person through `/me/*` (Batch 2.5, `SelfService`);
 *   PROGRAM and ASSIGNED_PEOPLE arrive with Batch 2.8.
 * - Visibility is decided IN SQL by {@link visibleSql}, which applies the one shared
 *   age-protection predicate; lists are filtered before counting and paging, so hidden
 *   Persons never appear in results or totals. Hidden targets give `404 NOT_FOUND`
 *   (indistinguishable from nonexistent); `403` only when the Person is visible.
 * - Every mutation runs through {@link AccessMutations} (shared access-control lock; session,
 *   MFA and organization-wide permissions re-read inside the transaction), then locks the
 *   Person row (`FOR UPDATE`) and re-evaluates visibility under that lock.
 * - Responses are explicit projections: tier-1 shapes never carry tier-2 fields.
 *
 * Lock order: access-control lock → idempotency key → identity keys (create) → persons →
 * protected details → contact points → emergency contacts.
 */
@Injectable()
export class PeopleService {
  private readonly tokens: DuplicateTokens;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly organization: OrganizationService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    const secret = config.mfa.encryptionKeys[0];
    if (!secret) throw new Error('A server secret is required for duplicate confirmation tokens');
    this.tokens = new DuplicateTokens(secret);
  }

  // -------------------------------------------------------------------------
  // Access
  // -------------------------------------------------------------------------

  /**
   * The caller's workforce authority from the given grants: organization-wide holdings, and
   * (Batch 2.8) PROGRAM and ASSIGNED_PEOPLE coverage validated against the database (live
   * account link, active programs). Pass the transaction as `reader` inside mutations.
   */
  async accessFrom(
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    reader: Reader = this.prisma,
  ): Promise<PersonAccess> {
    const has = (permission: PermissionKey) =>
      this.authz.grantsCover(grants, auth, permission, ORGANIZATION_TARGET);
    const [read, readProtected, readMinors, manage, readUsers, cov] = await Promise.all([
      has('workforce.read'),
      has('workforce.read_protected'),
      has('workforce.read_minors'),
      has('workforce.manage'),
      has('users.read'),
      coverageFor(reader, auth.user.id, nonSelf(grants), [
        'workforce.read',
        'workforce.read_minors',
        'workforce.read_protected',
        'assignments.manage',
      ] as const),
    ]);
    return {
      read,
      readProtected,
      readMinors,
      manage,
      readUsers,
      scope: {
        read: cov['workforce.read'],
        readMinors: cov['workforce.read_minors'],
        readProtected: cov['workforce.read_protected'],
        manageAssignments: cov['assignments.manage'],
      },
      auth,
      grants,
      reader,
    };
  }

  private async requestAccess(auth: AuthContext): Promise<PersonAccess> {
    return this.accessFrom(auth, await this.authz.grantsFor(auth));
  }

  /**
   * The ONE visibility predicate for directory reads (alias `p`, details `d`): `workforce.read`
   * covers the Person (organization, program or supervision, Batch 2.8), and either the
   * Person is not age-protected or `workforce.read_minors` covers them too.
   */
  private visibleSql(access: PersonAccess, today: string): Prisma.Sql {
    return personVisibleSql(
      access.scope.read,
      access.scope.readMinors,
      Prisma.raw('p.id'),
      today,
      ageProtectedSql(Prisma.raw('p'), Prisma.raw('d'), today),
    );
  }

  /** SQL over assignment alias `a`: the caller may see this assignment (narrowing). */
  assignmentNarrowSql(access: PersonAccess, today: string, alias = 'a'): Prisma.Sql {
    return assignmentVisibleSql(access.scope.read, access.scope.readMinors, alias, today);
  }

  /** The organization's date today (America/Toronto), from the injected clock. */
  async today(reader: Reader): Promise<string> {
    return localDate(this.clock.now(), await this.organization.timezone(reader));
  }

  // -------------------------------------------------------------------------
  // Directory and profile (tier 1)
  // -------------------------------------------------------------------------

  async list(auth: AuthContext, query: PersonListQuery): Promise<PersonListResponse> {
    const access = await this.requestAccess(auth);
    const today = await this.today(this.prisma);
    const conditions: Prisma.Sql[] = [
      this.visibleSql(access, today),
      Prisma.sql`p.status = ${query.status}::person_status`,
    ];
    if (query.q) {
      const pattern = `%${query.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      // ID-1: an exact employee ID (5-10 digits) also matches, leading zeros ignored (ID-4 makes
      // the zero-stripped value unique). Only the Person's current ID, never a retired one.
      const employeeId = EMPLOYEE_ID_PATTERN.test(query.q)
        ? Prisma.sql`OR EXISTS (SELECT 1 FROM attendance_number_reservations r
                     WHERE ltrim(r.attendance_number, '0') = ltrim(${query.q}, '0')
                       AND r.person_id = p.id AND r.retired_at IS NULL)`
        : Prisma.empty;
      conditions.push(Prisma.sql`(
        lower(p.legal_given_names || ' ' || coalesce(p.legal_family_name, '') || ' ' ||
              coalesce(p.preferred_name, '')) LIKE ${pattern}
        OR EXISTS (SELECT 1 FROM person_contact_points c
                   WHERE c.person_id = p.id AND c.kind = 'EMAIL' AND c.purpose = 'WORK'
                     AND c.status = 'ACTIVE' AND c.value LIKE ${pattern})
        ${employeeId})`);
    }
    // Batch 2.4: work filters match a current or upcoming non-cancelled record (EXISTS, so a
    // Person with several matching assignments is still listed once).
    const work: Prisma.Sql[] = [];
    if (query.programId) work.push(Prisma.sql`a.program_id = ${query.programId}::uuid`);
    if (query.positionId) work.push(Prisma.sql`a.position_id = ${query.positionId}::uuid`);
    if (query.workLocationId)
      work.push(Prisma.sql`a.work_location_id = ${query.workLocationId}::uuid`);
    // Batch 2.8 (security review finding 2): for unit scopes, work filters match only work the
    // caller covers, so a filter can never reveal another program's assignments or an
    // engagement the caller cannot see.
    const covered = access.scope.read.org
      ? Prisma.sql`TRUE`
      : this.assignmentNarrowSql(access, today, 'a');
    if (work.length > 0) {
      conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM assignments a WHERE a.person_id = p.id
        AND ${openOnSql(Prisma.raw('a'), today)} AND ${Prisma.join(work, ' AND ')} AND ${covered})`);
    }
    if (query.engagementKind) {
      const engagementCovered = access.scope.read.org
        ? Prisma.sql`TRUE`
        : Prisma.sql`EXISTS (SELECT 1 FROM assignments a WHERE a.engagement_id = e.id AND ${covered})`;
      conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM engagements e WHERE e.person_id = p.id
        AND ${openOnSql(Prisma.raw('e'), today)} AND e.kind = ${query.engagementKind}::engagement_kind
        AND ${engagementCovered})`);
    }
    // Batch 2.5: whether an account is linked (users.person_id is unique and indexed).
    if (query.hasAccount) {
      conditions.push(
        query.hasAccount === 'true'
          ? Prisma.sql`EXISTS (SELECT 1 FROM users u WHERE u.person_id = p.id)`
          : Prisma.sql`NOT EXISTS (SELECT 1 FROM users u WHERE u.person_id = p.id)`,
      );
    }
    // Remediation (EMPLOYEE-ID.md): Persons with or without an employee ID.
    if (query.hasEmployeeId) {
      conditions.push(
        query.hasEmployeeId === 'true'
          ? Prisma.sql`EXISTS (SELECT 1 FROM attendance_identities i WHERE i.person_id = p.id)`
          : Prisma.sql`NOT EXISTS (SELECT 1 FROM attendance_identities i WHERE i.person_id = p.id)`,
      );
    }
    // Batch 2.7: Persons the caller's own linked Person currently supervises.
    if (query.supervisedByMe === 'true') {
      const own = await this.prisma.$queryRaw<{ person_id: string | null }[]>`
        SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
      conditions.push(personSupervisedBySql(own[0]?.person_id ?? null, today));
    }
    const where = Prisma.join(conditions, ' AND ');
    // Column and direction come from validated enums, never from raw input.
    const column =
      query.sort === 'createdAt'
        ? Prisma.raw('p.created_at')
        : Prisma.raw(
            'lower(person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name))',
          );
    const direction = query.order === 'desc' ? Prisma.raw('DESC') : Prisma.raw('ASC');
    const from = Prisma.sql`persons p LEFT JOIN person_protected_details d ON d.person_id = p.id`;
    const [rows, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<
        {
          id: string;
          legal_given_names: string;
          legal_family_name: string | null;
          preferred_name: string | null;
          status: PersonStatus;
          primary_work_email: string | null;
          has_account: boolean;
          employee_id: string | null;
        }[]
      >`
        SELECT p.id, p.legal_given_names, p.legal_family_name, p.preferred_name, p.status,
          EXISTS (SELECT 1 FROM users u WHERE u.person_id = p.id) AS has_account,
          (SELECT i.attendance_number FROM attendance_identities i WHERE i.person_id = p.id)
            AS employee_id,
          (SELECT c.value FROM person_contact_points c
           WHERE c.person_id = p.id AND c.kind = 'EMAIL' AND c.purpose = 'WORK' AND c.status = 'ACTIVE'
           ORDER BY c.is_primary DESC, c.created_at, c.id LIMIT 1) AS primary_work_email
        FROM ${from} WHERE ${where}
        ORDER BY ${column} ${direction}, p.id ASC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
      this.prisma.$queryRaw<
        { total: bigint }[]
      >`SELECT count(*) AS total FROM ${from} WHERE ${where}`,
    ]);
    const summaries = await assignmentSummaries(
      this.prisma,
      rows.map((r) => r.id),
      today,
      access.scope.read.org ? null : this.assignmentNarrowSql(access, today),
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        displayName: personDisplayName({
          legalGivenNames: r.legal_given_names,
          legalFamilyName: r.legal_family_name,
          preferredName: r.preferred_name,
        }),
        status: r.status,
        employeeId: r.employee_id,
        primaryWorkEmail: r.primary_work_email,
        assignments: summaries.get(r.id) ?? [],
        hasAccount: r.has_account,
      })),
      page: query.page,
      pageSize: query.pageSize,
      total: Number(counted[0]?.total ?? 0n),
    };
  }

  async detail(auth: AuthContext, id: string): Promise<PersonDetail> {
    const access = await this.requestAccess(auth);
    const today = await this.today(this.prisma);
    const person = await this.loadPerson(this.prisma, id, today);
    if (!person || !(await this.canSee(access, person))) throw notFound();
    return this.toDetail(this.prisma, person, access);
  }

  // -------------------------------------------------------------------------
  // Create, with deterministic duplicate detection (P13)
  // -------------------------------------------------------------------------

  async create(
    auth: AuthContext,
    input: CreatePersonRequest,
    key: string | null,
  ): Promise<IdempotentResult<PersonCreatedResponse>> {
    return this.mutations.run(
      auth,
      ['workforce.manage'],
      async (tx, grants) => {
        const access = await this.accessFrom(auth, grants, tx);
        return this.idempotency.run(
          tx,
          { actorUserId: auth.user.id, key, scope: 'POST /people', body: input },
          (stored) => personCreatedResponseSchema.parse(stored),
          async () => ({ status: 201, body: await this.createIn(tx, auth, access, input) }),
        );
      },
      { lock: 'shared' },
    );
  }

  private async createIn(
    tx: Tx,
    auth: AuthContext,
    access: PersonAccess,
    input: CreatePersonRequest,
  ): Promise<PersonCreatedResponse> {
    const today = await this.today(tx);
    const nameKey = personNameKey(input.legalGivenNames, input.legalFamilyName ?? null);
    const identity = {
      legalGivenNames: input.legalGivenNames,
      legalFamilyName: input.legalFamilyName ?? null,
      preferredName: input.preferredName ?? null,
      ageCategory: input.ageCategory,
      workEmail: input.workEmail ?? null,
      workPhone: input.workPhone ?? null,
    };

    // Serialize creations sharing any identity key, so two simultaneous identical requests
    // resolve to one Person plus a POSSIBLE_DUPLICATE (keys locked in a fixed order).
    const keys = [`name:${nameKey}`];
    if (identity.workEmail) keys.push(`email:${identity.workEmail}`);
    if (identity.workPhone) keys.push(`phone:${identity.workPhone}`);
    for (const k of keys.sort()) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${IDENTITY_LOCK_CLASS}::int, hashtext(${k}))`;
    }

    const candidates = await this.duplicateCandidates(tx, nameKey, identity, today);
    let confirmed = false;
    if (candidates.length > 0) {
      const visible = candidates.filter((c) => access.readMinors || !c.ageProtected);
      const hidden = visible.length < candidates.length;
      const requestHash = sha256Hex(canonical(identity));
      const candidatesHash = sha256Hex(
        candidates
          .map((c) => `${c.id}:${[...c.rules].sort().join(',')}`)
          .sort()
          .join(';'),
      );
      const claims = input.duplicateConfirmationToken
        ? this.tokens.verify(input.duplicateConfirmationToken, this.clock.nowMs())
        : null;
      confirmed =
        claims !== null &&
        !hidden &&
        claims.actorUserId === auth.user.id &&
        claims.requestHash === requestHash &&
        claims.candidatesHash === candidatesHash;
      if (!confirmed) {
        throw new AccessRefusal(
          'POSSIBLE_DUPLICATE',
          hidden
            ? 'A possible match exists that you are not permitted to view. Ask an administrator who can see age-protected records to review it.'
            : 'This person may already exist. Review the possible matches, then confirm with the token and a reason if this is a different person.',
          undefined,
          {
            duplicate: {
              subject: 'person',
              candidates: visible.map((c) => ({
                id: c.id,
                displayName: c.displayName,
                status: c.status,
                matchedRules: c.rules,
              })),
              hiddenCandidates: hidden,
              // No token while any candidate is hidden from the caller (API-CONTRACTS §3).
              ...(hidden
                ? {}
                : {
                    duplicateConfirmationToken: this.tokens.issue({
                      actorUserId: auth.user.id,
                      requestHash,
                      candidatesHash,
                      expiresAt: this.clock.nowMs() + DUPLICATE_TOKEN_TTL_MS,
                    }),
                  }),
            },
          },
        );
      }
    }

    const person = await tx.person.create({
      data: {
        legalGivenNames: identity.legalGivenNames,
        legalFamilyName: identity.legalFamilyName,
        preferredName: identity.preferredName,
        nameKey,
        ageCategory: identity.ageCategory,
        createdById: auth.user.id,
        updatedById: auth.user.id,
      },
      select: { id: true },
    });
    await tx.personProtectedDetails.create({
      data: { personId: person.id, updatedById: auth.user.id },
    });
    // ID-3, ID-5: the permanent employee ID, reserved in this transaction (a taken, retired or
    // zero-equivalent ID refuses the whole creation). The identity has no PIN, so this never
    // makes anyone kiosk-eligible.
    await createEmployeeIdentity(tx, person.id, input.employeeId, this.clock.now());
    const protectedNow = identity.ageCategory !== 'KNOWN_ADULT';
    const loaded = await this.loadPerson(tx, person.id, today);
    if (!loaded) throw new Error('created person not found');
    await this.revise(tx, auth, {
      entityType: 'person',
      entityId: person.id,
      personId: person.id,
      changeKind: 'created',
      snapshot: { ...personSnapshot(loaded), employeeId: input.employeeId },
      subjectAgeProtected: protectedNow,
    });
    for (const [kind, value] of [
      ['EMAIL', identity.workEmail],
      ['PHONE', identity.workPhone],
    ] as const) {
      if (!value) continue;
      const contact = await tx.personContactPoint.create({
        data: {
          personId: person.id,
          kind,
          purpose: 'WORK',
          value,
          isPrimary: true,
          createdById: auth.user.id,
          updatedById: auth.user.id,
        },
      });
      await this.reviseContact(tx, auth, toContactRow(contact), 'created', protectedNow);
    }
    await this.audit.record(
      {
        action: 'workforce.person.created',
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'person', id: person.id },
        details: {
          ageCategory: identity.ageCategory,
          employeeId: input.employeeId,
          workContacts: [
            identity.workEmail ? 'email' : null,
            identity.workPhone ? 'phone' : null,
          ].filter((v) => v !== null),
          duplicateConfirmed: confirmed,
        },
      },
      tx,
    );
    if (confirmed) {
      for (const c of candidates) {
        await tx.personDuplicateReview.create({
          data: {
            personId: person.id,
            candidatePersonId: c.id,
            matchedRules: c.rules,
            decision: 'CONFIRMED_DISTINCT',
            decidedById: auth.user.id,
            decidedAt: this.clock.now(),
            reason: redactFreeText(input.duplicateConfirmationReason ?? ''),
          },
        });
      }
      await this.audit.record(
        {
          action: 'workforce.person.duplicate_confirmed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'person', id: person.id },
          reason: input.duplicateConfirmationReason,
          details: {
            candidates: candidates.map((c) => ({ id: c.id, matchedRules: c.rules })),
            decision: 'CONFIRMED_DISTINCT',
          },
        },
        tx,
      );
    }
    // A Person the creator cannot see leaves their view (no names echoed or stored).
    const visible = !loaded.age_protected || access.readMinors;
    return {
      id: person.id,
      person: visible ? await this.toDetail(tx, loaded, access) : null,
    };
  }

  /**
   * Deterministic candidates (P13): the same normalized legal name, or the same active work
   * email or work phone. MERGED Persons are excluded. Matched values are never returned.
   */
  private async duplicateCandidates(
    tx: Tx,
    nameKey: string,
    identity: { workEmail: string | null; workPhone: string | null },
    today: string,
  ): Promise<
    {
      id: string;
      displayName: string;
      status: PersonStatus;
      ageProtected: boolean;
      rules: DuplicateRule[];
    }[]
  > {
    const rows = await tx.$queryRaw<
      (Omit<PersonRow, 'age_category' | 'version' | 'created_at' | 'updated_at'> & {
        name_match: boolean;
        email_match: boolean;
        phone_match: boolean;
      })[]
    >`
      SELECT p.id, p.legal_given_names, p.legal_family_name, p.preferred_name, p.status,
             ${ageProtectedSql(Prisma.raw('p'), Prisma.raw('d'), today)} AS age_protected,
             (p.name_key = ${nameKey}) AS name_match,
             EXISTS (SELECT 1 FROM person_contact_points c WHERE c.person_id = p.id
                     AND c.kind = 'EMAIL' AND c.purpose = 'WORK' AND c.status = 'ACTIVE'
                     AND c.value = ${identity.workEmail}) AS email_match,
             EXISTS (SELECT 1 FROM person_contact_points c WHERE c.person_id = p.id
                     AND c.kind = 'PHONE' AND c.purpose = 'WORK' AND c.status = 'ACTIVE'
                     AND c.value = ${identity.workPhone}) AS phone_match
      FROM persons p LEFT JOIN person_protected_details d ON d.person_id = p.id
      WHERE p.status <> 'MERGED' AND (
        p.name_key = ${nameKey}
        OR p.id IN (SELECT c.person_id FROM person_contact_points c
                    WHERE c.purpose = 'WORK' AND c.status = 'ACTIVE'
                      AND ((c.kind = 'EMAIL' AND c.value = ${identity.workEmail})
                        OR (c.kind = 'PHONE' AND c.value = ${identity.workPhone}))))
      ORDER BY p.id
      LIMIT 50`;
    return rows.map((r) => ({
      id: r.id,
      displayName: personDisplayName({
        legalGivenNames: r.legal_given_names,
        legalFamilyName: r.legal_family_name,
        preferredName: r.preferred_name,
      }),
      status: r.status,
      ageProtected: r.age_protected,
      rules: [
        ...(r.name_match ? (['legal_name'] as const) : []),
        ...(r.email_match ? (['work_email'] as const) : []),
        ...(r.phone_match ? (['work_phone'] as const) : []),
      ],
    }));
  }

  // -------------------------------------------------------------------------
  // Names, age classification, lifecycle
  // -------------------------------------------------------------------------

  async update(auth: AuthContext, id: string, input: UpdatePersonRequest): Promise<PersonDetail> {
    return this.mutate(auth, ['workforce.manage'], id, async (tx, access, person) => {
      if (person.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const next = {
        legalGivenNames: input.legalGivenNames ?? person.legal_given_names,
        legalFamilyName:
          input.legalFamilyName !== undefined ? input.legalFamilyName : person.legal_family_name,
        preferredName:
          input.preferredName !== undefined ? input.preferredName : person.preferred_name,
      };
      const fields = (
        [
          ['legalGivenNames', person.legal_given_names],
          ['legalFamilyName', person.legal_family_name],
          ['preferredName', person.preferred_name],
        ] as const
      )
        .filter(([field, before]) => next[field] !== before)
        .map(([field]) => field);
      if (fields.length === 0) return this.toDetail(tx, person, access);
      await tx.person.update({
        where: { id },
        data: {
          ...next,
          nameKey: personNameKey(next.legalGivenNames, next.legalFamilyName),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const updated = await this.reload(tx, id);
      await this.revise(tx, auth, {
        entityType: 'person',
        entityId: id,
        personId: id,
        changeKind: 'updated',
        snapshot: personSnapshot(updated),
        subjectAgeProtected: updated.age_protected,
        reason: input.reason,
      });
      await this.auditPerson(tx, auth, 'workforce.person.updated', id, input.reason, { fields });
      return this.toDetail(tx, updated, access);
    });
  }

  async reclassify(
    auth: AuthContext,
    id: string,
    input: AgeReclassificationRequest,
  ): Promise<PersonDetail> {
    return mapSlotProtectionErrors(
      this.mutate(
        auth,
        ['workforce.manage', 'workforce.read_minors'],
        id,
        async (tx, access, person) => {
          if (person.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
          if (person.age_category === input.ageCategory) {
            throw new AccessRefusal('CONFLICT', 'The person already has this age category.');
          }
          // Batch 3.1B RM3-A: an age correction must not leave an age-protected Person in future
          // program-managed slots: refused, or resolved in this transaction on request. Decided
          // on the resulting state (also for a Person already protected, review F1) with fresh
          // reads after the Person lock and the database clock (reviews F5, F6).
          const details = await this.lockDetails(tx, id, false);
          const dob = details.date_of_birth ? fromDbDate(details.date_of_birth) : null;
          const classifiedSlots = (await protectedByDatabase(tx, input.ageCategory, dob))
            ? await resolveSlotsForProtection(tx, this.audit, auth, id, input.slotResolution)
            : [];
          // The guard trigger refuses any other path that changes the category.
          await tx.$executeRaw`SELECT set_config('iok.allow_age_reclassification', 'on', true)`;
          await tx.person.update({
            where: { id },
            data: {
              ageCategory: input.ageCategory,
              updatedById: auth.user.id,
              version: { increment: 1 },
            },
          });
          await tx.$executeRaw`SELECT set_config('iok.allow_age_reclassification', '', true)`;
          const updated = await this.reload(tx, id);
          await this.revise(tx, auth, {
            entityType: 'person',
            entityId: id,
            personId: id,
            changeKind: 'age_reclassified',
            snapshot: personSnapshot(updated),
            subjectAgeProtected: person.age_protected || updated.age_protected,
            reason: input.reason,
          });
          await this.auditPerson(tx, auth, 'workforce.person.age_reclassified', id, input.reason, {
            from: person.age_category,
            to: input.ageCategory,
            ageProtectedBefore: person.age_protected,
            ageProtectedAfter: updated.age_protected,
            ...(classifiedSlots.length > 0 ? { classifiedSlots } : {}),
          });
          return this.toDetail(tx, updated, access);
        },
      ),
    );
  }

  /**
   * `POST /people/:id/employee-id` (Owner decisions ID-2, ID-3, ID-5; EMPLOYEE-ID.md):
   * - a Person without an employee ID (remediation of a profile created before employee IDs):
   *   anyone holding `workforce.manage` (who may create profiles) assigns it;
   * - a Person with one: only an Owner may correct it; the previous ID is retired permanently
   *   (never reused, nor any zero-equivalent of it). The PIN, lockouts and suspension are kept,
   *   open kiosk interactions end, and attendance history (keyed by Person) is unchanged.
   * Never on the caller's own Person (current or past link, PERMISSIONS-AND-SCOPES §4). Audited
   * with the reason, and recorded in the profile history.
   */
  async setEmployeeId(
    auth: AuthContext,
    id: string,
    input: SetEmployeeIdRequest,
  ): Promise<PersonDetail> {
    return this.mutate(
      auth,
      ['workforce.manage'],
      id,
      async (tx, access, person) => {
        if (person.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        const basis =
          typeof auth.user.personId === 'string' &&
          auth.user.personId.toLowerCase() === id.toLowerCase()
            ? 'current'
            : selfBasis(await selfLinks(tx, auth.user.id), id, await unattributedPersons(tx, [id]));
        if (basis !== null) {
          throw new AccessRefusal(
            'SELF_ENTRY',
            basis === 'unverified'
              ? 'Your account link history cannot be verified, so you cannot assign or correct employee IDs. An administrator must check the account link.'
              : 'You cannot assign or correct your own employee ID. Another administrator (an Owner, for a correction) must do it.',
            {
              action: 'access.denied',
              details: { required: ['workforce.manage'], where: 'self_employee_id', basis },
              subject: { type: 'person', id },
            },
          );
        }
        const rows = await tx.$queryRaw<{ attendance_number: string }[]>`
        SELECT attendance_number FROM attendance_identities WHERE person_id = ${id}::uuid FOR UPDATE`;
        const current = rows[0]?.attendance_number ?? null;
        const now = this.clock.now();
        if (current === null) {
          await createEmployeeIdentity(tx, id, input.employeeId, now);
        } else {
          const owner = access.grants.some(
            (g) => g.roleKey === 'OWNER' && g.scopeType === 'ORGANIZATION',
          );
          if (!owner) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'Only an Owner can correct an employee ID once it is assigned.',
              {
                action: 'access.denied',
                details: { required: ['OWNER'], where: 'employee_id_correction' },
                subject: { type: 'person', id },
              },
            );
          }
          if (current === input.employeeId) {
            throw new AccessRefusal('CONFLICT', 'This person already has that employee ID.');
          }
          await correctEmployeeId(tx, id, current, input.employeeId, now);
        }
        await tx.person.update({
          where: { id },
          data: { updatedById: auth.user.id, version: { increment: 1 } },
        });
        const updated = await this.reload(tx, id);
        await this.revise(tx, auth, {
          entityType: 'person',
          entityId: id,
          personId: id,
          changeKind: current === null ? 'employee_id_assigned' : 'employee_id_corrected',
          snapshot: {
            ...personSnapshot(updated),
            employeeId: input.employeeId,
            ...(current === null ? {} : { previousEmployeeId: current }),
          },
          subjectAgeProtected: updated.age_protected,
          reason: input.reason,
        });
        await this.auditPerson(
          tx,
          auth,
          current === null
            ? 'workforce.person.employee_id_assigned'
            : 'workforce.person.employee_id_corrected',
          id,
          input.reason,
          current === null
            ? { employeeId: input.employeeId }
            : { employeeId: input.employeeId, previousEmployeeId: current },
        );
        return this.toDetail(tx, updated, access);
      },
      // Not FOR UPDATE: a kiosk identification locks the identity and then inserts rows that
      // reference the Person (KEY SHARE on persons). FOR NO KEY UPDATE still serializes with every
      // other change to the Person, but not with those key-share locks, so locking the Person and
      // then the identity here cannot deadlock with identification (as for the PIN paths,
      // attendance-identities.service.ts).
      'no-key-update',
    );
  }

  async setStatus(
    auth: AuthContext,
    id: string,
    target: 'ACTIVE' | 'INACTIVE',
    input: PersonLifecycleRequest,
  ): Promise<PersonLifecycleResponse> {
    return this.mutate(auth, ['workforce.manage'], id, async (tx, access, person, today) => {
      if (person.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (person.status === target) {
        throw new AccessRefusal(
          'CONFLICT',
          `The person is already ${target === 'ACTIVE' ? 'active' : 'inactive'}.`,
        );
      }
      // A Person with current or upcoming work cannot be deactivated (a database trigger
      // enforces it too). Batch 2.5 adds the `linked_account_active` warning.
      if (target === 'INACTIVE') {
        const open = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM engagements e
          WHERE e.person_id = ${id}::uuid AND ${openOnSql(Prisma.raw('e'), today)}`;
        const n = Number(open[0]?.n ?? 0n);
        if (n > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The person has ${n} current or upcoming engagement(s). End or cancel them first.`,
          );
        }
        // Batch 2.7: nothing is ended automatically; open relationships are ended first.
        const relations = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT (SELECT count(*) FROM supervision_relationships r
                  WHERE (r.supervisor_person_id = ${id}::uuid OR r.supervisee_person_id = ${id}::uuid)
                    AND ${openOnSql(Prisma.raw('r'), today)})
               + (SELECT count(*) FROM program_oversight o
                  WHERE o.person_id = ${id}::uuid AND ${openOnSql(Prisma.raw('o'), today)}) AS n`;
        const m = Number(relations[0]?.n ?? 0n);
        if (m > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The person has ${m} current or upcoming supervision relationship(s) or oversight designation(s). End or cancel them first.`,
          );
        }
        // Batch 2.8 review (Q3): nothing is revoked automatically. Grants anchored to this
        // Person (ASSIGNED_PEOPLE, unrevoked, unexpired) are revoked first by an account
        // administrator, so reactivation never restores supervisor access by itself. A
        // database trigger enforces it too (20261111120000_anchor_deactivation_guard).
        const anchored = await this.anchoredGrantCount(tx, id);
        if (anchored > 0) throw anchoredGrantsConflict(anchored);
      }
      await withDatabaseGuard(
        withDatabaseGuard(
          tx.person.update({
            where: { id },
            data: { status: target, updatedById: auth.user.id, version: { increment: 1 } },
          }),
          OPEN_WORK_GUARDS.person,
          () => new AccessRefusal('CONFLICT', `The person ${DAY_BOUNDARY_RETRY}`),
        ),
        ANCHOR_GRANT_GUARD,
        () => anchoredGrantsConflict(null),
      );
      const updated = await this.reload(tx, id);
      await this.revise(tx, auth, {
        entityType: 'person',
        entityId: id,
        personId: id,
        changeKind: target === 'INACTIVE' ? 'deactivated' : 'reactivated',
        snapshot: personSnapshot(updated),
        subjectAgeProtected: updated.age_protected,
        reason: input.reason,
      });
      await this.auditPerson(
        tx,
        auth,
        target === 'INACTIVE' ? 'workforce.person.deactivated' : 'workforce.person.reactivated',
        id,
        input.reason,
        {},
      );
      // Batch 2.5: deactivating a linked Person leaves the account untouched (it keeps
      // signing in with its own roles); the administrator is told about it.
      const linked = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM users WHERE person_id = ${id}::uuid AND status <> 'DEACTIVATED'`;
      const warnings: 'linked_account_active'[] =
        target === 'INACTIVE' && Number(linked[0]?.n ?? 0n) > 0 ? ['linked_account_active'] : [];
      return { person: await this.toDetail(tx, updated, access), warnings };
    });
  }

  /** Unrevoked, unexpired ASSIGNED_PEOPLE grants anchored to the Person (any account). */
  private async anchoredGrantCount(tx: Tx, personId: string): Promise<number> {
    const now = this.clock.now();
    const rows = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM user_role_grants
      WHERE scope_type = 'ASSIGNED_PEOPLE' AND scope_id = ${personId}::uuid
        AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until > ${now}::timestamptz)`;
    return Number(rows[0]?.n ?? 0n);
  }

  // -------------------------------------------------------------------------
  // Protected details (tier 2)
  // -------------------------------------------------------------------------

  /**
   * Audited read (P31). The Person row is read `FOR SHARE`, so a concurrent reclassification
   * either commits first (and is seen) or waits; the audit event is written in the same
   * transaction, so nothing is returned if it cannot be recorded.
   */
  async protectedDetails(auth: AuthContext, id: string): Promise<ProtectedDetails> {
    const grants = await this.authz.grantsFor(auth);
    return this.prisma.$transaction(async (tx) => {
      // Batch 2.8: coverage is evaluated with the transaction (its snapshot and connection).
      const access = await this.accessFrom(auth, grants, tx);
      const today = await this.today(tx);
      const person = await this.loadPerson(tx, id, today, 'share');
      if (!person || !(await this.canSee(access, person))) throw notFound();
      // Batch 2.8: `workforce.read_protected` covering this Person (organization, program or
      // supervision). Writes stay organization-wide.
      if (!(await this.covered(access, 'workforce.read_protected', person.id))) {
        await this.authz.recordDenied(
          auth,
          ['workforce.read_protected'],
          'person:protected_details',
        );
        throw forbidden();
      }
      const details = await this.toProtected(tx, person, today);
      await this.audit.record(
        {
          action: 'workforce.person.protected_viewed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'person', id },
          details: { view: 'protected_details' },
        },
        tx,
      );
      return details;
    });
  }

  async updateProtectedDetails(
    auth: AuthContext,
    id: string,
    input: UpdateProtectedDetailsRequest,
  ): Promise<ProtectedDetails> {
    return mapSlotProtectionErrors(
      this.mutate(
        auth,
        ['workforce.manage', 'workforce.read_protected'],
        id,
        async (tx, access, person, today) => {
          const current = await this.lockDetails(tx, id);
          if (current.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
          const currentDob = current.date_of_birth ? fromDbDate(current.date_of_birth) : null;
          const dob = input.dateOfBirth !== undefined ? input.dateOfBirth : currentDob;
          if (dob !== null && dob > today) {
            throw new AccessRefusal(
              'VALIDATION_FAILED',
              'The request body is invalid.',
              undefined,
              {
                errors: [
                  {
                    location: 'body',
                    path: 'dateOfBirth',
                    code: 'too_big',
                    message: 'must not be in the future',
                  },
                ],
              },
            );
          }
          const verification = input.ageVerification ?? {
            status: current.age_verification_status,
            method: current.age_verification_method ?? undefined,
          };
          const changed: string[] = [];
          if (dob !== currentDob) changed.push('dateOfBirth');
          if (
            verification.status !== current.age_verification_status ||
            (verification.method ?? null) !== current.age_verification_method
          ) {
            changed.push('ageVerification');
          }
          if (changed.length === 0) return this.toProtected(tx, person, today);

          // A change that affects (or concerns) an age-protected status needs read_minors: so
          // nobody can hide or reveal a record they could not otherwise manage, and a date of
          // birth never lowers protection without that authority (P39).
          // Review N1: protected by the API date or the database's (the slot rule's) date, so
          // the read_minors requirement below can never be weaker than the slot rule near the
          // organization's midnight.
          const after =
            (await this.ageProtected(tx, person.age_category, dob, today)) ||
            (await protectedByDatabase(tx, person.age_category, dob));
          if ((person.age_protected || after) && !access.readMinors) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'This change affects an age-protected record. It needs permission to manage minors and people of unknown age.',
              {
                action: 'access.denied',
                subject: { type: 'person', id },
                details: { required: ['workforce.read_minors'], where: 'protected_details' },
              },
            );
          }
          // Batch 3.1B RM3-A: as for reclassification, when the date of birth changes.
          const classifiedSlots =
            dob !== currentDob && (await protectedByDatabase(tx, person.age_category, dob))
              ? await resolveSlotsForProtection(tx, this.audit, auth, id, input.slotResolution)
              : [];
          const verified = verification.status === 'VERIFIED';
          const keepVerifier =
            verified &&
            current.age_verification_status === 'VERIFIED' &&
            current.age_verification_method === (verification.method ?? null);
          await tx.personProtectedDetails.update({
            where: { personId: id },
            data: {
              dateOfBirth: dob === null ? null : toDbDate(dob),
              ageVerificationStatus: verification.status,
              ageVerificationMethod: verified ? (verification.method ?? null) : null,
              ageVerifiedById: verified
                ? keepVerifier
                  ? current.age_verified_by_id
                  : auth.user.id
                : null,
              ageVerifiedAt: verified
                ? keepVerifier
                  ? current.age_verified_at
                  : this.clock.now()
                : null,
              updatedById: auth.user.id,
              version: { increment: 1 },
            },
          });
          const updatedDetails = await this.lockDetails(tx, id);
          await this.revise(tx, auth, {
            entityType: 'person_protected_details',
            entityId: id,
            personId: id,
            changeKind: 'updated',
            snapshot: {},
            protectedSnapshot: detailsSnapshot(updatedDetails),
            subjectAgeProtected: person.age_protected || after,
            reason: input.reason,
          });
          await this.auditPerson(tx, auth, 'workforce.person.protected_updated', id, input.reason, {
            fields: changed,
            ageProtectionChanged: person.age_protected !== after,
            ...(classifiedSlots.length > 0 ? { classifiedSlots } : {}),
          });
          const refreshed = await this.reload(tx, id);
          return this.toProtected(tx, refreshed, today);
        },
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Contact points (WORK tier 1; PERSONAL tier 2)
  // -------------------------------------------------------------------------

  async createContact(
    auth: AuthContext,
    id: string,
    input: CreateContactRequest,
  ): Promise<ContactPoint> {
    return this.mutate(auth, ['workforce.manage'], id, async (tx, access, person) => {
      this.assertPurpose(access, input.purpose, id);
      const clash = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM person_contact_points
        WHERE person_id = ${id}::uuid AND kind = ${input.kind}::contact_kind
          AND purpose = ${input.purpose}::contact_purpose AND status = 'ACTIVE'
          AND value = ${input.value} LIMIT 1`;
      if (clash.length > 0) {
        throw new AccessRefusal('CONFLICT', 'This person already has this contact.');
      }
      if (input.isPrimary)
        await this.clearPrimary(tx, auth, id, input.kind, input.purpose, person.age_protected);
      const row = await tx.personContactPoint.create({
        data: {
          personId: id,
          kind: input.kind,
          purpose: input.purpose,
          value: input.value,
          isPrimary: input.isPrimary,
          createdById: auth.user.id,
          updatedById: auth.user.id,
        },
      });
      const contact = toContactRow(row);
      await this.reviseContact(tx, auth, contact, 'created', person.age_protected);
      await this.auditContact(tx, auth, 'workforce.contact.created', contact, undefined, {});
      return toContactPoint(contact);
    });
  }

  async updateContact(
    auth: AuthContext,
    id: string,
    contactId: string,
    input: UpdateContactRequest,
  ): Promise<ContactPoint> {
    return this.mutate(auth, ['workforce.manage'], id, async (tx, access, person) => {
      const contact = await this.lockContact(tx, id, contactId);
      // The tier follows the STORED purpose, which can never change (DB guard).
      this.assertPurpose(access, contact.purpose, id);
      if (contact.status === 'ARCHIVED') {
        throw new AccessRefusal('CONFLICT', 'An archived contact cannot be changed.');
      }
      if (contact.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      let value = contact.value;
      if (input.value !== undefined) {
        const normalized =
          contact.kind === 'EMAIL' ? normalizeEmail(input.value) : normalizePhone(input.value);
        if (normalized === null) {
          throw new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
            errors: [
              {
                location: 'body',
                path: 'value',
                code: 'custom',
                message:
                  contact.kind === 'EMAIL'
                    ? 'must be a valid email address'
                    : 'must be a valid phone number',
              },
            ],
          });
        }
        value = normalized;
      }
      const isPrimary = input.isPrimary ?? contact.is_primary;
      const fields = [
        ...(value !== contact.value ? ['value'] : []),
        ...(isPrimary !== contact.is_primary ? ['isPrimary'] : []),
      ];
      if (fields.length === 0) return toContactPoint(contact);
      if (isPrimary && !contact.is_primary) {
        await this.clearPrimary(tx, auth, id, contact.kind, contact.purpose, person.age_protected);
      }
      await tx.personContactPoint.update({
        where: { id: contactId },
        data: { value, isPrimary, updatedById: auth.user.id, version: { increment: 1 } },
      });
      const updated = await this.lockContact(tx, id, contactId);
      await this.reviseContact(tx, auth, updated, 'updated', person.age_protected);
      await this.auditContact(tx, auth, 'workforce.contact.updated', updated, undefined, {
        fields,
      });
      return toContactPoint(updated);
    });
  }

  async archiveContact(
    auth: AuthContext,
    id: string,
    contactId: string,
    input: ArchiveContactRequest,
  ): Promise<ContactPoint> {
    return this.mutate(auth, ['workforce.manage'], id, async (tx, access, person) => {
      const contact = await this.lockContact(tx, id, contactId);
      this.assertPurpose(access, contact.purpose, id);
      if (contact.status === 'ARCHIVED') {
        throw new AccessRefusal('CONFLICT', 'The contact is already archived.');
      }
      if (contact.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      await tx.personContactPoint.update({
        where: { id: contactId },
        data: {
          status: 'ARCHIVED',
          isPrimary: false,
          archivedById: auth.user.id,
          archivedAt: this.clock.now(),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const archived = toContactRow(
        await tx.personContactPoint.findUniqueOrThrow({ where: { id: contactId } }),
      );
      await this.reviseContact(tx, auth, archived, 'archived', person.age_protected, input.reason);
      await this.auditContact(tx, auth, 'workforce.contact.archived', archived, input.reason, {});
      return toContactPoint(archived);
    });
  }

  // -------------------------------------------------------------------------
  // Emergency contacts (tier 2, third-party data; P8)
  // -------------------------------------------------------------------------

  async createEmergencyContact(
    auth: AuthContext,
    id: string,
    input: CreateEmergencyContactRequest,
  ): Promise<EmergencyContactRecord> {
    return this.mutate(
      auth,
      ['workforce.manage', 'workforce.read_protected'],
      id,
      async (tx, _access, person) => {
        const row = await tx.personEmergencyContact.create({
          data: {
            personId: id,
            name: input.name,
            relationship: input.relationship ?? null,
            phone: input.phone,
            priority: input.priority,
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
        });
        const contact = toEmergencyRow(row);
        await this.reviseEmergency(tx, auth, contact, 'created', person.age_protected);
        await this.auditEmergency(
          tx,
          auth,
          'workforce.emergency_contact.created',
          contact,
          undefined,
          {},
        );
        return toEmergencyRecord(contact);
      },
    );
  }

  async updateEmergencyContact(
    auth: AuthContext,
    id: string,
    contactId: string,
    input: UpdateEmergencyContactRequest,
  ): Promise<EmergencyContactRecord> {
    return this.mutate(
      auth,
      ['workforce.manage', 'workforce.read_protected'],
      id,
      async (tx, _access, person) => {
        const contact = await this.lockEmergency(tx, id, contactId);
        if (contact.status === 'ARCHIVED') {
          throw new AccessRefusal('CONFLICT', 'An archived emergency contact cannot be changed.');
        }
        if (contact.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        const next = {
          name: input.name ?? contact.name,
          relationship:
            input.relationship !== undefined ? input.relationship : contact.relationship,
          phone: input.phone ?? contact.phone,
          priority: input.priority ?? contact.priority,
        };
        const fields = (['name', 'relationship', 'phone', 'priority'] as const).filter(
          (f) => next[f] !== contact[f],
        );
        if (fields.length === 0) return toEmergencyRecord(contact);
        await tx.personEmergencyContact.update({
          where: { id: contactId },
          data: { ...next, updatedById: auth.user.id, version: { increment: 1 } },
        });
        const updated = await this.lockEmergency(tx, id, contactId);
        await this.reviseEmergency(tx, auth, updated, 'updated', person.age_protected);
        await this.auditEmergency(
          tx,
          auth,
          'workforce.emergency_contact.updated',
          updated,
          undefined,
          {
            fields,
          },
        );
        return toEmergencyRecord(updated);
      },
    );
  }

  async archiveEmergencyContact(
    auth: AuthContext,
    id: string,
    contactId: string,
    input: ArchiveContactRequest,
  ): Promise<EmergencyContactRecord> {
    return this.mutate(
      auth,
      ['workforce.manage', 'workforce.read_protected'],
      id,
      async (tx, _access, person) => {
        const contact = await this.lockEmergency(tx, id, contactId);
        if (contact.status === 'ARCHIVED') {
          throw new AccessRefusal('CONFLICT', 'The emergency contact is already archived.');
        }
        if (contact.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        await tx.personEmergencyContact.update({
          where: { id: contactId },
          data: {
            status: 'ARCHIVED',
            archivedById: auth.user.id,
            archivedAt: this.clock.now(),
            updatedById: auth.user.id,
            version: { increment: 1 },
          },
        });
        const archived = await this.lockEmergency(tx, id, contactId);
        await this.reviseEmergency(
          tx,
          auth,
          archived,
          'archived',
          person.age_protected,
          input.reason,
        );
        await this.auditEmergency(
          tx,
          auth,
          'workforce.emergency_contact.archived',
          archived,
          input.reason,
          {},
        );
        return toEmergencyRecord(archived);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Record history
  // -------------------------------------------------------------------------

  /**
   * Keyset-paginated revisions, newest first. Without organization-wide
   * `workforce.read_protected`, revisions of tier-2 records (every revision that has a
   * protected snapshot) are excluded entirely; without `workforce.read_minors`, so are
   * revisions written while the Person was age-protected. Returning any protected snapshot is
   * audited in the same transaction (P31).
   */
  async history(
    auth: AuthContext,
    id: string,
    query: PersonHistoryQuery,
  ): Promise<PersonHistoryResponse> {
    const grants = await this.authz.grantsFor(auth);
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    return this.prisma.$transaction(async (tx) => {
      const access = await this.accessFrom(auth, grants, tx);
      const today = await this.today(tx);
      const person = await this.loadPerson(tx, id, today, 'share');
      if (!person || !(await this.canSee(access, person))) throw notFound();
      const conditions: Prisma.Sql[] = [Prisma.sql`r.person_id = ${id}::uuid`];
      if (!access.readProtected) conditions.push(Prisma.sql`r.protected_snapshot IS NULL`);
      const minorsCovered = await this.covered(access, 'workforce.read_minors', id);
      if (!minorsCovered) conditions.push(Prisma.sql`NOT r.subject_age_protected`);
      // Batch 2.8 (ARCHITECTURE §8.3): without organization-wide read, only revisions of
      // entities the caller covers: the Person and work contacts (tier 1), and engagements,
      // assignments and assignment supervision through a covered assignment. Oversight and
      // general-supervision history stay organization-only.
      // Batch 2.8 review (Q1): assignment and assignment-supervision revisions are shown to
      // unit-scope readers only in the assignment's CURRENT program context: the program each
      // revision recorded when written (`r.program_id`) must equal the assignment's program
      // now. After a transfer, the destination program's readers do not see the revisions
      // written while the assignment belonged to the previous program. A revision without a
      // program is never shown to them (fail closed).
      const unitScope = !access.scope.read.org;
      if (unitScope) {
        const narrow = this.assignmentNarrowSql(access, today, 'ha');
        // Batch 2.8 review R7 and R1: a supervision revision names its supervisor
        // (`supervisorPersonId`), so it is shown only when the caller may name them, and not
        // for a relationship that ended before the assignment's last transfer.
        const names = nameFilter(access.scope.read, access.scope.readMinors, auth.user.id, today);
        conditions.push(Prisma.sql`(
          r.entity_type IN ('person', 'person_contact_point')
          OR (r.entity_type = 'assignment' AND EXISTS (
                SELECT 1 FROM assignments ha
                WHERE ha.id = r.entity_id AND ha.program_id = r.program_id AND ${narrow}))
          OR (r.entity_type = 'engagement' AND EXISTS (
                SELECT 1 FROM assignments ha WHERE ha.engagement_id = r.entity_id AND ${narrow}))
          OR (r.entity_type = 'supervision_relationship' AND EXISTS (
                SELECT 1 FROM supervision_relationships hs JOIN assignments ha ON ha.id = hs.assignment_id
                WHERE hs.id = r.entity_id AND ha.program_id = r.program_id AND ${narrow}
                  AND ${names(Prisma.raw('hs.supervisor_person_id'))}
                  AND ${keptAfterTransferSql('hs', 'ha', today)})))`);
      }
      if (query.entityType) conditions.push(Prisma.sql`r.entity_type = ${query.entityType}`);
      if (cursor) {
        conditions.push(
          Prisma.sql`(r.recorded_at, r.id) < (${cursor.recordedAt}::timestamptz, ${cursor.id}::uuid)`,
        );
      }
      const rows = await tx.$queryRaw<
        {
          id: string;
          entity_type: RevisionEntityType;
          entity_id: string;
          revision: number;
          change_kind: string;
          snapshot: Record<string, unknown>;
          protected_snapshot: Record<string, unknown> | null;
          reason: string | null;
          actor_user_id: string | null;
          actor_name: string | null;
          recorded_at: Date;
        }[]
      >`
        SELECT r.id, r.entity_type, r.entity_id, r.revision, r.change_kind, r.snapshot,
               r.protected_snapshot, r.reason, r.actor_user_id, u.display_name::text AS actor_name,
               r.recorded_at
        FROM workforce_revisions r LEFT JOIN users u ON u.id = r.actor_user_id
        WHERE ${Prisma.join(conditions, ' AND ')}
        ORDER BY r.recorded_at DESC, r.id DESC
        LIMIT ${query.limit + 1}`;
      const page = rows.slice(0, query.limit);
      const items: PersonRevision[] = page.map((r) => ({
        id: r.id,
        revision: r.revision,
        entityType: r.entity_type,
        entityId: r.entity_id,
        changeKind: r.change_kind,
        recordedAt: r.recorded_at.toISOString(),
        actor:
          r.actor_user_id && r.actor_name
            ? { id: r.actor_user_id, displayName: r.actor_name }
            : null,
        // Batch 2.8 review (Q2): a transfer's free-text reason may describe the previous
        // program, so unit-scope readers get the transfer revision without it.
        reason:
          unitScope && r.entity_type === 'assignment' && r.change_kind === 'transferred'
            ? null
            : r.reason,
        snapshot: projectSnapshot(r.entity_type, r.snapshot, minorsCovered),
        ...(r.protected_snapshot !== null && access.readProtected
          ? { protectedSnapshot: projectProtected(r.entity_type, r.protected_snapshot) }
          : {}),
      }));
      const protectedReturned = items.filter((i) => i.protectedSnapshot !== undefined).length;
      if (protectedReturned > 0) {
        await this.audit.record(
          {
            action: 'workforce.person.protected_viewed',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'person', id },
            details: { view: 'history', protectedRevisions: protectedReturned },
          },
          tx,
        );
      }
      const last = page.at(-1);
      return {
        items,
        nextCursor:
          rows.length > query.limit && last
            ? encodeCursor(last.recorded_at.toISOString(), last.id)
            : null,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Shared internals
  // -------------------------------------------------------------------------

  /**
   * One person mutation: `permissions` organization-wide under the SHARED access lock (session
   * and grants re-read in the transaction), then the Person row locked `FOR UPDATE` and its
   * visibility re-evaluated under the lock. A hidden or missing Person is `404`.
   */
  private mutate<T>(
    auth: AuthContext,
    permissions: readonly PermissionKey[],
    id: string,
    work: (tx: Tx, access: PersonAccess, person: PersonRow, today: string) => Promise<T>,
    personLock: 'update' | 'no-key-update' = 'update',
  ): Promise<T> {
    return this.mutations.run(
      auth,
      permissions,
      async (tx, grants) => {
        const access = await this.accessFrom(auth, grants, tx);
        const today = await this.today(tx);
        const person = await this.loadPerson(tx, id, today, personLock);
        if (!person || (person.age_protected && !access.readMinors)) {
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
        }
        if (person.status === 'MERGED') {
          throw new AccessRefusal('CONFLICT', 'A merged person cannot be changed.');
        }
        return work(tx, access, person, today);
      },
      { lock: 'shared' },
    );
  }

  /**
   * The Person summary shown on `GET /users/:id` (Batch 2.5): only when the caller holds
   * `workforce.read` covering that Person (organization-wide, or SELF for their own linked
   * Person) and, for an age-protected Person, `workforce.read_minors` covering it or the
   * Person is their own. Otherwise null, indistinguishable from an unlinked account.
   */
  async personSummaryFor(
    auth: AuthContext,
    personId: string | null,
  ): Promise<{ id: string; displayName: string } | null> {
    if (personId === null) return null;
    const target = { type: 'person', personId } as const;
    if (!(await this.authz.can(auth, 'workforce.read', target))) return null;
    const person = await this.loadPerson(this.prisma, personId, await this.today(this.prisma));
    if (!person) return null;
    if (
      person.age_protected &&
      auth.user.personId !== personId &&
      !(await this.authz.can(auth, 'workforce.read_minors', target))
    ) {
      return null;
    }
    return { id: person.id, displayName: displayNameOf(person) };
  }

  /**
   * Bump a Person's version for an account link change and record a tier-1 revision
   * (Batch 2.5). The revision carries the usual Person snapshot only: never the account id,
   * email or any protected value. The caller holds the Person row lock.
   */
  async reviseAccountLink(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    changeKind: 'account_linked' | 'account_unlinked',
    reason: string,
  ): Promise<PersonRow> {
    await tx.person.update({
      where: { id: personId },
      data: { updatedById: auth.user.id, version: { increment: 1 } },
    });
    const updated = await this.reload(tx, personId);
    await this.revise(tx, auth, {
      entityType: 'person',
      entityId: personId,
      personId,
      changeKind,
      snapshot: personSnapshot(updated),
      subjectAgeProtected: updated.age_protected,
      reason,
    });
    return updated;
  }

  /** The caller's own profile (`GET /me/person`, Batch 2.5): tier 1, no age fields. */
  selfDetail(reader: Reader, person: PersonRow, readUsers: boolean): Promise<PersonDetail> {
    return this.renderDetail(reader, person, { ageFields: false, readUsers, narrow: null });
  }

  /** The caller's own protected details (`GET /me/person/protected-details`): not audited. */
  selfProtected(tx: Tx, person: PersonRow, today: string): Promise<ProtectedDetails> {
    return this.toProtected(tx, person, today);
  }

  /**
   * Read visibility of one Person (`covers()`): `workforce.read` covers them and, if they
   * are age-protected, `workforce.read_minors` covers them too. Organization grants decide
   * without a query; PROGRAM and ASSIGNED_PEOPLE grants through the scope resolvers and the
   * Person's facts, read with `access.reader` (the transaction inside mutations).
   */
  async canSee(access: PersonAccess, person: PersonRow): Promise<boolean> {
    if (!(await this.covered(access, 'workforce.read', person.id))) return false;
    return !person.age_protected || this.covered(access, 'workforce.read_minors', person.id);
  }

  /** Whether `permission` covers the Person (`covers()`, SELF excluded). */
  async covered(
    access: PersonAccess,
    permission: 'workforce.read' | 'workforce.read_minors' | 'workforce.read_protected',
    personId: string,
  ): Promise<boolean> {
    const c =
      permission === 'workforce.read'
        ? access.scope.read
        : permission === 'workforce.read_minors'
          ? access.scope.readMinors
          : access.scope.readProtected;
    if (c.org) return true;
    if (!reaches(c)) return false;
    // The same organization date as the caller's list and mutation paths (security review
    // finding 6): never a second "now" computed separately in SQL.
    const asOf = await this.today(access.reader);
    return this.authz.grantsCover(
      nonSelf(access.grants),
      access.auth,
      permission,
      { type: 'person', personId, asOf },
      access.reader,
    );
  }

  /** One Person with its effective age protection (optionally row-locked). */
  async loadPerson(
    reader: Reader,
    id: string,
    today: string,
    lock?: 'update' | 'no-key-update' | 'share',
  ): Promise<PersonRow | null> {
    const suffix =
      lock === 'update'
        ? Prisma.sql`FOR UPDATE OF p`
        : lock === 'no-key-update'
          ? Prisma.sql`FOR NO KEY UPDATE OF p`
          : lock === 'share'
            ? Prisma.sql`FOR SHARE OF p`
            : Prisma.empty;
    const rows = await reader.$queryRaw<PersonRow[]>`
      SELECT p.id, p.legal_given_names, p.legal_family_name, p.preferred_name, p.age_category,
             p.status, p.version, p.created_at, p.updated_at,
             ${ageProtectedSql(Prisma.raw('p'), Prisma.raw('d'), today)} AS age_protected
      FROM persons p LEFT JOIN person_protected_details d ON d.person_id = p.id
      WHERE p.id = ${id}::uuid ${suffix}`;
    return rows[0] ?? null;
  }

  private async reload(tx: Tx, id: string): Promise<PersonRow> {
    const row = await this.loadPerson(tx, id, await this.today(tx));
    if (!row) throw new Error('person disappeared inside its transaction');
    return row;
  }

  /** The shared SQL predicate evaluated for given values (e.g. a proposed date of birth). */
  private async ageProtected(
    tx: Tx,
    category: AgeCategory,
    dateOfBirth: string | null,
    today: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<{ protected: boolean }[]>`
      SELECT person_age_protected(${category}::age_category, ${dateOfBirth}::date, ${today}::date) AS protected`;
    return rows[0]?.protected !== false;
  }

  /**
   * The Person's account link (Batch 2.5): whether one exists for every reader; which account
   * (id, display name, status) only for `users.read` organization-wide holders. Never an
   * email, credential or MFA state.
   */
  private async accountSummary(
    reader: Reader,
    personId: string,
    readUsers: boolean,
  ): Promise<PersonDetail['account']> {
    const rows = await reader.$queryRaw<
      { id: string; display_name: string; status: (typeof USER_STATUSES)[number] }[]
    >`
      SELECT id, display_name, status::text AS status FROM users WHERE person_id = ${personId}::uuid`;
    const user = rows[0];
    if (!user) return { hasAccount: false };
    return {
      hasAccount: true,
      ...(readUsers
        ? { user: { id: user.id, displayName: user.display_name, status: user.status } }
        : {}),
    };
  }

  /**
   * The profile as `access` may see it (Batch 2.8): age fields only when `read_minors` covers
   * the Person; engagements narrowed to the assignments `workforce.read` covers (an engagement
   * without a covered assignment is omitted) for callers without organization-wide read.
   */
  private async toDetail(
    reader: Reader,
    person: PersonRow,
    access: PersonAccess,
  ): Promise<PersonDetail> {
    const today = await this.today(reader);
    return this.renderDetail(reader, person, {
      ageFields: await this.covered(access, 'workforce.read_minors', person.id),
      readUsers: access.readUsers,
      narrow: access.scope.read.org ? null : this.assignmentNarrowSql(access, today),
    });
  }

  private async renderDetail(
    reader: Reader,
    person: PersonRow,
    view: { ageFields: boolean; readUsers: boolean; narrow: Prisma.Sql | null },
  ): Promise<PersonDetail> {
    const contacts = await reader.$queryRaw<ContactRow[]>`
      SELECT id, person_id, kind, purpose, value, is_primary, status, version
      FROM person_contact_points
      WHERE person_id = ${person.id}::uuid AND purpose = 'WORK' AND status = 'ACTIVE'
      ORDER BY kind, is_primary DESC, created_at, id`;
    const employee = await reader.$queryRaw<{ attendance_number: string }[]>`
      SELECT attendance_number FROM attendance_identities WHERE person_id = ${person.id}::uuid`;
    return {
      id: person.id,
      legalGivenNames: person.legal_given_names,
      legalFamilyName: person.legal_family_name,
      preferredName: person.preferred_name,
      displayName: personDisplayName({
        legalGivenNames: person.legal_given_names,
        legalFamilyName: person.legal_family_name,
        preferredName: person.preferred_name,
      }),
      status: person.status,
      employeeId: employee[0]?.attendance_number ?? null,
      ...(view.ageFields
        ? { ageCategory: person.age_category, ageProtected: person.age_protected }
        : {}),
      workContacts: contacts.map((c) => ({
        id: c.id,
        kind: c.kind,
        value: c.value,
        isPrimary: c.is_primary,
        version: c.version,
      })),
      engagements: await loadEngagements(
        reader,
        Prisma.sql`e.person_id = ${person.id}::uuid`,
        await this.today(reader),
        false,
        view.narrow,
      ),
      account: await this.accountSummary(reader, person.id, view.readUsers),
      createdAt: person.created_at.toISOString(),
      updatedAt: person.updated_at.toISOString(),
      version: person.version,
    };
  }

  private async toProtected(tx: Tx, person: PersonRow, today: string): Promise<ProtectedDetails> {
    const details = await this.lockDetails(tx, person.id, false);
    const contacts = await tx.$queryRaw<ContactRow[]>`
      SELECT id, person_id, kind, purpose, value, is_primary, status, version
      FROM person_contact_points
      WHERE person_id = ${person.id}::uuid AND purpose = 'PERSONAL' AND status = 'ACTIVE'
      ORDER BY kind, is_primary DESC, created_at, id`;
    const emergency = await tx.$queryRaw<EmergencyRow[]>`
      SELECT id, person_id, name, relationship, phone, priority, status, version
      FROM person_emergency_contacts
      WHERE person_id = ${person.id}::uuid AND status = 'ACTIVE'
      ORDER BY priority, created_at, id`;
    const dob = details.date_of_birth ? fromDbDate(details.date_of_birth) : null;
    return {
      personId: person.id,
      dateOfBirth: dob,
      ageVerification: {
        status: details.age_verification_status,
        method: details.age_verification_method,
        verifiedAt: details.age_verified_at?.toISOString() ?? null,
        verifiedBy: details.age_verified_by_id ? { id: details.age_verified_by_id } : null,
      },
      effectiveAge: {
        ageCategory: person.age_category,
        ageProtected: person.age_protected,
        ageConflict: hasAgeConflict(person.age_category, dob, today),
      },
      personalContacts: contacts.map((c) => ({
        id: c.id,
        kind: c.kind,
        value: c.value,
        isPrimary: c.is_primary,
        version: c.version,
      })),
      emergencyContacts: emergency.map((e) => ({
        id: e.id,
        name: e.name,
        relationship: e.relationship,
        phone: e.phone,
        priority: e.priority,
        version: e.version,
      })),
      version: details.version,
    };
  }

  private async lockDetails(tx: Tx, personId: string, forUpdate = true): Promise<DetailsRow> {
    const suffix = forUpdate ? Prisma.sql`FOR UPDATE` : Prisma.empty;
    const rows = await tx.$queryRaw<DetailsRow[]>`
      SELECT date_of_birth, age_verification_status, age_verification_method,
             age_verified_by_id, age_verified_at, version
      FROM person_protected_details WHERE person_id = ${personId}::uuid ${suffix}`;
    const row = rows[0];
    if (!row) throw new Error('protected details missing for an existing person');
    return row;
  }

  private async lockContact(tx: Tx, personId: string, contactId: string): Promise<ContactRow> {
    const rows = await tx.$queryRaw<ContactRow[]>`
      SELECT id, person_id, kind, purpose, value, is_primary, status, version
      FROM person_contact_points
      WHERE id = ${contactId}::uuid AND person_id = ${personId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new AccessRefusal('NOT_FOUND', 'No contact with this ID.');
    return row;
  }

  private async lockEmergency(tx: Tx, personId: string, contactId: string): Promise<EmergencyRow> {
    const rows = await tx.$queryRaw<EmergencyRow[]>`
      SELECT id, person_id, name, relationship, phone, priority, status, version
      FROM person_emergency_contacts
      WHERE id = ${contactId}::uuid AND person_id = ${personId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new AccessRefusal('NOT_FOUND', 'No emergency contact with this ID.');
    return row;
  }

  /** PERSONAL contacts are tier 2: managing them also needs `workforce.read_protected`. */
  private assertPurpose(
    access: PersonAccess,
    purpose: 'WORK' | 'PERSONAL',
    personId: string,
  ): void {
    if (purpose === 'PERSONAL' && !access.readProtected) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'Personal contacts are protected details. Managing them needs permission to view protected details.',
        {
          action: 'access.denied',
          subject: { type: 'person', id: personId },
          details: { required: ['workforce.read_protected'], where: 'personal_contact' },
        },
      );
    }
  }

  /** Unset the current primary of (person, kind, purpose), keeping its history. */
  private async clearPrimary(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    kind: 'EMAIL' | 'PHONE',
    purpose: 'WORK' | 'PERSONAL',
    subjectAgeProtected: boolean,
  ): Promise<void> {
    const rows = await tx.$queryRaw<ContactRow[]>`
      UPDATE person_contact_points
      SET is_primary = false, updated_by_id = ${auth.user.id}::uuid, updated_at = now(),
          version = version + 1
      WHERE person_id = ${personId}::uuid AND kind = ${kind}::contact_kind
        AND purpose = ${purpose}::contact_purpose AND status = 'ACTIVE' AND is_primary
      RETURNING id, person_id, kind, purpose, value, is_primary, status, version`;
    for (const row of rows) await this.reviseContact(tx, auth, row, 'updated', subjectAgeProtected);
  }

  /** Append one revision (shared with the engagement and assignment service). */
  async revise(
    tx: Tx,
    auth: AuthContext,
    entry: {
      entityType: RevisionEntityType;
      entityId: string;
      personId: string;
      /** Assignment-level rows only. */
      programId?: string;
      changeKind: string;
      snapshot: Record<string, unknown>;
      protectedSnapshot?: Record<string, unknown>;
      subjectAgeProtected: boolean;
      reason?: string | undefined;
      /** Batch 4.1A (H1): an assignment context transition records its transition instant. */
      recordedAt?: Date | undefined;
    },
  ): Promise<void> {
    const next = await tx.$queryRaw<{ revision: number }[]>`
      SELECT coalesce(max(revision), 0) + 1 AS revision FROM workforce_revisions
      WHERE entity_type = ${entry.entityType} AND entity_id = ${entry.entityId}::uuid`;
    await tx.workforceRevision.create({
      data: {
        entityType: entry.entityType,
        entityId: entry.entityId,
        personId: entry.personId,
        programId: entry.programId ?? null,
        revision: Number(next[0]?.revision ?? 1),
        changeKind: entry.changeKind,
        snapshot: entry.snapshot as Prisma.InputJsonValue,
        protectedSnapshot:
          entry.protectedSnapshot === undefined
            ? Prisma.DbNull
            : (entry.protectedSnapshot as Prisma.InputJsonValue),
        subjectAgeProtected: entry.subjectAgeProtected,
        reason: entry.reason ? redactFreeText(entry.reason) : null,
        actorUserId: auth.user.id,
        // R1 re-review L4: the same clock as the API's "today" (the transfer cutoff is read
        // from it), not the database driver's.
        recordedAt: entry.recordedAt ?? this.clock.now(),
        correlationId: getRequestContext()?.correlationId ?? null,
      },
    });
  }

  private reviseContact(
    tx: Tx,
    auth: AuthContext,
    contact: ContactRow,
    changeKind: string,
    subjectAgeProtected: boolean,
    reason?: string,
  ): Promise<void> {
    const tier1 = {
      kind: contact.kind,
      purpose: contact.purpose,
      isPrimary: contact.is_primary,
      status: contact.status,
    };
    return this.revise(tx, auth, {
      entityType: 'person_contact_point',
      entityId: contact.id,
      personId: contact.person_id,
      changeKind,
      // A PERSONAL contact's value is tier 2: it goes only into the protected snapshot.
      ...(contact.purpose === 'WORK'
        ? { snapshot: { ...tier1, value: contact.value } }
        : { snapshot: {}, protectedSnapshot: { ...tier1, value: contact.value } }),
      subjectAgeProtected,
      reason,
    });
  }

  private reviseEmergency(
    tx: Tx,
    auth: AuthContext,
    contact: EmergencyRow,
    changeKind: string,
    subjectAgeProtected: boolean,
    reason?: string,
  ): Promise<void> {
    return this.revise(tx, auth, {
      entityType: 'person_emergency_contact',
      entityId: contact.id,
      personId: contact.person_id,
      changeKind,
      snapshot: {},
      protectedSnapshot: {
        name: contact.name,
        relationship: contact.relationship,
        phone: contact.phone,
        priority: contact.priority,
        status: contact.status,
      },
      subjectAgeProtected,
      reason,
    });
  }

  private async auditPerson(
    tx: Tx,
    auth: AuthContext,
    action: string,
    personId: string,
    reason: string | undefined,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'person', id: personId },
        ...(reason ? { reason } : {}),
        details,
      },
      tx,
    );
  }

  /** Field names and ids only: contact values never reach the audit log. */
  private async auditContact(
    tx: Tx,
    auth: AuthContext,
    action: string,
    contact: ContactRow,
    reason: string | undefined,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'person_contact_point', id: contact.id },
        ...(reason ? { reason } : {}),
        details: {
          personId: contact.person_id,
          kind: contact.kind,
          purpose: contact.purpose,
          ...details,
        },
      },
      tx,
    );
  }

  /** Ids and field names only: third-party contact details never reach the audit log. */
  private async auditEmergency(
    tx: Tx,
    auth: AuthContext,
    action: string,
    contact: EmergencyRow,
    reason: string | undefined,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'person_emergency_contact', id: contact.id },
        ...(reason ? { reason } : {}),
        details: { personId: contact.person_id, ...details },
      },
      tx,
    );
  }
}

// ---------------------------------------------------------------------------
// Projections (explicit: no ORM entity is ever serialized as a whole)
// ---------------------------------------------------------------------------

function notFound() {
  return new AppException('NOT_FOUND', { detail: NOT_FOUND });
}

/** The Person's display name (the shared rule in `@iok/contracts`). */
function displayNameOf(person: PersonRow): string {
  return personDisplayName({
    legalGivenNames: person.legal_given_names,
    legalFamilyName: person.legal_family_name,
    preferredName: person.preferred_name,
  });
}

/**
 * `409` for deactivating a Person who anchors supervisor-scope grants (Batch 2.8 review, Q3).
 * The count is omitted when only the database guard saw them (a grant committed meanwhile).
 */
function anchoredGrantsConflict(n: number | null): AccessRefusal {
  return new AccessRefusal(
    'CONFLICT',
    `The person anchors ${n ?? 'one or more'} unrevoked supervisor-scope (ASSIGNED_PEOPLE) role grant(s) on their linked account. An account administrator must revoke them before the person can be deactivated.`,
  );
}

function personSnapshot(person: PersonRow): Record<string, unknown> {
  return {
    legalGivenNames: person.legal_given_names,
    legalFamilyName: person.legal_family_name,
    preferredName: person.preferred_name,
    status: person.status,
    ageCategory: person.age_category,
  };
}

function detailsSnapshot(details: DetailsRow): Record<string, unknown> {
  return {
    dateOfBirth: details.date_of_birth ? fromDbDate(details.date_of_birth) : null,
    ageVerificationStatus: details.age_verification_status,
    ageVerificationMethod: details.age_verification_method,
  };
}

/** Tier-1 keys returned per entity type; `ageCategory` only with `workforce.read_minors`. */
const SNAPSHOT_KEYS: Record<RevisionEntityType, readonly string[]> = {
  person: [
    'legalGivenNames',
    'legalFamilyName',
    'preferredName',
    'status',
    'employeeId',
    'previousEmployeeId',
  ],
  person_contact_point: ['kind', 'purpose', 'value', 'isPrimary', 'status'],
  person_protected_details: [],
  person_emergency_contact: [],
  engagement: [
    'kind',
    'legalEmployerId',
    'employmentCategory',
    'startDate',
    'endDate',
    'endReasonCategory',
    'status',
  ],
  assignment: [
    'engagementId',
    'kind',
    'programId',
    'positionId',
    'workLocationId',
    'startDate',
    'endDate',
    'endReasonCategory',
    'status',
  ],
  // Batch 2.7: ids, kinds, dates and status only (never names).
  supervision_relationship: [
    'type',
    'supervisorPersonId',
    'assignmentId',
    'superviseePersonId',
    'kind',
    'startDate',
    'endDate',
    'status',
  ],
  program_oversight: ['programId', 'role', 'startDate', 'endDate', 'status'],
};
const PROTECTED_KEYS: Record<RevisionEntityType, readonly string[]> = {
  person: [],
  person_contact_point: ['kind', 'purpose', 'value', 'isPrimary', 'status'],
  person_protected_details: ['dateOfBirth', 'ageVerificationStatus', 'ageVerificationMethod'],
  person_emergency_contact: ['name', 'relationship', 'phone', 'priority', 'status'],
  engagement: [],
  assignment: [],
  supervision_relationship: [],
  program_oversight: [],
};

function pick(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const key of keys) {
    const value = source[key];
    if (value === undefined) continue;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = value as string | number | boolean | null;
    }
  }
  return out;
}

function projectSnapshot(
  entityType: RevisionEntityType,
  snapshot: Record<string, unknown>,
  ageFields: boolean,
) {
  const keys = [...SNAPSHOT_KEYS[entityType]];
  if (entityType === 'person' && ageFields) keys.push('ageCategory');
  return pick(snapshot, keys);
}

function projectProtected(entityType: RevisionEntityType, snapshot: Record<string, unknown>) {
  return pick(snapshot, PROTECTED_KEYS[entityType]);
}

function toContactRow(row: {
  id: string;
  personId: string;
  kind: 'EMAIL' | 'PHONE';
  purpose: 'WORK' | 'PERSONAL';
  value: string;
  isPrimary: boolean;
  status: 'ACTIVE' | 'ARCHIVED';
  version: number;
}): ContactRow {
  return {
    id: row.id,
    person_id: row.personId,
    kind: row.kind,
    purpose: row.purpose,
    value: row.value,
    is_primary: row.isPrimary,
    status: row.status,
    version: row.version,
  };
}

function toContactPoint(row: ContactRow): ContactPoint {
  return {
    id: row.id,
    personId: row.person_id,
    kind: row.kind,
    purpose: row.purpose,
    value: row.value,
    isPrimary: row.is_primary,
    status: row.status,
    version: row.version,
  };
}

function toEmergencyRow(row: {
  id: string;
  personId: string;
  name: string;
  relationship: string | null;
  phone: string;
  priority: number;
  status: 'ACTIVE' | 'ARCHIVED';
  version: number;
}): EmergencyRow {
  return {
    id: row.id,
    person_id: row.personId,
    name: row.name,
    relationship: row.relationship,
    phone: row.phone,
    priority: row.priority,
    status: row.status,
    version: row.version,
  };
}

function toEmergencyRecord(row: EmergencyRow): EmergencyContactRecord {
  return {
    id: row.id,
    personId: row.person_id,
    name: row.name,
    relationship: row.relationship,
    phone: row.phone,
    priority: row.priority,
    status: row.status,
    version: row.version,
  };
}

/** Canonical JSON (sorted keys) of a flat object, for request hashing. */
function canonical(value: Record<string, unknown>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))),
  );
}

function encodeCursor(recordedAt: string, id: string): string {
  return Buffer.from(`${recordedAt}|${id}`).toString('base64url');
}

const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f-]{36})$/;

function decodeCursor(cursor: string): { recordedAt: string; id: string } {
  const match = CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match?.[1] || !match[2]) {
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The query string is invalid.',
      errors: [
        { location: 'query', path: 'cursor', code: 'custom', message: 'is not a valid cursor' },
      ],
    });
  }
  return { recordedAt: match[1], id: match[2] };
}
