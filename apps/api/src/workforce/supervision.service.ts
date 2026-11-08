import { Injectable } from '@nestjs/common';
import {
  type CancelRecordRequest,
  type CreateAssignmentSupervisionRequest,
  type CreatePersonSupervisionRequest,
  type CreateProgramOversightRequest,
  type EndRelationshipRequest,
  type PersonSupervisionResponse,
  type ProgramOversight,
  type ProgramOversightListResponse,
  programOversightSchema,
  type SupervisionCreateResponse,
  supervisionCreateResponseSchema,
  type SupervisionListQuery,
  type SupervisionListResponse,
  type SupervisionRelationship,
  type SupervisionWarning,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { isDatabaseGuardRefusal } from '../common/errors/database-guard.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, toDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type PersonAccess, PeopleService, type PersonRow } from './people.service.js';
import {
  keptAfterTransferSql,
  loadOversight,
  loadSupervision,
  type MinorFilter,
  minorFilter,
  nameFilter,
  personProtectedSql,
  REVEAL_ALL,
} from './supervision-projection.js';
import {
  assertReaches,
  assignmentVisibleSql,
  nonSelf,
  personVisibleSql,
} from './scope-coverage.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND_ASSIGNMENT = 'No assignment with this ID.';
const NOT_FOUND_PERSON = 'No person with this ID.';
const NOT_FOUND_PROGRAM = 'No program with this ID.';
const NOT_FOUND_SUPERVISION = 'No supervision relationship with this ID.';
const NOT_FOUND_OVERSIGHT = 'No oversight designation with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';
const NIL = '00000000-0000-0000-0000-000000000000';

/** Database guard messages (migration 20261109120000) answered with `409 CONFLICT`. */
export const GUARD_CONFLICTS: Readonly<Record<string, string>> = {
  'an overlapping supervision relationship from this supervisor already exists':
    'This person already supervises this over overlapping dates. End that relationship first, or choose other dates.',
  'an overlapping primary supervision relationship already exists':
    'A primary supervisor is already recorded for these dates. End that relationship first, or add this one as SECONDARY.',
  'the assignment dates must contain all of its active supervision':
    "The assignment's dates must still contain all of its supervision. End or cancel it first.",
  'this supervision would create a cycle of general supervision':
    'This would create a cycle of general supervision (for example A supervises B while B supervises A over the same dates). It is not allowed.',
  'mutual supervision within the same program is not allowed':
    'The assignment holder already supervises an assignment of this supervisor in the same program over these dates. Mutual supervision within one program is not allowed.',
  'supervision needs active persons': 'Supervision needs active persons.',
  'supervision dates must lie within the assignment dates':
    "The supervision dates must lie within the assignment's dates.",
  'a cancelled assignment cannot be supervised': 'A cancelled assignment cannot be supervised.',
  'oversight needs an active program and an active person':
    'Oversight needs an active program and an active person.',
  'an overlapping oversight designation already exists':
    'This person already holds this designation for this program over overlapping dates.',
};

const validation = (path: string, message: string) =>
  new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });

const iso = (d: Date | null) => (d ? fromDbDate(d) : null);

interface SupervisionLock {
  id: string;
  supervisor_person_id: string;
  assignment_id: string | null;
  supervisee_person_id: string | null;
  kind: 'PRIMARY' | 'SECONDARY';
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
  version: number;
}

interface AssignmentFacts {
  id: string;
  person_id: string;
  program_id: string;
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
}

interface OversightLock {
  id: string;
  program_id: string;
  person_id: string;
  role: 'COORDINATOR' | 'SUPERVISOR';
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
  version: number;
}

/**
 * Supervision relationships and program oversight (Phase 2, Batch 2.7; ARCHITECTURE §7,
 * API-CONTRACTS §6; decisions P21, P33, P41, P45).
 *
 * **Nothing here confers access.** No method reads, creates or changes a role grant; being a
 * supervisor or coordinator gives nothing in the system (scoped grants arrive in Batch 2.8).
 *
 * Authorization:
 * - reads: `workforce.read` covering the Person or assignment (organization-wide in this
 *   batch); oversight lists also accept `organization.read`; age-protected Persons stay hidden
 *   without `workforce.read_minors` (`404` for the target, relationships omitted otherwise);
 * - assignment supervision: `assignments.manage` covering the assignment's program;
 * - person (general) supervision and program oversight: `assignments.manage`
 *   organization-wide (they span programs, P45);
 * - nobody creates, ends or cancels a relationship or designation involving their own linked
 *   Person (`403`, audited `access.escalation_blocked` / `self_supervision`).
 *
 * Every mutation: shared access-control lock (session and grants re-read) → the Persons
 * involved `FOR UPDATE` in ascending id order → the assignment `FOR SHARE` → the relationship
 * row `FOR UPDATE`. Database triggers enforce the not-self, within-assignment, P41 cycle and
 * same-program mutual rules again (the final authority); their refusals become `409`.
 */
