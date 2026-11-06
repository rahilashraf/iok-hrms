import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type Assignment,
  assignmentEndResponseSchema,
  assignmentListResponseSchema,
  assignmentSchema,
  engagementEndResponseSchema,
  myAssignmentsResponseSchema,
  personHistoryResponseSchema,
  personListResponseSchema,
  personSupervisionResponseSchema,
  programOversightListResponseSchema,
  programOversightSchema,
  supervisionCreateResponseSchema,
  supervisionListResponseSchema,
  supervisionRelationshipSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.7: supervision relationships and program oversight, against the real API and
 * PostgreSQL with synthetic data only. Decisions P21 (three relationship types), P33 (any
 * ACTIVE Person with a current engagement may supervise), P41 (no overlapping person-level
 * cycles or same-program mutual assignment supervision; cross-program mutual allowed with a
 * warning) and P45 (informational oversight, no access).
 */
describe('supervision and oversight (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let admin: Actor;
  let payroll: Actor;
  let employee: Actor;
  let safeguarding: Actor;
  let reader: Actor;
  let orgReader: Actor;
  let school: string;
  let weekend: string;
  let masjid: string;
  let teacher: string;
  let helper: string;
  const today = torontoToday();
  const past = addDays(today, -90);

  beforeAll(async () => {
    app = await startApp(
      // Many requests from one address: raise the request limiter (tested in security.int-spec).
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
    safeguarding = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_minors', 'assignments.manage'],
      'Synthetic Safeguarding Officer',
    );
    reader = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Reader');
    orgReader = await actorWithPermissions(app, ['organization.read'], 'Synthetic Org Reader');
    school = await w.program(owner, `Synthetic Islamic School ${w.letters()}`);
    weekend = await w.program(owner, `Synthetic Weekend School ${w.letters()}`);
    masjid = await w.program(owner, `Synthetic Masjid ${w.letters()}`);
    teacher = await w.position(owner, `Teacher ${w.letters()}`);
    helper = await w.position(owner, `Volunteer Helper ${w.letters()}`);
  });

  afterAll(async () => {
    await app.close();
  });

  /** A Person with a current engagement and one current assignment per listed program. */
  async function worker(
    options: {
      kind?: 'EMPLOYMENT' | 'VOLUNTEER';
      programs?: string[];
      age?: 'KNOWN_ADULT' | 'KNOWN_MINOR' | 'UNKNOWN';
      engagementStart?: string;
      actor?: Actor;
    } = {},
  ): Promise<{ person: string; engagement: string; assignments: Assignment[] }> {
    const actor = options.actor ?? safeguarding;
    const person = await w.person(owner, options.age ?? 'KNOWN_ADULT');
    const start = options.engagementStart ?? past;
    const e = await w.engagement(actor, person, {
      kind: options.kind ?? 'EMPLOYMENT',
      startDate: start,
    });
    const assignments: Assignment[] = [];
    for (const programId of options.programs ?? [school]) {
      assignments.push(
        await w.assignment(actor, e.id, {
          positionId: options.kind === 'VOLUNTEER' ? helper : teacher,
          programId,
          startDate: start,
        }),
      );
    }
    return { person, engagement: e.id, assignments };
  }

  const supervise = (
    actor: Actor,
    assignmentId: string,
    body: Record<string, unknown>,
    key = randomUUID(),
  ) => w.call(actor, 'post', `/assignments/${assignmentId}/supervision`, body, key);

  const superviseGenerally = (
    actor: Actor,
    personId: string,
    body: Record<string, unknown>,
    key = randomUUID(),
  ) =>
    w.call(
      actor,
      'post',
      `/people/${personId}/supervision`,
      { reason: 'General supervision (synthetic)', ...body },
      key,
    );

  const created = (res: Awaited<ReturnType<typeof supervise>>) =>
    supervisionCreateResponseSchema.parse(w.ok(res, 201).body);

  /** Link a synthetic actor's account to a Person (fixture; the guard trigger still applies). */
  async function linkActor(actor: Actor, personId: string) {
    await prisma.user.update({ where: { id: actor.user.id }, data: { personId } });
  }

  async function unlinkActor(actor: Actor) {
    await prisma.user.update({ where: { id: actor.user.id }, data: { personId: null } });
  }

  // -------------------------------------------------------------------------
  describe('assignment supervision', () => {
    it('records who supervises one assignment, with history, audit, idempotency and reads', async () => {
      const t = await worker({ programs: [school, weekend] });
      const s = await worker();
      const key = randomUUID();
      const body = {
        supervisorPersonId: s.person,
        kind: 'PRIMARY',
        startDate: today,
        reason: 'Hifdh teaching supervision (synthetic)',
      };
      const first = await supervise(admin, t.assignments[0]!.id, body, key);
      const result = created(first);
      expect(result.warnings).toEqual([]);
      expect(result.supervision).toMatchObject({
        type: 'assignment',
        supervisor: { personId: s.person },
        supervisee: { personId: t.person },
        assignment: { id: t.assignments[0]!.id, program: { id: school } },
        kind: 'PRIMARY',
        startDate: today,
        endDate: null,
        phase: 'CURRENT',
        status: 'ACTIVE',
        version: 1,
      });
      // An identical replay returns the original response and creates nothing.
      const replay = await supervise(admin, t.assignments[0]!.id, body, key);
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(first.body);
      expect(
        await prisma.supervisionRelationship.count({
          where: { assignmentId: t.assignments[0]!.id },
        }),
      ).toBe(1);
      const id = result.supervision.id;

      // Reads: the assignment's list, both Persons' views, the assignment's primary supervisor.
      const list = supervisionListResponseSchema.parse(
        w.ok(await w.call(payroll, 'get', `/assignments/${t.assignments[0]!.id}/supervision`), 200)
          .body,
      );
      expect(list.items.map((i) => i.id)).toEqual([id]);
      const supervisee = personSupervisionResponseSchema.parse(
        w.ok(await w.call(reader, 'get', `/people/${t.person}/supervision`), 200).body,
      );
      expect(supervisee.asSupervisee.assignments.map((i) => i.id)).toEqual([id]);
      expect(supervisee.asSupervisee.general).toEqual([]);
      expect(supervisee.asSupervisor).toEqual([]);
      const supervisor = personSupervisionResponseSchema.parse(
        w.ok(await w.call(reader, 'get', `/people/${s.person}/supervision`), 200).body,
      );
      expect(supervisor.asSupervisor.map((i) => i.id)).toEqual([id]);
      const detail = assignmentSchema.parse(
        w.ok(await w.call(reader, 'get', `/assignments/${t.assignments[0]!.id}`), 200).body,
      );
      expect(detail.primarySupervisor).toEqual({
        personId: s.person,
        displayName: result.supervision.supervisor.displayName,
      });
      const other = assignmentSchema.parse(
        w.ok(await w.call(reader, 'get', `/assignments/${t.assignments[1]!.id}`), 200).body,
      );
      expect(other.primarySupervisor).toBeNull();
      const listed = assignmentListResponseSchema.parse(
        w.ok(await w.call(reader, 'get', `/assignments?programId=${school}&pageSize=100`), 200)
          .body,
      );
      expect(listed.items.find((i) => i.id === t.assignments[0]!.id)?.primarySupervisor).toEqual(
        detail.primarySupervisor,
      );

      // Audit (ids only, reason separate) and a revision on the supervisee's record.
      const events = await prisma.auditEvent.findMany({ where: { subjectId: id } });
      expect(events.map((e) => [e.action, e.outcome])).toEqual([
        ['workforce.supervision.created', 'SUCCESS'],
      ]);
      expect(events[0]?.reason).toBe('Hifdh teaching supervision (synthetic)');
      expect(JSON.stringify(events[0]?.details)).not.toContain('Amina');
      const history = personHistoryResponseSchema.parse(
        w.ok(
          await w.call(
            reader,
            'get',
            `/people/${t.person}/history?entityType=supervision_relationship`,
          ),
          200,
        ).body,
      );
      expect(history.items.map((r) => [r.entityId, r.changeKind])).toEqual([[id, 'created']]);
      expect(history.items[0]?.snapshot).toMatchObject({
        type: 'assignment',
        supervisorPersonId: s.person,
        assignmentId: t.assignments[0]!.id,
        kind: 'PRIMARY',
        status: 'ACTIVE',
      });
    });

    it('P33: volunteers may supervise; a supervisor needs a current engagement and an active record', async () => {
      const t = await worker({ kind: 'VOLUNTEER' });
      const volunteer = await worker({ kind: 'VOLUNTEER', programs: [masjid] });
      created(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: volunteer.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      // Only an upcoming engagement: not current.
      const future = await worker({ engagementStart: addDays(today, 10) });
      w.problem(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: future.person,
          kind: 'SECONDARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      // No engagement at all, and an inactive record.
      const idle = await w.person(owner);
      w.problem(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: idle,
          kind: 'SECONDARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      const v = (await prisma.person.findUniqueOrThrow({ where: { id: idle } })).version;
      w.ok(
        await w.call(admin, 'post', `/people/${idle}/deactivate`, { version: v, reason: 'Left' }),
        200,
      );
      w.problem(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: idle,
          kind: 'SECONDARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
    });

    it('refuses self-supervision, dates outside the assignment, ended or cancelled assignments and unknown supervisors', async () => {
      const t = await worker();
      const s = await worker();
      const a = t.assignments[0]!.id;
      w.problem(
        await supervise(admin, a, {
          supervisorPersonId: t.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await supervise(admin, a, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: addDays(past, -1),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await supervise(admin, a, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
          endDate: addDays(today, -1),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await supervise(admin, a, {
          supervisorPersonId: randomUUID(),
          kind: 'PRIMARY',
          startDate: today,
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await supervise(admin, randomUUID(), {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        404,
        'NOT_FOUND',
      );
      // A bounded assignment: supervision must end by its last day.
      const bounded = await w.assignment(safeguarding, t.engagement, {
        positionId: helper,
        programId: masjid,
        startDate: past,
        endDate: addDays(today, 30),
      });
      w.problem(
        await supervise(admin, bounded.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        400,
        'VALIDATION_FAILED',
      );
      created(
        await supervise(admin, bounded.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
          endDate: addDays(today, 30),
        }),
      );
      // Ended and cancelled assignments gain no new supervision.
      const ended = await w.assignment(safeguarding, t.engagement, {
        positionId: helper,
        programId: weekend,
        startDate: past,
        endDate: addDays(today, -1),
      });
      w.problem(
        await supervise(admin, ended.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: past,
          endDate: addDays(today, -1),
        }),
        409,
        'CONFLICT',
      );
      const toCancel = await w.assignment(safeguarding, t.engagement, {
        positionId: teacher,
        programId: weekend,
        startDate: today,
      });
      w.ok(
        await w.call(admin, 'post', `/assignments/${toCancel.id}/cancel`, {
          version: 1,
          reason: 'Error',
        }),
        200,
      );
      w.problem(
        await supervise(admin, toCancel.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
    });

    it('one PRIMARY per assignment at a time; no duplicate relationship; SECONDARY alongside', async () => {
      const t = await worker();
      const s1 = await worker();
      const s2 = await worker();
      const a = t.assignments[0]!.id;
      created(
        await supervise(admin, a, {
          supervisorPersonId: s1.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      w.problem(
        await supervise(admin, a, {
          supervisorPersonId: s1.person,
          kind: 'SECONDARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      w.problem(
        await supervise(admin, a, {
          supervisorPersonId: s2.person,
          kind: 'PRIMARY',
          startDate: addDays(today, 5),
        }),
        409,
        'CONFLICT',
      );
      created(
        await supervise(admin, a, {
          supervisorPersonId: s2.person,
          kind: 'SECONDARY',
          startDate: today,
        }),
      );
    });

    it('P41: same-program mutual supervision is refused; across programs it is allowed with a warning', async () => {
      const x = await worker({ programs: [school, masjid] });
      const y = await worker({ programs: [school, masjid] });
      // X supervises Y's School assignment.
      created(
        await supervise(admin, y.assignments[0]!.id, {
          supervisorPersonId: x.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      // Y supervising X's School assignment over overlapping dates: refused.
      w.problem(
        await supervise(admin, x.assignments[0]!.id, {
          supervisorPersonId: y.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      // Y supervising X's Masjid assignment: allowed, with the warning.
      const cross = created(
        await supervise(admin, x.assignments[1]!.id, {
          supervisorPersonId: y.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      expect(cross.warnings).toEqual(['cross_program_mutual_supervision']);
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { subjectId: cross.supervision.id },
      });
      expect(audit.details).toMatchObject({ warnings: ['cross_program_mutual_supervision'] });

      // Same program but non-overlapping dates: not mutual at any date, so allowed.
      const p = await worker();
      const q = await worker();
      created(
        await supervise(admin, q.assignments[0]!.id, {
          supervisorPersonId: p.person,
          kind: 'PRIMARY',
          startDate: today,
          endDate: addDays(today, 9),
        }),
      );
      created(
        await supervise(admin, p.assignments[0]!.id, {
          supervisorPersonId: q.person,
          kind: 'PRIMARY',
          startDate: addDays(today, 10),
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('person (general) supervision', () => {
    it('needs a reason; refuses self, inactive supervisees and overlapping cycles of any length', async () => {
      const a = await worker();
      const b = await worker();
      const c = await worker();
      w.problem(
        await w.call(admin, 'post', `/people/${b.person}/supervision`, {
          supervisorPersonId: a.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await superviseGenerally(admin, a.person, {
          supervisorPersonId: a.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        400,
        'VALIDATION_FAILED',
      );
      const ab = created(
        await superviseGenerally(admin, b.person, {
          supervisorPersonId: a.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      expect(ab.supervision).toMatchObject({
        type: 'person',
        assignment: null,
        supervisee: { personId: b.person },
      });
      // B → A closes a 2-cycle.
      w.problem(
        await superviseGenerally(admin, a.person, {
          supervisorPersonId: b.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      created(
        await superviseGenerally(admin, c.person, {
          supervisorPersonId: b.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      // C → A closes A → B → C → A.
      w.problem(
        await superviseGenerally(admin, a.person, {
          supervisorPersonId: c.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      expect(
        await prisma.supervisionRelationship.count({ where: { superviseePersonId: a.person } }),
      ).toBe(0);
    });

    it('a cycle only counts when the relationships share a date', async () => {
      const a = await worker();
      const b = await worker();
      created(
        await superviseGenerally(admin, b.person, {
          supervisorPersonId: a.person,
          kind: 'PRIMARY',
          startDate: today,
          endDate: addDays(today, 30),
        }),
      );
      // B supervises A only after A's relationship with B ends: no common date.
      created(
        await superviseGenerally(admin, a.person, {
          supervisorPersonId: b.person,
          kind: 'PRIMARY',
          startDate: addDays(today, 31),
        }),
      );
      // A cancelled relationship never counts.
      const c = await worker();
      const d = await worker();
      const cd = created(
        await superviseGenerally(admin, d.person, {
          supervisorPersonId: c.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      w.ok(
        await w.call(admin, 'post', `/supervision/${cd.supervision.id}/cancel`, {
          version: 1,
          reason: 'Entered in error',
        }),
        200,
      );
      created(
        await superviseGenerally(admin, c.person, {
          supervisorPersonId: d.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
    });

    it('is organization-wide only and is shown on both Persons', async () => {
      const a = await worker();
      const b = await worker();
      const x = created(
        await superviseGenerally(admin, b.person, {
          supervisorPersonId: a.person,
          kind: 'SECONDARY',
          startDate: today,
        }),
      );
      const view = personSupervisionResponseSchema.parse(
        w.ok(await w.call(reader, 'get', `/people/${b.person}/supervision`), 200).body,
      );
      expect(view.asSupervisee.general.map((r) => r.id)).toEqual([x.supervision.id]);
      const sup = personSupervisionResponseSchema.parse(
        w.ok(await w.call(reader, 'get', `/people/${a.person}/supervision`), 200).body,
      );
      expect(sup.asSupervisor.map((r) => r.id)).toEqual([x.supervision.id]);
      w.problem(
        await superviseGenerally(payroll, b.person, {
          supervisorPersonId: a.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        403,
        'FORBIDDEN',
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('self-designation (ARCHITECTURE §7.3)', () => {
    it('nobody creates, ends or cancels a relationship or designation involving their own Person (audited)', async () => {
      const own = await worker({ programs: [school] });
      const other = await worker({ programs: [school] });
      const actor = await actorWith(app, ['ADMIN'], 'Synthetic Linked Admin');
      await linkActor(actor, own.person);
      try {
        const attempts = [
          // As supervisor of someone's assignment.
          await supervise(actor, other.assignments[0]!.id, {
            supervisorPersonId: own.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
          // As the holder of the supervised assignment.
          await supervise(actor, own.assignments[0]!.id, {
            supervisorPersonId: other.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
          // As general supervisor, and as the generally supervised Person.
          await superviseGenerally(actor, other.person, {
            supervisorPersonId: own.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
          await superviseGenerally(actor, own.person, {
            supervisorPersonId: other.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
          // As overseer of a program.
          await w.call(actor, 'post', `/organization/programs/${school}/oversight`, {
            personId: own.person,
            role: 'COORDINATOR',
            startDate: today,
            reason: 'Self (synthetic)',
          }),
        ];
        for (const res of attempts) w.problem(res, 403, 'FORBIDDEN');
        expect(
          await prisma.supervisionRelationship.count({
            where: { OR: [{ supervisorPersonId: own.person }, { superviseePersonId: own.person }] },
          }),
        ).toBe(0);
        const blocked = await prisma.auditEvent.findMany({
          where: { actorUserId: actor.user.id, action: 'access.escalation_blocked' },
        });
        expect(blocked).toHaveLength(5);
        for (const e of blocked) {
          expect(e.outcome).toBe('DENIED');
          expect(e.details).toMatchObject({ reason: 'self_supervision' });
        }
        // An existing relationship involving them can be neither ended nor cancelled by them.
        const existing = created(
          await supervise(admin, other.assignments[0]!.id, {
            supervisorPersonId: own.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
        );
        w.problem(
          await w.call(actor, 'post', `/supervision/${existing.supervision.id}/end`, {
            version: 1,
            endDate: today,
            reason: 'Self',
          }),
          403,
          'FORBIDDEN',
        );
        w.problem(
          await w.call(actor, 'post', `/supervision/${existing.supervision.id}/cancel`, {
            version: 1,
            reason: 'Self',
          }),
          403,
          'FORBIDDEN',
        );
        // Other relationships are unaffected: the same actor manages them normally.
        const third = await worker();
        created(
          await supervise(actor, third.assignments[0]!.id, {
            supervisorPersonId: other.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
        );
      } finally {
        await unlinkActor(actor);
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('authorization, privacy and "no access by designation"', () => {
    it('route permissions: Payroll and readers read but cannot change; Employees see nothing', async () => {
      const t = await worker();
      const s = await worker();
      const a = t.assignments[0]!.id;
      for (const actor of [payroll, reader]) {
        w.ok(await w.call(actor, 'get', `/assignments/${a}/supervision`), 200);
        w.problem(
          await supervise(actor, a, {
            supervisorPersonId: s.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
          403,
          'FORBIDDEN',
        );
      }
      // SELF-only workforce.read covers no other Person: hidden like a missing record.
      w.problem(await w.call(employee, 'get', `/assignments/${a}/supervision`), 404, 'NOT_FOUND');
      w.problem(await w.call(employee, 'get', `/people/${t.person}/supervision`), 404, 'NOT_FOUND');
    });

    it('age protection: protected Persons are hidden from Admins in every supervision read and write', async () => {
      const minor = await worker({ kind: 'VOLUNTEER', age: 'KNOWN_MINOR', programs: [masjid] });
      const adult = await worker({ programs: [masjid] });
      const sup = await worker();
      // Safeguarding records that the minor volunteer supervises an adult's Masjid assignment.
      const byMinor = created(
        await supervise(safeguarding, adult.assignments[0]!.id, {
          supervisorPersonId: minor.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      // ... and that an adult supervises the minor.
      created(
        await supervise(safeguarding, minor.assignments[0]!.id, {
          supervisorPersonId: sup.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      // Admin (no read_minors): the minor's assignment and Person are 404, like missing ones.
      const hidden = await w.call(
        admin,
        'get',
        `/assignments/${minor.assignments[0]!.id}/supervision`,
      );
      const missing = await w.call(admin, 'get', `/assignments/${randomUUID()}/supervision`);
      expect(w.problem(hidden, 404, 'NOT_FOUND').detail).toBe(
        w.problem(missing, 404, 'NOT_FOUND').detail,
      );
      w.problem(
        await w.call(admin, 'get', `/people/${minor.person}/supervision`),
        404,
        'NOT_FOUND',
      );
      // The relationship naming the minor as supervisor is omitted, and so is the primary name.
      const adminView = supervisionListResponseSchema.parse(
        w.ok(
          await w.call(admin, 'get', `/assignments/${adult.assignments[0]!.id}/supervision`),
          200,
        ).body,
      );
      expect(adminView.items).toEqual([]);
      const supView = personSupervisionResponseSchema.parse(
        w.ok(await w.call(admin, 'get', `/people/${sup.person}/supervision`), 200).body,
      );
      expect(supView.asSupervisor).toEqual([]);
      const detail = assignmentSchema.parse(
        w.ok(await w.call(admin, 'get', `/assignments/${adult.assignments[0]!.id}`), 200).body,
      );
      expect(detail.primarySupervisor).toBeNull();
      // Naming a hidden Person as supervisor looks exactly like naming a nonexistent one.
      const other = await worker({ programs: [masjid] });
      const asHidden = await supervise(admin, other.assignments[0]!.id, {
        supervisorPersonId: minor.person,
        kind: 'SECONDARY',
        startDate: today,
      });
      const asMissing = await supervise(admin, other.assignments[0]!.id, {
        supervisorPersonId: randomUUID(),
        kind: 'SECONDARY',
        startDate: today,
      });
      const errorsOf = (res: typeof asHidden) =>
        (JSON.parse(res.text) as { errors?: unknown }).errors;
      expect(asHidden.status).toBe(400);
      expect(errorsOf(asHidden)).toEqual(errorsOf(asMissing));
      // Ending it is 404 for the Admin; safeguarding sees and manages it.
      w.problem(
        await w.call(admin, 'post', `/supervision/${byMinor.supervision.id}/end`, {
          version: 1,
          endDate: today,
          reason: 'x',
        }),
        404,
        'NOT_FOUND',
      );
      const full = supervisionListResponseSchema.parse(
        w.ok(
          await w.call(safeguarding, 'get', `/assignments/${adult.assignments[0]!.id}/supervision`),
          200,
        ).body,
      );
      expect(full.items.map((i) => i.id)).toEqual([byMinor.supervision.id]);
      // The revision on the adult's record is hidden from readers without read_minors.
      const history = personHistoryResponseSchema.parse(
        w.ok(
          await w.call(
            admin,
            'get',
            `/people/${adult.person}/history?entityType=supervision_relationship`,
          ),
          200,
        ).body,
      );
      expect(history.items).toEqual([]);
    });

    it('a supervisor gains no access: no grant is created and an Employee supervisor still sees nobody', async () => {
      const s = await worker();
      const t = await worker();
      const staff = await actorWith(app, ['EMPLOYEE'], 'Synthetic Supervising Employee');
      await linkActor(staff, s.person);
      try {
        const grantsBefore = await prisma.userRoleGrant.count();
        created(
          await supervise(admin, t.assignments[0]!.id, {
            supervisorPersonId: s.person,
            kind: 'PRIMARY',
            startDate: today,
          }),
        );
        created(
          await superviseGenerally(admin, t.person, {
            supervisorPersonId: s.person,
            kind: 'SECONDARY',
            startDate: today,
          }),
        );
        w.ok(
          await w.call(admin, 'post', `/organization/programs/${school}/oversight`, {
            personId: s.person,
            role: 'SUPERVISOR',
            startDate: today,
            reason: 'Program supervisor (synthetic)',
          }),
          201,
        );
        expect(await prisma.userRoleGrant.count()).toBe(grantsBefore);
        // The supervising Employee still reaches only their own record.
        w.problem(await w.call(staff, 'get', `/people/${t.person}`), 404, 'NOT_FOUND');
        w.problem(
          await w.call(staff, 'get', `/assignments/${t.assignments[0]!.id}`),
          404,
          'NOT_FOUND',
        );
        w.problem(await w.call(staff, 'get', `/people/${t.person}/supervision`), 404, 'NOT_FOUND');
        const dir = personListResponseSchema.parse(
          w.ok(await w.call(staff, 'get', '/people?supervisedByMe=true'), 200).body,
        );
        expect(dir).toMatchObject({ total: 0, items: [] });
        w.problem(
          await w.call(staff, 'post', `/assignments/${t.assignments[0]!.id}/supervision`, {
            supervisorPersonId: t.person,
            kind: 'SECONDARY',
            startDate: today,
          }),
          403,
          'FORBIDDEN',
        );
      } finally {
        await unlinkActor(staff);
      }
    });

    it('supervisedByMe follows the caller’s own linked Person (assignment and general supervision)', async () => {
      const s = await worker();
      const t1 = await worker({ programs: [school, weekend] });
      const t2 = await worker();
      const t3 = await worker();
      created(
        await supervise(admin, t1.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      created(
        await superviseGenerally(admin, t2.person, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      // Upcoming supervision is not yet in effect.
      created(
        await supervise(admin, t3.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: addDays(today, 5),
        }),
      );
      const linked = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Linked Reader');
      await linkActor(linked, s.person);
      try {
        const assignments = assignmentListResponseSchema.parse(
          w.ok(await w.call(linked, 'get', '/assignments?supervisedByMe=true&pageSize=100'), 200)
            .body,
        );
        expect(assignments.items.map((i) => i.id).sort()).toEqual(
          [t1.assignments[0]!.id, t2.assignments[0]!.id].sort(),
        );
        const people = personListResponseSchema.parse(
          w.ok(await w.call(linked, 'get', '/people?supervisedByMe=true&pageSize=100'), 200).body,
        );
        expect(people.items.map((i) => i.id).sort()).toEqual([t1.person, t2.person].sort());
        // supervisedByMe=false (or absent) does not filter.
        const all = assignmentListResponseSchema.parse(
          w.ok(await w.call(linked, 'get', '/assignments?supervisedByMe=false&pageSize=1'), 200)
            .body,
        );
        expect(all.total).toBeGreaterThan(2);
      } finally {
        await unlinkActor(linked);
      }
      // Without a linked Person nothing matches.
      const none = assignmentListResponseSchema.parse(
        w.ok(await w.call(reader, 'get', '/assignments?supervisedByMe=true'), 200).body,
      );
      expect(none.total).toBe(0);
    });

    it('My assignments names current supervisors (assignment and general), never upcoming or ended ones', async () => {
      const me = await worker({ programs: [school, weekend] });
      const s1 = await worker();
      const s2 = await worker();
      const s3 = await worker();
      const first = created(
        await supervise(admin, me.assignments[0]!.id, {
          supervisorPersonId: s1.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      const s2Name = created(
        await superviseGenerally(admin, me.person, {
          supervisorPersonId: s2.person,
          kind: 'SECONDARY',
          startDate: today,
        }),
      ).supervision.supervisor.displayName;
      created(
        await supervise(admin, me.assignments[1]!.id, {
          supervisorPersonId: s3.person,
          kind: 'PRIMARY',
          startDate: addDays(today, 3),
        }),
      );
      const self = await actorWith(app, ['EMPLOYEE'], 'Synthetic Supervised Employee');
      await linkActor(self, me.person);
      try {
        const mine = myAssignmentsResponseSchema.parse(
          w.ok(await w.call(self, 'get', '/me/assignments'), 200).body,
        );
        const bySchool = mine.items.find((i) => i.id === me.assignments[0]!.id);
        const byWeekend = mine.items.find((i) => i.id === me.assignments[1]!.id);
        expect(bySchool?.supervisors).toEqual([
          {
            displayName: first.supervision.supervisor.displayName,
            kind: 'PRIMARY',
            scope: 'assignment',
          },
          { displayName: s2Name, kind: 'SECONDARY', scope: 'general' },
        ]);
        expect(byWeekend?.supervisors.map((s) => s.scope)).toEqual(['general']);
        // No ids or other Persons' data beyond names.
        expect(JSON.stringify(mine)).not.toContain(s1.person);
      } finally {
        await unlinkActor(self);
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('ending and cancelling', () => {
    it('ends earlier only, never extends; cancels; keeps history; checks versions', async () => {
      const t = await worker();
      const s = await worker();
      const r = created(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: past,
        }),
      ).supervision;
      w.problem(
        await w.call(admin, 'post', `/supervision/${r.id}/end`, {
          version: 1,
          endDate: addDays(past, -1),
          reason: 'Before start',
        }),
        400,
        'VALIDATION_FAILED',
      );
      const ended = supervisionRelationshipSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/supervision/${r.id}/end`, {
            version: 1,
            endDate: addDays(today, 10),
            reason: 'Term ends (synthetic)',
          }),
          200,
        ).body,
      );
      expect(ended).toMatchObject({ endDate: addDays(today, 10), version: 2, phase: 'CURRENT' });
      w.problem(
        await w.call(admin, 'post', `/supervision/${r.id}/end`, {
          version: 2,
          endDate: addDays(today, 20),
          reason: 'Extend',
        }),
        409,
        'CONFLICT',
      );
      w.problem(
        await w.call(admin, 'post', `/supervision/${r.id}/end`, {
          version: 1,
          endDate: today,
          reason: 'Stale',
        }),
        409,
        'CONFLICT',
      );
      const shortened = supervisionRelationshipSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/supervision/${r.id}/end`, {
            version: 2,
            endDate: addDays(today, -1),
            reason: 'Ended yesterday',
          }),
          200,
        ).body,
      );
      expect(shortened.phase).toBe('ENDED');
      // The ended relationship is no longer the primary supervisor.
      expect(
        assignmentSchema.parse(
          w.ok(await w.call(reader, 'get', `/assignments/${t.assignments[0]!.id}`), 200).body,
        ).primarySupervisor,
      ).toBeNull();
      // Cancel a separate one; a cancelled relationship is frozen and listed only on request.
      const c = created(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      ).supervision;
      const cancelled = supervisionRelationshipSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/supervision/${c.id}/cancel`, {
            version: 1,
            reason: 'Entered in error',
          }),
          200,
        ).body,
      );
      expect(cancelled).toMatchObject({ status: 'CANCELLED', phase: null });
      w.problem(
        await w.call(admin, 'post', `/supervision/${c.id}/end`, {
          version: 2,
          endDate: today,
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
      w.problem(
        await w.call(admin, 'post', `/supervision/${c.id}/cancel`, { version: 2, reason: 'x' }),
        409,
        'CONFLICT',
      );
      const visible = supervisionListResponseSchema.parse(
        w.ok(await w.call(reader, 'get', `/assignments/${t.assignments[0]!.id}/supervision`), 200)
          .body,
      );
      expect(visible.items.map((i) => i.id)).toEqual([r.id]);
      const all = supervisionListResponseSchema.parse(
        w.ok(
          await w.call(
            reader,
            'get',
            `/assignments/${t.assignments[0]!.id}/supervision?includeCancelled=true`,
          ),
          200,
        ).body,
      );
      expect(all.items.map((i) => i.id).sort()).toEqual([r.id, c.id].sort());
      const history = personHistoryResponseSchema.parse(
        w.ok(
          await w.call(
            reader,
            'get',
            `/people/${t.person}/history?entityType=supervision_relationship`,
          ),
          200,
        ).body,
      );
      expect(history.items.map((i) => i.changeKind).sort()).toEqual(
        ['cancelled', 'created', 'created', 'ended', 'ended'].sort(),
      );
      const actions = await prisma.auditEvent.findMany({
        where: { subjectId: { in: [r.id, c.id] } },
        orderBy: { occurredAt: 'asc' },
      });
      expect(actions.map((e) => e.action)).toEqual([
        'workforce.supervision.created',
        'workforce.supervision.ended',
        'workforce.supervision.ended',
        'workforce.supervision.created',
        'workforce.supervision.cancelled',
      ]);
      w.problem(
        await w.call(admin, 'post', `/supervision/${randomUUID()}/cancel`, {
          version: 1,
          reason: 'x',
        }),
        404,
        'NOT_FOUND',
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('lifecycle cascades and guards', () => {
    it('ending an assignment ends its supervision the same day; later-starting supervision blocks it', async () => {
      const t = await worker();
      const s = await worker();
      const s2 = await worker();
      const a = t.assignments[0]!;
      const now = created(
        await supervise(admin, a.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: past,
        }),
      ).supervision;
      const later = created(
        await supervise(admin, a.id, {
          supervisorPersonId: s2.person,
          kind: 'SECONDARY',
          startDate: addDays(today, 20),
        }),
      ).supervision;
      w.problem(
        await w.call(admin, 'post', `/assignments/${a.id}/end`, {
          version: a.version,
          endDate: addDays(today, 10),
          endReasonCategory: 'COMPLETED',
          reason: 'Finished',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(admin, 'post', `/supervision/${later.id}/cancel`, {
          version: 1,
          reason: 'Not needed',
        }),
        200,
      );
      const res = assignmentEndResponseSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/assignments/${a.id}/end`, {
            version: a.version,
            endDate: addDays(today, 10),
            endReasonCategory: 'COMPLETED',
            reason: 'Finished',
          }),
          200,
        ).body,
      );
      expect(res.endedSupervisionIds).toEqual([now.id]);
      const row = await prisma.supervisionRelationship.findUniqueOrThrow({ where: { id: now.id } });
      expect(row.endDate?.toISOString().slice(0, 10)).toBe(addDays(today, 10));
      const viaAssignment = await prisma.auditEvent.findFirstOrThrow({
        where: { subjectId: now.id, action: 'workforce.supervision.ended' },
      });
      expect(viaAssignment.details).toMatchObject({ viaAssignment: true });
    });

    it('cancelling an assignment cancels its supervision; ending an engagement ends it', async () => {
      const t = await worker({ programs: [school, weekend] });
      const s = await worker();
      const r1 = created(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      ).supervision;
      const r2 = created(
        await supervise(admin, t.assignments[1]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      ).supervision;
      w.ok(
        await w.call(admin, 'post', `/assignments/${t.assignments[1]!.id}/cancel`, {
          version: 1,
          reason: 'Error',
        }),
        200,
      );
      expect(
        (await prisma.supervisionRelationship.findUniqueOrThrow({ where: { id: r2.id } })).status,
      ).toBe('CANCELLED');
      const e = await prisma.engagement.findUniqueOrThrow({ where: { id: t.engagement } });
      const ended = engagementEndResponseSchema.parse(
        w.ok(
          await w.call(safeguarding, 'post', `/engagements/${t.engagement}/end`, {
            version: e.version,
            endDate: addDays(today, 5),
            endReasonCategory: 'RESIGNED',
            reason: 'Resigned (synthetic)',
          }),
          200,
        ).body,
      );
      expect(ended.endedAssignmentIds).toEqual([t.assignments[0]!.id]);
      expect(ended.endedSupervisionIds).toEqual([r1.id]);
      // An upcoming engagement cancelled in error cancels its assignments' supervision too.
      const u = await worker({ engagementStart: addDays(today, 30) });
      const r3 = created(
        await supervise(admin, u.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: addDays(today, 30),
        }),
      ).supervision;
      w.ok(
        await w.call(safeguarding, 'post', `/engagements/${u.engagement}/cancel`, {
          version: 1,
          reason: 'Error',
        }),
        200,
      );
      expect(
        (await prisma.supervisionRelationship.findUniqueOrThrow({ where: { id: r3.id } })).status,
      ).toBe('CANCELLED');
    });

    it('assignment corrections must keep supervision inside; a transfer cannot create same-program mutual supervision', async () => {
      const x = await worker({ programs: [school, masjid] });
      const y = await worker({ programs: [school] });
      const r = created(
        await supervise(admin, x.assignments[0]!.id, {
          supervisorPersonId: y.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      ).supervision;
      w.problem(
        await w.call(admin, 'patch', `/assignments/${x.assignments[0]!.id}`, {
          version: 1,
          startDate: addDays(today, 1),
          reason: 'Late start',
        }),
        409,
        'CONFLICT',
      );
      // Y supervises X's School assignment (r), so X supervising Y's School assignment over the
      // same dates is same-program mutual supervision: refused.
      w.problem(
        await supervise(admin, y.assignments[0]!.id, {
          supervisorPersonId: x.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
        409,
        'CONFLICT',
      );
      // Across programs it is allowed (with the warning): X supervises Y's Weekend assignment.
      const yWeekend = await w.assignment(safeguarding, y.engagement, {
        positionId: helper,
        programId: weekend,
        startDate: past,
      });
      const cross = created(
        await supervise(admin, yWeekend.id, {
          supervisorPersonId: x.person,
          kind: 'PRIMARY',
          startDate: today,
        }),
      );
      expect(cross.warnings).toEqual(['cross_program_mutual_supervision']);
      // Transferring X's supervised School assignment into Weekend would make it same-program.
      w.problem(
        await w.call(admin, 'patch', `/assignments/${x.assignments[0]!.id}`, {
          version: 1,
          programId: weekend,
          reason: 'Transfer',
        }),
        409,
        'CONFLICT',
      );
      // Nothing changed.
      const still = await prisma.assignment.findUniqueOrThrow({
        where: { id: x.assignments[0]!.id },
      });
      expect(still.programId).toBe(school);
      expect(
        (await prisma.supervisionRelationship.findUniqueOrThrow({ where: { id: r.id } })).status,
      ).toBe('ACTIVE');
    });

    it('a Person with open supervision or oversight cannot be deactivated until it is ended', async () => {
      const s = await worker();
      const t = await worker();
      const r = created(
        await superviseGenerally(admin, t.person, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: past,
        }),
      ).supervision;
      // End the supervisor's work first.
      const e = await prisma.engagement.findUniqueOrThrow({ where: { id: s.engagement } });
      w.ok(
        await w.call(safeguarding, 'post', `/engagements/${s.engagement}/end`, {
          version: e.version,
          endDate: addDays(today, -1),
          endReasonCategory: 'COMPLETED',
          reason: 'Left',
        }),
        200,
      );
      const version = (await prisma.person.findUniqueOrThrow({ where: { id: s.person } })).version;
      w.problem(
        await w.call(admin, 'post', `/people/${s.person}/deactivate`, {
          version,
          reason: 'Left IOK',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(admin, 'post', `/supervision/${r.id}/end`, {
          version: 1,
          endDate: addDays(today, -1),
          reason: 'Left',
        }),
        200,
      );
      w.ok(
        await w.call(admin, 'post', `/people/${s.person}/deactivate`, {
          version,
          reason: 'Left IOK',
        }),
        200,
      );
    });

    it('database guards refuse self, extensions, identity changes, deletions and out-of-assignment dates on any path', async () => {
      const t = await worker();
      const s = await worker();
      const r = created(
        await supervise(admin, t.assignments[0]!.id, {
          supervisorPersonId: s.person,
          kind: 'PRIMARY',
          startDate: today,
          endDate: addDays(today, 30),
        }),
      ).supervision;
      const attempts: Array<[string, () => Promise<unknown>]> = [
        [
          'extend',
          () =>
            prisma.$executeRaw`UPDATE supervision_relationships SET end_date = end_date + 1 WHERE id = ${r.id}::uuid`,
        ],
        [
          'reopen',
          () =>
            prisma.$executeRaw`UPDATE supervision_relationships SET end_date = NULL WHERE id = ${r.id}::uuid`,
        ],
        [
          're-point',
          () =>
            prisma.$executeRaw`UPDATE supervision_relationships SET supervisor_person_id = ${t.person}::uuid WHERE id = ${r.id}::uuid`,
        ],
        [
          'delete',
          () => prisma.$executeRaw`DELETE FROM supervision_relationships WHERE id = ${r.id}::uuid`,
        ],
        [
          'self',
          () => prisma.$executeRaw`INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
            VALUES (gen_random_uuid(), ${t.person}::uuid, ${t.assignments[0]!.id}::uuid, 'SECONDARY', ${today}::date)`,
        ],
        [
          'self general',
          () => prisma.$executeRaw`INSERT INTO supervision_relationships (id, supervisor_person_id, supervisee_person_id, kind, start_date)
            VALUES (gen_random_uuid(), ${t.person}::uuid, ${t.person}::uuid, 'SECONDARY', ${today}::date)`,
        ],
        [
          'both targets',
          () => prisma.$executeRaw`INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, supervisee_person_id, kind, start_date)
            VALUES (gen_random_uuid(), ${s.person}::uuid, ${t.assignments[0]!.id}::uuid, ${t.person}::uuid, 'SECONDARY', ${today}::date)`,
        ],
        [
          'outside the assignment',
          () => prisma.$executeRaw`INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
            VALUES (gen_random_uuid(), ${s.person}::uuid, ${t.assignments[0]!.id}::uuid, 'SECONDARY', ${addDays(past, -10)}::date)`,
        ],
        [
          'cancel assignment under active supervision',
          () =>
            prisma.$executeRaw`UPDATE assignments SET status = 'CANCELLED', cancelled_at = now() WHERE id = ${t.assignments[0]!.id}::uuid`,
        ],
      ];
      for (const [label, attempt] of attempts) {
        await expect(attempt(), label).rejects.toThrow();
      }
      await expect(prisma.$executeRaw`TRUNCATE supervision_relationships`).rejects.toThrow();
      await expect(prisma.$executeRaw`TRUNCATE program_oversight`).rejects.toThrow();
      const row = await prisma.supervisionRelationship.findUniqueOrThrow({ where: { id: r.id } });
      expect(row).toMatchObject({ supervisorPersonId: s.person, status: 'ACTIVE', version: 1 });
    });
  });

  // -------------------------------------------------------------------------
  describe('program oversight (P45)', () => {
    it('designates coordinators and supervisors, informational only, with history and audit', async () => {
      const c = await worker({ kind: 'VOLUNTEER', programs: [weekend] });
      const key = randomUUID();
      const body = {
        personId: c.person,
        role: 'COORDINATOR',
        startDate: today,
        reason: 'Term coordinator (synthetic)',
      };
      const first = await w.call(
        admin,
        'post',
        `/organization/programs/${weekend}/oversight`,
        body,
        key,
      );
      const o = programOversightSchema.parse(w.ok(first, 201).body);
      expect(o).toMatchObject({
        program: { id: weekend },
        person: { id: c.person },
        role: 'COORDINATOR',
        phase: 'CURRENT',
        status: 'ACTIVE',
      });
      const replay = await w.call(
        admin,
        'post',
        `/organization/programs/${weekend}/oversight`,
        body,
        key,
      );
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(first.body);
      // The same role overlapping: refused; the other role: allowed.
      w.problem(
        await w.call(admin, 'post', `/organization/programs/${weekend}/oversight`, {
          ...body,
          startDate: addDays(today, 3),
        }),
        409,
        'CONFLICT',
      );
      const sup = programOversightSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/organization/programs/${weekend}/oversight`, {
            ...body,
            role: 'SUPERVISOR',
          }),
          201,
        ).body,
      );
      // Readers: organization.read or workforce.read; Employees and Payroll (neither org-wide) no.
      for (const actor of [orgReader, reader, payroll]) {
        const list = programOversightListResponseSchema.parse(
          w.ok(await w.call(actor, 'get', `/organization/programs/${weekend}/oversight`), 200).body,
        );
        expect(list.items.map((i) => i.id).sort()).toEqual([o.id, sup.id].sort());
      }
      w.problem(
        await w.call(employee, 'get', `/organization/programs/${weekend}/oversight`),
        403,
        'FORBIDDEN',
      );
      w.problem(
        await w.call(reader, 'get', `/organization/programs/${randomUUID()}/oversight`),
        404,
        'NOT_FOUND',
      );
      // Only organization-wide assignments.manage designates.
      w.problem(
        await w.call(payroll, 'post', `/organization/programs/${weekend}/oversight`, {
          ...body,
          role: 'SUPERVISOR',
        }),
        403,
        'FORBIDDEN',
      );
      // End, then cancel the other; frozen afterwards.
      const ended = programOversightSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/oversight/${o.id}/end`, {
            version: 1,
            endDate: today,
            reason: 'Term over',
          }),
          200,
        ).body,
      );
      expect(ended).toMatchObject({ endDate: today, version: 2 });
      w.problem(
        await w.call(admin, 'post', `/oversight/${o.id}/end`, {
          version: 2,
          endDate: addDays(today, 5),
          reason: 'Extend',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(admin, 'post', `/oversight/${sup.id}/cancel`, {
          version: 1,
          reason: 'Entered in error',
        }),
        200,
      );
      w.problem(
        await w.call(admin, 'post', `/oversight/${sup.id}/cancel`, { version: 2, reason: 'Again' }),
        409,
        'CONFLICT',
      );
      const history = personHistoryResponseSchema.parse(
        w.ok(
          await w.call(reader, 'get', `/people/${c.person}/history?entityType=program_oversight`),
          200,
        ).body,
      );
      expect(history.items.map((i) => i.changeKind).sort()).toEqual(
        ['cancelled', 'created', 'created', 'ended'].sort(),
      );
      const actions = await prisma.auditEvent.findMany({
        where: { subjectId: { in: [o.id, sup.id] } },
        orderBy: { occurredAt: 'asc' },
      });
      expect(actions.map((a) => a.action)).toEqual([
        'workforce.oversight.created',
        'workforce.oversight.created',
        'workforce.oversight.ended',
        'workforce.oversight.cancelled',
      ]);
    });

    it('needs an eligible Person (P33) and an active program; open designations block program deactivation', async () => {
      const program = await w.program(owner);
      const idle = await w.person(owner);
      w.problem(
        await w.call(admin, 'post', `/organization/programs/${program}/oversight`, {
          personId: idle,
          role: 'COORDINATOR',
          startDate: today,
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
      const c = await worker();
      const o = programOversightSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/organization/programs/${program}/oversight`, {
            personId: c.person,
            role: 'COORDINATOR',
            startDate: today,
            reason: 'x',
          }),
          201,
        ).body,
      );
      w.problem(
        await w.call(owner, 'post', `/organization/programs/${program}/deactivate`, {
          version: 1,
          reason: 'Closed',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(admin, 'post', `/oversight/${o.id}/end`, {
          version: 1,
          endDate: today,
          reason: 'x',
        }),
        200,
      );
      // Still current today (the end date is inclusive), so it still blocks deactivation.
      w.problem(
        await w.call(owner, 'post', `/organization/programs/${program}/deactivate`, {
          version: 1,
          reason: 'Closed',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(admin, 'post', `/oversight/${o.id}/cancel`, { version: 2, reason: 'x' }),
        200,
      );
      w.ok(
        await w.call(owner, 'post', `/organization/programs/${program}/deactivate`, {
          version: 1,
          reason: 'Closed',
        }),
        200,
      );
      // An inactive program takes no new designation.
      w.problem(
        await w.call(admin, 'post', `/organization/programs/${program}/oversight`, {
          personId: c.person,
          role: 'SUPERVISOR',
          startDate: today,
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
    });
  });
});
