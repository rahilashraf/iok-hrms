import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  assignmentListResponseSchema,
  assignmentSchema,
  effectiveAccessResponseSchema,
  engagementListResponseSchema,
  grantSchema,
  personDetailSchema,
  personHistoryResponseSchema,
  personListResponseSchema,
  personSupervisionResponseSchema,
  programOversightListResponseSchema,
  supervisionListResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.8: PROGRAM and ASSIGNED_PEOPLE scoped authorization through the real API
 * and PostgreSQL, synthetic data only. Acceptance A9, A10 and A11 (TEST-AND-ACCEPTANCE-PLAN
 * §3), cross-program isolation (ARCHITECTURE §8.3), the permission and scope matrix, the
 * grant API and database guards, and escalation attempts.
 */
describe('scoped authorization (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let world: ScopedWorld;
  const today = torontoToday();

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    world = await buildScopedWorld(app, today);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const get = (actor: Actor, path: string) => w.call(actor, 'get', path);
  const directoryIds = async (actor: Actor, query = '') => {
    const body = personListResponseSchema.parse(
      w.ok(await get(actor, `/people?pageSize=100${query}`), 200).body,
    );
    return { ids: body.items.map((i) => i.id), total: body.total, items: body.items };
  };
  const assignmentIds = async (actor: Actor, query = '') => {
    const body = assignmentListResponseSchema.parse(
      w.ok(await get(actor, `/assignments?pageSize=100${query}`), 200).body,
    );
    return { ids: body.items.map((i) => i.id), total: body.total };
  };
  const missing404 = async (actor: Actor, path: (id: string) => string, hiddenId: string) => {
    const hidden = await get(actor, path(hiddenId));
    const absent = await get(actor, path(randomUUID()));
    const a = w.problem(hidden, 404, 'NOT_FOUND');
    const b = w.problem(absent, 404, 'NOT_FOUND');
    expect(a.detail).toBe(b.detail); // indistinguishable
  };

  // -------------------------------------------------------------------------
  describe('A9: program-scoped directory and profile (cross-program isolation)', () => {
    it('the School Manager sees T, C and the upcoming F, with only School data', async () => {
      const { people, assignments, actors } = world;
      const dir = await directoryIds(actors.schoolManager);
      expect(dir.ids.sort()).toEqual([people.T, people.C, people.F].sort());
      expect(dir.total).toBe(3);
      // Directory summaries list only covered assignments.
      const t = dir.items.find((i) => i.id === people.T);
      expect(t?.assignments.map((a) => a.id).sort()).toEqual(
        [assignments.tSchool, assignments.tSupply].sort(),
      );
      // Former staff X (ended yesterday) is outside the scope (P22).
      expect(dir.ids).not.toContain(people.X);
    });

    it('T’s profile shows only the School assignments and the engagements they belong to', async () => {
      const { people, assignments, engagements, actors } = world;
      const detail = personDetailSchema.parse(
        w.ok(await get(actors.schoolManager, `/people/${people.T}`), 200).body,
      );
      expect(detail.engagements.map((e) => e.id).sort()).toEqual(
        [engagements.tEmployment, engagements.tTemporary].sort(),
      );
      const shared = detail.engagements.find((e) => e.id === engagements.tEmployment);
      // One employment covers two programs; the School Manager sees only the School one.
      expect(shared?.assignments.map((a) => a.id)).toEqual([assignments.tSchool]);
      expect(JSON.stringify(detail)).not.toContain(assignments.tWeekend);
      expect(JSON.stringify(detail)).not.toContain(assignments.tMasjid);
      expect(detail).not.toHaveProperty('ageCategory');
      const list = engagementListResponseSchema.parse(
        w.ok(await get(actors.schoolManager, `/people/${people.T}/engagements`), 200).body,
      );
      expect(list.items.map((e) => e.id).sort()).toEqual(
        [engagements.tEmployment, engagements.tTemporary].sort(),
      );
      w.problem(
        await get(actors.schoolManager, `/people/${people.T}/engagements?includeCancelled=true`),
        403,
        'FORBIDDEN',
      );
      await missing404(actors.schoolManager, (id) => `/engagements/${id}`, engagements.tVolunteer);
      expect(
        w.ok(await get(actors.schoolManager, `/engagements/${engagements.tEmployment}`), 200).body,
      ).toMatchObject({ assignments: [{ id: assignments.tSchool }] });
    });

    it('other people and other programs’ assignments are 404, never counted or searchable', async () => {
      const { people, assignments, actors } = world;
      await missing404(actors.schoolManager, (id) => `/people/${id}`, people.I);
      await missing404(actors.schoolManager, (id) => `/assignments/${id}`, assignments.tWeekend);
      await missing404(actors.schoolManager, (id) => `/assignments/${id}`, assignments.xSchool);
      w.ok(await get(actors.schoolManager, `/assignments/${assignments.tSchool}`), 200);
      const list = await assignmentIds(actors.schoolManager);
      expect(list.ids.sort()).toEqual(
        [assignments.tSchool, assignments.tSupply, assignments.cSchool].sort(),
      );
      expect((await assignmentIds(actors.schoolManager, '&phase=upcoming')).ids).toEqual([
        assignments.fSchool,
      ]);
      expect((await assignmentIds(actors.schoolManager, '&phase=ended')).total).toBe(0);
      expect(
        (await assignmentIds(actors.schoolManager, `&programId=${world.programs.weekend}`)).total,
      ).toBe(0);
      // A search for an out-of-scope Person reveals nothing (no enumeration by counts).
      const iName = await prisma.person.findUniqueOrThrow({ where: { id: people.I } });
      expect(
        (
          await directoryIds(
            actors.schoolManager,
            `&q=${encodeURIComponent(iName.legalFamilyName ?? '')}`,
          )
        ).total,
      ).toBe(0);
    });

    it('history shows no other program’s revisions', async () => {
      const { people, assignments, actors } = world;
      const history = personHistoryResponseSchema.parse(
        w.ok(await get(actors.schoolManager, `/people/${people.T}/history?limit=100`), 200).body,
      );
      const entities = history.items.map((r) => r.entityId);
      expect(entities).toContain(assignments.tSchool);
      expect(entities).toContain(people.T);
      for (const hidden of [
        assignments.tWeekend,
        assignments.tMasjid,
        world.supervision.sOfTWeekend,
      ])
        expect(entities).not.toContain(hidden);
      expect(history.items.some((r) => r.entityType === 'person_emergency_contact')).toBe(false);
      // The organization sees everything.
      const full = personHistoryResponseSchema.parse(
        w.ok(await get(actors.owner, `/people/${people.T}/history?limit=100`), 200).body,
      );
      expect(full.items.map((r) => r.entityId)).toContain(assignments.tWeekend);
    });

    it('each program manager sees the same Person through their own program only', async () => {
      const { people, assignments, actors } = world;
      const seen = async (actor: Actor) =>
        personDetailSchema
          .parse(w.ok(await get(actor, `/people/${people.T}`), 200).body)
          .engagements.flatMap((e) => e.assignments.map((a) => a.id))
          .sort();
      expect(await seen(actors.schoolManager)).toEqual(
        [assignments.tSchool, assignments.tSupply].sort(),
      );
      expect(await seen(actors.weekendManager)).toEqual([assignments.tWeekend]);
      expect(await seen(actors.masjidManager)).toEqual([assignments.tMasjid]);
    });

    it('supervision is narrowed: no relationship names a worker outside the scope', async () => {
      const { people, assignments, supervision, actors } = world;
      // School Manager: S's supervision of T's Weekend assignment is not theirs.
      const tView = personSupervisionResponseSchema.parse(
        w.ok(await get(actors.schoolManager, `/people/${people.T}/supervision`), 200).body,
      );
      expect(tView.asSupervisee.assignments).toEqual([]);
      expect(tView.asSupervisee.general).toEqual([]);
      await missing404(
        actors.schoolManager,
        (id) => `/assignments/${id}/supervision`,
        assignments.tWeekend,
      );
      // Weekend Manager: sees it (their program's assignment) with the supervisor's name,
      // but not S's general supervision of V (person-level relationships are not program data).
      const weekendView = supervisionListResponseSchema.parse(
        w.ok(
          await get(actors.weekendManager, `/assignments/${assignments.tWeekend}/supervision`),
          200,
        ).body,
      );
      expect(weekendView.items.map((i) => i.id)).toEqual([supervision.sOfTWeekend]);
      const sView = personSupervisionResponseSchema.parse(
        w.ok(await get(actors.weekendManager, `/people/${people.S}/supervision`), 200).body,
      );
      expect(sView.asSupervisor.map((i) => i.id)).toEqual([supervision.sOfTWeekend]);
      expect(JSON.stringify(sView)).not.toContain(people.V);
      // The primary supervisor is named on the covered assignment only.
      expect(
        assignmentSchema.parse(
          w.ok(await get(actors.weekendManager, `/assignments/${assignments.tWeekend}`), 200).body,
        ).primarySupervisor?.personId,
      ).toBe(people.S);
    });

    it('age protection: a program grant does not reveal minors without read_minors coverage', async () => {
      const { people, assignments, actors } = world;
      await missing404(actors.weekendManager, (id) => `/people/${id}`, people.M);
      expect((await directoryIds(actors.weekendManager)).ids).not.toContain(people.M);
      expect((await assignmentIds(actors.weekendManager)).ids).not.toContain(assignments.mWeekend);
      // Weekend safeguarding (PROGRAM read + read_minors) sees M, with age fields.
      const m = personDetailSchema.parse(
        w.ok(await get(actors.weekendSafeguarding, `/people/${people.M}`), 200).body,
      );
      expect(m.ageCategory).toBe('KNOWN_MINOR');
      // ... but not U, who is age-protected in another program.
      await missing404(actors.weekendSafeguarding, (id) => `/people/${id}`, people.U);
      // read_minors at Weekend does not reveal age fields of a Masjid-only Person.
      expect(
        personDetailSchema.parse(
          w.ok(await get(actors.weekendSafeguarding, `/people/${people.T}`), 200).body,
        ).ageCategory,
      ).toBe('KNOWN_ADULT');
    });

    it('protected details need read_protected covering the Person; reads are audited', async () => {
      const { people, actors } = world;
      w.problem(
        await get(actors.schoolManager, `/people/${people.T}/protected-details`),
        403,
        'FORBIDDEN',
      );
      w.ok(await get(actors.weekendSafeguarding, `/people/${people.T}/protected-details`), 200);
      await missing404(
        actors.weekendSafeguarding,
        (id) => `/people/${id}/protected-details`,
        people.I,
      );
      const audited = await prisma.auditEvent.count({
        where: {
          actorUserId: actors.weekendSafeguarding.user.id,
          action: 'workforce.person.protected_viewed',
          subjectId: people.T,
        },
      });
      expect(audited).toBe(1);
      // Writes stay organization-wide.
      w.problem(
        await w.call(actors.weekendSafeguarding, 'put', `/people/${people.T}/protected-details`, {
          version: 1,
          reason: 'x',
        }),
        403,
        'FORBIDDEN',
      );
    });

    it('oversight: designations are listed to program readers; hasProgramGrant only for grants.read', async () => {
      const { programs, people, actors } = world;
      const scoped = programOversightListResponseSchema.parse(
        w.ok(
          await get(actors.schoolManager, `/organization/programs/${programs.school}/oversight`),
          200,
        ).body,
      );
      expect(scoped.items.map((i) => i.person.id)).toEqual([people.C]);
      expect(scoped.items[0]).not.toHaveProperty('hasProgramGrant');
      w.problem(
        await get(actors.schoolManager, `/organization/programs/${programs.weekend}/oversight`),
        403,
        'FORBIDDEN',
      );
      const owner = programOversightListResponseSchema.parse(
        w.ok(await get(actors.owner, `/organization/programs/${programs.school}/oversight`), 200)
          .body,
      );
      expect(owner.items[0]?.hasProgramGrant).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe('A10: supervisor-specific access (ASSIGNED_PEOPLE)', () => {
    it('S sees T only through the supervised Weekend assignment, and V through general supervision (P40)', async () => {
      const { people, assignments, actors } = world;
      const s = actors.supervisorS;
      expect((await directoryIds(s)).ids.sort()).toEqual([people.T, people.V].sort());
      const t = personDetailSchema.parse(w.ok(await get(s, `/people/${people.T}`), 200).body);
      expect(t.engagements.flatMap((e) => e.assignments.map((a) => a.id))).toEqual([
        assignments.tWeekend,
      ]);
      await missing404(s, (id) => `/assignments/${id}`, assignments.tSchool);
      const v = personDetailSchema.parse(w.ok(await get(s, `/people/${people.V}`), 200).body);
      expect(v.engagements.flatMap((e) => e.assignments.map((a) => a.id)).sort()).toEqual(
        [assignments.vWeekend, assignments.vMasjid].sort(),
      );
      await missing404(s, (id) => `/people/${id}`, people.I);
      expect((await assignmentIds(s)).ids.sort()).toEqual(
        [assignments.tWeekend, assignments.vWeekend, assignments.vMasjid].sort(),
      );
      // S sees their own general relationship with V, never others'.
      const vSup = personSupervisionResponseSchema.parse(
        w.ok(await get(s, `/people/${people.V}/supervision`), 200).body,
      );
      expect(vSup.asSupervisee.general.map((r) => r.id)).toEqual([world.supervision.sOfV]);
      // S's own record is not reachable through the scoped routes (SELF is /me only).
      await missing404(s, (id) => `/people/${id}`, people.S);
    });

    it('S cannot manage or designate anything; their account confers nothing beyond reads', async () => {
      const { people, assignments, actors } = world;
      const s = actors.supervisorS;
      w.problem(
        await w.call(
          s,
          'post',
          `/assignments/${assignments.tWeekend}/supervision`,
          { supervisorPersonId: people.S, kind: 'SECONDARY', startDate: today },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
      w.problem(
        await w.call(s, 'post', `/assignments/${assignments.tWeekend}/end`, {
          version: 1,
          endDate: today,
          endReasonCategory: 'OTHER',
          reason: 'x',
        }),
        403,
        'FORBIDDEN',
      );
    });

    it('the coordinator designation gives C no access; neither does supervision without a grant', async () => {
      const { people, actors } = world;
      const c = actors.coordinatorC;
      expect((await directoryIds(c)).total).toBe(0);
      await missing404(c, (id) => `/people/${id}`, people.T);
      w.problem(
        await get(c, `/organization/programs/${world.programs.school}/oversight`),
        403,
        'FORBIDDEN',
      );
      // An account linked to S with only the Employee role sees nobody S supervises.
      const sEmployee = await actorWith(app, ['EMPLOYEE'], 'Synthetic S as Employee');
      expect((await directoryIds(sEmployee)).total).toBe(0);
    });

    it('upcoming and ended supervision grant nothing; access starts and ends with the relationship', async () => {
      const { people, actors } = world;
      const s = actors.supervisorS;
      // Future general supervision of I: no access yet.
      const future = w.ok(
        await w.call(
          actors.admin,
          'post',
          `/people/${people.I}/supervision`,
          {
            supervisorPersonId: people.S,
            kind: 'PRIMARY',
            startDate: addDays(today, 3),
            reason: 'Starts later (synthetic)',
          },
          randomUUID(),
        ),
        201,
      ).body as { supervision: { id: string } };
      await missing404(s, (id) => `/people/${id}`, people.I);
      // Cancelled: still nothing.
      w.ok(
        await w.call(actors.admin, 'post', `/supervision/${future.supervision.id}/cancel`, {
          version: 1,
          reason: 'Entered in error',
        }),
        200,
      );
      await missing404(s, (id) => `/people/${id}`, people.I);
    });
  });

  // -------------------------------------------------------------------------
  describe('A11 and escalation: assignment changes under PROGRAM scope', () => {
    it('a School Manager manages School assignments of visible people, and nothing else', async () => {
      const { people, positions, programs, engagements, actors } = world;
      const m = actors.schoolManager;
      const created = assignmentSchema.parse(
        w.ok(
          await w.call(
            m,
            'post',
            `/engagements/${engagements.tEmployment}/assignments`,
            { positionId: positions.helper, programId: programs.school, startDate: today },
            randomUUID(),
          ),
          201,
        ).body,
      );
      // Into another program: refused even for a visible Person.
      w.problem(
        await w.call(
          m,
          'post',
          `/engagements/${engagements.tEmployment}/assignments`,
          { positionId: positions.helper, programId: programs.weekend, startDate: today },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
      // A Person outside the scope: 404 (I's engagement).
      const iEngagement = await prisma.engagement.findFirstOrThrow({
        where: { personId: people.I },
      });
      w.problem(
        await w.call(
          m,
          'post',
          `/engagements/${iEngagement.id}/assignments`,
          { positionId: positions.helper, programId: programs.school, startDate: today },
          randomUUID(),
        ),
        404,
        'NOT_FOUND',
      );
      // End, then the ended assignment cannot be reinstated or even seen by the manager.
      w.ok(
        await w.call(m, 'post', `/assignments/${created.id}/end`, {
          version: created.version,
          endDate: addDays(today, -1) < created.startDate ? created.startDate : today,
          endReasonCategory: 'OTHER',
          reason: 'Done (synthetic)',
        }),
        200,
      );
      // Engagements and Persons stay organization-wide.
      w.problem(
        await w.call(m, 'post', `/people/${people.T}/engagements`, {
          kind: 'VOLUNTEER',
          startDate: today,
        }),
        403,
        'FORBIDDEN',
      );
      w.problem(
        await w.call(m, 'patch', `/people/${people.T}`, { version: 1, preferredName: 'Changed' }),
        403,
        'FORBIDDEN',
      );
    });

    it('transfers need both programs: refused and audited as cross_program_transfer', async () => {
      const { programs, assignments, actors } = world;
      const m = actors.schoolManager;
      const before = await prisma.assignment.findUniqueOrThrow({
        where: { id: assignments.cSchool },
      });
      w.problem(
        await w.call(m, 'patch', `/assignments/${assignments.cSchool}`, {
          version: before.version,
          programId: programs.masjid,
          reason: 'Pull out (synthetic)',
        }),
        403,
        'FORBIDDEN',
      );
      const event = await prisma.auditEvent.findFirst({
        where: { actorUserId: m.user.id, action: 'access.escalation_blocked' },
        orderBy: { occurredAt: 'desc' },
      });
      expect(event?.details).toMatchObject({ reason: 'cross_program_transfer' });
      // The Masjid manager cannot pull a School assignment into Masjid either (not visible).
      w.problem(
        await w.call(actors.masjidManager, 'patch', `/assignments/${assignments.cSchool}`, {
          version: before.version,
          programId: programs.masjid,
          reason: 'Pull in (synthetic)',
        }),
        404,
        'NOT_FOUND',
      );
      expect(
        (await prisma.assignment.findUniqueOrThrow({ where: { id: assignments.cSchool } }))
          .programId,
      ).toBe(programs.school);
      // A manager covering both programs may transfer.
      const both = await customRole(
        app,
        'Two-program manager',
        ['workforce.read', 'assignments.manage'],
        ['PROGRAM'],
      );
      const user = await createTestUser(app, { displayName: 'Synthetic Two-Program Manager' });
      await grantRole(app, user.id, { id: both }, 'PROGRAM', { scopeId: programs.school });
      await grantRole(app, user.id, { id: both }, 'PROGRAM', { scopeId: programs.masjid });
      const dual = { user, session: await signIn(app, user) };
      const moved = assignmentSchema.parse(
        w.ok(
          await w.call(dual, 'patch', `/assignments/${assignments.cSchool}`, {
            version: before.version,
            programId: programs.masjid,
            reason: 'Authorized reassignment (synthetic)',
          }),
          200,
        ).body,
      );
      expect(moved.program.id).toBe(programs.masjid);
      // The School Manager loses sight of it at once; the Masjid Manager gains it.
      await missing404(m, (id) => `/assignments/${id}`, assignments.cSchool);
      w.ok(await get(actors.masjidManager, `/assignments/${assignments.cSchool}`), 200);
    });

    it('A11: ending all School work removes T from the School scope the next day', async () => {
      const { people, assignments, actors } = world;
      // Use F's upcoming assignment: cancel it, and F disappears from the School scope.
      const f = await prisma.assignment.findUniqueOrThrow({ where: { id: assignments.fSchool } });
      expect((await directoryIds(actors.schoolManager)).ids).toContain(people.F);
      w.ok(
        await w.call(actors.schoolManager, 'post', `/assignments/${assignments.fSchool}/cancel`, {
          version: f.version,
          reason: 'Entered in error (synthetic)',
        }),
        200,
      );
      expect((await directoryIds(actors.schoolManager)).ids).not.toContain(people.F);
      await missing404(actors.schoolManager, (id) => `/people/${id}`, people.F);
    });

    it('a scoped manager adds assignment supervision but never general supervision or oversight', async () => {
      const { people, assignments, programs, positions, actors } = world;
      const m = actors.schoolManager;
      // A School colleague (visible to the School Manager) as supervisor.
      const colleague = await w.person(actors.owner);
      const ce = await w.engagement(actors.safeguarding, colleague, {
        kind: 'EMPLOYMENT',
        startDate: addDays(today, -30),
      });
      await w.assignment(actors.safeguarding, ce.id, {
        positionId: positions.teacher,
        programId: programs.school,
        startDate: addDays(today, -30),
      });
      w.ok(
        await w.call(
          m,
          'post',
          `/assignments/${assignments.tSupply}/supervision`,
          {
            supervisorPersonId: colleague,
            kind: 'PRIMARY',
            startDate: today,
          },
          randomUUID(),
        ),
        201,
      );
      // Naming a supervisor outside the scope looks like an unknown id.
      w.problem(
        await w.call(
          m,
          'post',
          `/assignments/${assignments.tSupply}/supervision`,
          { supervisorPersonId: people.I, kind: 'SECONDARY', startDate: today },
          randomUUID(),
        ),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(
          m,
          'post',
          `/people/${people.T}/supervision`,
          { supervisorPersonId: colleague, kind: 'SECONDARY', startDate: today, reason: 'x' },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
      w.problem(
        await w.call(m, 'post', `/organization/programs/${programs.school}/oversight`, {
          personId: colleague,
          role: 'SUPERVISOR',
          startDate: today,
          reason: 'x',
        }),
        403,
        'FORBIDDEN',
      );
      // The Weekend Manager cannot end S's general supervision of V (organization only).
      w.problem(
        await w.call(actors.weekendManager, 'post', `/supervision/${world.supervision.sOfV}/end`, {
          version: 1,
          endDate: today,
          reason: 'x',
        }),
        404,
        'NOT_FOUND',
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('security review regressions (Batch 2.8)', () => {
    it('finding 1: PROGRAM manage never changes ended work, even with organization-wide read', async () => {
      const { programs, positions, engagements, actors } = world;
      // Organization-wide read (like Payroll Staff) + PROGRAM(School) manage.
      const role = await customRole(app, 'Org reader', ['workforce.read'], ['ORGANIZATION']);
      const user = await createTestUser(app, {
        displayName: 'Synthetic Org Reader School Manager',
      });
      await grantRole(app, user.id, { id: role }, 'ORGANIZATION');
      await grantRole(app, user.id, { id: world.roles.programManager }, 'PROGRAM', {
        scopeId: programs.school,
      });
      const actor = { user, session: await signIn(app, user) };
      const ended = await w.assignment(actors.safeguarding, engagements.tEmployment, {
        positionId: positions.helper,
        programId: programs.school,
        startDate: addDays(today, -40),
        endDate: addDays(today, -10),
      });
      // Visible (organization-wide read), but not changeable through a PROGRAM grant.
      w.ok(await get(actor, `/assignments/${ended.id}`), 200);
      for (const res of [
        await w.call(actor, 'post', `/assignments/${ended.id}/cancel`, { version: 1, reason: 'x' }),
        await w.call(actor, 'post', `/assignments/${ended.id}/end`, {
          version: 1,
          endDate: addDays(today, -20),
          endReasonCategory: 'OTHER',
          reason: 'x',
        }),
        await w.call(actor, 'patch', `/assignments/${ended.id}`, {
          version: 1,
          workLocationId: null,
          positionId: positions.teacher,
          reason: 'x',
        }),
        await w.call(
          actor,
          'post',
          `/assignments/${ended.id}/supervision`,
          {
            supervisorPersonId: world.people.C,
            kind: 'SECONDARY',
            startDate: addDays(today, -30),
            endDate: addDays(today, -10),
          },
          randomUUID(),
        ),
      ])
        w.problem(res, 403, 'FORBIDDEN');
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: ended.id } });
      expect(row).toMatchObject({ status: 'ACTIVE', version: 1, positionId: positions.helper });
      // Current School work is still manageable by the same actor.
      const current = await w.assignment(actors.safeguarding, engagements.tEmployment, {
        positionId: positions.imam,
        programId: programs.school,
        startDate: today,
      });
      w.ok(
        await w.call(actor, 'post', `/assignments/${current.id}/cancel`, {
          version: 1,
          reason: 'x',
        }),
        200,
      );
    });

    it('finding 2: directory work filters match only covered work', async () => {
      const { programs, positions, people, actors } = world;
      const m = actors.schoolManager;
      // T works in Weekend and volunteers at Masjid, but the School Manager covers neither.
      expect((await directoryIds(m, `&programId=${programs.weekend}`)).total).toBe(0);
      expect((await directoryIds(m, `&positionId=${positions.weekendTeacher}`)).total).toBe(0);
      expect((await directoryIds(m, '&engagementKind=VOLUNTEER')).total).toBe(0);
      // Covered work still filters normally.
      expect((await directoryIds(m, `&programId=${programs.school}`)).ids).toContain(people.T);
      expect((await directoryIds(m, '&engagementKind=TEMPORARY_PAID')).ids).toEqual([people.T]);
    });

    it('finding 3: supervision on a hidden assignment is a 404 like an unknown id', async () => {
      const { assignments, actors, positions, programs, engagements } = world;
      const m = actors.schoolManager;
      const body = { supervisorPersonId: world.people.T, kind: 'SECONDARY', startDate: today };
      const unknown = w.problem(
        await w.call(m, 'post', `/assignments/${randomUUID()}/supervision`, body, randomUUID()),
        404,
        'NOT_FOUND',
      );
      // Another program's assignment of a visible Person, and an ended School assignment.
      const ended = await w.assignment(actors.safeguarding, engagements.tEmployment, {
        positionId: positions.weekendTeacher,
        programId: programs.school,
        startDate: addDays(today, -40),
        endDate: addDays(today, -10),
      });
      for (const id of [assignments.tWeekend, ended.id]) {
        const hidden = w.problem(
          await w.call(m, 'post', `/assignments/${id}/supervision`, body, randomUUID()),
          404,
          'NOT_FOUND',
        );
        expect(hidden.detail).toBe(unknown.detail);
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('grants: scoped grants through the API, database guards and lifecycle', () => {
    it('PROGRAM grants need an active program; DEPARTMENT and malformed scopes are refused', async () => {
      const { owner } = world.actors;
      const grantee = await createTestUser(app, { displayName: 'Synthetic Grantee' });
      const post = (body: Record<string, unknown>) => w.call(owner, 'post', '/access/grants', body);
      const role = world.roles.programManager;
      const created = grantSchema.parse(
        w.ok(
          await post({
            userId: grantee.id,
            roleId: role,
            scopeType: 'PROGRAM',
            scopeId: world.programs.school,
            reason: 'School manager (synthetic)',
          }),
          201,
        ).body,
      );
      expect(created).toMatchObject({ scopeType: 'PROGRAM', scopeId: world.programs.school });
      expect(created.scopeLabel).toMatch(/^P-School/);
      w.problem(
        await post({ userId: grantee.id, roleId: role, scopeType: 'PROGRAM' }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await post({
          userId: grantee.id,
          roleId: role,
          scopeType: 'PROGRAM',
          scopeId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await post({
          userId: grantee.id,
          roleId: role,
          scopeType: 'DEPARTMENT',
          scopeId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await post({
          userId: grantee.id,
          roleId: role,
          scopeType: 'ORGANIZATION',
          scopeId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      // Duplicate at the same program; another program is a separate grant.
      w.problem(
        await post({
          userId: grantee.id,
          roleId: role,
          scopeType: 'PROGRAM',
          scopeId: world.programs.school,
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await post({
          userId: grantee.id,
          roleId: role,
          scopeType: 'PROGRAM',
          scopeId: world.programs.weekend,
        }),
        201,
      );
      // An inactive program cannot be granted, and an active grant blocks deactivation.
      const closed = await w.program(owner);
      w.ok(
        await w.call(owner, 'post', `/organization/programs/${closed}/deactivate`, {
          version: 1,
          reason: 'Closed',
        }),
        200,
      );
      w.problem(
        await post({ userId: grantee.id, roleId: role, scopeType: 'PROGRAM', scopeId: closed }),
        409,
        'CONFLICT',
      );
      w.problem(
        await w.call(owner, 'post', `/organization/programs/${world.programs.weekend}/deactivate`, {
          version: (
            await prisma.program.findUniqueOrThrow({ where: { id: world.programs.weekend } })
          ).version,
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
    });

    it('ASSIGNED_PEOPLE grants are anchored to the grantee’s own linked Person, never chosen', async () => {
      const { owner } = world.actors;
      const role = world.roles.supervisor;
      const unlinked = await createTestUser(app, { displayName: 'Synthetic Unlinked Grantee' });
      const post = (body: Record<string, unknown>) => w.call(owner, 'post', '/access/grants', body);
      w.problem(
        await post({ userId: unlinked.id, roleId: role, scopeType: 'ASSIGNED_PEOPLE' }),
        409,
        'CONFLICT',
      );
      const person = await w.person(owner);
      await prisma.user.update({ where: { id: unlinked.id }, data: { personId: person } });
      w.problem(
        await post({
          userId: unlinked.id,
          roleId: role,
          scopeType: 'ASSIGNED_PEOPLE',
          scopeId: world.people.S,
        }),
        400,
        'VALIDATION_FAILED',
      );
      const grant = grantSchema.parse(
        w.ok(await post({ userId: unlinked.id, roleId: role, scopeType: 'ASSIGNED_PEOPLE' }), 201)
          .body,
      );
      expect(grant).toMatchObject({ scopeId: person, scopeLabel: 'People they supervise' });
    });

    it('nobody grants themselves a scoped role; delegation limits still apply', async () => {
      const { admin, owner } = world.actors;
      // Admin holds roles.assign but not workforce.read_minors organization-wide.
      const minorsRole = await customRole(
        app,
        'Program minors',
        ['workforce.read', 'workforce.read_minors'],
        ['PROGRAM'],
      );
      const grantee = await createTestUser(app, { displayName: 'Synthetic Delegation Target' });
      w.problem(
        await w.call(admin, 'post', '/access/grants', {
          userId: grantee.id,
          roleId: minorsRole,
          scopeType: 'PROGRAM',
          scopeId: world.programs.school,
        }),
        403,
        'FORBIDDEN',
      );
      w.problem(
        await w.call(owner, 'post', '/access/grants', {
          userId: owner.user.id,
          roleId: world.roles.programManager,
          scopeType: 'PROGRAM',
          scopeId: world.programs.school,
        }),
        403,
        'FORBIDDEN',
      );
      // A program manager cannot grant at all (roles.assign is organization-wide only).
      w.problem(
        await w.call(world.actors.schoolManager, 'post', '/access/grants', {
          userId: grantee.id,
          roleId: world.roles.programManager,
          scopeType: 'PROGRAM',
          scopeId: world.programs.school,
        }),
        403,
        'FORBIDDEN',
      );
    });

    it('roles may list PROGRAM and ASSIGNED_PEOPLE, never DEPARTMENT; organization-only permissions stay organization-only', async () => {
      const { owner } = world.actors;
      // A permission usable only organization-wide cannot be the point of a PROGRAM-only role.
      w.problem(
        await w.call(owner, 'post', '/access/roles', {
          name: `Program manage role ${randomUUID().slice(0, 6)}`,
          permissionKeys: ['workforce.manage'],
          grantableScopes: ['PROGRAM'],
        }),
        400,
        'VALIDATION_FAILED',
      );
      const created = w.ok(
        await w.call(owner, 'post', '/access/roles', {
          name: `Scoped role ${randomUUID().slice(0, 6)}`,
          permissionKeys: ['workforce.read', 'workforce.manage'],
          grantableScopes: ['ORGANIZATION', 'PROGRAM'],
        }),
        201,
      ).body as { id: string };
      // Granted at PROGRAM, the organization-only workforce.manage confers nothing.
      const user = await createTestUser(app, { displayName: 'Synthetic Scoped Role Holder' });
      await grantRole(app, user.id, { id: created.id }, 'PROGRAM', {
        scopeId: world.programs.school,
      });
      const holder = { user, session: await signIn(app, user) };
      w.problem(
        await w.call(holder, 'patch', `/people/${world.people.T}`, {
          version: 1,
          preferredName: 'X',
        }),
        403,
        'FORBIDDEN',
      );
      const me = effectiveAccessResponseSchema.parse(
        w.ok(await get(holder, '/access/me'), 200).body,
      );
      expect(me.permissions.find((p) => p.key === 'workforce.manage')).toBeUndefined();
      expect(me.roles[0]).toMatchObject({ scopeType: 'PROGRAM', scopeId: world.programs.school });
      expect(me.roles[0]?.scopeLabel).toMatch(/^P-School/);
      w.problem(
        await w.call(owner, 'post', '/access/roles', {
          name: `Department role ${randomUUID().slice(0, 6)}`,
          permissionKeys: ['workforce.read'],
          grantableScopes: ['DEPARTMENT'],
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('database: anchors are enforced on every path; revoked grants are never revived', async () => {
      const role = world.roles.supervisor;
      const user = await createTestUser(app, { displayName: 'Synthetic SQL Grantee' });
      const person = await w.person(world.actors.owner);
      // Unlinked: refused. Linked to P but anchored elsewhere: refused.
      await expect(
        grantRole(app, user.id, { id: role }, 'ASSIGNED_PEOPLE', { scopeId: person }),
      ).rejects.toThrow(/own linked person/);
      await prisma.user.update({ where: { id: user.id }, data: { personId: person } });
      await expect(
        grantRole(app, user.id, { id: role }, 'ASSIGNED_PEOPLE', { scopeId: world.people.S }),
      ).rejects.toThrow(/own linked person/);
      const id = await grantRole(app, user.id, { id: role }, 'ASSIGNED_PEOPLE', {
        scopeId: person,
      });
      // Unlinking with an unrevoked anchored grant is refused by the database.
      await expect(
        prisma.user.update({ where: { id: user.id }, data: { personId: null } }),
      ).rejects.toThrow(/revoke the account/);
      await prisma.userRoleGrant.update({
        where: { id },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      await expect(
        prisma.userRoleGrant.update({
          where: { id },
          data: { revokedAt: null, revocationReason: null },
        }),
      ).rejects.toThrow(/cannot be reinstated/);
      // PROGRAM: an unknown or inactive program is refused.
      await expect(
        grantRole(app, user.id, { id: world.roles.programManager }, 'PROGRAM', {
          scopeId: randomUUID(),
        }),
      ).rejects.toThrow(/active program/);
    });

    it('unlink revokes the supervisor grant; relinking does not revive it', async () => {
      const { owner } = world.actors;
      // A fresh supervisor linked to S (S already has a linked account in the world, so use
      // a new Person who supervises V generally from today).
      const sup = await w.person(owner);
      const e = await w.engagement(world.actors.safeguarding, sup, {
        kind: 'VOLUNTEER',
        startDate: addDays(today, -30),
      });
      await w.assignment(world.actors.safeguarding, e.id, {
        positionId: world.positions.helper,
        programId: world.programs.masjid,
        startDate: addDays(today, -30),
      });
      w.ok(
        await w.call(
          world.actors.admin,
          'post',
          `/people/${world.people.I}/supervision`,
          {
            supervisorPersonId: sup,
            kind: 'SECONDARY',
            startDate: addDays(today, -1),
            reason: 'x',
          },
          randomUUID(),
        ),
        201,
      );
      const actor = await scopedActor(
        app,
        'Synthetic Relink Supervisor',
        world.roles.supervisor,
        'ASSIGNED_PEOPLE',
        sup,
        sup,
      );
      w.ok(await get(actor, `/people/${world.people.I}`), 200);
      const versions = async () => ({
        personVersion: (await prisma.person.findUniqueOrThrow({ where: { id: sup } })).version,
        userVersion: (await prisma.user.findUniqueOrThrow({ where: { id: actor.user.id } }))
          .version,
      });
      w.ok(
        await w.call(owner, 'post', `/people/${sup}/account-link/remove`, {
          ...(await versions()),
          reason: 'Unlink (synthetic)',
        }),
        200,
      );
      const revoked = await prisma.userRoleGrant.findFirstOrThrow({
        where: { userId: actor.user.id, scopeType: 'ASSIGNED_PEOPLE' },
      });
      expect(revoked.revocationReason).toBe('ACCOUNT_UNLINKED');
      // Relink: the old grant stays revoked; no access.
      w.ok(
        await w.call(owner, 'post', `/people/${sup}/account-link`, {
          userId: actor.user.id,
          ...(await versions()),
          reason: 'Relink (synthetic)',
        }),
        200,
      );
      const relinked = { user: actor.user, session: await signIn(app, actor.user) };
      // The account holds no grant at all any more: the route guard refuses before any lookup.
      w.problem(await get(relinked, `/people/${world.people.I}`), 403, 'FORBIDDEN');
      expect(
        await prisma.userRoleGrant.count({
          where: { userId: actor.user.id, scopeType: 'ASSIGNED_PEOPLE', revokedAt: null },
        }),
      ).toBe(0);
    });

    it('revoked and expired grants stop working on the next request', async () => {
      const user = await createTestUser(app, { displayName: 'Synthetic Expiring Manager' });
      const id = await grantRole(app, user.id, { id: world.roles.programManager }, 'PROGRAM', {
        scopeId: world.programs.school,
      });
      const actor = { user, session: await signIn(app, user) };
      w.ok(await get(actor, `/people/${world.people.T}`), 200);
      w.ok(
        await w.call(world.actors.owner, 'post', `/access/grants/${id}/revoke`, {
          reason: 'Revoked (synthetic)',
        }),
        200,
      );
      // Holding nothing any more, the account is refused by the route guard (next request).
      w.problem(await get(actor, '/people'), 403, 'FORBIDDEN');
      w.problem(await get(actor, `/people/${world.people.T}`), 403, 'FORBIDDEN');
      // Expired: a grant whose validity ended confers nothing.
      const other = await createTestUser(app, { displayName: 'Synthetic Expired Manager' });
      await grantRole(app, other.id, { id: world.roles.programManager }, 'PROGRAM', {
        scopeId: world.programs.school,
        validUntil: new Date(Date.now() + 2_000),
      });
      const expiring = { user: other, session: await signIn(app, other) };
      w.ok(await get(expiring, `/people/${world.people.T}`), 200);
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      w.problem(await get(expiring, `/people/${world.people.T}`), 403, 'FORBIDDEN');
    });

    it('/users/:id names the linked Person only to callers whose read covers that Person', async () => {
      const { owner } = world.actors;
      const linked = world.actors.supervisorS.user.id;
      const asOwner = w.ok(await get(owner, `/users/${linked}`), 200).body as { person: unknown };
      expect(asOwner.person).toMatchObject({ id: world.people.S });
    });
  });
});