@Injectable()
export class SupervisionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** `GET /assignments/:id/supervision`. */
  async listForAssignment(
    auth: AuthContext,
    assignmentId: string,
    query: SupervisionListQuery,
  ): Promise<SupervisionListResponse> {
    const access = await this.access(auth);
    const today = await this.people.today(this.prisma);
    const owner = await this.prisma.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM assignments WHERE id = ${assignmentId}::uuid`;
    const person = owner[0]
      ? await this.people.loadPerson(this.prisma, owner[0].person_id, today)
      : null;
    if (!person || !(await this.people.canSee(access, person)))
      throw notFound(NOT_FOUND_ASSIGNMENT);
    // Batch 2.8: unit scopes must cover the assignment itself (current or upcoming, P22).
    if (
      !access.scope.read.org &&
      !(await this.authz.grantsCover(nonSelf(access.grants), auth, 'workforce.read', {
        type: 'assignment',
        assignmentId,
        asOf: today,
      }))
    ) {
      throw notFound(NOT_FOUND_ASSIGNMENT);
    }
    this.assertCancelledAllowed(access, query);
    return {
      items: await loadSupervision(
        this.prisma,
        Prisma.sql`r.assignment_id = ${assignmentId}::uuid ${statusFilter(query)}
          AND ${this.rowScopeSql(access, today)}`,
        today,
        this.names(access, today),
      ),
    };
  }

  /** `GET /people/:id/supervision`. */
  async forPerson(
    auth: AuthContext,
    personId: string,
    query: SupervisionListQuery,
  ): Promise<PersonSupervisionResponse> {
    const access = await this.access(auth);
    const today = await this.people.today(this.prisma);
    const person = await this.people.loadPerson(this.prisma, personId, today);
    if (!person || !(await this.people.canSee(access, person))) throw notFound(NOT_FOUND_PERSON);
    this.assertCancelledAllowed(access, query);
    const status = Prisma.sql`${statusFilter(query)} AND ${this.rowScopeSql(access, today)}`;
    // Batch 2.8 review R7: both parties must be nameable to the caller (see nameFilter).
    const minors = this.names(access, today);
    const [general, assignments, asSupervisor] = await Promise.all([
      loadSupervision(
        this.prisma,
        Prisma.sql`r.supervisee_person_id = ${personId}::uuid ${status}`,
        today,
        minors,
      ),
      loadSupervision(
        this.prisma,
        Prisma.sql`r.assignment_id IS NOT NULL AND sa.person_id = ${personId}::uuid ${status}`,
        today,
        minors,
      ),
      loadSupervision(
        this.prisma,
        Prisma.sql`r.supervisor_person_id = ${personId}::uuid ${status}`,
        today,
        minors,
      ),
    ]);
    return { asSupervisee: { general, assignments }, asSupervisor };
  }

  /**
   * Which relationships a caller may see (Batch 2.8, ARCHITECTURE §8.3), over aliases `r` and
   * `sa` (its assignment). Organization-wide readers: all. Unit scopes: assignment supervision
   * of an assignment they cover (current or upcoming; PROGRAM: "their supervision"), and, for
   * an ASSIGNED_PEOPLE anchor, their own general relationships with a Person they can see. No
   * relationship names a worker outside the caller's coverage.
   */
  private rowScopeSql(access: PersonAccess, today: string): Prisma.Sql {
    if (access.scope.read.org) return Prisma.sql`TRUE`;
    // Batch 2.8 review R1: not assignment supervision that ended before the assignment's most
    // recent transfer into its current program (previous-program history).
    const assignmentRows = Prisma.sql`(r.assignment_id IS NOT NULL AND ${assignmentVisibleSql(
      access.scope.read,
      access.scope.readMinors,
      'sa',
      today,
    )} AND ${keptAfterTransferSql('r', 'sa', today)})`;
    const anchor = access.scope.read.anchor;
    if (anchor === null) return assignmentRows;
    return Prisma.sql`(${assignmentRows} OR (r.assignment_id IS NULL
      AND r.supervisor_person_id = ${anchor}::uuid
      AND ${personVisibleSql(access.scope.read, access.scope.readMinors, Prisma.raw('r.supervisee_person_id'), today)}))`;
  }

  /**
   * Batch 2.8 review R7: the Persons a caller may see named in a supervision projection
   * (organization-wide: age protection only, as before; unit scopes: covered Persons and the
   * caller's own Person).
   */
  private names(access: PersonAccess, today: string): MinorFilter {
    return nameFilter(access.scope.read, access.scope.readMinors, access.auth.user.id, today);
  }

  /** Cancelled relationships are listed to organization-wide readers only. */
  private assertCancelledAllowed(access: PersonAccess, query: SupervisionListQuery): void {
    if (query.includeCancelled === 'true' && !access.scope.read.org) {
      throw new AppException('FORBIDDEN', {
        detail: 'Cancelled records are available to organization-wide readers only.',
      });
    }
  }

  /**
   * `GET /organization/programs/:id/oversight`: `organization.read` or `workforce.read`
   * organization-wide, or `workforce.read` covering the program (PROGRAM scope, Batch 2.8).
   * `hasProgramGrant` (does the designated Person's linked account hold an effective PROGRAM
   * grant for this program?) only for `grants.read` organization-wide holders: a hint for
   * reconciling designations with access, never access itself (P45).
   */
  async listOversight(
    auth: AuthContext,
    programId: string,
    query: SupervisionListQuery,
  ): Promise<ProgramOversightListResponse> {
    const grants = await this.authz.grantsFor(auth);
    const [orgRead, workRead, grantsRead, access] = await Promise.all([
      this.authz.grantsCover(grants, auth, 'organization.read', ORGANIZATION_TARGET),
      this.authz.grantsCover(nonSelf(grants), auth, 'workforce.read', {
        type: 'program',
        programId,
      }),
      this.authz.grantsCover(grants, auth, 'grants.read', ORGANIZATION_TARGET),
      this.people.accessFrom(auth, grants),
    ]);
    if (!orgRead && !workRead) {
      throw new AppException('FORBIDDEN', {
        detail: 'You do not have permission to perform this action.',
      });
    }
    const today = await this.people.today(this.prisma);
    const program = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM programs WHERE id = ${programId}::uuid`;
    if (!program[0]) throw notFound(NOT_FOUND_PROGRAM);
    if (query.includeCancelled === 'true' && !orgRead && !access.scope.read.org) {
      throw new AppException('FORBIDDEN', {
        detail: 'Cancelled records are available to organization-wide readers only.',
      });
    }
    const status =
      query.includeCancelled === 'true' ? Prisma.empty : Prisma.sql`AND o.status = 'ACTIVE'`;
    return {
      items: await loadOversight(
        this.prisma,
        Prisma.sql`o.program_id = ${programId}::uuid ${status}`,
        today,
        // Batch 2.8 review R7: a reader admitted only through PROGRAM-scoped `workforce.read`
        // sees designations of Persons they may name; `organization.read` and organization-wide
        // `workforce.read` holders keep the Batch 2.7 behaviour (age protection only).
        orgRead ? minorFilter(access.scope.readMinors, today) : this.names(access, today),
        grantsRead ? this.clock.now() : null,
      ),
    };
  }

  // -------------------------------------------------------------------------
  // Supervision: create
  // -------------------------------------------------------------------------

  /** `POST /assignments/:id/supervision`. */
  createForAssignment(
    auth: AuthContext,
    assignmentId: string,
    input: CreateAssignmentSupervisionRequest,
    key: string | null,
  ): Promise<IdempotentResult<SupervisionCreateResponse>> {
    return this.mutations.run(
      auth,
      // Batch 2.8: PROGRAM-scoped `assignments.manage` suffices; checked below for the
      // assignment's program, before any replay.
      [],
      async (tx, grants) => {
        const access = await this.people.accessFrom(auth, grants, tx);
        assertReaches(access.scope.manageAssignments, 'assignments.manage', 'transaction');
        const today = await this.people.today(tx);
        const facts = await this.assignmentFacts(tx, assignmentId);
        const holderId = facts?.person_id ?? NIL;
        const [holder, supervisor] = await this.lockPersons(
          tx,
          holderId,
          input.supervisorPersonId,
          today,
        );
        if (!facts || !holder || !(await this.people.canSee(access, holder)))
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
        const a = await this.lockAssignment(tx, assignmentId);
        // Security review finding 3: the assignment itself must be visible (covered) to the
        // caller, or it is a 404 exactly like an unknown id; then, without organization-wide
        // `assignments.manage`, that authority must cover this (current or upcoming) assignment.
        await this.assertAssignmentInScope(tx, auth, grants, access, assignmentId, today, 'create');
        // Authority over the program is checked before any replay (API-CONTRACTS §1).
        await this.assertProgramCovered(auth, grants, a.program_id, 'create', tx);
        // R7 re-review L3: a replayed response names the supervisor, so the supervisor must
        // still be visible to the caller before any replay too (re-checked below on first run).
        if (!supervisor || !(await this.people.canSee(access, supervisor)))
          throw validation('supervisorPersonId', 'no person with this ID');
        return this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /assignments/${assignmentId}/supervision`,
            body: input,
          },
          (stored) => supervisionCreateResponseSchema.parse(stored),
          async () => {
            if (!supervisor || !(await this.people.canSee(access, supervisor)))
              throw validation('supervisorPersonId', 'no person with this ID');
            await this.assertNotSelf(tx, auth, 'create', {
              supervisorPersonId: supervisor.id,
              targetPersonId: holder.id,
              subject: { type: 'assignment', id: assignmentId },
            });
            if (supervisor.id === holder.id)
              throw validation(
                'supervisorPersonId',
                'a person cannot supervise their own assignment',
              );
            if (a.status === 'CANCELLED')
              throw new AccessRefusal('CONFLICT', 'A cancelled assignment cannot be supervised.');
            const aStart = fromDbDate(a.start_date);
            const aEnd = iso(a.end_date);
            if (aEnd !== null && aEnd < today)
              throw new AccessRefusal(
                'CONFLICT',
                'An ended assignment cannot gain new supervision.',
              );
            const end = input.endDate ?? null;
            if (input.startDate < aStart)
              throw validation('startDate', `must not be before the assignment starts (${aStart})`);
            if (aEnd !== null && (end === null || end > aEnd))
              throw validation(
                'endDate',
                `must be on or before the assignment's last day (${aEnd})`,
              );
            await this.assertEligible(tx, supervisor, today, 'supervisorPersonId');
            await this.assertNoOverlap(
              tx,
              Prisma.sql`r.assignment_id = ${assignmentId}::uuid`,
              supervisor.id,
              input.kind,
              input.startDate,
              end,
            );
            const warnings = await this.crossProgramWarnings(
              tx,
              a,
              supervisor.id,
              input.startDate,
              end,
            );

            const created = await this.guarded(
              tx.supervisionRelationship.create({
                data: {
                  supervisorPersonId: supervisor.id,
                  assignmentId,
                  kind: input.kind,
                  startDate: toDbDate(input.startDate),
                  endDate: end === null ? null : toDbDate(end),
                  createdById: auth.user.id,
                  updatedById: auth.user.id,
                },
                select: { id: true },
              }),
            );
            const supervision = await this.reloadSupervision(tx, created.id, today);
            await this.reviseSupervision(
              tx,
              auth,
              supervision,
              holder,
              supervisor.age_protected,
              'created',
              input.reason,
            );
            await this.auditChange(
              tx,
              auth,
              'workforce.supervision.created',
              'supervision',
              created.id,
              input.reason,
              {
                type: 'assignment',
                assignmentId,
                programId: a.program_id,
                supervisorPersonId: supervisor.id,
                superviseePersonId: holder.id,
                kind: input.kind,
                startDate: input.startDate,
                endDate: end,
                warnings,
              },
            );
            return { status: 201, body: { supervision, warnings } };
          },
        );
      },
      { lock: 'shared' },
    );
  }

  /** `POST /people/:id/supervision` (general supervision; organization-wide only). */
  createForPerson(
    auth: AuthContext,
    personId: string,
    input: CreatePersonSupervisionRequest,
    key: string | null,
  ): Promise<IdempotentResult<SupervisionCreateResponse>> {
    return this.mutations.run(
      auth,
      ['assignments.manage'],
      async (tx, grants) => {
        const access = await this.people.accessFrom(auth, grants, tx);
        const today = await this.people.today(tx);
        const [supervisee, supervisor] = await this.lockPersons(
          tx,
          personId,
          input.supervisorPersonId,
          today,
        );
        if (!supervisee || !(await this.people.canSee(access, supervisee)))
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_PERSON);
        // Batch 2.13 (security review L1): a replayed response names the supervisor, so the
        // supervisor must still be visible to the caller before any replay, as for assignment
        // supervision (R7 re-review L3); re-checked below on the first run.
        if (!supervisor || !(await this.people.canSee(access, supervisor)))
          throw validation('supervisorPersonId', 'no person with this ID');
        return this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /people/${personId}/supervision`,
            body: input,
          },
          (stored) => supervisionCreateResponseSchema.parse(stored),
          async () => {
            if (!supervisor || !(await this.people.canSee(access, supervisor)))
              throw validation('supervisorPersonId', 'no person with this ID');
            await this.assertNotSelf(tx, auth, 'create', {
              supervisorPersonId: supervisor.id,
              targetPersonId: supervisee.id,
              subject: { type: 'person', id: personId },
            });
            if (supervisor.id === supervisee.id)
              throw validation('supervisorPersonId', 'a person cannot supervise themselves');
            if (supervisee.status !== 'ACTIVE')
              throw new AccessRefusal('CONFLICT', 'Only an active person can be supervised.');
            const end = input.endDate ?? null;
            await this.assertEligible(tx, supervisor, today, 'supervisorPersonId');
            await this.assertNoOverlap(
              tx,
              Prisma.sql`r.supervisee_person_id = ${personId}::uuid`,
              supervisor.id,
              input.kind,
              input.startDate,
              end,
            );

            const created = await this.guarded(
              tx.supervisionRelationship.create({
                data: {
                  supervisorPersonId: supervisor.id,
                  superviseePersonId: personId,
                  kind: input.kind,
                  startDate: toDbDate(input.startDate),
                  endDate: end === null ? null : toDbDate(end),
                  createdById: auth.user.id,
                  updatedById: auth.user.id,
                },
                select: { id: true },
              }),
            );
            const supervision = await this.reloadSupervision(tx, created.id, today);
            await this.reviseSupervision(
              tx,
              auth,
              supervision,
              supervisee,
              supervisor.age_protected,
              'created',
              input.reason,
            );
            await this.auditChange(
              tx,
              auth,
              'workforce.supervision.created',
              'supervision',
              created.id,
              input.reason,
              {
                type: 'person',
                supervisorPersonId: supervisor.id,
                superviseePersonId: supervisee.id,
                kind: input.kind,
                startDate: input.startDate,
                endDate: end,
              },
            );
            const warnings: SupervisionWarning[] = [];
            return { status: 201, body: { supervision, warnings } };
          },
        );
      },
      { lock: 'shared' },
    );
  }

  // -------------------------------------------------------------------------
  // Supervision: end and cancel
  // -------------------------------------------------------------------------

  /** `POST /supervision/:id/end`: set or bring forward the last day (never extend). */
  end(
    auth: AuthContext,
    id: string,
    input: EndRelationshipRequest,
  ): Promise<SupervisionRelationship> {
    return this.forSupervision(auth, id, 'end', async (tx, r, target, supervisor, today) => {
      if (r.status === 'CANCELLED')
        throw new AccessRefusal(
          'CONFLICT',
          'A cancelled supervision relationship cannot be ended.',
        );
      if (r.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const start = fromDbDate(r.start_date);
      if (input.endDate < start)
        throw validation('endDate', 'must not be before the start date (cancel it instead)');
      const current = iso(r.end_date);
      if (current !== null && input.endDate > current) {
        throw new AccessRefusal(
          'CONFLICT',
          'The relationship already ends earlier. It cannot be extended; create a new one.',
        );
      }
      await tx.supervisionRelationship.update({
        where: { id },
        data: {
          endDate: toDbDate(input.endDate),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const supervision = await this.reloadSupervision(tx, id, today);
      await this.reviseSupervision(
        tx,
        auth,
        supervision,
        target,
        supervisor.age_protected,
        'ended',
        input.reason,
      );
      await this.auditChange(
        tx,
        auth,
        'workforce.supervision.ended',
        'supervision',
        id,
        input.reason,
        {
          type: supervision.type,
          assignmentId: r.assignment_id,
          supervisorPersonId: r.supervisor_person_id,
          superviseePersonId: target.id,
          endDate: input.endDate,
        },
      );
      return supervision;
    });
  }

  /** `POST /supervision/:id/cancel`: entered in error (kept as CANCELLED). */
  cancel(
    auth: AuthContext,
    id: string,
    input: CancelRecordRequest,
  ): Promise<SupervisionRelationship> {
    return this.forSupervision(auth, id, 'cancel', async (tx, r, target, supervisor, today) => {
      if (r.status === 'CANCELLED')
        throw new AccessRefusal('CONFLICT', 'The supervision relationship is already cancelled.');
      if (r.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      await tx.supervisionRelationship.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: this.clock.now(),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const supervision = await this.reloadSupervision(tx, id, today);
      await this.reviseSupervision(
        tx,
        auth,
        supervision,
        target,
        supervisor.age_protected,
        'cancelled',
        input.reason,
      );
      await this.auditChange(
        tx,
        auth,
        'workforce.supervision.cancelled',
        'supervision',
        id,
        input.reason,
        {
          type: supervision.type,
          assignmentId: r.assignment_id,
          supervisorPersonId: r.supervisor_person_id,
          superviseePersonId: target.id,
        },
      );
      return supervision;
    });
  }

  // -------------------------------------------------------------------------
  // Program oversight
  // -------------------------------------------------------------------------

  /** `POST /organization/programs/:id/oversight` (organization-wide `assignments.manage`). */
  createOversight(
    auth: AuthContext,
    programId: string,
    input: CreateProgramOversightRequest,
    key: string | null,
  ): Promise<IdempotentResult<ProgramOversight>> {
    return this.mutations.run(
      auth,
      ['assignments.manage'],
      async (tx, grants) => {
        const access = await this.people.accessFrom(auth, grants, tx);
        const today = await this.people.today(tx);
        const person = await this.people.loadPerson(tx, input.personId, today, 'update');
        const program = await tx.$queryRaw<{ id: string; status: string }[]>`
          SELECT id, status::text FROM programs WHERE id = ${programId}::uuid FOR SHARE`;
        const programRow = program[0];
        if (!programRow) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_PROGRAM);
        // Batch 2.13 (security review L1): a replayed designation names the Person, so the
        // Person must still be visible to the caller before any replay.
        if (!person || !(await this.people.canSee(access, person)))
          throw validation('personId', 'no person with this ID');
        return this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /organization/programs/${programId}/oversight`,
            body: input,
          },
          (stored) => programOversightSchema.parse(stored),
          async () => {
            if (!person || !(await this.people.canSee(access, person)))
              throw validation('personId', 'no person with this ID');
            await this.assertNotSelf(tx, auth, 'create', {
              overseerPersonId: person.id,
              subject: { type: 'program', id: programId },
            });
            if (programRow.status !== 'ACTIVE')
              throw new AccessRefusal(
                'CONFLICT',
                'The program is inactive. Choose an active program.',
              );
            await this.assertEligible(tx, person, today, 'personId');
            const end = input.endDate ?? null;
            const overlapping = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM program_oversight
          WHERE program_id = ${programId}::uuid AND person_id = ${person.id}::uuid
            AND role = ${input.role}::oversight_role AND status = 'ACTIVE'
            AND (end_date IS NULL OR end_date >= ${input.startDate}::date)
            AND (${end}::date IS NULL OR ${end}::date >= start_date)`;
            if (overlapping.length > 0) {
              throw new AccessRefusal(
                'CONFLICT',
                'This person already holds this designation for this program over overlapping dates.',
              );
            }

            const created = await this.guarded(
              tx.programOversight.create({
                data: {
                  programId,
                  personId: person.id,
                  role: input.role,
                  startDate: toDbDate(input.startDate),
                  endDate: end === null ? null : toDbDate(end),
                  createdById: auth.user.id,
                  updatedById: auth.user.id,
                },
                select: { id: true },
              }),
            );
            const oversight = await this.reloadOversight(tx, created.id, today);
            await this.reviseOversight(tx, auth, oversight, person, 'created', input.reason);
            await this.auditChange(
              tx,
              auth,
              'workforce.oversight.created',
              'oversight',
              created.id,
              input.reason,
              {
                programId,
                personId: person.id,
                role: input.role,
                startDate: input.startDate,
                endDate: end,
              },
            );
            return { status: 201, body: oversight };
          },
        );
      },
      { lock: 'shared' },
    );
  }

  /** `POST /oversight/:id/end`. */
  endOversight(
    auth: AuthContext,
    id: string,
    input: EndRelationshipRequest,
  ): Promise<ProgramOversight> {
    return this.forOversight(auth, id, 'end', async (tx, o, person, today) => {
      if (o.status === 'CANCELLED')
        throw new AccessRefusal('CONFLICT', 'A cancelled oversight designation cannot be ended.');
      if (o.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (input.endDate < fromDbDate(o.start_date))
        throw validation('endDate', 'must not be before the start date (cancel it instead)');
      const current = iso(o.end_date);
      if (current !== null && input.endDate > current) {
        throw new AccessRefusal(
          'CONFLICT',
          'The designation already ends earlier. It cannot be extended; create a new one.',
        );
      }
      await tx.programOversight.update({
        where: { id },
        data: {
          endDate: toDbDate(input.endDate),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const oversight = await this.reloadOversight(tx, id, today);
      await this.reviseOversight(tx, auth, oversight, person, 'ended', input.reason);
      await this.auditChange(tx, auth, 'workforce.oversight.ended', 'oversight', id, input.reason, {
        programId: o.program_id,
        personId: o.person_id,
        role: o.role,
        endDate: input.endDate,
      });
      return oversight;
    });
  }

  /** `POST /oversight/:id/cancel`. */
  cancelOversight(
    auth: AuthContext,
    id: string,
    input: CancelRecordRequest,
  ): Promise<ProgramOversight> {
    return this.forOversight(auth, id, 'cancel', async (tx, o, person, today) => {
      if (o.status === 'CANCELLED')
        throw new AccessRefusal('CONFLICT', 'The oversight designation is already cancelled.');
      if (o.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      await tx.programOversight.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: this.clock.now(),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const oversight = await this.reloadOversight(tx, id, today);
      await this.reviseOversight(tx, auth, oversight, person, 'cancelled', input.reason);
      await this.auditChange(
        tx,
        auth,
        'workforce.oversight.cancelled',
        'oversight',
        id,
        input.reason,
        {
          programId: o.program_id,
          personId: o.person_id,
          role: o.role,
        },
      );
      return oversight;
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Lifecycle cascade (ARCHITECTURE §7.3), called by the assignment and engagement services
   * inside their transaction after the assignment row is locked and BEFORE it is changed:
   *
   * - `end`: every ACTIVE supervision of the assignment that runs past `endDate` ends on that
   *   day. A relationship that would start after it is refused (`409`), never cancelled
   *   silently: cancel or end it first;
   * - `cancel`: every ACTIVE supervision of the cancelled assignment is cancelled with it.
   *
   * Each change gets its own revision and audit event (`viaAssignment`). Returns the ids.
   */
  async cascadeForAssignment(
    tx: Tx,
    auth: AuthContext,
    assignmentId: string,
    holder: PersonRow,
    change: { op: 'end'; endDate: string } | { op: 'cancel' },
    reason: string,
    today: string,
  ): Promise<string[]> {
    const rows = await tx.$queryRaw<(SupervisionLock & { supervisor_protected: boolean })[]>`
      SELECT r.id, r.supervisor_person_id, r.assignment_id, r.supervisee_person_id, r.kind,
             r.start_date, r.end_date, r.status, r.version,
             ${personProtectedSql(Prisma.raw('r.supervisor_person_id'), today)} AS supervisor_protected
      FROM supervision_relationships r
      WHERE r.assignment_id = ${assignmentId}::uuid AND r.status = 'ACTIVE'
      ORDER BY r.id FOR UPDATE OF r`;
    const affected =
      change.op === 'cancel'
        ? rows
        : rows.filter((r) => r.end_date === null || fromDbDate(r.end_date) > change.endDate);
    if (change.op === 'end') {
      const later = affected.filter((r) => fromDbDate(r.start_date) > change.endDate);
      if (later.length > 0) {
        throw new AccessRefusal(
          'CONFLICT',
          `${later.length} supervision relationship(s) of this assignment start after this end date. Cancel or end them first.`,
        );
      }
    }
    const now = this.clock.now();
    for (const r of affected) {
      await tx.supervisionRelationship.update({
        where: { id: r.id },
        data:
          change.op === 'end'
            ? {
                endDate: toDbDate(change.endDate),
                updatedById: auth.user.id,
                version: { increment: 1 },
              }
            : {
                status: 'CANCELLED',
                cancelledAt: now,
                updatedById: auth.user.id,
                version: { increment: 1 },
              },
      });
      const supervision = await this.reloadSupervision(tx, r.id, today);
      const kind = change.op === 'end' ? 'ended' : 'cancelled';
      await this.reviseSupervision(
        tx,
        auth,
        supervision,
        holder,
        r.supervisor_protected,
        kind,
        reason,
      );
      await this.auditChange(
        tx,
        auth,
        `workforce.supervision.${kind}`,
        'supervision',
        r.id,
        reason,
        {
          type: 'assignment',
          assignmentId,
          supervisorPersonId: r.supervisor_person_id,
          superviseePersonId: holder.id,
          ...(change.op === 'end' ? { endDate: change.endDate } : {}),
          viaAssignment: true,
        },
      );
    }
    return affected.map((r) => r.id);
  }

  /**
   * Before an assignment correction: its new dates must still contain every ACTIVE
   * supervision relationship (`409` otherwise; the database guard checks again).
   */
  async assertAssignmentContains(
    tx: Tx,
    assignmentId: string,
    start: string,
    end: string | null,
  ): Promise<void> {
    const outside = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM supervision_relationships
      WHERE assignment_id = ${assignmentId}::uuid AND status = 'ACTIVE'
        AND (start_date < ${start}::date
             OR (${end}::date IS NOT NULL AND (end_date IS NULL OR end_date > ${end}::date)))`;
    const n = Number(outside[0]?.n ?? 0n);
    if (n > 0) {
      throw new AccessRefusal(
        'CONFLICT',
        `${n} supervision relationship(s) would fall outside the corrected dates. End or cancel them first.`,
      );
    }
  }

  /** Runs an assignment write whose supervision guards (P41, containment) answer `409`. */
  guardedAssignmentWrite<T>(work: Promise<T>): Promise<T> {
    return this.guarded(work);
  }

  private async access(auth: AuthContext): Promise<PersonAccess> {
    return this.people.accessFrom(auth, await this.authz.grantsFor(auth));
  }

  /** Lock two Persons `FOR UPDATE` in ascending id order; returns them in argument order. */
  private async lockPersons(
    tx: Tx,
    first: string,
    second: string,
    today: string,
  ): Promise<[PersonRow | null, PersonRow | null]> {
    const order = [...new Set([first, second])].sort();
    const rows = new Map<string, PersonRow | null>();
    for (const id of order) rows.set(id, await this.people.loadPerson(tx, id, today, 'update'));
    return [rows.get(first) ?? null, rows.get(second) ?? null];
  }

  private async assignmentFacts(tx: Tx, id: string): Promise<AssignmentFacts | null> {
    const rows = await tx.$queryRaw<AssignmentFacts[]>`
      SELECT id, person_id, program_id, start_date, end_date, status
      FROM assignments WHERE id = ${id}::uuid`;
    return rows[0] ?? null;
  }

  /** The assignment row `FOR SHARE` (after its holder's Person row). */
  private async lockAssignment(tx: Tx, id: string): Promise<AssignmentFacts> {
    const rows = await tx.$queryRaw<AssignmentFacts[]>`
      SELECT id, person_id, program_id, start_date, end_date, status
      FROM assignments WHERE id = ${id}::uuid FOR SHARE`;
    if (!rows[0]) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
    return rows[0];
  }

  /**
   * The assignment is in the caller's scope for a supervision change (Batch 2.8 security
   * review findings 1 and 3): visible through `workforce.read` (else `404`, indistinguishable
   * from a missing one) and, without organization-wide `assignments.manage`, covered by that
   * authority as an assignment (current or upcoming in a covered program; else `403`).
   */
  private async assertAssignmentInScope(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    access: PersonAccess,
    assignmentId: string,
    today: string,
    operation: 'create' | 'end' | 'cancel',
  ): Promise<void> {
    const target = { type: 'assignment', assignmentId, asOf: today } as const;
    if (
      !access.scope.read.org &&
      !(await this.authz.grantsCover(nonSelf(grants), auth, 'workforce.read', target, tx))
    ) {
      throw new AccessRefusal(
        'NOT_FOUND',
        operation === 'create' ? NOT_FOUND_ASSIGNMENT : NOT_FOUND_SUPERVISION,
      );
    }
    if (
      !access.scope.manageAssignments.org &&
      !(await this.authz.grantsCover(grants, auth, 'assignments.manage', target, tx))
    ) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'Only current or upcoming assignments in your programs can be supervised.',
        {
          action: 'access.denied',
          subject: { type: 'assignment', id: assignmentId },
          details: { required: ['assignments.manage'], where: `supervision:${operation}` },
        },
      );
    }
  }

  /** `assignments.manage` must cover the program (organization-wide until Batch 2.8). */
  private async assertProgramCovered(
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    programId: string,
    operation: 'create' | 'end' | 'cancel',
    tx: Tx,
  ): Promise<void> {
    if (
      await this.authz.grantsCover(
        grants,
        auth,
        'assignments.manage',
        { type: 'program', programId },
        tx,
      )
    )
      return;
    throw new AccessRefusal(
      'FORBIDDEN',
      'You do not have permission to manage supervision in this program.',
      {
        action: 'access.denied',
        subject: { type: 'program', id: programId },
        details: { required: ['assignments.manage'], where: `supervision:${operation}` },
      },
    );
  }

  /**
   * Self-designation (ARCHITECTURE §7.3): the actor's own linked Person (re-read now) must not
   * be the supervisor, the supervisee or assignment holder, or the designated overseer.
   */
  private async assertNotSelf(
    tx: Tx,
    auth: AuthContext,
    operation: 'create' | 'end' | 'cancel',
    parties: {
      supervisorPersonId?: string;
      targetPersonId?: string;
      overseerPersonId?: string;
      subject: { type: string; id: string };
    },
  ): Promise<void> {
    const actor = await tx.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    const own = actor[0]?.person_id ?? null;
    if (own === null) return;
    const role =
      own === parties.supervisorPersonId
        ? 'supervisor'
        : own === parties.targetPersonId
          ? 'supervisee'
          : own === parties.overseerPersonId
            ? 'overseer'
            : null;
    if (role === null) return;
    throw new AccessRefusal(
      'FORBIDDEN',
      parties.overseerPersonId
        ? 'You cannot designate yourself or change your own oversight designation.'
        : 'You cannot create or change a supervision relationship that involves you.',
      {
        action: 'access.escalation_blocked',
        subject: parties.subject,
        details: {
          reason: 'self_supervision',
          operation: `${parties.overseerPersonId ? 'oversight' : 'supervision'}:${operation}`,
          ownRole: role,
        },
      },
    );
  }

  /** P33: the supervisor (or designated Person) is ACTIVE with a current engagement. */
  private async assertEligible(
    tx: Tx,
    person: PersonRow,
    today: string,
    path: string,
  ): Promise<void> {
    if (person.status !== 'ACTIVE')
      throw new AccessRefusal('CONFLICT', 'Only an active person can supervise or be designated.');
    const rows = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM engagements
        WHERE person_id = ${person.id}::uuid AND status = 'ACTIVE'
          AND start_date <= ${today}::date AND (end_date IS NULL OR end_date >= ${today}::date)
      ) AS ok`;
    if (rows[0]?.ok !== true) {
      throw new AccessRefusal(
        'CONFLICT',
        'Only a person with a current engagement (paid or volunteer) can supervise or be designated.',
        undefined,
        {
          errors: [
            { location: 'body', path, code: 'custom', message: 'has no current engagement' },
          ],
        },
      );
    }
  }

  /**
   * No second ACTIVE relationship from the same supervisor for the same target over overlapping
   * dates, and at most one PRIMARY relationship per target at any date.
   */
  private async assertNoOverlap(
    tx: Tx,
    target: Prisma.Sql,
    supervisorId: string,
    kind: 'PRIMARY' | 'SECONDARY',
    start: string,
    end: string | null,
  ): Promise<void> {
    const rows = await tx.$queryRaw<{ supervisor_person_id: string; kind: string }[]>`
      SELECT r.supervisor_person_id, r.kind::text FROM supervision_relationships r
      WHERE ${target} AND r.status = 'ACTIVE'
        AND (r.end_date IS NULL OR r.end_date >= ${start}::date)
        AND (${end}::date IS NULL OR ${end}::date >= r.start_date)
      FOR UPDATE OF r`;
    if (rows.some((r) => r.supervisor_person_id === supervisorId)) {
      throw new AccessRefusal(
        'CONFLICT',
        'This person already supervises this over overlapping dates. End that relationship first, or choose other dates.',
      );
    }
    if (kind === 'PRIMARY' && rows.some((r) => r.kind === 'PRIMARY')) {
      throw new AccessRefusal(
        'CONFLICT',
        'A primary supervisor is already recorded for these dates. End that relationship first, or add this one as SECONDARY.',
      );
    }
  }

  /** P41: the holder supervises an assignment of the new supervisor in ANOTHER program. */
  private async crossProgramWarnings(
    tx: Tx,
    a: AssignmentFacts,
    supervisorId: string,
    start: string,
    end: string | null,
  ): Promise<SupervisionWarning[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM supervision_relationships r JOIN assignments ra ON ra.id = r.assignment_id
      WHERE r.status = 'ACTIVE' AND r.supervisor_person_id = ${a.person_id}::uuid
        AND ra.person_id = ${supervisorId}::uuid AND ra.program_id <> ${a.program_id}::uuid
        AND (r.end_date IS NULL OR r.end_date >= ${start}::date)
        AND (${end}::date IS NULL OR ${end}::date >= r.start_date)
      LIMIT 1`;
    return rows.length > 0 ? ['cross_program_mutual_supervision'] : [];
  }

  /** A write whose database guard refusals become `409 CONFLICT` with a clear message. */
  private async guarded<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (err) {
      for (const [message, detail] of Object.entries(GUARD_CONFLICTS)) {
        if (isDatabaseGuardRefusal(err, [message])) throw new AccessRefusal('CONFLICT', detail);
      }
      throw err;
    }
  }

  /**
   * A change to one supervision relationship: its Persons locked (ascending), then the row;
   * hidden or missing → `404`; the program covered (assignment-level) and not the actor's own.
   */
  private async forSupervision<T>(
    auth: AuthContext,
    id: string,
    operation: 'end' | 'cancel',
    work: (
      tx: Tx,
      r: SupervisionLock,
      target: PersonRow,
      supervisor: PersonRow,
      today: string,
    ) => Promise<T>,
  ): Promise<T> {
    // Batch 2.8: assignment supervision may be changed under PROGRAM scope (the assignment's
    // program); general supervision needs organization-wide `assignments.manage` (checked
    // below once the relationship's type is known).
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await this.people.accessFrom(auth, grants, tx);
        assertReaches(access.scope.manageAssignments, 'assignments.manage', 'transaction');
        const today = await this.people.today(tx);
        const peek = await tx.$queryRaw<
          { supervisor_person_id: string; target_person_id: string; program_id: string | null }[]
        >`
          SELECT r.supervisor_person_id, coalesce(r.supervisee_person_id, a.person_id) AS target_person_id,
                 a.program_id
          FROM supervision_relationships r LEFT JOIN assignments a ON a.id = r.assignment_id
          WHERE r.id = ${id}::uuid`;
        const facts = peek[0];
        if (!facts) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_SUPERVISION);
        const [target, supervisor] = await this.lockPersons(
          tx,
          facts.target_person_id,
          facts.supervisor_person_id,
          today,
        );
        if (!target || !supervisor || !(await this.people.canSee(access, target)))
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_SUPERVISION);
        // The relationship must be visible to the caller exactly as it is listed: for unit
        // scopes, the supervised assignment covered (current or upcoming) and the supervisor
        // not hidden by age protection; otherwise the supervisor visible too.
        // General relationships are listed to unit scopes only as the anchor's own (see
        // rowScopeSql); any other is hidden, so it is a 404 like an unknown id (no 403 that
        // would reveal it exists).
        if (
          facts.program_id === null &&
          !access.scope.read.org &&
          access.scope.read.anchor !== facts.supervisor_person_id
        ) {
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_SUPERVISION);
        }
        const unitAssignment = facts.program_id !== null && !access.scope.read.org;
        // Batch 2.8 review R1, R7: for unit scopes, exactly as listed: the supervisor nameable
        // (covered by `workforce.read`, or the caller's own Person) and the relationship not
        // ended before the assignment's last transfer. Otherwise a 404 like an unknown id.
        const supervisorVisible = unitAssignment
          ? await this.listable(tx, access, id, today)
          : await this.people.canSee(access, supervisor);
        if (!supervisorVisible) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_SUPERVISION);
        const rows = await tx.$queryRaw<SupervisionLock[]>`
          SELECT id, supervisor_person_id, assignment_id, supervisee_person_id, kind, start_date,
                 end_date, status, version
          FROM supervision_relationships WHERE id = ${id}::uuid FOR UPDATE`;
        const r = rows[0];
        if (!r) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_SUPERVISION);
        if (
          unitAssignment &&
          r.assignment_id !== null &&
          !(await this.authz.grantsCover(
            nonSelf(grants),
            auth,
            'workforce.read',
            { type: 'assignment', assignmentId: r.assignment_id, asOf: today },
            tx,
          ))
        )
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_SUPERVISION);
        if (facts.program_id !== null && r.assignment_id !== null) {
          await this.assertProgramCovered(auth, grants, facts.program_id, operation, tx);
          await this.assertAssignmentInScope(
            tx,
            auth,
            grants,
            access,
            r.assignment_id,
            today,
            operation,
          );
        } else if (
          !(await this.authz.grantsCover(
            grants,
            auth,
            'assignments.manage',
            ORGANIZATION_TARGET,
            tx,
          ))
        ) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'General supervision is managed with organization-wide authority only.',
            {
              action: 'access.denied',
              subject: { type: 'supervision', id },
              details: { required: ['assignments.manage'], where: `supervision:${operation}` },
            },
          );
        }
        await this.assertNotSelf(tx, auth, operation, {
          supervisorPersonId: supervisor.id,
          targetPersonId: target.id,
          subject: { type: 'supervision', id },
        });
        return work(tx, r, target, supervisor, today);
      },
      { lock: 'shared' },
    );
  }

  /** A change to one oversight designation: its Person locked, then the row. */
  private async forOversight<T>(
    auth: AuthContext,
    id: string,
    operation: 'end' | 'cancel',
    work: (tx: Tx, o: OversightLock, person: PersonRow, today: string) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      ['assignments.manage'],
      async (tx, grants) => {
        const access = await this.people.accessFrom(auth, grants, tx);
        const today = await this.people.today(tx);
        const peek = await tx.$queryRaw<{ person_id: string }[]>`
          SELECT person_id FROM program_oversight WHERE id = ${id}::uuid`;
        if (!peek[0]) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_OVERSIGHT);
        const person = await this.people.loadPerson(tx, peek[0].person_id, today, 'update');
        if (!person || !(await this.people.canSee(access, person)))
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_OVERSIGHT);
        const rows = await tx.$queryRaw<OversightLock[]>`
          SELECT id, program_id, person_id, role, start_date, end_date, status, version
          FROM program_oversight WHERE id = ${id}::uuid FOR UPDATE`;
        const o = rows[0];
        if (!o) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_OVERSIGHT);
        await this.assertNotSelf(tx, auth, operation, {
          overseerPersonId: person.id,
          subject: { type: 'oversight', id },
        });
        return work(tx, o, person, today);
      },
      { lock: 'shared' },
    );
  }

  /** Would this assignment-supervision row be listed to the (unit-scope) caller? */
  private async listable(
    tx: Tx,
    access: PersonAccess,
    id: string,
    today: string,
  ): Promise<boolean> {
    const names = this.names(access, today);
    const rows = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT (${names(Prisma.raw('r.supervisor_person_id'))}
              AND ${keptAfterTransferSql('r', 'sa', today)}) AS ok
      FROM supervision_relationships r JOIN assignments sa ON sa.id = r.assignment_id
      WHERE r.id = ${id}::uuid`;
    return rows[0]?.ok === true;
  }

  private async reloadSupervision(
    tx: Tx,
    id: string,
    today: string,
  ): Promise<SupervisionRelationship> {
    const [row] = await loadSupervision(tx, Prisma.sql`r.id = ${id}::uuid`, today, REVEAL_ALL);
    if (!row) throw new Error('supervision disappeared inside its transaction');
    return row;
  }

  private async reloadOversight(tx: Tx, id: string, today: string): Promise<ProgramOversight> {
    const [row] = await loadOversight(tx, Prisma.sql`o.id = ${id}::uuid`, today, REVEAL_ALL, null);
    if (!row) throw new Error('oversight disappeared inside its transaction');
    return row;
  }

  /** One revision on the supervisee's (or assignment holder's) record: ids, dates, status. */
  reviseSupervision(
    tx: Tx,
    auth: AuthContext,
    s: SupervisionRelationship,
    target: PersonRow,
    supervisorProtected: boolean,
    changeKind: string,
    reason?: string,
  ): Promise<void> {
    return this.people.revise(tx, auth, {
      entityType: 'supervision_relationship',
      entityId: s.id,
      personId: target.id,
      ...(s.assignment ? { programId: s.assignment.program.id } : {}),
      changeKind,
      snapshot: {
        type: s.type,
        supervisorPersonId: s.supervisor.personId,
        assignmentId: s.assignment?.id ?? null,
        superviseePersonId: s.type === 'person' ? s.supervisee.personId : null,
        kind: s.kind,
        startDate: s.startDate,
        endDate: s.endDate,
        status: s.status,
      },
      // Hidden from readers without read_minors if EITHER party is age-protected.
      subjectAgeProtected: target.age_protected || supervisorProtected,
      reason,
    });
  }

  private reviseOversight(
    tx: Tx,
    auth: AuthContext,
    o: ProgramOversight,
    person: PersonRow,
    changeKind: string,
    reason?: string,
  ): Promise<void> {
    return this.people.revise(tx, auth, {
      entityType: 'program_oversight',
      entityId: o.id,
      personId: person.id,
      programId: o.program.id,
      changeKind,
      snapshot: {
        programId: o.program.id,
        role: o.role,
        startDate: o.startDate,
        endDate: o.endDate,
        status: o.status,
      },
      subjectAgeProtected: person.age_protected,
      reason,
    });
  }

  /** Ids, kinds, roles and dates only (no names or free text in details). */
  async auditChange(
    tx: Tx,
    auth: AuthContext,
    action: string,
    subjectType: 'supervision' | 'oversight',
    subjectId: string,
    reason: string | undefined,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: subjectType, id: subjectId },
        ...(reason ? { reason } : {}),
        details,
      },
      tx,
    );
  }
}

function statusFilter(query: SupervisionListQuery): Prisma.Sql {
  return query.includeCancelled === 'true' ? Prisma.empty : Prisma.sql`AND r.status = 'ACTIVE'`;
}

function notFound(detail: string) {
  return new AppException('NOT_FOUND', { detail });
}
