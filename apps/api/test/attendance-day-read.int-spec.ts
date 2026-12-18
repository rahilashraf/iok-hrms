import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AttendanceDayView,
  attendanceExceptionItemSchema,
  attendanceExceptionListSchema,
  attendanceApprovalListSchema,
  attendanceCorrectionRequestSchema,
  attendanceDayListSchema,
  attendanceDayViewSchema,
  type AttendancePolicyRules,
  type AttendanceTimesheet,
  attendanceTimesheetListSchema,
  attendanceTimesheetSchema,
  myAttendanceCorrectionListSchema,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  manualAttendanceEventResponseSchema,
} from '@iok/contracts';
import { AccessMutations } from '../src/access/access-mutation.js';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { AttendanceReadService } from '../src/attendance-read/attendance-read.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connect } from './support/schedule-sql.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * Phase 4, Batch 4.5A: the full attendance derivation (ARCHITECTURE §5, §7; OPEN-DECISIONS §0i,
 * Q2–Q11; P4-D13, D14, D15, D27, D29, D33). Real API (manual and kiosk evidence), real Phase 3
 * scheduling, coverage, overlap authorizations and publication, the real recompute consumer, a
 * PostgreSQL scratch database and synthetic data only.
 *
 * The clock starts at 2027-06-01 12:00 Toronto (EDT); policies take effect the next day. Each
 * scenario uses its own Person and a fresh later date, then moves the clock forward past the
 * evidence it records (manual entries are past instants).
 */
