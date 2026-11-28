import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type AttendanceDayView,
  attendanceDayViewSchema,
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  manualAttendanceEventResponseSchema,
} from '@iok/contracts';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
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
describe('attendance day read performance (PostgreSQL)', () => {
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
  beforeAll(async () => {
    scratch = await createScratchDatabase('dayreadperf');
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
  // Batch 4.5B-2 (Q16): day-detail read performance, p95 ≤ 300 ms per view.
  // =============================================================================================
  const as = async (a: Actor): Promise<Actor> => ({
    user: a.user,
    session: await signIn(app, a.user),
  });
  async function measure(label: string, n: number, actor: Actor, path: string) {
    const signed = await as(actor);
    const samples: number[] = [];
    let last: AttendanceDayView | undefined;
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const res = await call(signed)('get', path);
      samples.push(performance.now() - t0);
      expect(res.status).toBe(200);
      last = attendanceDayViewSchema.parse(res.body);
    }
    samples.sort((a, b) => a - b);
    const p = (q: number) =>
      Math.round(samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]! * 10) / 10;
    const result = { p50: p(0.5), p95: p(0.95), max: p(1), n };
    results[label] = result;
    return { ...result, view: last! };
  }
  const results: Record<string, unknown> = {};

  it('Q16: FULL, CLIPPED, protected (with the audit transaction) and pending day reads are within p95 300 ms', async () => {
    // A Person with three overlapping assignments (School all day, two Hifdh classes), twelve
    // sessions with a break each, and a mid-day transfer of a fourth assignment on the next day.
    const m = await member(['school', 'hifdh', 'hifdhPaid']);
    const date = nextDay();
    await authorize(m, m.a.school!, m.a.hifdh!);
    await authorize(m, m.a.school!, m.a.hifdhPaid!);
    await duty(m.a.school!, date, '08:00', '20:00');
    await duty(m.a.hifdh!, date, '10:00', '12:00');
    await duty(m.a.hifdhPaid!, date, '14:00', '16:00');
    await publish(programs.school, date);
    await publish(programs.hifdh, date);
    await publish(programs.hifdhPaid, date);
    for (let i = 0; i < 12; i++) {
      const s = at(date, `${String(8 + i).padStart(2, '0')}:00`);
      await session(m.id, s, s + 50 * MIN, [[s + 20 * MIN, s + 25 * MIN]]);
    }
    await drain();
    moveTo(at(addDays(date, 1), '12:00'));

    // A protected Person (audit transaction on every read).
    await freshOwner();
    const minor = await t.person(owner, 'KNOWN_MINOR');
    const eng = await t.engagement(owner, minor, { kind: 'VOLUNTEER', startDate: d(-60) });
    const ma = (
      await t.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-60),
      })
    ).id;
    const mdate = nextDay();
    await duty(ma, mdate, '09:00', '12:00');
    await publish(programs.school, mdate);
    await session(minor, at(mdate, '09:00'), at(mdate, '12:00'), [
      [at(mdate, '10:00'), at(mdate, '10:15')],
    ]);
    await drain();

    const readerRole = await customRole(
      app,
      'Perf reader',
      ['attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    const schoolReader = await scopedActor(
      app,
      'Perf School Reader',
      readerRole,
      'PROGRAM',
      programs.school,
    );
    const orgMinors = await actorWithPermissions(
      app,
      ['attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Perf Org Reader',
    );
    const full = await measure(
      'FULL (ORGANIZATION), 3 assignments, 12 sessions',
      200,
      orgMinors,
      `/attendance/people/${m.id}/day?date=${date}`,
    );
    const clipped = await measure(
      'CLIPPED (PROGRAM), completed day with aggregate',
      200,
      schoolReader,
      `/attendance/people/${m.id}/day?date=${date}`,
    );
    const prot = await measure(
      'protected Person (T1 + audit T2)',
      100,
      orgMinors,
      `/attendance/people/${minor}/day?date=${mdate}`,
    );
    await prisma.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
      VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${date}::date, 'RECALCULATION', now())`;
    const pend = await measure(
      'pending recomputation',
      100,
      schoolReader,
      `/attendance/people/${m.id}/day?date=${date}`,
    );
    process.stdout.write(`DAY-READ-PERF ${JSON.stringify(results)}\n`);
    // The workload exercises the intended paths.
    expect(full.view.visibility).toBe('FULL');
    expect(full.view.sessions).toHaveLength(12);
    expect(full.view.assignments).toHaveLength(3);
    expect(clipped.view.visibility).toBe('CLIPPED');
    expect(clipped.view.otherAssignmentsMs).not.toBeNull();
    expect(prot.view.visibility).toBe('FULL');
    const audits = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM audit_events
      WHERE action = 'attendance.day.protected_viewed' AND subject_id = ${minor}`;
    expect(Number(audits[0]!.n)).toBe(100);
    expect(pend.view.derivation.recomputePending).toBe(true);
    expect(pend.view.derivation.current).toBe(false);
    for (const r of [full, clipped, prot, pend]) expect(r.p95).toBeLessThanOrEqual(300);
  }, 600_000);
});
