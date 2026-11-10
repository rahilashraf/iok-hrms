import type { INestApplication } from '@nestjs/common';
import { occurrenceListResponseSchema, templateListResponseSchema } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.1A: scheduling authorization (ARCHITECTURE §8.1, PERMISSIONS-AND-SCOPES
 * §3–§5) over the deterministic synthetic world of TEST-AND-ACCEPTANCE-PLAN §2.
 *
 * - The role/scope matrix: organization, program and supervised-assignment reach; read-only
 *   readers; Payroll (S25: no schedule access); SELF grants (ignored on /schedules); age
 *   protection; ended (P22) and upcoming assignments; cross-program refusal.
 * - Schedule parity: every list agrees with single reads for every actor.
 * - Writes: hidden = 404, visible but not manageable = 403 (audited), the B13-4 dependency rule
 *   (schedules.manage needs schedules.read and workforce.read), self-prepared drafts (S39) and
 *   the started-duty exception reserved to organization scope (S24).
 */
describe('scheduling authorization (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let w: ScopedWorld;
  const today = torontoToday();
  const from = addDays(today, -10);
  const to = addDays(today, 30);
  /** One duty per assignment of the world (owner-created). */
  const duties: Record<string, string> = {};
  let started: string;

  // Actors specific to scheduling.
  let schoolScheduler: Actor; // PROGRAM school: schedules.read + manage + workforce.read
  let weekendReader: Actor; // PROGRAM weekend: schedules.read only
  let supervisorReader: Actor; // ASSIGNED_PEOPLE anchored on S: schedules.read + workforce.read
  let mixed: Actor; // ORGANIZATION schedules.read; PROGRAM school manage + workforce.read
  let manageWithoutDeps: Actor; // ORGANIZATION schedules.manage only (B13-4: confers nothing)
  let orgScheduler: Actor; // ORGANIZATION schedules.* + workforce.read (no minors)
  let employee: Actor; // EMPLOYEE (SELF schedules.read), unlinked
  let selfScheduler: Actor; // linked to T; PROGRAM school scheduler
  let schedulerRole: string;

  /** Every visible duty in the range: all pages (other suites share the database). */
  const list = async (actor: Actor, extra = ''): Promise<string[] | number> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await s.call(
        actor,
        'get',
        `/schedules/occurrences?from=${from}&to=${to}&limit=500${extra}${cursor ? `&cursor=${cursor}` : ''}`,
      );
      if (res.status !== 200) return res.status;
      const page = occurrenceListResponseSchema.parse(res.body);
      ids.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  };

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    w = await buildScopedWorld(app, today);
    const { owner } = w.actors;

    const scheduler = (schedulerRole = await customRole(
      app,
      'Program Scheduler',
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      ['PROGRAM'],
    ));
    const reader = await customRole(
      app,
      'Program Schedule Reader',
      ['schedules.read'],
      ['PROGRAM'],
    );
    const supervising = await customRole(
      app,
      'Supervisor Schedule Reader',
      ['schedules.read', 'workforce.read'],
      ['ASSIGNED_PEOPLE'],
    );
    schoolScheduler = await scopedActor(
      app,
      'Synthetic School Scheduler',
      scheduler,
      'PROGRAM',
      w.programs.school,
    );
    weekendReader = await scopedActor(
      app,
      'Synthetic Weekend Reader',
      reader,
      'PROGRAM',
      w.programs.weekend,
    );
    // S's own account (linked to S) additionally reads the schedules of those S supervises.
    supervisorReader = w.actors.supervisorS;
    await grantRole(app, supervisorReader.user.id, { id: supervising }, 'ASSIGNED_PEOPLE', {
      scopeId: w.people.S,
    });
    mixed = await actorWithPermissions(app, ['schedules.read'], 'Synthetic Mixed Reader');
    await grantRole(app, mixed.user.id, { id: scheduler }, 'PROGRAM', {
      scopeId: w.programs.school,
    });
    manageWithoutDeps = await actorWithPermissions(
      app,
      ['schedules.manage'],
      'Synthetic Manager Without Dependencies',
    );
    orgScheduler = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      'Synthetic Organization Scheduler',
    );
    employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
    selfScheduler = await scopedActor(
      app,
      'Synthetic Teacher T Scheduler',
      scheduler,
      'PROGRAM',
      w.programs.school,
      w.people.T,
    );

    // One duty per assignment. X's assignment ended yesterday: its duty lies before the end.
    for (const [key, assignmentId] of Object.entries(w.assignments)) {
      const date =
        key === 'xSchool'
          ? addDays(today, -3)
          : key === 'fSchool'
            ? addDays(today, 12)
            : addDays(today, 2);
      duties[key] = (
        await s.duty(owner, {
          assignmentId,
          localDate: date,
          localStartTime: '09:00',
          localEndTime: '10:00',
          ...(key === 'xSchool' ? { backfill: true } : {}),
        })
      ).id;
    }
    started = (
      await s.duty(owner, {
        assignmentId: w.assignments.tSchool,
        localDate: addDays(today, -1),
        localStartTime: '09:00',
        localEndTime: '10:00',
        backfill: true,
      })
    ).id;
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  const visible = async (actor: Actor) => {
    const listed = await list(actor);
    if (typeof listed === 'number') return listed;
    return Object.entries(duties)
      .filter(([, id]) => listed.includes(id))
      .map(([k]) => k)
      .sort();
  };

  it('reaches duties through their assignment for each role and scope (matrix)', async () => {
    const all = Object.keys(w.assignments).sort();
    // OWNER: everything, minors included.
    expect(await visible(w.actors.owner)).toEqual(all);
    // ADMIN: organization-wide but without workforce.read_minors: the known minor M and the
    // person of unknown age U are protected.
    expect(await visible(w.actors.admin)).toEqual(
      all.filter((k) => !['mWeekend', 'uMasjid'].includes(k)),
    );
    // Organization scheduler without minors access: same as Admin.
    expect(await visible(orgScheduler)).toEqual(
      all.filter((k) => !['mWeekend', 'uMasjid'].includes(k)),
    );
    // PROGRAM school: current and upcoming School assignments; X's ended one is
    // organization-wide only (P22, S19).
    expect(await visible(schoolScheduler)).toEqual(['cSchool', 'fSchool', 'tSchool', 'tSupply']);
    // Readers without working access (schedules.manage + workforce.read) see published
    // revisions only; nothing is published before Batch 3.2, so they see no drafts at all,
    // whatever their reach (PROGRAM weekend; ASSIGNED_PEOPLE anchored on S).
    expect(await visible(weekendReader)).toEqual([]);
    expect(await visible(supervisorReader)).toEqual([]);
    // Payroll (S25): no schedule permission at all.
    expect(await list(w.actors.payroll)).toBe(403);
    // EMPLOYEE: SELF schedules.read is ignored here (own schedule is /me/schedule, 3.5).
    expect(await visible(employee)).toEqual([]);
    // Holding schedules.manage alone confers nothing (B13-4 fail-closed dependencies).
    expect(await list(manageWithoutDeps)).toBe(403);
  });

  it('agrees between lists and single reads for every actor (schedule parity)', async () => {
    const actors = [
      w.actors.owner,
      w.actors.admin,
      orgScheduler,
      schoolScheduler,
      weekendReader,
      supervisorReader,
      mixed,
      employee,
      w.actors.coordinatorC,
      w.actors.schoolManager,
    ];
    for (const actor of actors) {
      const listed = await list(actor);
      const single: string[] = [];
      for (const id of [...Object.values(duties), started]) {
        const res = await s.call(actor, 'get', `/schedules/occurrences/${id}`);
        expect([200, 403, 404]).toContain(res.status);
        if (res.status === 200) single.push(id);
        const revisions = await s.call(actor, 'get', `/schedules/occurrences/${id}/revisions`);
        expect(revisions.status).toBe(res.status);
      }
      if (typeof listed === 'number') {
        expect(single).toEqual([]);
      } else {
        // Other suites share the database: compare on this world's duties.
        const known = new Set([...Object.values(duties), started]);
        expect(listed.filter((id) => known.has(id)).sort()).toEqual(single.sort());
      }
    }
    // The Phase 2 program manager (no schedules permission) is refused at the route.
    expect(await list(w.actors.schoolManager)).toBe(403);
  });

  it('filters lists by program, person and assignment without widening reach', async () => {
    const byProgram = await list(schoolScheduler, `&programId=${w.programs.weekend}`);
    expect(byProgram).toEqual([]);
    const byPerson = await list(weekendReader, `&personId=${w.people.M}`);
    expect(byPerson).toEqual([]);
    const byAssignment = await list(w.actors.owner, `&assignmentId=${w.assignments.tSchool}`);
    expect(new Set(byAssignment as string[])).toEqual(new Set([duties.tSchool, started]));
  });

  it('shows templates with the same reach', async () => {
    const t = await s.template(w.actors.owner, {
      assignmentId: w.assignments.mWeekend,
      weekdays: [6],
      startDate: addDays(today, 1),
      localStartTime: '10:00',
      localEndTime: '12:00',
    });
    const seen = async (actor: Actor) =>
      templateListResponseSchema
        .parse(s.ok(await s.call(actor, 'get', '/schedules/templates'), 200).body)
        .items.map((x) => x.id);
    expect(await seen(w.actors.owner)).toContain(t.template.id);
    // Templates are for managers (PERMISSIONS-AND-SCOPES §1): read-only reach shows none.
    expect(await seen(weekendReader)).toEqual([]);
    expect(await seen(supervisorReader)).toEqual([]);
    // Admin manages organization-wide but is not age-protection cleared: the minor is hidden.
    expect(await seen(w.actors.admin)).not.toContain(t.template.id);
    const school = await s.template(w.actors.owner, {
      assignmentId: w.assignments.cSchool,
      weekdays: [7],
      startDate: addDays(today, 1),
      localStartTime: '10:00',
      localEndTime: '12:00',
    });
    expect(await seen(schoolScheduler)).toContain(school.template.id);
    expect(await seen(schoolScheduler)).not.toContain(t.template.id);
    s.problem(
      await s.call(weekendReader, 'get', `/schedules/templates/${t.template.id}`),
      404,
      'NOT_FOUND',
    );
  });

  describe('writes', () => {
    it('refuses hidden assignments with 404 and visible but unmanageable ones with 403', async () => {
      // Cross-program: the School scheduler cannot even see Weekend assignments.
      s.problem(
        await s.call(schoolScheduler, 'post', '/schedules/occurrences', {
          assignmentId: w.assignments.tWeekend,
          localDate: addDays(today, 4),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'cross-program',
        }),
        404,
        'NOT_FOUND',
      );
      s.problem(
        await s.call(schoolScheduler, 'patch', `/schedules/occurrences/${duties.tWeekend}`, {
          version: 1,
          label: 'x',
          reason: 'cross-program',
        }),
        404,
        'NOT_FOUND',
      );
      // Visible (organization read) but only School is manageable: 403, audited.
      const before = await prisma.auditEvent.count({
        where: { actorUserId: mixed.user.id, action: 'access.denied' },
      });
      s.problem(
        await s.call(mixed, 'post', '/schedules/occurrences', {
          assignmentId: w.assignments.tWeekend,
          localDate: addDays(today, 4),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'not manageable',
        }),
        403,
        'FORBIDDEN',
      );
      expect(
        await prisma.auditEvent.count({
          where: { actorUserId: mixed.user.id, action: 'access.denied' },
        }),
      ).toBe(before + 1);
      // ... and School is.
      await s.duty(mixed, {
        assignmentId: w.assignments.cSchool,
        localDate: addDays(today, 4),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      // Read-only and Payroll are refused at the route; Admin cannot schedule a minor.
      for (const actor of [weekendReader, w.actors.payroll, employee, manageWithoutDeps]) {
        s.problem(
          await s.call(actor, 'post', '/schedules/occurrences', {
            assignmentId: w.assignments.vWeekend,
            localDate: addDays(today, 4),
            localStartTime: '09:00',
            localEndTime: '10:00',
            reason: 'no permission',
          }),
          403,
          'FORBIDDEN',
        );
      }
      s.problem(
        await s.call(w.actors.admin, 'post', '/schedules/occurrences', {
          assignmentId: w.assignments.mWeekend,
          localDate: addDays(today, 4),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'minor',
        }),
        404,
        'NOT_FOUND',
      );
      // An unknown id is indistinguishable from a hidden one.
      s.problem(
        await s.call(
          schoolScheduler,
          'post',
          '/schedules/occurrences/00000000-0000-7000-8000-000000000000/cancel',
          {
            reasonCategory: 'SCHEDULE_CHANGE',
            version: 1,
            reason: 'missing',
          },
        ),
        404,
        'NOT_FOUND',
      );
    });

    it('refuses scheduling an ended assignment for program scope and a cancelled one for all', async () => {
      s.problem(
        await s.call(schoolScheduler, 'post', '/schedules/occurrences', {
          assignmentId: w.assignments.xSchool,
          localDate: addDays(today, -5),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'ended',
        }),
        404,
        'NOT_FOUND',
      );
      // The owner may still record history within the ended assignment's dates, not after.
      s.problem(
        await s.call(w.actors.owner, 'post', '/schedules/occurrences', {
          assignmentId: w.assignments.xSchool,
          localDate: today,
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'after the end',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('marks drafts of one’s own assignment as self-prepared (S39)', async () => {
      const own = await s.duty(selfScheduler, {
        assignmentId: w.assignments.tSchool,
        localDate: addDays(today, 6),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      expect(own.selfPrepared).toBe(true);
      const other = await s.duty(selfScheduler, {
        assignmentId: w.assignments.cSchool,
        localDate: addDays(today, 6),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      expect(other.selfPrepared).toBe(false);
      // An edit by someone else keeps the history: the new revision is not self-prepared.
      const edited = s.ok(
        await s.call(schoolScheduler, 'patch', `/schedules/occurrences/${own.id}`, {
          version: own.version,
          label: 'Reviewed',
          reason: 'Synthetic review',
        }),
        200,
      ).body as { selfPrepared: boolean };
      expect(edited.selfPrepared).toBe(false);
      const t = await s.template(selfScheduler, {
        assignmentId: w.assignments.tSupply,
        weekdays: [2],
        startDate: addDays(today, 1),
        localStartTime: '13:00',
        localEndTime: '14:00',
      });
      expect(t.template.selfPrepared).toBe(true);
    });

    it('reserves started-duty exceptions to organization scope (S24)', async () => {
      const version = await s.version('occurrence', started);
      s.problem(
        await s.call(schoolScheduler, 'patch', `/schedules/occurrences/${started}`, {
          version,
          localEndTime: '09:30',
          exception: true,
          reason: 'program exception',
        }),
        403,
        'FORBIDDEN',
      );
      s.ok(
        await s.call(orgScheduler, 'patch', `/schedules/occurrences/${started}`, {
          version,
          localEndTime: '09:30',
          exception: true,
          reason: 'organization exception',
        }),
        200,
      );
    });

    it('refuses writes to a minor without age-protection access, even organization-wide', async () => {
      s.problem(
        await s.call(orgScheduler, 'post', `/schedules/occurrences/${duties.mWeekend}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: 1,
          reason: 'minor',
        }),
        404,
        'NOT_FOUND',
      );
      // Safeguarding with schedule access sees and manages the minor's duty.
      const safeguardingScheduler = await actorWithPermissions(
        app,
        ['schedules.read', 'schedules.manage', 'workforce.read', 'workforce.read_minors'],
        'Synthetic Safeguarding Scheduler',
      );
      s.ok(
        await s.call(safeguardingScheduler, 'get', `/schedules/occurrences/${duties.mWeekend}`),
        200,
      );
    });
  });
  describe('security review fixes (M1, M2, L1, L3)', () => {
    it('M1: moving a future duty into the past is an exception (program scope refused)', async () => {
      // The duty must not have started when created and is then moved to 00:00 the same day
      // (already past). A fixed 23:00 start failed when the suite ran in the 23:00 hour
      // (Toronto); the start now follows the clock, waiting past midnight in the last minutes.
      const torontoMinutes = () => {
        const [h, m] = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'America/Toronto',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        })
          .format(new Date())
          .split(':')
          .map(Number);
        return (h as number) * 60 + (m as number);
      };
      const hhmm = (min: number) =>
        `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
      if (torontoMinutes() >= 23 * 60 + 55) {
        await new Promise((r) => setTimeout(r, (24 * 60 + 1 - torontoMinutes()) * 60_000));
      }
      const start = Math.max(23 * 60, torontoMinutes() + 2);
      const soon = await s.duty(w.actors.owner, {
        assignmentId: w.assignments.cSchool,
        localDate: torontoToday(),
        localStartTime: hhmm(start),
        localEndTime: hhmm(Math.min(start + 30, 23 * 60 + 59)),
      });
      s.problem(
        await s.call(schoolScheduler, 'patch', `/schedules/occurrences/${soon.id}`, {
          version: soon.version,
          localStartTime: '00:00',
          reason: 'Synthetic move into the past',
        }),
        409,
        'OCCURRENCE_STARTED',
      );
      s.problem(
        await s.call(schoolScheduler, 'patch', `/schedules/occurrences/${soon.id}`, {
          version: soon.version,
          localStartTime: '00:00',
          exception: true,
          reason: 'Synthetic move into the past',
        }),
        403,
        'FORBIDDEN',
      );
      const moved = s.ok(
        await s.call(orgScheduler, 'patch', `/schedules/occurrences/${soon.id}`, {
          version: soon.version,
          localStartTime: '00:00',
          exception: true,
          reason: 'Synthetic recorded correction',
        }),
        200,
      ).body as { revision: number };
      const rev = await prisma.shiftOccurrenceRevision.findUniqueOrThrow({
        where: { occurrenceId_revision: { occurrenceId: soon.id, revision: moved.revision } },
      });
      expect(rev.changeReason).toBe('EXCEPTION');
    }, 600_000);

    it('M2: nobody records an exception for their own started duty', async () => {
      const own = await actorWithPermissions(
        app,
        ['schedules.read', 'schedules.manage', 'workforce.read'],
        'Synthetic Organization Scheduler V',
      );
      await prisma.user.update({ where: { id: own.user.id }, data: { personId: w.people.V } });
      const past = await s.duty(w.actors.owner, {
        assignmentId: w.assignments.vMasjid,
        localDate: addDays(today, -2),
        localStartTime: '09:00',
        localEndTime: '10:00',
        backfill: true,
      });
      for (const [method, path, body] of [
        ['patch', `/schedules/occurrences/${past.id}`, { localEndTime: '09:30' }],
        ['post', `/schedules/occurrences/${past.id}/cancel`, { reasonCategory: 'OTHER' }],
      ] as const) {
        s.problem(
          await s.call(own, method, path, {
            version: past.version,
            exception: true,
            reason: 'Synthetic own correction',
            ...body,
          }),
          403,
          'FORBIDDEN',
        );
      }
      expect(
        await prisma.auditEvent.count({
          where: { actorUserId: own.user.id, action: 'access.denied' },
        }),
      ).toBe(2);
    });

    it('L1: a transfer never hands schedule history to the new program', async () => {
      const weekendScheduler = await scopedActor(
        app,
        'Synthetic Weekend Scheduler',
        schedulerRole,
        'PROGRAM',
        w.programs.weekend,
      );
      const person = await s.person(w.actors.owner);
      const e = await s.engagement(w.actors.owner, person, {
        kind: 'VOLUNTEER',
        startDate: addDays(today, -30),
      });
      const asg = await s.assignment(w.actors.owner, e.id, {
        positionId: w.positions.helper,
        programId: w.programs.school,
        startDate: addDays(today, -30),
      });
      const duty = await s.duty(w.actors.owner, {
        assignmentId: asg.id,
        localDate: addDays(today, 3),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      s.ok(
        await s.call(w.actors.owner, 'post', `/schedules/occurrences/${duty.id}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: duty.version,
          reason: 'Synthetic cancellation',
        }),
        200,
      );
      s.ok(await s.call(schoolScheduler, 'get', `/schedules/occurrences/${duty.id}`), 200);
      s.ok(
        await s.call(w.actors.owner, 'patch', `/assignments/${asg.id}`, {
          version: (await prisma.assignment.findUniqueOrThrow({ where: { id: asg.id } })).version,
          programId: w.programs.weekend,
          reason: 'Synthetic transfer',
        }),
        200,
      );
      for (const actor of [weekendScheduler, schoolScheduler]) {
        s.problem(
          await s.call(actor, 'get', `/schedules/occurrences/${duty.id}`),
          404,
          'NOT_FOUND',
        );
      }
      s.ok(await s.call(orgScheduler, 'get', `/schedules/occurrences/${duty.id}`), 200);
    });

    it('L3: a well-formed but impossible cursor is a 400, not a 500', async () => {
      for (const raw of [
        '2026-13-45|2026-01-01T00:00:00.000Z|0193c000-0000-7000-8000-000000000001',
        '2026-01-01|2026-01-01T99:99:99.000Z|0193c000-0000-7000-8000-000000000001',
        '2026-01-01|2026-01-01T00:00:00.000Z|------------------------------------',
      ]) {
        const cursor = Buffer.from(raw).toString('base64url');
        s.problem(
          await s.call(
            w.actors.owner,
            'get',
            `/schedules/occurrences?from=${today}&to=${today}&cursor=${cursor}`,
          ),
          400,
          'VALIDATION_FAILED',
        );
      }
    });
  });
  it("D5: backfills are organization-scope only and never of one's own assignment", async () => {
    const past = {
      localDate: addDays(today, -4),
      localStartTime: '09:00',
      localEndTime: '10:00',
      backfill: true,
      reason: 'Synthetic history',
    };
    s.problem(
      await s.call(schoolScheduler, 'post', '/schedules/occurrences', {
        assignmentId: w.assignments.cSchool,
        ...past,
      }),
      403,
      'FORBIDDEN',
    );
    const own = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'workforce.read'],
      'Synthetic Organization Scheduler S',
    );
    await prisma.user.update({ where: { id: own.user.id }, data: { personId: w.people.I } });
    s.problem(
      await s.call(own, 'post', '/schedules/occurrences/bulk', {
        assignmentId: w.assignments.iMasjid,
        items: [{ localDate: past.localDate, localStartTime: '09:00', localEndTime: '10:00' }],
        backfill: true,
        reason: 'Synthetic own history',
      }),
      403,
      'FORBIDDEN',
    );
    const denied = await prisma.auditEvent.findMany({
      where: {
        actorUserId: { in: [schoolScheduler.user.id, own.user.id] },
        action: 'access.denied',
      },
    });
    const where = denied.map((d) => (d.details as { where?: string }).where);
    expect(where).toContain('schedule:backfill');
    expect(where).toContain('schedule:own_backfill');
    await s.duty(orgScheduler, { assignmentId: w.assignments.cSchool, ...past });
  });
});