describe('attendance day reads (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let jobs: AttendanceJobsService;
  let owner: Actor;
  let locationId: string;
  let position: string;
  const programs: Record<'school' | 'hifdh' | 'hifdhPaid' | 'graced' | 'masjid', string> = {
    school: '',
    hifdh: '',
    hifdhPaid: '',
    graced: '',
    masjid: '',
  };
  let k: TestKiosk;
  let holder: pg.Client;
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  const MIN = 60_000;
  const H = 60 * MIN;
  const at = (date: string, hhmm: string, offset = '-04:00') =>
    Date.parse(`${date}T${hhmm}:00.000${offset}`);
  let day = 8;
  const today = () =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(clock.now());
  const nextDay = () => {
    while (d(day) <= today()) day++;
    return d(day++);
  };

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };
  const timed = (
    classification: 'PAID' | 'UNPAID',
    grace: number | null = null,
  ): AttendancePolicyRules => ({
    ...base,
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: grace,
      graceEarlyDepartureMinutes: grace,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  });
  /** The organization default: NONE, whole-session rules only, no break classification (Q5). */
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL'],
    kioskActions: [],
    session: {
      maxSessionMinutes: 960,
      longSessionMinutes: 900,
      requiredBreaks: [{ afterMinutes: 360, minUnpaidMinutes: 30 }],
    },
  } satisfies AttendancePolicyRules;
  const presenceRules = {
    ...base,
    recordingMethods: ['KIOSK'],
    kioskActions: ['PRESENCE'],
    presence: {
      windowBeforeMinutes: 30,
      windowAfterMinutes: 60,
      outsideWindow: 'FLAG',
      unscheduled: 'FLAG',
      notConfirmedException: true,
    },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => t.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    if (res.status !== status)
      throw new Error(`expected ${status}, got ${res.status}: ${res.text.slice(0, 600)}`);
    return parse(res.body);
  };
  let ownerSignedInAt = 0;
  async function freshOwner(): Promise<void> {
    if (clock.now().getTime() - ownerSignedInAt < 10 * MIN) return;
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    ownerSignedInAt = clock.now().getTime();
  }
  function moveTo(instant: number): void {
    const delta = instant - clock.now().getTime();
    if (delta > 0) clock.advance(delta);
  }

  async function policy(mode: 'TIMED' | 'PRESENCE' | 'NONE', rules: AttendancePolicyRules) {
    return ok(
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Derivation ${mode} ${t.letters()}`,
          reason: 'Synthetic test policy',
          revision: { mode, rules, effectiveFrom: d(1) },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    ).id;
  }
  async function bind(policyId: string, level: string, targetId?: string) {
    ok(
      await call(owner)(
        'post',
        '/attendance/policy-bindings',
        {
          policyId,
          level,
          ...(targetId ? { targetId } : {}),
          effectiveFrom: d(1),
          reason: 'Synthetic',
        },
        randomUUID(),
      ),
      201,
      (v) => v,
    );
  }

  interface Member {
    readonly id: string;
    readonly a: Partial<Record<keyof typeof programs, string>>;
    readonly cred?: { number: string; pin: string };
  }
  async function member(
    list: (keyof typeof programs)[],
    opts: { pin?: boolean; workLocationId?: string } = {},
  ): Promise<Member> {
    await freshOwner();
    const id = await t.person(owner, 'KNOWN_ADULT');
    const eng = await t.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
    const a: Member['a'] = {};
    for (const p of list) {
      a[p] = (
        await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs[p],
          startDate: d(-60),
          ...(opts.workLocationId ? { workLocationId: opts.workLocationId } : {}),
        })
      ).id;
    }
    if (!opts.pin) return { id, a };
    const identity = ok(
      await call(owner)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }),
      200,
      (v) => attendanceIdentitySchema.parse(v),
    );
    const issued = ok(
      await call(owner)(
        'post',
        `/attendance/identities/${id}/pin`,
        { reason: 'Synthetic' },
        randomUUID(),
      ),
      200,
      (v) => issuePinResponseSchema.parse(v),
    );
    return { id, a, cred: { number: identity.attendanceNumber as string, pin: issued.pin } };
  }
  async function duty(
    assignmentId: string,
    date: string,
    from: string,
    to: string,
    extra: Record<string, unknown> = {},
  ) {
    await freshOwner();
    return t.duty(owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      label: 'Synthetic duty',
      ...extra,
    });
  }
  async function publish(programId: string, date: string, to = date) {
    await freshOwner();
    const body = await withPreviewToken(t, owner, ackAttendance({ programId, from: date, to }));
    ok(await call(owner)('post', '/schedules/publications', body, randomUUID()), 201, (v) => v);
  }
  async function authorize(m: Member, a: string, b: string): Promise<string> {
    await freshOwner();
    return ok(
      await call(owner)('post', '/schedules/overlap-authorizations', {
        personId: m.id,
        assignmentAId: a,
        assignmentBId: b,
        kind: 'STANDING',
        compatibilityStatement: 'Synthetic: the duties share one classroom.',
        reason: 'Synthetic overlap approval',
      }),
      201,
      (v) => v as { id: string },
    ).id;
  }
  async function manual(personId: string, type: string, instant: number) {
    await freshOwner();
    return ok(
      await call(owner)(
        'post',
        '/attendance/events',
        { personId, type, occurredAt: new Date(instant).toISOString(), reason: 'Synthetic reason' },
        randomUUID(),
      ),
      201,
      (v) => manualAttendanceEventResponseSchema.parse(v),
    );
  }
  /** One closed session (with optional breaks) recorded as manual evidence. */
  async function session(
    personId: string,
    from: number,
    to: number,
    breaks: [number, number][] = [],
  ) {
    moveTo(to + MIN);
    await manual(personId, 'CLOCK_IN', from);
    for (const [s, e] of breaks) {
      await manual(personId, 'BREAK_START', s);
      await manual(personId, 'BREAK_END', e);
    }
    await manual(personId, 'CLOCK_OUT', to);
  }
  async function drain(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const r = await jobs.recompute.run();
      if ((r.details?.claimed ?? 0) === 0) return;
    }
  }
  /** School 08:30–15:30 and Hifdh 11:00–13:00, both published, overlap authorized. */
  async function schoolHifdh(hifdh: 'hifdh' | 'hifdhPaid' = 'hifdh') {
    const m = await member(['school', hifdh]);
    const date = nextDay();
    const auth = await authorize(m, m.a.school!, m.a[hifdh]!);
    const school = await duty(m.a.school!, date, '08:30', '15:30');
    const hif = await duty(m.a[hifdh]!, date, '11:00', '13:00');
    await publish(programs.school, date);
    await publish(programs[hifdh], date);
    return { m, date, auth, school, hif };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('dayread');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    jobs = app.get(AttendanceJobsService);
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    ownerSignedInAt = clock.now().getTime();
    locationId = await t.location(owner);
    position = await t.position(owner, `Synthetic Teacher ${t.letters()}`);
    for (const p of Object.keys(programs) as (keyof typeof programs)[]) {
      programs[p] = await t.program(owner, `Synthetic ${p} ${t.letters()}`);
    }
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    await bind(await policy('TIMED', timed('UNPAID')), 'PROGRAM', programs.school);
    await bind(await policy('TIMED', timed('UNPAID')), 'PROGRAM', programs.hifdh);
    await bind(await policy('TIMED', timed('PAID')), 'PROGRAM', programs.hifdhPaid);
    await bind(await policy('TIMED', timed('UNPAID', 5)), 'PROGRAM', programs.graced);
    await bind(await policy('PRESENCE', presenceRules), 'PROGRAM', programs.masjid);
    clock.advance(2 * 86_400_000);
    await freshOwner();
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Derivation kiosk ${t.letters()}`,
          workLocationId: locationId,
          permittedActions: ['CLOCK', 'BREAK', 'PRESENCE'],
        },
        randomUUID(),
      ),
      201,
      (v) => createKioskDeviceResponseSchema.parse(v),
    );
    const key = await newKioskKey();
    const res = await enrollRequest(app, created.enrollmentCode, key, {
      'x-forwarded-for': '198.51.100.77',
    });
    expect(res.status).toBe(200);
    k = new TestKiosk(app, created.device.id, key, 1);
    k.tick = () => clock.advance(1);
    holder = await connect(scratch.url);
  }, 300_000);

  afterEach(async () => {
    await holder?.query('ROLLBACK');
  });

  afterAll(async () => {
    await holder?.end();
    if (prisma) {
      const violations = await prisma.$queryRaw<
        unknown[]
      >`SELECT * FROM attendance_invariant_violations`;
      expect(violations).toEqual([]);
    }
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  // Batch 4.5B-2: attendance day reads
  // =============================================================================================
  let readerRole: string;
  let minorsReaderRole: string;
  let schoolReader: Actor;
  let hifdhReader: Actor;
  let orgReader: Actor;
  let orgMinors: Actor;
  let payroll: Actor;
  let noRead: Actor;

  beforeAll(async () => {
    readerRole = await customRole(
      app,
      'Attendance reader',
      ['attendance.read', 'workforce.read'],
      ['PROGRAM', 'ASSIGNED_PEOPLE'],
    );
    minorsReaderRole = await customRole(
      app,
      'Attendance reader (minors)',
      ['attendance.read', 'workforce.read', 'workforce.read_minors'],
      ['PROGRAM'],
    );
    schoolReader = await scopedActor(
      app,
      'Synthetic School Reader',
      readerRole,
      'PROGRAM',
      programs.school,
    );
    hifdhReader = await scopedActor(
      app,
      'Synthetic Hifdh Reader',
      readerRole,
      'PROGRAM',
      programs.hifdh,
    );
    orgReader = await actorWithPermissions(
      app,
      ['attendance.read', 'workforce.read'],
      'Synthetic Org Reader',
    );
    orgMinors = await actorWithPermissions(
      app,
      ['attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Synthetic Org Minors Reader',
    );
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    noRead = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Workforce Reader');
  }, 120_000);

  /** Every read signs the actor in again (sessions expire across the clock jumps). */
  const as = async (a: Actor): Promise<Actor> => ({
    user: a.user,
    session: await signIn(app, a.user),
  });
  const readDay = async (a: Actor, personId: string, date: string) =>
    call(await as(a))('get', `/attendance/people/${personId}/day?date=${date}`);
  const myDay = async (a: Actor, date: string) =>
    call(await as(a))('get', `/me/attendance/day?date=${date}`);
  const viewOf = (res: request.Response): AttendanceDayView =>
    ok(res, 200, (v) => attendanceDayViewSchema.parse(v));
  /** The privacy-relevant part of a problem body (instance and correlation ids differ per call). */
  const refusal = (res: request.Response) => {
    const b = res.body as Record<string, unknown>;
    return { status: res.status, type: b.type, title: b.title, code: b.code, detail: b.detail };
  };
  const linkTo = async (a: Actor, personId: string) =>
    prisma.$executeRaw`UPDATE users SET person_id = ${personId}::uuid WHERE id = ${a.user.id}::uuid`;
  const completeDay = (date: string) => moveTo(at(addDays(date, 1), '12:00'));

  describe('Batch 4.5B-2: FULL and CLIPPED views (Q10, OD-3)', () => {
    it('AT21/AT21b FULL (ORGANIZATION): unique 7 h, attributed 7 h + 2 h; scheduled 7 h unique, 9 h attributed; hash; current', async () => {
      const { m, date, auth } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const v = viewOf(await readDay(orgReader, m.id, date));
      expect(v.visibility).toBe('FULL');
      expect(v.totals).toMatchObject({
        physicalMs: 7 * H,
        netUniqueMs: 7 * H,
        uniqueScheduledMs: 7 * H,
        unscheduledMs: 0,
      });
      expect(
        Object.fromEntries(
          v.assignments.map((a) => [a.assignmentId, [a.attributedMs, a.attributedScheduledMs]]),
        ),
      ).toEqual({ [m.a.school!]: [7 * H, 7 * H], [m.a.hifdh!]: [2 * H, 2 * H] });
      expect(v.derivation).toMatchObject({ state: 'FULL', recomputePending: false, current: true });
      expect(v.derivation.personDayHash).toMatch(/^[0-9a-f]{64}$/);
      expect(v.allocations.flatMap((a) => a.overlapAuthorizationIds)).toContain(auth);
      expect(v.coveredSessionMs).toBeNull();
      expect(v.otherAssignmentsMs).toBeNull();
    });

    it('CLIPPED (PROGRAM): covered assignment only, no Person totals or hash, union-covered time; ids only when both sides covered', async () => {
      const { m, date } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const school = viewOf(await readDay(schoolReader, m.id, date));
      expect(school.visibility).toBe('CLIPPED');
      expect([school.totals, school.physical, school.derivation.personDayHash]).toEqual([
        null,
        null,
        null,
      ]);
      expect(school.assignments.map((a) => a.assignmentId)).toEqual([m.a.school]);
      expect(new Set(school.allocations.map((a) => a.assignmentId))).toEqual(new Set([m.a.school]));
      expect(school.allocations.flatMap((a) => a.overlapAuthorizationIds)).toEqual([]);
      expect(school.coveredSessionMs).toBe(7 * H);
      // Today is the attendance date: not a completed day, no aggregate.
      expect(school.otherAssignmentsMs).toBeNull();
      const hifdh = viewOf(await readDay(hifdhReader, m.id, date));
      expect(hifdh.coveredSessionMs).toBe(2 * H);
      // Completed day: the other program's time outside covered time, by union.
      completeDay(date);
      expect(viewOf(await readDay(schoolReader, m.id, date)).otherAssignmentsMs).toBe(0);
      expect(viewOf(await readDay(hifdhReader, m.id, date)).otherAssignmentsMs).toBe(5 * H);
    });

    it('a PROGRAM reader covering every known assignment still gets CLIPPED: no unscheduled pieces, exceptions or Person totals', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      await session(m.id, at(date, '08:00'), at(date, '13:00'));
      await drain();
      const full = viewOf(await readDay(orgReader, m.id, date));
      expect(full.totals?.unscheduledMs).toBe(2 * H);
      expect(full.exceptions.map((e) => e.type)).toContain('UNSCHEDULED_ATTENDANCE');
      const v = viewOf(await readDay(schoolReader, m.id, date));
      expect(v.visibility).toBe('CLIPPED');
      expect(v.allocations.map((a) => a.role)).toEqual(['ORIGINAL']);
      expect(v.exceptions.map((e) => e.type)).not.toContain('UNSCHEDULED_ATTENDANCE');
      expect(v.totals).toBeNull();
      // Sessions clipped to the covered piece (09:00–12:00), never the 08:00–13:00 session.
      expect(v.sessions.map((s) => [s.startAt, s.endAt])).toEqual([
        [new Date(at(date, '09:00')).toISOString(), new Date(at(date, '12:00')).toISOString()],
      ]);
      expect(v.coveredSessionMs).toBe(3 * H);
    });

    it('scheduled is not worked: a 7 h duty with one clocked hour gives 1 h covered time and 7 h scheduled', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '08:30', '15:30');
      await publish(programs.school, date);
      await session(m.id, at(date, '09:00'), at(date, '10:00'));
      await drain();
      const v = viewOf(await readDay(schoolReader, m.id, date));
      expect(v.coveredSessionMs).toBe(H);
      expect(v.assignments[0]).toMatchObject({ attributedMs: H, attributedScheduledMs: 7 * H });
    });
  });

  describe('Batch 4.5B-2: authorization and generic refusals', () => {
    it('identical 404 bodies for an unknown Person, an uncovered Person and a protected Person without read_minors', async () => {
      const hifdhOnly = await member(['hifdh']);
      const minor = await t.person(owner, 'KNOWN_MINOR');
      const date = nextDay();
      const unknown = refusal(await readDay(schoolReader, randomUUID(), date));
      const uncovered = refusal(await readDay(schoolReader, hifdhOnly.id, date));
      const protectedOne = refusal(await readDay(orgReader, minor, date));
      expect(unknown).toEqual({
        status: 404,
        type: unknown.type,
        title: unknown.title,
        code: 'NOT_FOUND',
        detail: 'No person with this ID.',
      });
      expect(uncovered).toEqual(unknown);
      expect(protectedOne).toEqual(unknown);
    });

    it('every 404 is decided in T1 before any attendance fact is read, and never reaches the audit transaction', async () => {
      const hifdhOnly = await member(['hifdh']);
      const minor = await t.person(owner, 'KNOWN_MINOR');
      const date = nextDay();
      const facts = vi.spyOn(
        AttendanceReadService.prototype as unknown as Record<string, () => unknown>,
        'loadFacts',
      );
      const t2 = vi.spyOn(AccessMutations.prototype, 'run');
      try {
        expect(refusal(await readDay(schoolReader, randomUUID(), date)).status).toBe(404);
        expect(refusal(await readDay(schoolReader, hifdhOnly.id, date)).status).toBe(404);
        // Protected without read_minors: refused by T1's own check, not only by T2's recheck.
        expect(refusal(await readDay(orgReader, minor, date)).status).toBe(404);
        expect(facts).not.toHaveBeenCalled();
        expect(t2).not.toHaveBeenCalled();
      } finally {
        facts.mockRestore();
        t2.mockRestore();
      }
    });

    it('403 without attendance.read anywhere (Payroll Staff, workforce-only), before any existence check', async () => {
      const m = await member(['school']);
      const date = nextDay();
      for (const a of [payroll, noRead]) {
        expect((await readDay(a, m.id, date)).status).toBe(403);
        expect((await readDay(a, randomUUID(), date)).status).toBe(403);
      }
    });

    it('SELF: own day FULL on both routes; another Person refused; unlinked 404', async () => {
      const m = await member(['school', 'hifdh']);
      const date = nextDay();
      await duty(m.a.school!, date, '08:30', '15:30');
      await publish(programs.school, date);
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
      expect(refusal(await myDay(employee, date))).toMatchObject({
        status: 404,
        detail: 'No person is linked to your account.',
      });
      await linkTo(employee, m.id);
      const mine = viewOf(await myDay(employee, date));
      expect(mine).toMatchObject({ personId: m.id, visibility: 'FULL' });
      expect(mine.totals?.physicalMs).toBe(7 * H);
      expect(viewOf(await readDay(employee, m.id, date)).visibility).toBe('FULL');
      const other = await member(['school']);
      expect((await readDay(employee, other.id, date)).status).toBe(403);
    });

    it('OD-1: an ended assignment stays readable for the dates it covered; an assignment starting later never covers', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '08:30', '10:30');
      await publish(programs.school, date);
      await session(m.id, at(date, '08:30'), at(date, '10:30'));
      await drain();
      await prisma.$executeRaw`UPDATE assignments SET end_date = ${date}::date WHERE id = ${m.a.school!}::uuid`;
      completeDay(addDays(date, 2));
      expect(viewOf(await readDay(schoolReader, m.id, date)).visibility).toBe('CLIPPED');
      // A later-starting assignment does not cover an earlier date.
      const later = await member(['school']);
      await prisma.$executeRaw`UPDATE assignments SET start_date = ${addDays(date, 1)}::date WHERE id = ${later.a.school!}::uuid`;
      expect(refusal(await readDay(schoolReader, later.id, date)).status).toBe(404);
    });

    it('OD-4/CANCELLED: a CANCELLED assignment never grants access', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE assignments DISABLE TRIGGER USER`);
        await tx.$executeRaw`UPDATE assignments SET status = 'CANCELLED', cancelled_at = now() WHERE id = ${m.a.school!}::uuid`;
        await tx.$executeRawUnsafe(`ALTER TABLE assignments ENABLE TRIGGER USER`);
      });
      expect(refusal(await readDay(schoolReader, m.id, date)).status).toBe(404);
      expect(viewOf(await readDay(orgReader, m.id, date)).visibility).toBe('FULL');
    });

    it('OD-5: a transfer day is not covered for PROGRAM readers of either program; ORGANIZATION reads it', async () => {
      const m = await member(['school']);
      const date = nextDay();
      moveTo(at(date, '12:00'));
      await freshOwner();
      const current = await prisma.assignment.findUniqueOrThrow({ where: { id: m.a.school! } });
      ok(
        await call(owner)('patch', `/assignments/${m.a.school!}`, {
          version: current.version,
          reason: 'Synthetic transfer',
          programId: programs.hifdh,
        }),
        200,
        (v) => v,
      );
      expect(refusal(await readDay(schoolReader, m.id, date)).status).toBe(404);
      expect(refusal(await readDay(hifdhReader, m.id, date)).status).toBe(404);
      expect(viewOf(await readDay(orgReader, m.id, date)).visibility).toBe('FULL');
      expect(viewOf(await readDay(hifdhReader, m.id, addDays(date, 1))).visibility).toBe('CLIPPED');
      // A reader of BOTH programs is not covered either: the context is not a single program.
      const bothReader = await scopedActor(
        app,
        'Synthetic Two-Program Reader',
        readerRole,
        'PROGRAM',
        programs.school,
      );
      await prisma.$executeRaw`
        INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from,
                                      valid_until, granted_at, granted_by_id)
        SELECT gen_random_uuid(), user_id, role_id, scope_type, ${programs.hifdh}::uuid, valid_from,
               valid_until, granted_at, granted_by_id
        FROM user_role_grants WHERE user_id = ${bothReader.user.id}::uuid AND scope_type = 'PROGRAM'`;
      expect(refusal(await readDay(bothReader, m.id, date)).status).toBe(404);
      expect(viewOf(await readDay(bothReader, m.id, addDays(date, -1))).visibility).toBe('CLIPPED');
      expect(viewOf(await readDay(bothReader, m.id, addDays(date, 1))).visibility).toBe('CLIPPED');
    });

    it('OD-2: supervision in effect on the date covers it; supervision begun after the date does not', async () => {
      const m = await member(['school']);
      const date = nextDay();
      const s = await member(['hifdh']);
      const supervisor = await scopedActor(
        app,
        'Synthetic Supervisor',
        readerRole,
        'ASSIGNED_PEOPLE',
        s.id,
        s.id,
      );
      await freshOwner();
      ok(
        await call(owner)(
          'post',
          `/assignments/${m.a.school!}/supervision`,
          { supervisorPersonId: s.id, kind: 'PRIMARY', startDate: addDays(date, 1) },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
      expect(refusal(await readDay(supervisor, m.id, date)).status).toBe(404);
      expect(viewOf(await readDay(supervisor, m.id, addDays(date, 1))).visibility).toBe('CLIPPED');
    });

    it('L3: an UNAUTHORIZED overlap with an uncovered assignment is not revealed (no status, no boundaries, no exception)', async () => {
      const { m, date, auth } = await schoolHifdh();
      moveTo(at(date, '07:00'));
      await freshOwner();
      const row = await prisma.overlapAuthorization.findUniqueOrThrow({ where: { id: auth } });
      ok(
        await call(owner)('post', `/schedules/overlap-authorizations/${auth}/revoke`, {
          version: row.version,
          reason: 'Synthetic revocation',
        }),
        200,
        (v) => v,
      );
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const full = viewOf(await readDay(orgReader, m.id, date));
      expect(full.exceptions.map((e) => e.type)).toContain('UNAUTHORIZED_OVERLAP');
      expect(full.allocations.map((a) => a.overlapStatus)).toContain('UNAUTHORIZED');
      const s = await member(['hifdh']);
      const supervisor = await scopedActor(
        app,
        'Synthetic Supervision-only Reader (unauthorized)',
        readerRole,
        'ASSIGNED_PEOPLE',
        s.id,
        s.id,
      );
      const supervise = async (assignmentId: string) => {
        await freshOwner();
        ok(
          await call(owner)(
            'post',
            `/assignments/${assignmentId}/supervision`,
            { supervisorPersonId: s.id, kind: 'PRIMARY', startDate: d(-30) },
            randomUUID(),
          ),
          201,
          (v) => v,
        );
      };
      await supervise(m.a.school!);
      const one = viewOf(await readDay(supervisor, m.id, date));
      expect(
        one.allocations.map((a) => [a.assignmentId, a.overlapStatus, a.startAt, a.endAt]),
      ).toEqual([
        [
          m.a.school!,
          null,
          new Date(at(date, '08:30')).toISOString(),
          new Date(at(date, '15:30')).toISOString(),
        ],
      ]);
      expect(one.exceptions.map((e) => e.type)).not.toContain('UNAUTHORIZED_OVERLAP');
      expect(JSON.stringify(one)).not.toContain('UNAUTHORIZED');
      expect(JSON.stringify(one)).not.toContain(m.a.hifdh!);
      // Supervising both: the overlap is between covered assignments and is shown.
      await supervise(m.a.hifdh!);
      const both = viewOf(await readDay(supervisor, m.id, date));
      expect(both.allocations.map((a) => a.overlapStatus)).toContain('UNAUTHORIZED');
      expect(both.exceptions.map((e) => e.type)).toContain('UNAUTHORIZED_OVERLAP');
    });

    it('L3: a supervision-only reader (no PROGRAM grant) sees no program id and no overlap status revealing an uncovered assignment', async () => {
      const { m, date, auth } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const s = await member(['hifdh']);
      const supervisor = await scopedActor(
        app,
        'Synthetic Supervision-only Reader',
        readerRole,
        'ASSIGNED_PEOPLE',
        s.id,
        s.id,
      );
      const supervise = async (assignmentId: string) => {
        await freshOwner();
        ok(
          await call(owner)(
            'post',
            `/assignments/${assignmentId}/supervision`,
            { supervisorPersonId: s.id, kind: 'PRIMARY', startDate: d(-30) },
            randomUUID(),
          ),
          201,
          (v) => v,
        );
      };
      await supervise(m.a.school!);
      // Only School supervised: covered School data, but no program id and no overlap status
      // (School overlaps the uncovered Hifdh assignment).
      const one = viewOf(await readDay(supervisor, m.id, date));
      expect(one.visibility).toBe('CLIPPED');
      expect(one.assignments.map((a) => [a.assignmentId, a.programId])).toEqual([
        [m.a.school!, null],
      ]);
      expect(one.assignments[0]?.attributedMs).toBe(7 * H);
      // One School piece: the boundaries of the uncovered Hifdh duty (11:00–13:00) are not shown.
      expect(one.allocations.map((a) => [a.assignmentId, a.overlapStatus])).toEqual([
        [m.a.school!, null],
      ]);
      expect([one.allocations[0]?.startAt, one.allocations[0]?.endAt]).toEqual([
        new Date(at(date, '08:30')).toISOString(),
        new Date(at(date, '15:30')).toISOString(),
      ]);
      expect(one.sessions.map((x) => [x.startAt, x.endAt])).toEqual([
        [new Date(at(date, '08:30')).toISOString(), new Date(at(date, '15:30')).toISOString()],
      ]);
      expect(one.allocations[0]?.overlapAuthorizationIds).toEqual([]);
      expect(one.coveredSessionMs).toBe(7 * H);
      expect(JSON.stringify(one)).not.toContain(programs.school);
      expect(JSON.stringify(one)).not.toContain(programs.hifdh);
      expect(JSON.stringify(one)).not.toContain(m.a.hifdh!);
      // Both supervised: the overlap is between covered assignments and is disclosed;
      // program ids stay hidden (no PROGRAM grant).
      await supervise(m.a.hifdh!);
      const both = viewOf(await readDay(supervisor, m.id, date));
      expect(both.allocations.map((a) => a.overlapStatus)).toEqual([
        'NONE',
        'AUTHORIZED',
        'AUTHORIZED',
        'NONE',
      ]);
      expect(both.assignments.map((a) => a.programId)).toEqual([null, null]);
      expect(both.allocations.flatMap((a) => a.overlapAuthorizationIds)).toEqual([auth, auth]);
      // A PROGRAM reader sees its own program id; FULL is unchanged.
      const program = viewOf(await readDay(schoolReader, m.id, date));
      expect(program.assignments.map((a) => a.programId)).toEqual([programs.school]);
      expect(program.allocations.map((a) => a.overlapStatus)).toEqual([null]);
      const full = viewOf(await readDay(orgReader, m.id, date));
      expect(new Set(full.assignments.map((a) => a.programId))).toEqual(
        new Set([programs.school, programs.hifdh]),
      );
      expect(
        full.allocations.filter((a) => a.role !== 'UNSCHEDULED').map((a) => a.overlapStatus),
      ).toEqual(['NONE', 'AUTHORIZED', 'AUTHORIZED', 'NONE']);
    });
  });

  describe('Batch 4.5B-2: protected Persons (Q15, OD-10)', () => {
    async function minorWorld() {
      await freshOwner();
      const id = await t.person(owner, 'KNOWN_MINOR');
      const eng = await t.engagement(owner, id, { kind: 'VOLUNTEER', startDate: d(-60) });
      const a = (
        await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs.school,
          startDate: d(-60),
        })
      ).id;
      const date = nextDay();
      await duty(a, date, '08:30', '10:30');
      await publish(programs.school, date);
      await session(id, at(date, '08:30'), at(date, '10:30'));
      await drain();
      return { id, a, date };
    }
    const audits = (personId: string) =>
      prisma.auditEvent.findMany({
        where: { action: 'attendance.day.protected_viewed', subjectId: personId },
      });

    it('read_minors required; every successful read audited with minimal metadata (SELF included); no aggregate', async () => {
      const w = await minorWorld();
      expect(refusal(await readDay(orgReader, w.id, w.date)).status).toBe(404);
      expect(await audits(w.id)).toEqual([]);
      expect(viewOf(await readDay(orgMinors, w.id, w.date)).visibility).toBe('FULL');
      const scoped = await scopedActor(
        app,
        'Synthetic School Minors Reader',
        minorsReaderRole,
        'PROGRAM',
        programs.school,
      );
      completeDay(w.date);
      const clipped = viewOf(await readDay(scoped, w.id, w.date));
      expect(clipped.visibility).toBe('CLIPPED');
      expect(clipped.otherAssignmentsMs).toBeNull();
      const self = await actorWith(app, ['EMPLOYEE'], 'Synthetic Minor Self');
      await linkTo(self, w.id);
      expect(viewOf(await myDay(self, w.date)).visibility).toBe('FULL');
      const rows = await audits(w.id);
      expect(rows.map((r) => (r.details as { route: string }).route).sort()).toEqual([
        'ORGANIZATION',
        'SCOPED',
        'SELF',
      ]);
      for (const r of rows) {
        expect(Object.keys(r.details as object).sort()).toEqual([
          'date',
          'route',
          'view',
          'visibility',
        ]);
      }
    });

    it('Decision 2: an ended assignment of a protected Person does not bypass current read_minors coverage (identical 404)', async () => {
      const w = await minorWorld();
      await prisma.$executeRaw`UPDATE assignments SET end_date = ${w.date}::date WHERE id = ${w.a}::uuid`;
      completeDay(addDays(w.date, 2));
      const scoped = await scopedActor(
        app,
        'Synthetic School Minors Reader (ended)',
        minorsReaderRole,
        'PROGRAM',
        programs.school,
      );
      const before = (await audits(w.id)).length;
      const ended = refusal(await readDay(scoped, w.id, w.date));
      const unknown = refusal(await readDay(scoped, randomUUID(), w.date));
      expect(ended).toEqual(unknown);
      expect(ended).toMatchObject({ status: 404, detail: 'No person with this ID.' });
      expect(await audits(w.id)).toHaveLength(before);
      // Organization-wide read_minors still reads the historical day (FULL, audited).
      expect(viewOf(await readDay(orgMinors, w.id, w.date)).visibility).toBe('FULL');
      expect(await audits(w.id)).toHaveLength(before + 1);
    });

    it('a failed audit write is a generic 503 without attendance data', async () => {
      const w = await minorWorld();
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION test_fail_day_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.action = 'attendance.day.protected_viewed' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
          RETURN NEW;
        END $$`);
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER test_fail_day_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_day_audit()`,
      );
      try {
        const res = await readDay(orgMinors, w.id, w.date);
        expect(refusal(res)).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
        expect(res.text).not.toContain('allocations');
        expect(res.text).not.toContain(w.a);
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER test_fail_day_audit ON audit_events`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION test_fail_day_audit()`);
      }
      expect(await audits(w.id)).toEqual([]);
    });

    it('a grant revoked before the audit transaction completes prevents release (T2 revalidates the route)', async () => {
      const w = await minorWorld();
      const reader = await actorWithPermissions(
        app,
        ['attendance.read', 'workforce.read', 'workforce.read_minors'],
        'Synthetic Revocable Reader',
      );
      const signed = await as(reader);
      // Hold the access-control lock exclusively, as a grant change does.
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        ACCESS_CONTROL_LOCK_KEY.toString(),
      ]);
      // supertest runs on `then`: start the request now, then wait for it to block on the lock.
      const pending = call(signed)('get', `/attendance/people/${w.id}/day?date=${w.date}`).then(
        (r) => r,
      );
      await waitForLockWaiters();
      await holder.query(
        "UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1",
        [reader.user.id],
      );
      await holder.query('COMMIT');
      const res = await pending;
      expect(refusal(res)).toMatchObject({ status: 404, detail: 'No person with this ID.' });
      expect(await audits(w.id)).toEqual([]);
    });

    it('SCOPED: losing the coverage of an overnight piece of D+1 before T2 completes prevents release', async () => {
      // A minor: School (since long ago) and Hifdh (starting D+1). One session D 20:00 → D+1
      // 02:00, owned by D: its Hifdh piece counts for D+1 and is released only via Hifdh|D+1.
      await freshOwner();
      const id = await t.person(owner, 'KNOWN_MINOR');
      const eng = await t.engagement(owner, id, { kind: 'VOLUNTEER', startDate: d(-60) });
      const date = nextDay();
      const next = addDays(date, 1);
      const school = (
        await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs.school,
          startDate: d(-60),
        })
      ).id;
      const hifdh = (
        await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs.hifdh,
          startDate: next,
        })
      ).id;
      await duty(school, date, '20:00', '23:00');
      await duty(hifdh, next, '00:00', '02:00');
      await publish(programs.school, date);
      await publish(programs.hifdh, next);
      await session(id, at(date, '20:00'), at(next, '02:00'));
      await drain();
      const reader = await scopedActor(
        app,
        'Synthetic Two-Program Minors Reader',
        minorsReaderRole,
        'PROGRAM',
        programs.school,
      );
      await prisma.$executeRaw`
        INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from,
                                      valid_until, granted_at, granted_by_id)
        SELECT gen_random_uuid(), user_id, role_id, scope_type, ${programs.hifdh}::uuid, valid_from,
               valid_until, granted_at, granted_by_id
        FROM user_role_grants WHERE user_id = ${reader.user.id}::uuid AND scope_type = 'PROGRAM'`;
      const signed = await as(reader);
      // With both grants, the D view releases the D+1 Hifdh piece.
      const before = viewOf(await call(signed)('get', `/attendance/people/${id}/day?date=${date}`));
      expect(before.visibility).toBe('CLIPPED');
      expect(before.allocations.map((a) => [a.assignmentId, a.localDate])).toEqual([
        [school, date],
        [hifdh, next],
      ]);
      const audited = (await audits(id)).length;
      // Revoke only the Hifdh grant while T2 waits for the access-control lock.
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        ACCESS_CONTROL_LOCK_KEY.toString(),
      ]);
      const pending = call(signed)('get', `/attendance/people/${id}/day?date=${date}`).then(
        (r) => r,
      );
      await waitForLockWaiters();
      await holder.query(
        `UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED'
         WHERE user_id = $1 AND scope_id = $2`,
        [reader.user.id, programs.hifdh],
      );
      await holder.query('COMMIT');
      expect(refusal(await pending)).toMatchObject({
        status: 404,
        detail: 'No person with this ID.',
      });
      expect(await audits(id)).toHaveLength(audited);
      // The next read is a fresh T1 with School only: the D+1 Hifdh piece is not released.
      const after = viewOf(await call(signed)('get', `/attendance/people/${id}/day?date=${date}`));
      expect(after.allocations.map((a) => a.assignmentId)).toEqual([school]);
    });

    it('SCOPED: losing one of the two routes T1 used (supervision or PROGRAM) before T2 completes prevents release', async () => {
      // A minor in School, supervised by S since d(-30). The reader is linked to S and holds a
      // School PROGRAM grant and an ASSIGNED_PEOPLE grant, so T1 covers the School pair by both
      // routes; T2 must not accept the pair on the remaining route alone.
      const assignedMinorsRole = await customRole(
        app,
        'Attendance reader (minors, assigned people)',
        ['attendance.read', 'workforce.read', 'workforce.read_minors'],
        ['ASSIGNED_PEOPLE'],
      );
      const twoRoutes = async (name: string) => {
        const w = await minorWorld();
        const s = await member(['hifdh']);
        await freshOwner();
        ok(
          await call(owner)(
            'post',
            `/assignments/${w.a}/supervision`,
            { supervisorPersonId: s.id, kind: 'PRIMARY', startDate: d(-30) },
            randomUUID(),
          ),
          201,
          (v) => v,
        );
        const reader = await scopedActor(
          app,
          name,
          minorsReaderRole,
          'PROGRAM',
          programs.school,
          s.id,
        );
        await prisma.$executeRaw`
          INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from,
                                        valid_until, granted_at, granted_by_id)
          SELECT gen_random_uuid(), user_id, ${assignedMinorsRole}::uuid, 'ASSIGNED_PEOPLE',
                 ${s.id}::uuid, valid_from, valid_until, granted_at, granted_by_id
          FROM user_role_grants WHERE user_id = ${reader.user.id}::uuid AND scope_type = 'PROGRAM'`;
        const signed = await as(reader);
        const url = `/attendance/people/${w.id}/day?date=${w.date}`;
        const both = viewOf(await call(signed)('get', url));
        expect(both.visibility).toBe('CLIPPED');
        expect(both.assignments.map((a) => [a.assignmentId, a.programId])).toEqual([
          [w.a, programs.school],
        ]);
        return { w, reader, signed, url };
      };
      const revokeDuringT2 = async (
        r: Awaited<ReturnType<typeof twoRoutes>>,
        scopeType: 'PROGRAM' | 'ASSIGNED_PEOPLE',
      ) => {
        const audited = (await audits(r.w.id)).length;
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
          ACCESS_CONTROL_LOCK_KEY.toString(),
        ]);
        const pending = call(r.signed)('get', r.url).then((res) => res);
        await waitForLockWaiters();
        await holder.query(
          `UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED'
           WHERE user_id = $1 AND scope_type = $2`,
          [r.reader.user.id, scopeType],
        );
        await holder.query('COMMIT');
        expect(refusal(await pending)).toMatchObject({
          status: 404,
          detail: 'No person with this ID.',
        });
        expect(await audits(r.w.id)).toHaveLength(audited);
      };

      // Supervision revoked, PROGRAM (School) kept: refused; a fresh T1 on PROGRAM alone reads.
      const one = await twoRoutes('Synthetic Two-Route Reader A');
      await revokeDuringT2(one, 'ASSIGNED_PEOPLE');
      expect(viewOf(await call(one.signed)('get', one.url)).visibility).toBe('CLIPPED');

      // PROGRAM revoked, supervision kept: refused; a fresh T1 on supervision alone reads the
      // day without the program id.
      const two = await twoRoutes('Synthetic Two-Route Reader B');
      await revokeDuringT2(two, 'PROGRAM');
      const supervised = viewOf(await call(two.signed)('get', two.url));
      expect(supervised.assignments.map((a) => [a.assignmentId, a.programId])).toEqual([
        [two.w.a, null],
      ]);
    });
  });

  /** Waits until another session waits on a lock (advisory or row). */
  async function waitForLockWaiters(): Promise<void> {
    const probe = await connect(scratch.url);
    try {
      for (let i = 0; i < 400; i++) {
        const r = await probe.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        );
        if (Number(r.rows[0]?.n ?? 0) > 0) return;
        await new Promise((r2) => setTimeout(r2, 10));
      }
      throw new Error('no lock waiter appeared');
    } finally {
      await probe.end();
    }
  }

  describe('Batch 4.5B-2: derivation states, pending recomputation and the snapshot (Q13)', () => {
    it('NONE, PHYSICAL_ONLY with pending, stored FULL with pending (never current, no aggregate)', async () => {
      const m = await member(['school', 'hifdh']);
      const date = nextDay();
      expect(viewOf(await readDay(orgReader, m.id, date)).derivation).toMatchObject({
        state: 'NONE',
        current: false,
        recomputePending: false,
      });
      await duty(m.a.school!, date, '08:30', '10:30');
      await duty(m.a.hifdh!, date, '11:00', '12:00');
      await publish(programs.school, date);
      await publish(programs.hifdh, date);
      await session(m.id, at(date, '08:30'), at(date, '12:00'));
      const before = viewOf(await readDay(orgReader, m.id, date));
      expect(before.derivation.recomputePending).toBe(true);
      expect(before.derivation.current).toBe(false);
      await drain();
      completeDay(date);
      expect(viewOf(await readDay(schoolReader, m.id, date)).otherAssignmentsMs).toBe(H);
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${addDays(date, 2)}::date, 'RECALCULATION', now())`;
      const stale = viewOf(await readDay(schoolReader, m.id, date));
      expect(stale.derivation).toMatchObject({
        state: 'FULL',
        recomputePending: true,
        current: false,
      });
      expect(stale.otherAssignmentsMs).toBeNull();
      expect(stale.coveredSessionMs).toBe(2 * H);
    });

    it('OD-7: on an UNDERIVABLE day stale earlier-derivation exceptions are hidden; the code shows to FULL readers only', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      await session(m.id, at(date, '08:00'), at(date, '12:00'));
      await drain();
      expect(viewOf(await readDay(orgReader, m.id, date)).exceptions.map((e) => e.type)).toContain(
        'UNSCHEDULED_ATTENDANCE',
      );
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('iok.attendance_derivation', 'on', true)`);
        await tx.$executeRaw`DELETE FROM attendance_allocations WHERE person_id = ${m.id}::uuid AND owner_date = ${date}::date`;
        await tx.$executeRaw`
          UPDATE attendance_days SET derivation_state = 'UNDERIVABLE', derivation_hash = NULL,
            underivable_code = 'POLICY_UNRESOLVED', physical_ms = NULL, net_unique_ms = NULL,
            unique_scheduled_ms = NULL, unscheduled_ms = NULL, ambiguous_ms = NULL,
            break_paid_ms = NULL, break_unpaid_ms = NULL, break_mixed_ms = NULL,
            break_unclassified_ms = NULL, presence_expected_count = NULL,
            presence_confirmed_count = NULL, presence_flagged_count = NULL
          WHERE person_id = ${m.id}::uuid AND local_date = ${date}::date`;
      });
      const full = viewOf(await readDay(orgReader, m.id, date));
      expect(full.derivation).toMatchObject({
        state: 'UNDERIVABLE',
        underivableCode: 'POLICY_UNRESOLVED',
        personDayHash: null,
        current: false,
      });
      expect(full.totals).toBeNull();
      expect(full.exceptions.map((e) => e.type)).not.toContain('UNSCHEDULED_ATTENDANCE');
      const clipped = viewOf(await readDay(schoolReader, m.id, date));
      expect(clipped.derivation.underivableCode).toBeNull();
      expect(clipped.coveredSessionMs).toBeNull();
      // Restore a consistent derivation (the synthetic UNDERIVABLE day bypassed the consumer).
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${date}::date, 'RECALCULATION', now())`;
      await drain();
      expect(viewOf(await readDay(orgReader, m.id, date)).derivation.state).toBe('FULL');
    });

    it('one snapshot: a request committed during the read is not mixed into it', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '10:00');
      await publish(programs.school, date);
      await session(m.id, at(date, '09:00'), at(date, '10:00'));
      await drain();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      const proto = AttendanceReadService.prototype as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const original = proto.loadFacts!;
      const spy = vi.spyOn(proto, 'loadFacts').mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        entered();
        await gate;
        return original.apply(this, args);
      });
      try {
        const pendingRead = readDay(orgReader, m.id, date);
        await inside;
        await prisma.$executeRaw`
          INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
          VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${date}::date, 'RECALCULATION', now())`;
        release();
        const v = viewOf(await pendingRead);
        expect(v.derivation).toMatchObject({ recomputePending: false, current: true });
      } finally {
        spy.mockRestore();
      }
      expect(viewOf(await readDay(orgReader, m.id, date)).derivation.recomputePending).toBe(true);
    });

    it('reads take no Person lock: a read completes while the Person row is held FOR UPDATE', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [m.id]);
      try {
        expect(viewOf(await readDay(orgReader, m.id, date)).personId).toBe(m.id);
      } finally {
        await holder.query('ROLLBACK');
      }
    });

    it('a revoked grant refuses the next read', async () => {
      const m = await member(['school']);
      const date = nextDay();
      const reader = await scopedActor(
        app,
        'Synthetic Revoked Reader',
        readerRole,
        'PROGRAM',
        programs.school,
      );
      expect(viewOf(await readDay(reader, m.id, date)).visibility).toBe('CLIPPED');
      await prisma.$executeRaw`UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = ${reader.user.id}::uuid`;
      expect((await readDay(reader, m.id, date)).status).toBe(403);
    });

    it('overnight: the session belongs to its owner date; the piece after midnight counts for the next date', async () => {
      const m = await member(['school']);
      const date = nextDay();
      const next = addDays(date, 1);
      await duty(m.a.school!, date, '22:00', '23:59');
      await duty(m.a.school!, next, '00:00', '02:00');
      await publish(programs.school, date, next);
      await session(m.id, at(date, '22:00'), at(next, '02:00'));
      await drain();
      const first = viewOf(await readDay(orgReader, m.id, date));
      expect(first.sessions.map((s) => s.ownerDate)).toEqual([date]);
      expect(new Set(first.allocations.map((a) => a.localDate))).toEqual(new Set([date, next]));
      const second = viewOf(await readDay(schoolReader, m.id, next));
      expect(second.allocations.every((a) => a.localDate === next)).toBe(true);
      expect(second.coveredSessionMs).toBe(2 * H);
    });

    it('M2: no aggregate on D while an earlier owner day whose session reaches into D is not FULL', async () => {
      const m = await member(['school', 'hifdh']);
      const prev = nextDay();
      const date = addDays(prev, 1);
      await duty(m.a.school!, prev, '20:00', '23:59');
      await duty(m.a.school!, date, '09:00', '10:00');
      await duty(m.a.hifdh!, date, '11:00', '12:00');
      await publish(programs.school, prev, date);
      await publish(programs.hifdh, date);
      await session(m.id, at(prev, '20:00'), at(date, '00:30'));
      await session(m.id, at(date, '09:00'), at(date, '10:00'));
      await session(m.id, at(date, '11:00'), at(date, '12:00'));
      await drain();
      completeDay(date);
      expect(viewOf(await readDay(schoolReader, m.id, date)).otherAssignmentsMs).toBe(H);
      // The earlier owner day becomes UNDERIVABLE (its pieces are gone): D alone looks complete.
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('iok.attendance_derivation', 'on', true)`);
        await tx.$executeRaw`DELETE FROM attendance_allocations WHERE person_id = ${m.id}::uuid AND owner_date = ${prev}::date`;
        await tx.$executeRaw`
          UPDATE attendance_days SET derivation_state = 'UNDERIVABLE', derivation_hash = NULL,
            underivable_code = 'POLICY_UNRESOLVED', physical_ms = NULL, net_unique_ms = NULL,
            unique_scheduled_ms = NULL, unscheduled_ms = NULL, ambiguous_ms = NULL,
            break_paid_ms = NULL, break_unpaid_ms = NULL, break_mixed_ms = NULL,
            break_unclassified_ms = NULL, presence_expected_count = NULL,
            presence_confirmed_count = NULL, presence_flagged_count = NULL
          WHERE person_id = ${m.id}::uuid AND local_date = ${prev}::date`;
      });
      const v = viewOf(await readDay(schoolReader, m.id, date));
      expect(v.derivation).toMatchObject({ state: 'FULL', recomputePending: false });
      expect(v.otherAssignmentsMs).toBeNull();
      // Restore a consistent derivation.
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${prev}::date, 'RECALCULATION', now())`;
      await drain();
      expect(viewOf(await readDay(schoolReader, m.id, date)).otherAssignmentsMs).toBe(H);
    });
  });
  // =============================================================================================
  // Batch 4.6-min A: the exception queue over derived evidence (checkpoint §3.3, §3.4; AT77)
  // =============================================================================================
  describe('Batch 4.6-min A: exception review parity with the day view (AT77)', () => {
    it('a Person-level exception on a session holding covered pieces is MINIMAL for a partial reader, who is refused (403) any change; full coverage resolves it', async () => {
      // School 08:30–15:30 and Hifdh 11:00–13:00; one 7 h session with no break: the organization
      // rule (an unpaid 30 min break after 6 h) raises the Person-level REQUIRED_BREAK_NOT_TAKEN.
      const fresh = async (a: Actor): Promise<Actor> => {
        clock.advance(31_000); // a fresh TOTP step per MFA sign-in
        return as(a);
      };
      const { m, date } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const rows = await prisma.$queryRaw<{ id: string; owner_program_id: string | null }[]>`
        SELECT id, owner_program_id FROM attendance_exceptions
        WHERE person_id = ${m.id}::uuid AND type = 'REQUIRED_BREAK_NOT_TAKEN' AND status = 'OPEN'`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.owner_program_id).toBeNull();
      const id = rows[0]!.id;
      // Signed in after the clock moved (attendance managers sign in with MFA once, then reuse it).
      const reviewer = await customRole(
        app,
        'Attendance reviewer',
        ['attendance.read', 'attendance.manage', 'workforce.read'],
        ['PROGRAM'],
      );
      const schoolManager = await scopedActor(
        app,
        'Synthetic School Attendance Manager',
        reviewer,
        'PROGRAM',
        programs.school,
      );
      const masjidReader = await scopedActor(
        app,
        'Synthetic Masjid Reader',
        readerRole,
        'PROGRAM',
        programs.masjid,
      );
      const orgManager = await actorWithPermissions(
        app,
        ['attendance.read', 'attendance.manage', 'workforce.read'],
        'Synthetic Org Attendance Manager',
      );

      // Parity: the day view shows it minimally to the School reader; so does the queue.
      const view = viewOf(
        await call(await fresh(schoolReader))('get', `/attendance/people/${m.id}/day?date=${date}`),
      );
      expect(view.exceptions.map((e) => e.type)).toContain('REQUIRED_BREAK_NOT_TAKEN');
      const detail = async (a: Actor, signIn = true) =>
        call(signIn ? await fresh(a) : a)('get', `/attendance/exceptions/${id}`);
      for (const [reader, signIn] of [
        [schoolReader, true],
        [hifdhReader, true],
        [schoolManager, false],
      ] as const) {
        const x = ok(await detail(reader, signIn), 200, (v) =>
          attendanceExceptionItemSchema.parse(v),
        );
        expect(x).toMatchObject({ visibility: 'MINIMAL', eventId: null, sessionId: null });
      }
      const listed = ok(
        await call(await fresh(schoolReader))(
          'get',
          `/attendance/exceptions?from=${date}&to=${date}&programId=${programs.school}`,
        ),
        200,
        (v) => attendanceExceptionListSchema.parse(v),
      );
      expect(listed.items.map((i) => i.id)).toContain(id);
      // Review M1: the programId filter never reveals a Person's other programs. The Hifdh
      // reader finds the item under Hifdh, but probing School (or any program) finds nothing.
      const hifdhSession = await fresh(hifdhReader);
      const probe = async (programId: string) =>
        ok(
          await call(hifdhSession)(
            'get',
            `/attendance/exceptions?from=${date}&to=${date}&programId=${programId}`,
          ),
          200,
          (v) => attendanceExceptionListSchema.parse(v),
        ).items.map((i) => i.id);
      expect(await probe(programs.hifdh)).toContain(id);
      expect(await probe(programs.school)).not.toContain(id);
      expect(await probe(programs.masjid)).not.toContain(id);
      // A reader of an unrelated program cannot tell it exists.
      expect(refusal(await detail(masjidReader))).toEqual(
        refusal(
          await call(await fresh(masjidReader))('get', `/attendance/exceptions/${randomUUID()}`),
        ),
      );

      // AT77: School alone does not cover the Hifdh assignment in effect that day: 403, unchanged.
      const resolve = async (a: Actor) =>
        call(a)('post', `/attendance/exceptions/${id}/resolve`, {
          version: 1,
          resolution: 'RESOLVED',
          reason: 'Break taken off the clock (synthetic)',
        });
      const refused = await resolve(schoolManager);
      expect(refused.status).toBe(403);
      expect((refused.body as { code: string }).code).toBe('FORBIDDEN');
      expect(JSON.stringify(refused.body)).not.toContain(programs.hifdh);
      const still = await prisma.$queryRaw<{ status: string; version: number }[]>`
        SELECT status::text, version FROM attendance_exceptions WHERE id = ${id}::uuid`;
      expect(still[0]).toEqual({ status: 'OPEN', version: 1 });
      const resolved = ok(await resolve(orgManager), 200, (v) =>
        attendanceExceptionItemSchema.parse(v),
      );
      expect(resolved).toMatchObject({ status: 'RESOLVED', version: 2, visibility: 'FULL' });
    });
  });
  // =============================================================================================
  // Phase 4.8 A1: timesheets, the daily list, the approvals personId filter, own requests
  // =============================================================================================
  describe('Phase 4.8 A1 (G1–G3): attendance read APIs', () => {
    /** These tests sign the same actors in many times: each MFA sign-in gets a fresh TOTP step. */
    const as = async (a: Actor): Promise<Actor> => {
      clock.advance(31_000);
      return { user: a.user, session: await signIn(app, a.user) };
    };
    const readDay = async (a: Actor, personId: string, date: string) =>
      call(await as(a))('get', `/attendance/people/${personId}/day?date=${date}`);
    const MON = (date: string) => {
      const wd = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
      return addDays(date, -wd);
    };
    const sheetOf = (res: request.Response): AttendanceTimesheet =>
      ok(res, 200, (v) => attendanceTimesheetSchema.parse(v));
    const sheet = async (a: Actor, personId: string, query: string) =>
      call(await as(a))('get', `/attendance/people/${personId}/timesheet?${query}`);
    const mySheet = async (a: Actor, query: string) =>
      call(await as(a))('get', `/me/attendance/timesheet?${query}`);
    /** Every page of a keyset-paged GET (the cursor is followed to the end). */
    async function pages<T extends { nextCursor: string | null }>(
      a: Actor,
      path: string,
      parse: (v: unknown) => T,
    ): Promise<T[]> {
      const signed = await as(a);
      const out: T[] = [];
      let cursor: string | null = null;
      do {
        const sep = path.includes('?') ? '&' : '?';
        const page: T = ok(
          await call(signed)('get', `${path}${cursor ? `${sep}cursor=${cursor}` : ''}`),
          200,
          parse,
        );
        out.push(page);
        cursor = page.nextCursor;
      } while (cursor !== null && out.length < 200);
      return out;
    }
    const dayItems = async (a: Actor, query: string) =>
      (await pages(a, `/attendance/day?${query}`, (v) => attendanceDayListSchema.parse(v))).flatMap(
        (p) => p.items,
      );
    const sheetItems = async (a: Actor, query: string) =>
      (
        await pages(a, `/attendance/timesheets?${query}`, (v) =>
          attendanceTimesheetListSchema.parse(v),
        )
      ).flatMap((p) => p.items);
    const stored = async (personId: string) =>
      prisma.$queryRaw<{ local_date: Date; version: number | null; hash: string | null }[]>`
        SELECT local_date, derivation_version AS version, encode(derivation_hash, 'hex') AS hash
        FROM attendance_days WHERE person_id = ${personId}::uuid ORDER BY local_date`;
    const pendingRequests = async (personId: string) =>
      Number(
        (
          await prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM attendance_recompute_requests
            WHERE person_id = ${personId}::uuid AND processed_at IS NULL`
        )[0]?.n ?? 0,
      );
    async function minor() {
      await freshOwner();
      const id = await t.person(owner, 'KNOWN_MINOR');
      const eng = await t.engagement(owner, id, { kind: 'VOLUNTEER', startDate: d(-60) });
      const a = (
        await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs.school,
          startDate: d(-60),
        })
      ).id;
      const date = nextDay();
      await duty(a, date, '08:30', '10:30');
      await publish(programs.school, date);
      await session(id, at(date, '08:30'), at(date, '10:30'));
      await drain();
      return { id, a, date };
    }
    const dayAudits = (personId: string, view: string) =>
      prisma.auditEvent
        .findMany({ where: { action: 'attendance.day.protected_viewed', subjectId: personId } })
        .then((rows) => rows.filter((r) => (r.details as { view: string }).view === view));

    describe('timesheets (G1, P4-D23)', () => {
      it('FULL week (ORGANIZATION): every date Monday–Sunday, unique totals once per day, per-assignment sums equal to the day view; nothing recomputed', async () => {
        const { m, date } = await schoolHifdh();
        await session(m.id, at(date, '08:30'), at(date, '15:30'));
        await drain();
        const before = await stored(m.id);
        const day = viewOf(await readDay(orgReader, m.id, date));
        const week = MON(date);
        const s = sheetOf(await sheet(orgReader, m.id, `week=${week}`));
        expect(s).toMatchObject({
          personId: m.id,
          from: week,
          to: addDays(week, 6),
          period: 'WEEK',
          visibility: 'FULL',
          coveredSessionMs: null,
        });
        expect(s.days.map((x) => x.date)).toEqual(
          Array.from({ length: 7 }, (_, i) => addDays(week, i)),
        );
        const listed = s.days.find((x) => x.date === date)!;
        expect(listed.totals).toEqual({
          netUniqueMs: day.totals!.netUniqueMs,
          uniqueScheduledMs: day.totals!.uniqueScheduledMs,
          physicalMs: day.totals!.physicalMs,
          unscheduledMs: day.totals!.unscheduledMs,
          presence: day.totals!.presence,
        });
        // AT21: 7 h unique, never 9 h; attributed 7 h + 2 h.
        expect(s.totals).toMatchObject({ netUniqueMs: 7 * H, physicalMs: 7 * H });
        expect(s.totals!.daysWithoutTotals).toBe(s.days.filter((x) => x.totals === null).length);
        expect(
          Object.fromEntries(s.assignments.map((a) => [a.assignmentId, a.attributedMs])),
        ).toEqual({ [m.a.school!]: 7 * H, [m.a.hifdh!]: 2 * H });
        // A pure read: stored derivations unchanged, no recompute requested.
        expect(await stored(m.id)).toEqual(before);
        expect(await pendingRequests(m.id)).toBe(0);
      });

      it('CLIPPED (PROGRAM): only covered assignments and covered time; no Person totals, other program or its id', async () => {
        const { m, date } = await schoolHifdh();
        await session(m.id, at(date, '08:30'), at(date, '15:30'));
        await drain();
        const q = `from=${addDays(date, -3)}&to=${addDays(date, 3)}`;
        const school = sheetOf(await sheet(schoolReader, m.id, q));
        expect(school).toMatchObject({
          visibility: 'CLIPPED',
          totals: null,
          coveredSessionMs: 7 * H,
        });
        expect(school.assignments.map((a) => a.assignmentId)).toEqual([m.a.school]);
        expect(school.days.every((x) => x.totals === null)).toBe(true);
        const text = JSON.stringify(school);
        expect(text).not.toContain(m.a.hifdh!);
        expect(text).not.toContain(programs.hifdh);
        expect(sheetOf(await sheet(hifdhReader, m.id, q)).coveredSessionMs).toBe(2 * H);
      });

      it('period validation: a Monday week; a custom range of at most 31 days; never both', async () => {
        const m = await member(['school']);
        const monday = MON(d(30));
        expect((await sheet(orgReader, m.id, `week=${monday}`)).status).toBe(200);
        expect((await sheet(orgReader, m.id, `week=${addDays(monday, 1)}`)).status).toBe(400);
        expect((await sheet(orgReader, m.id, `from=${d(1)}&to=${d(31)}`)).status).toBe(200);
        expect(sheetOf(await sheet(orgReader, m.id, `from=${d(1)}&to=${d(31)}`)).days).toHaveLength(
          31,
        );
        expect((await sheet(orgReader, m.id, `from=${d(1)}&to=${d(32)}`)).status).toBe(400);
        expect((await sheet(orgReader, m.id, `from=${d(5)}&to=${d(4)}`)).status).toBe(400);
        expect(
          (await sheet(orgReader, m.id, `week=${monday}&from=${monday}&to=${monday}`)).status,
        ).toBe(400);
        expect((await sheet(orgReader, m.id, '')).status).toBe(400);
        expect((await sheet(orgReader, m.id, `from=${d(1)}&to=${d(1)}&extra=1`)).status).toBe(400);
        const one = sheetOf(await sheet(orgReader, m.id, `from=${d(1)}&to=${d(1)}`));
        expect(one).toMatchObject({ period: 'CUSTOM', from: d(1), to: d(1) });
      });

      it('historical scope: a CLIPPED reader gets only the dates its coverage reached; nothing covered is the generic 404', async () => {
        const m = await member(['school']);
        const date = nextDay();
        await duty(m.a.school!, date, '08:30', '10:30');
        await publish(programs.school, date);
        await session(m.id, at(date, '08:30'), at(date, '10:30'));
        await drain();
        await prisma.$executeRaw`UPDATE assignments SET end_date = ${date}::date WHERE id = ${m.a.school!}::uuid`;
        await prisma.$executeRaw`UPDATE assignments SET start_date = ${addDays(date, -2)}::date WHERE id = ${m.a.school!}::uuid`;
        await prisma.$executeRaw`UPDATE engagements SET start_date = ${addDays(date, -2)}::date
          WHERE id = (SELECT engagement_id FROM assignments WHERE id = ${m.a.school!}::uuid)`;
        const s = sheetOf(
          await sheet(schoolReader, m.id, `from=${addDays(date, -5)}&to=${addDays(date, 5)}`),
        );
        expect(s.days.map((x) => x.date)).toEqual([addDays(date, -2), addDays(date, -1), date]);
        expect(s.coveredSessionMs).toBe(2 * H);
        // FULL lists every date of the period.
        expect(
          sheetOf(await sheet(orgReader, m.id, `from=${addDays(date, -5)}&to=${addDays(date, 5)}`))
            .days,
        ).toHaveLength(11);
        // Coverage of no date: identical to an unknown Person and to an uncovered one.
        const none = await sheet(
          schoolReader,
          m.id,
          `from=${addDays(date, 1)}&to=${addDays(date, 7)}`,
        );
        const unknown = await sheet(schoolReader, randomUUID(), `from=${date}&to=${date}`);
        const hifdhOnly = await member(['hifdh']);
        const uncovered = await sheet(schoolReader, hifdhOnly.id, `from=${date}&to=${date}`);
        expect(refusal(none)).toEqual(refusal(unknown));
        expect(refusal(uncovered)).toEqual(refusal(unknown));
        expect(refusal(unknown)).toMatchObject({ status: 404, detail: 'No person with this ID.' });
      });

      it('OD-2: supervision lists only dates on which it was in effect', async () => {
        const m = await member(['school']);
        const date = nextDay();
        const worked = nextDay(); // date + 1: the first supervised date, with attendance
        expect(worked).toBe(addDays(date, 1));
        await duty(m.a.school!, worked, '08:30', '10:30');
        await publish(programs.school, worked);
        await session(m.id, at(worked, '08:30'), at(worked, '10:30'));
        await drain();
        const s = await member(['hifdh']);
        const supervisor = await scopedActor(
          app,
          'Synthetic Timesheet Supervisor',
          readerRole,
          'ASSIGNED_PEOPLE',
          s.id,
          s.id,
        );
        await freshOwner();
        ok(
          await call(owner)(
            'post',
            `/assignments/${m.a.school!}/supervision`,
            { supervisorPersonId: s.id, kind: 'PRIMARY', startDate: addDays(date, 1) },
            randomUUID(),
          ),
          201,
          (v) => v,
        );
        const sh = sheetOf(await sheet(supervisor, m.id, `from=${date}&to=${addDays(date, 2)}`));
        expect(sh.visibility).toBe('CLIPPED');
        expect(sh.days.map((x) => x.date)).toEqual([addDays(date, 1), addDays(date, 2)]);
        // The supervision route never shows a program id (L3).
        expect(sh.assignments.map((a) => a.programId)).toEqual([null]);
      });

      it('SELF: own timesheet FULL on both routes; another Person 403; unlinked 404; no attendance.read 403', async () => {
        const m = await member(['school']);
        const date = nextDay();
        await duty(m.a.school!, date, '08:30', '15:30');
        await publish(programs.school, date);
        await session(m.id, at(date, '08:30'), at(date, '15:30'));
        await drain();
        const employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Timesheet Employee');
        expect(refusal(await mySheet(employee, `from=${date}&to=${date}`))).toMatchObject({
          status: 404,
          detail: 'No person is linked to your account.',
        });
        await linkTo(employee, m.id);
        const mine = sheetOf(await mySheet(employee, `week=${MON(date)}`));
        expect(mine).toMatchObject({ personId: m.id, visibility: 'FULL' });
        expect(mine.totals?.physicalMs).toBe(7 * H);
        expect(sheetOf(await sheet(employee, m.id, `from=${date}&to=${date}`)).visibility).toBe(
          'FULL',
        );
        const other = await member(['school']);
        expect((await sheet(employee, other.id, `from=${date}&to=${date}`)).status).toBe(403);
        expect((await sheet(payroll, m.id, `from=${date}&to=${date}`)).status).toBe(403);
        expect((await sheet(noRead, m.id, `from=${date}&to=${date}`)).status).toBe(403);
      });

      it('protected Persons: read_minors required (identical 404); every read audited with minimal metadata; a failed audit is a 503', async () => {
        const w = await minor();
        const q = `from=${w.date}&to=${w.date}`;
        expect(refusal(await sheet(orgReader, w.id, q))).toEqual(
          refusal(await sheet(orgReader, randomUUID(), q)),
        );
        expect(await dayAudits(w.id, 'attendance_timesheet')).toEqual([]);
        expect(sheetOf(await sheet(orgMinors, w.id, q)).visibility).toBe('FULL');
        const rows = await dayAudits(w.id, 'attendance_timesheet');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.details).toEqual({
          view: 'attendance_timesheet',
          from: w.date,
          to: w.date,
          visibility: 'FULL',
          route: 'ORGANIZATION',
        });
        await prisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION test_fail_sheet_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.action = 'attendance.day.protected_viewed' THEN RAISE EXCEPTION 'synthetic'; END IF;
            RETURN NEW;
          END $$`);
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER test_fail_sheet_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_sheet_audit()`,
        );
        try {
          const res = await sheet(orgMinors, w.id, q);
          expect(refusal(res)).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
          expect(res.text).not.toContain(w.a);
          const list = await call(await as(orgMinors))(
            'get',
            `/attendance/day?date=${w.date}&programId=${programs.school}&limit=100`,
          );
          expect(list.status).toBe(503);
          expect(list.text).not.toContain(w.id);
        } finally {
          await prisma.$executeRawUnsafe(`DROP TRIGGER test_fail_sheet_audit ON audit_events`);
          await prisma.$executeRawUnsafe(`DROP FUNCTION test_fail_sheet_audit()`);
        }
      });

      it('a grant revoked before the audit transaction completes prevents release (T2 revalidates)', async () => {
        const w = await minor();
        const reader = await actorWithPermissions(
          app,
          ['attendance.read', 'workforce.read', 'workforce.read_minors'],
          'Synthetic Revocable Timesheet Reader',
        );
        const signed = await as(reader);
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
          ACCESS_CONTROL_LOCK_KEY.toString(),
        ]);
        const pending = call(signed)(
          'get',
          `/attendance/people/${w.id}/timesheet?from=${w.date}&to=${w.date}`,
        ).then((r) => r);
        await waitForLockWaiters();
        await holder.query(
          "UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1",
          [reader.user.id],
        );
        await holder.query('COMMIT');
        const res = await pending;
        expect(refusal(res)).toMatchObject({ status: 404, detail: 'No person with this ID.' });
        expect(res.text).not.toContain(w.a);
      });

      it('program timesheets: PROGRAM or ORGANIZATION only; other programs empty; paged without duplicates; protected Persons only with read_minors', async () => {
        const { m, date } = await schoolHifdh();
        await session(m.id, at(date, '08:30'), at(date, '15:30'));
        await drain();
        const w = await minor();
        const q = `programId=${programs.school}&from=${date}&to=${addDays(date, 1)}`;
        const school = await sheetItems(schoolReader, `${q}&limit=2`);
        const ids = school.map((x) => x.personId);
        expect(new Set(ids).size).toBe(ids.length);
        expect([...ids].sort()).toEqual(ids);
        const mine = school.find((x) => x.personId === m.id)!;
        expect(mine).toMatchObject({
          visibility: 'CLIPPED',
          totals: null,
          coveredSessionMs: 7 * H,
        });
        expect(mine.assignments.map((a) => a.assignmentId)).toEqual([m.a.school]);
        expect(ids).not.toContain(w.id);
        // The reader's program only; another program is an empty page, not an error.
        const other = ok(
          await call(await as(schoolReader))(
            'get',
            `/attendance/timesheets?programId=${programs.hifdh}&from=${date}&to=${date}`,
          ),
          200,
          (v) => attendanceTimesheetListSchema.parse(v),
        );
        expect(other).toMatchObject({ items: [], nextCursor: null });
        // ORGANIZATION: FULL rows; read_minors adds the protected Person, audited.
        const org = await sheetItems(orgReader, q);
        expect(org.find((x) => x.personId === m.id)?.visibility).toBe('FULL');
        expect(org.map((x) => x.personId)).not.toContain(w.id);
        expect((await sheetItems(orgMinors, q)).map((x) => x.personId)).toContain(w.id);
        expect(await dayAudits(w.id, 'attendance_timesheets')).toHaveLength(1);
        // Supervision alone is not PROGRAM or ORGANIZATION scope: 403.
        const s = await member(['hifdh']);
        const supervisor = await scopedActor(
          app,
          'Synthetic Program Sheet Supervisor',
          readerRole,
          'ASSIGNED_PEOPLE',
          s.id,
          s.id,
        );
        expect(
          (await call(await as(supervisor))('get', `/attendance/timesheets?${q}`)).status,
        ).toBe(403);
        expect((await call(await as(payroll))('get', `/attendance/timesheets?${q}`)).status).toBe(
          403,
        );
        expect(
          (await call(await as(orgReader))('get', `/attendance/timesheets?from=${date}&to=${date}`))
            .status,
        ).toBe(400);
      });
    });

    describe('daily list (G1)', () => {
      it('FULL rows (ORGANIZATION) carry the live status and totals; CLIPPED rows (PROGRAM) never do', async () => {
        const { m, date } = await schoolHifdh();
        moveTo(at(date, '09:00'));
        await manual(m.id, 'CLOCK_IN', at(date, '08:30'));
        await drain();
        const org = (await dayItems(orgReader, `date=${date}&programId=${programs.school}`)).find(
          (x) => x.personId === m.id,
        )!;
        expect(org).toMatchObject({ visibility: 'FULL', status: 'CLOCKED_IN' });
        expect(org.sessions).toMatchObject({ count: 1, lastEndAt: null });
        const clipped = (
          await dayItems(schoolReader, `date=${date}&programId=${programs.school}`)
        ).find((x) => x.personId === m.id)!;
        expect(clipped).toMatchObject({ visibility: 'CLIPPED', status: null, totals: null });
        // The open session is not shown in CLIPPED (no live status by another route).
        expect(clipped.sessions).toEqual({ count: 0, firstStartAt: null, lastEndAt: null });
        expect(clipped.assignments.map((a) => a.assignmentId)).toEqual([m.a.school]);
        moveTo(at(date, '10:00'));
        await manual(m.id, 'BREAK_START', at(date, '09:30'));
        await drain();
        expect(
          (await dayItems(orgReader, `date=${date}&programId=${programs.school}`)).find(
            (x) => x.personId === m.id,
          )?.status,
        ).toBe('ON_BREAK');
      });

      it('exception counts are only of exceptions the view shows; approval state and settlement stay distinct', async () => {
        const m = await member(['school']);
        const date = nextDay();
        await duty(m.a.school!, date, '09:00', '12:00');
        await publish(programs.school, date);
        await session(m.id, at(date, '08:00'), at(date, '13:00'));
        await drain();
        const find = async (a: Actor) =>
          (await dayItems(a, `date=${date}&programId=${programs.school}`)).find(
            (x) => x.personId === m.id,
          )!;
        const full = await find(orgReader);
        const day = viewOf(await readDay(orgReader, m.id, date));
        expect(full.exceptions.open).toBe(day.exceptions.filter((e) => e.status === 'OPEN').length);
        expect(full.exceptions.open).toBeGreaterThan(0);
        const clipped = await find(schoolReader);
        const clippedDay = viewOf(await readDay(schoolReader, m.id, date));
        expect(clipped.exceptions.open).toBe(
          clippedDay.exceptions.filter((e) => e.status === 'OPEN').length,
        );
        expect(clipped.exceptions.open).toBeLessThan(full.exceptions.open);
        expect(full.status).toBe('CLOCKED_OUT');
        expect(full.assignments[0]).toMatchObject({ approvalStatus: 'PENDING', settled: false });
        // Approve (ORGANIZATION override: the owner recorded the manual evidence).
        await freshOwner();
        const result = ok(
          await call(owner)(
            'post',
            '/attendance/approvals',
            {
              items: [
                {
                  personId: m.id,
                  date,
                  assignmentId: m.a.school!,
                  derivationHash: day.assignments[0]!.assignmentDayHash!,
                  separationOverride: { reason: 'Synthetic override for the read test' },
                },
              ],
            },
            randomUUID(),
          ),
          200,
          (v) => v as { results: { outcome: string }[] },
        );
        if (result.results[0]?.outcome !== 'APPROVED') {
          // Blocking exceptions keep this day PENDING; state and settlement still differ below.
          expect(['BLOCKING_EXCEPTIONS']).toContain(result.results[0]?.outcome);
          return;
        }
        expect((await find(orgReader)).assignments[0]).toMatchObject({
          approvalStatus: 'APPROVED',
          settled: true,
        });
        // New evidence: APPROVED is still stored but no longer settled until recomputation runs.
        moveTo(at(date, '17:00'));
        await manual(m.id, 'CLOCK_IN', at(date, '16:00'));
        expect((await find(orgReader)).assignments[0]).toMatchObject({
          approvalStatus: 'APPROVED',
          settled: false,
        });
      });

      it('program filter matches only ORGANIZATION or the reader’s PROGRAM grant; supervision lists its people without a program filter and learns no program', async () => {
        const m = await member(['school']);
        const date = nextDay();
        await duty(m.a.school!, date, '08:30', '10:30');
        await publish(programs.school, date);
        await session(m.id, at(date, '08:30'), at(date, '10:30'));
        await drain();
        const s = await member(['hifdh']);
        const supervisor = await scopedActor(
          app,
          'Synthetic List Supervisor',
          readerRole,
          'ASSIGNED_PEOPLE',
          s.id,
          s.id,
        );
        await freshOwner();
        ok(
          await call(owner)(
            'post',
            `/assignments/${m.a.school!}/supervision`,
            { supervisorPersonId: s.id, kind: 'PRIMARY', startDate: date },
            randomUUID(),
          ),
          201,
          (v) => v,
        );
        const all = await dayItems(supervisor, `date=${date}`);
        expect(all.map((x) => x.personId)).toContain(m.id);
        expect(all.find((x) => x.personId === m.id)?.assignments.map((a) => a.programId)).toEqual([
          null,
        ]);
        // A program filter never matches through supervision (no program inference).
        expect(await dayItems(supervisor, `date=${date}&programId=${programs.school}`)).toEqual([]);
        expect(await dayItems(schoolReader, `date=${date}&programId=${programs.hifdh}`)).toEqual(
          [],
        );
        // Supervision begun later does not list earlier dates.
        expect(
          (await dayItems(supervisor, `date=${addDays(date, -1)}`)).map((x) => x.personId),
        ).not.toContain(m.id);
        expect((await call(await as(payroll))('get', `/attendance/day?date=${date}`)).status).toBe(
          403,
        );
      });

      it('protected Persons only with read_minors (audited per Person, minimal metadata); volunteers have no approval state', async () => {
        const w = await minor();
        const q = `date=${w.date}&programId=${programs.school}`;
        expect((await dayItems(orgReader, q)).map((x) => x.personId)).not.toContain(w.id);
        expect((await dayItems(schoolReader, q)).map((x) => x.personId)).not.toContain(w.id);
        expect(await dayAudits(w.id, 'attendance_day_list')).toEqual([]);
        const row = (await dayItems(orgMinors, q)).find((x) => x.personId === w.id)!;
        expect(row.assignments).toEqual([
          expect.objectContaining({ assignmentId: w.a, approvalStatus: null, settled: null }),
        ]);
        const audits = await dayAudits(w.id, 'attendance_day_list');
        expect(audits).toHaveLength(1);
        expect(audits[0]!.details).toEqual({
          view: 'attendance_day_list',
          date: w.date,
          visibility: 'FULL',
          route: 'ORGANIZATION',
        });
      });

      it('pagination: keyset by Person, no duplicates or gaps; invalid queries are 400', async () => {
        const date = nextDay();
        for (let i = 0; i < 3; i++) await member(['school']);
        const q = `date=${date}&programId=${programs.school}`;
        const small = await dayItems(orgReader, `${q}&limit=1`);
        const large = await dayItems(orgReader, `${q}&limit=100`);
        expect(small.map((x) => x.personId)).toEqual(large.map((x) => x.personId));
        expect(new Set(large.map((x) => x.personId)).size).toBe(large.length);
        const signed = await as(orgReader);
        for (const bad of [
          '',
          `date=${date}&limit=0`,
          `date=${date}&limit=101`,
          `date=${date}&cursor=nope`,
          `date=2027-02-31`,
          `date=${date}&programId=x`,
        ]) {
          expect((await call(signed)('get', `/attendance/day?${bad}`)).status).toBe(400);
        }
        // A date without assignments in effect is an empty page.
        expect(await dayItems(orgReader, `date=1990-01-01`)).toEqual([]);
        // Every list and timesheet response is no-store.
        const res = await call(signed)('get', `/attendance/day?${q}&limit=1`);
        expect(res.headers['cache-control']).toBe('no-store');
      });
    });

    describe('approvals personId filter (G2)', () => {
      it('only that Person; a hidden, protected or unknown Person is the same empty page; paging unchanged', async () => {
        // Both Persons' duties precede publication (a published schedule refuses new duties).
        const m = await member(['school', 'hifdh']);
        const other = await member(['school']);
        const date = nextDay();
        await authorize(m, m.a.school!, m.a.hifdh!);
        await duty(m.a.school!, date, '08:30', '15:30');
        await duty(m.a.hifdh!, date, '11:00', '13:00');
        await duty(other.a.school!, date, '08:30', '10:30');
        await publish(programs.school, date);
        await publish(programs.hifdh, date);
        await session(m.id, at(date, '08:30'), at(date, '15:30'));
        await drain();
        await session(other.id, at(date, '08:30'), at(date, '10:30'));
        await drain();
        const list = async (a: Actor, query: string) =>
          ok(await call(await as(a))('get', `/attendance/approvals?${query}`), 200, (v) =>
            attendanceApprovalListSchema.parse(v),
          );
        const base = `from=${date}&to=${date}`;
        const org = await list(orgReader, `${base}&personId=${m.id}`);
        expect(new Set(org.items.map((i) => i.personId))).toEqual(new Set([m.id]));
        expect(org.items.map((i) => i.assignmentId).sort()).toEqual(
          [m.a.school!, m.a.hifdh!].sort(),
        );
        const unfiltered = await list(orgReader, `${base}&limit=100`);
        expect(unfiltered.items.filter((i) => i.personId === m.id)).toEqual(org.items);
        // PROGRAM: only covered assignment-days of that Person.
        const school = await list(schoolReader, `${base}&personId=${m.id}`);
        expect(school.items.map((i) => i.assignmentId)).toEqual([m.a.school]);
        // Paging with the filter.
        const first = await list(orgReader, `${base}&personId=${m.id}&limit=1`);
        expect(first.items).toHaveLength(1);
        const second = await list(
          orgReader,
          `${base}&personId=${m.id}&limit=1&cursor=${first.nextCursor!}`,
        );
        expect([...first.items, ...second.items]).toEqual(org.items);
        // Hidden, unknown and protected: identical empty pages.
        const hifdhOnly = await member(['hifdh']);
        const w = await minor();
        const empty = { items: [], nextCursor: null };
        expect(await list(schoolReader, `${base}&personId=${hifdhOnly.id}`)).toEqual(empty);
        expect(await list(schoolReader, `${base}&personId=${randomUUID()}`)).toEqual(empty);
        expect(await list(orgReader, `from=${w.date}&to=${w.date}&personId=${w.id}`)).toEqual(
          empty,
        );
        expect(
          (await call(await as(orgReader))('get', `/attendance/approvals?${base}&personId=nope`))
            .status,
        ).toBe(400);
      });
    });

    describe('own correction requests (G3)', () => {
      it('only this account’s requests for its linked Person, newest first, paged; never the decider; others’ requests never listed', async () => {
        const m = await member(['school']);
        const date = nextDay();
        moveTo(at(date, '12:00'));
        const employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Requests Employee');
        const listMine = async (a: Actor, query = '') =>
          ok(
            await call(await as(a))('get', `/me/attendance/correction-requests${query}`),
            200,
            (v) => myAttendanceCorrectionListSchema.parse(v),
          );
        expect(
          refusal(await call(await as(employee))('get', '/me/attendance/correction-requests')),
        ).toMatchObject({ status: 404, detail: 'No person is linked to your account.' });
        await linkTo(employee, m.id);
        const signed = await as(employee);
        const created: string[] = [];
        for (let i = 0; i < 3; i++) {
          clock.advance(1000);
          created.push(
            ok(
              await call(signed)(
                'post',
                '/me/attendance/correction-requests',
                { localDate: date, kind: 'OTHER', proposed: {}, reason: `Synthetic request ${i}` },
                randomUUID(),
              ),
              201,
              (v) => attendanceCorrectionRequestSchema.parse(v),
            ).id,
          );
        }
        const all = await listMine(employee);
        expect(all.items.map((r) => r.id)).toEqual([...created].reverse());
        expect(all.items.every((r) => r.decidedByUserId === null && r.personId === m.id)).toBe(
          true,
        );
        const p1 = await listMine(employee, '?limit=2');
        const p2 = await listMine(employee, `?limit=2&cursor=${p1.nextCursor!}`);
        expect([...p1.items, ...p2.items].map((r) => r.id)).toEqual(all.items.map((r) => r.id));
        expect(p2.nextCursor).toBeNull();
        expect((await listMine(employee, '?status=WITHDRAWN')).items).toEqual([]);
        // Another account linked to the same Person later sees none of these requests, and
        // this account, once unlinked, sees none either.
        await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${employee.user.id}::uuid`;
        const successor = await actorWith(app, ['EMPLOYEE'], 'Synthetic Successor');
        await linkTo(successor, m.id);
        expect((await listMine(successor)).items).toEqual([]);
        expect(
          (await call(await as(employee))('get', '/me/attendance/correction-requests')).status,
        ).toBe(404);
        // Without SELF attendance.read: 403. Invalid queries: 400.
        expect(
          (await call(await as(orgReader))('get', '/me/attendance/correction-requests')).status,
        ).toBe(403);
        const ss = await as(successor);
        for (const bad of ['?limit=0', '?status=NOPE', '?cursor=x', '?personId=x']) {
          expect((await call(ss)('get', `/me/attendance/correction-requests${bad}`)).status).toBe(
            400,
          );
        }
        const res = await call(ss)('get', '/me/attendance/correction-requests');
        expect(res.headers['cache-control']).toBe('no-store');
      });

      it('an age-protected Person’s own list is audited (SELF), minimal metadata', async () => {
        const w = await minor();
        moveTo(at(addDays(w.date, 1), '12:00'));
        const self = await actorWith(app, ['EMPLOYEE'], 'Synthetic Minor Requests');
        await linkTo(self, w.id);
        const signed = await as(self);
        ok(
          await call(signed)(
            'post',
            '/me/attendance/correction-requests',
            { localDate: w.date, kind: 'OTHER', proposed: {}, reason: 'Synthetic minor request' },
            randomUUID(),
          ),
          201,
          (v) => v,
        );
        ok(await call(signed)('get', '/me/attendance/correction-requests'), 200, (v) => v);
        const rows = await prisma.auditEvent.findMany({
          where: { action: 'attendance.correction_request.protected_viewed', subjectId: w.id },
        });
        expect(rows.map((r) => r.details)).toEqual([
          { view: 'attendance_correction_requests', operation: 'own_list', items: 1 },
        ]);
      });
    });
  });
});
