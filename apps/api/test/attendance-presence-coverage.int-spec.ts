import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceDayViewSchema,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskCaptureResponseSchema,
  kioskIdentifyResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { raiseException } from '../src/attendance/attendance-exceptions.js';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { notConfirmedKey } from '../src/attendance-presence/presence-prompts.js';
import { presenceResponsibility } from '../src/attendance-presence/presence-responsibilities.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * Imam PRESENCE exception, Stage 1 (Owner decisions D1–D10 of 2027-01-01;
 * docs/phase-4/IMAM-PRESENCE-EXCEPTION.md): automatic TIMED coverage of scheduled PRESENCE
 * duties. Real API, real Phase 3 scheduling and publication, signed kiosk requests, the real
 * missed-confirmation job, recompute consumer and missing-clock-out detection, a PostgreSQL
 * scratch database and synthetic data only.
 *
 * The Owner's initial window is used: 30 minutes before to 10 minutes after the scheduled start,
 * inclusive. Corrections and voids are stamped by the database clock (K-T), so, as in the
 * corrections suite, the application clock starts 40 days in the real past and only moves
 * forwards (each scenario on its own later date), always staying behind the real time. Local
 * wall times are Toronto's, whatever the offset of the date (EST or EDT).
 */
describe('Imam PRESENCE: automatic TIMED coverage (PostgreSQL)', () => {
  const TZ = 'America/Toronto';
  const clock = new ManualClock(Date.now() - 40 * 86_400_000);
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let jobs: AttendanceJobsService;
  let owner: Actor;
  let hall: string; // the masjid's work location (kiosk kHall)
  let campus: string; // another location (kiosk kCampus)
  let masjid: string;
  let office: string;
  let imamPosition: string;
  let adminPosition: string;
  let kHall: TestKiosk;
  let kCampus: TestKiosk;
  const localDateOf = (ms: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ms));
  const START = localDateOf(clock.now().getTime());
  const d = (n: number) => addDays(START, n);
  const MIN = 60_000;
  /** The Toronto UTC offset (ms) at an instant. */
  const offsetAt = (ms: number) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: TZ,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
        .formatToParts(new Date(ms))
        .map((x) => [x.type, x.value]),
    );
    const wall = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
    return wall - Math.floor(ms / 1000) * 1000;
  };
  /** An instant at a Toronto wall time on a date. */
  const at = (date: string, hhmm: string) => {
    const guess = Date.parse(`${date}T${hhmm}:00.000Z`);
    const first = guess - offsetAt(guess);
    return guess - offsetAt(first);
  };
  let day = 8;
  const nextDay = () => {
    const today = localDateOf(clock.now().getTime());
    while (d(day) <= today) day++;
    return d(day++);
  };

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };
  const presenceRules = (before: number, after: number) =>
    ({
      ...base,
      recordingMethods: ['KIOSK'],
      kioskActions: ['PRESENCE'],
      presence: {
        windowBeforeMinutes: before,
        windowAfterMinutes: after,
        outsideWindow: 'FLAG',
        unscheduled: 'FLAG',
        notConfirmedException: true,
      },
    }) satisfies AttendancePolicyRules;
  const timedRules = {
    ...base,
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: null,
      graceEarlyDepartureMinutes: null,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL'],
    kioskActions: [],
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => t.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    if (res.status !== status)
      throw new Error(`expected ${status}, got ${res.status}: ${res.text.slice(0, 600)}`);
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 900) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };
  const captured = (res: request.Response) =>
    ok(res, 201, (v) => kioskCaptureResponseSchema.parse(v));

  let ownerSignedInAt = 0;
  async function freshOwner(): Promise<void> {
    if (clock.now().getTime() - ownerSignedInAt < 10 * MIN) return;
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    ownerSignedInAt = clock.now().getTime();
  }
  const fresh = async (a: Actor): Promise<Actor> => ({
    user: a.user,
    session: await signIn(app, a.user),
  });
  function moveTo(instant: number): void {
    const delta = instant - clock.now().getTime();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  }

  async function policy(
    mode: 'TIMED' | 'PRESENCE' | 'NONE',
    rules: AttendancePolicyRules,
    effectiveFrom = d(1),
  ): Promise<{ id: string; version: number }> {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Coverage ${mode} ${t.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode, rules, effectiveFrom },
      },
      randomUUID(),
    );
    return ok(res, 201, (v) => v as { id: string; version: number });
  }
  async function bind(policyId: string, level: string, targetId?: string, effectiveFrom = d(1)) {
    const res = await call(owner)(
      'post',
      '/attendance/policy-bindings',
      {
        policyId,
        level,
        ...(targetId ? { targetId } : {}),
        effectiveFrom,
        reason: 'Synthetic',
      },
      randomUUID(),
    );
    ok(res, 201, (v) => v);
  }
  async function link(programId: string, locationId: string) {
    t.ok(
      await call(owner)(
        'post',
        `/organization/programs/${programId}/work-locations`,
        { workLocationId: locationId, startDate: d(-60) },
        randomUUID(),
      ),
      201,
    );
  }

  interface Member {
    readonly id: string;
    readonly cred: { number: string; pin: string };
    readonly masjid: string;
    readonly office?: string;
  }
  /** A synthetic Person: an Imam (PRESENCE) assignment, optionally a teacher-like TIMED one. */
  async function member(opts: { office?: boolean; program?: string } = {}): Promise<Member> {
    await freshOwner();
    const id = await t.person(owner, 'KNOWN_ADULT');
    const eng = await t.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
    const m = (
      await t.assignment(owner, eng.id, {
        positionId: imamPosition,
        programId: opts.program ?? masjid,
        startDate: d(-60),
      })
    ).id;
    const o = opts.office
      ? (
          await t.assignment(owner, eng.id, {
            positionId: adminPosition,
            programId: office,
            startDate: d(-60),
          })
        ).id
      : undefined;
    const identity = ok(
      await call(owner)('get', `/attendance/identities?personId=${id}`),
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
    return {
      id,
      cred: { number: identity.attendanceNumber as string, pin: issued.pin },
      masjid: m,
      ...(o ? { office: o } : {}),
    };
  }

  /** A Salah-like duty at the masjid hall (or `location`). */
  async function salah(
    assignmentId: string,
    date: string,
    from: string,
    to: string,
    label = 'Dhuhr',
    location: string | null = hall,
  ) {
    await freshOwner();
    return t.duty(owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      label,
      workLocationId: location,
    });
  }
  async function officeDuty(assignmentId: string, date: string, from: string, to: string) {
    await freshOwner();
    return t.duty(owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      label: 'Teaching',
      workLocationId: hall,
    });
  }
  async function authorizeOverlap(m: Member) {
    await freshOwner();
    ok(
      await call(owner)('post', '/schedules/overlap-authorizations', {
        personId: m.id,
        assignmentAId: m.office,
        assignmentBId: m.masjid,
        kind: 'STANDING',
        compatibilityStatement: 'Synthetic: the Salah is led in the teaching building.',
        reason: 'Synthetic overlap approval',
      }),
      201,
      (v) => v,
    );
  }
  async function publish(programId: string, date: string) {
    await freshOwner();
    const body = await withPreviewToken(
      t,
      owner,
      ackAttendance({ programId, from: date, to: date }),
    );
    const res = await call(owner)('post', '/schedules/publications', body, randomUUID());
    expect({ status: res.status, body: res.text.slice(0, 900) }).toMatchObject({ status: 201 });
  }

  async function enrolledKiosk(locationId: string) {
    await freshOwner();
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Coverage kiosk ${t.letters()}${randomUUID().slice(0, 4)}`,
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
      'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
    });
    expect(res.status).toBe(200);
    const kiosk = new TestKiosk(app, created.device.id, key, 1);
    kiosk.tick = () => clock.advance(1);
    return kiosk;
  }
  const identify = async (m: Member, kiosk = kHall) =>
    ok(await kiosk.identify(m.cred.number, m.cred.pin), 200, (v) =>
      kioskIdentifyResponseSchema.parse(v),
    );
  async function act(m: Member, action: string, kiosk = kHall, extra?: Record<string, unknown>) {
    const who = await identify(m, kiosk);
    return captured(await kiosk.capture(who.interactionToken, action, extra));
  }
  async function manual(personId: string, type: string, when: number) {
    await freshOwner();
    const res = await call(owner)(
      'post',
      '/attendance/events',
      { personId, type, occurredAt: new Date(when).toISOString(), reason: 'Synthetic paper sheet' },
      randomUUID(),
    );
    return ok(res, 201, (v) => v as { eventId: string });
  }
  async function correct(eventId: string, when: number) {
    await freshOwner();
    const res = await call(owner)(
      'post',
      `/attendance/events/${eventId}/correct`,
      { correctedOccurredAt: new Date(when).toISOString(), reason: 'Synthetic correction' },
      randomUUID(),
    );
    return ok(res, 201, (v) => v as { eventId: string });
  }
  async function voidEvent(eventId: string) {
    await freshOwner();
    const res = await call(owner)(
      'post',
      `/attendance/events/${eventId}/void`,
      { voidScope: 'EVENT', reason: 'Recorded in error (synthetic)' },
      randomUUID(),
    );
    ok(res, 201, (v) => v);
  }

  const prompts = (personId: string) =>
    prisma.attendanceException.findMany({
      where: { personId, type: 'PRESENCE_NOT_CONFIRMED' },
      orderBy: { createdAt: 'asc' },
    });
  async function detectAll(): Promise<void> {
    for (let i = 0; i < 80; i++) {
      const [w] = await prisma.$queryRaw<{ watermark: Date }[]>`
        SELECT watermark FROM attendance_job_watermarks WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
      if (w && w.watermark.getTime() >= clock.now().getTime()) return;
      expect((await jobs.presenceDetection.run()).failed).toBe(0);
    }
    throw new Error('detection did not catch up');
  }
  async function recomputeAll(): Promise<void> {
    for (let i = 0; i < 30; i++) {
      const out = await jobs.recompute.run();
      expect(out.failed).toBe(0);
      if (out.processed === 0) return;
    }
    throw new Error('recompute did not settle');
  }
  async function dayView(personId: string, date: string, actor?: Actor) {
    await freshOwner();
    return ok(
      await call(actor ?? owner)('get', `/attendance/people/${personId}/day?date=${date}`),
      200,
      (v) => attendanceDayViewSchema.parse(v),
    );
  }
  const dayRow = (personId: string, date: string) =>
    prisma.attendanceDay.findUniqueOrThrow({
      where: { personId_localDate: { personId, localDate: new Date(`${date}T00:00:00Z`) } },
    });

  beforeAll(async () => {
    scratch = await createScratchDatabase('presence_coverage');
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
    hall = await t.location(owner, `Synthetic Masjid Hall ${t.letters()}`);
    campus = await t.location(owner, `Synthetic Campus ${t.letters()}`);
    masjid = await t.program(owner, `Synthetic Masjid ${t.letters()}`);
    office = await t.program(owner, `Synthetic School ${t.letters()}`);
    for (const p of [masjid, office]) for (const l of [hall, campus]) await link(p, l);
    imamPosition = await t.position(owner, `Synthetic Imam ${t.letters()}`);
    adminPosition = await t.position(owner, `Synthetic Teacher ${t.letters()}`);
    await bind((await policy('NONE', orgRules)).id, 'ORGANIZATION');
    await bind((await policy('PRESENCE', presenceRules(30, 10))).id, 'PROGRAM', masjid);
    await bind((await policy('TIMED', timedRules)).id, 'PROGRAM', office);
    clock.advance(2 * 86_400_000); // policies are in force
    // The detection boundary is this scratch database's migration instant (real time), but this
    // suite's history lies in the real past (corrections need it). Fixture only, in the scratch
    // database: place the activation boundary and the watermark at the suite's present, as if the
    // deployment had been activated then. The guard is re-enabled in the same transaction, and
    // the suite never moves the watermark itself afterwards (only the job does).
    await prisma.$transaction([
      prisma.$executeRaw`ALTER TABLE attendance_job_watermarks DISABLE TRIGGER attendance_job_watermarks_guard`,
      prisma.$executeRaw`
        UPDATE attendance_job_watermarks
        SET activated_at = ${clock.now()}::timestamptz, watermark = ${clock.now()}::timestamptz
        WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`,
      prisma.$executeRaw`ALTER TABLE attendance_job_watermarks ENABLE TRIGGER attendance_job_watermarks_guard`,
    ]);
    ownerSignedInAt = 0;
    await freshOwner();
    kHall = await enrolledKiosk(hall);
    kCampus = await enrolledKiosk(campus);
  }, 300_000);

  afterAll(async () => {
    if (prisma) {
      const violations = await prisma.$queryRaw<unknown[]>`
        SELECT * FROM attendance_invariant_violations`;
      expect(violations).toEqual([]);
    }
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('D1, D3, D7: same-location coverage of a mixed Imam/teacher', () => {
    it('an open session at the hall covers Dhuhr provisionally, then finally at clock-out; no prompt, no hours, no synthetic evidence', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const control = await member({ office: true }); // the same day at the other campus
      const salahOf = new Map<string, string>();
      for (const x of [m, control]) {
        await officeDuty(x.office!, date, '09:00', '17:00');
        salahOf.set(x.id, (await salah(x.masjid, date, '13:15', '13:45')).id);
        await authorizeOverlap(x);
      }
      await publish(office, date);
      await publish(masjid, date);

      moveTo(at(date, '08:55'));
      const clockIn = await act(m, 'CLOCK_IN');
      await act(control, 'CLOCK_IN', kCampus);
      // Inside the window, before the scheduled start: not yet covered (D1: at the start).
      moveTo(at(date, '13:00'));
      expect((await identify(m)).presenceChoices[0]).toMatchObject({
        withinWindow: true,
        alreadyCovered: false,
      });
      // After the start, still clocked in at the hall: already covered (D4).
      moveTo(at(date, '13:20'));
      expect((await identify(m)).presenceChoices[0]).toMatchObject({ alreadyCovered: true });
      expect((await identify(control, kCampus)).presenceChoices[0]).toMatchObject({
        alreadyCovered: false,
      });
      // The window closes at 13:25 (+10, inclusive): the job raises nothing for m.
      moveTo(at(date, '13:26'));
      await detectAll();
      expect(await prompts(m.id)).toEqual([]);
      expect((await prompts(control.id)).map((p) => p.status)).toEqual(['OPEN']);
      await recomputeAll();
      let view = await dayView(m.id, date);
      expect(view.presence).toEqual([]);
      const openSession = await prisma.timedSession.findFirstOrThrow({
        where: { personId: m.id },
      });
      expect(view.presenceCoverage).toEqual([
        {
          occurrenceId: salahOf.get(m.id),
          scheduledStartAt: new Date(at(date, '13:15')).toISOString(),
          provisional: true,
          directlyConfirmed: false,
          session: {
            startAt: openSession.startAt.toISOString(),
            endAt: null,
            status: 'OPEN',
            workLocationId: hall,
          },
        },
      ]);
      expect((await dayView(control.id, date)).presenceCoverage).toEqual([]);

      moveTo(at(date, '17:05'));
      await act(m, 'CLOCK_OUT');
      await act(control, 'CLOCK_OUT', kCampus);
      await recomputeAll();
      view = await dayView(m.id, date);
      expect(view.presenceCoverage).toHaveLength(1);
      expect(view.presenceCoverage[0]).toMatchObject({
        provisional: false,
        session: { status: 'CLOSED' },
      });
      // The kiosk clock ticks a millisecond per action (as in the D7 comparison below).
      expect(
        Math.abs(Date.parse(view.presenceCoverage[0]!.session!.endAt!) - at(date, '17:05')),
      ).toBeLessThan(50);
      expect(await prompts(m.id)).toEqual([]);

      // D7: coverage adds nothing. Same time, same allocations and totals as the control Person
      // whose session did not cover; no presence confirmation or event was invented.
      const [a, b] = [await dayRow(m.id, date), await dayRow(control.id, date)];
      for (const k of [
        'physicalMs',
        'netUniqueMs',
        'uniqueScheduledMs',
        'unscheduledMs',
      ] as const) {
        expect(Math.abs(Number(a[k]) - Number(b[k]))).toBeLessThan(50);
      }
      for (const k of [
        'presenceExpectedCount',
        'presenceConfirmedCount',
        'presenceFlaggedCount',
      ] as const) {
        expect(a[k]).toEqual(b[k]);
      }
      expect(a).toMatchObject({ derivationState: 'FULL', presenceConfirmedCount: 0 });
      const alloc = (id: string) =>
        prisma.attendanceAllocation.findMany({
          where: { personId: id },
          orderBy: { startAt: 'asc' },
        });
      const occIds = (await alloc(m.id)).map((x) => x.occurrenceId);
      const salahOcc = view.presenceCoverage[0]!.occurrenceId;
      expect(occIds).not.toContain(salahOcc);
      // The two Persons clocked in a few kiosk ticks (milliseconds) apart.
      const [am, ac] = [await alloc(m.id), await alloc(control.id)];
      expect(am.map((x) => x.role)).toEqual(ac.map((x) => x.role));
      am.forEach((x, i) =>
        expect(Math.abs(Number(x.netMs) - Number(ac[i]!.netMs))).toBeLessThan(50),
      );
      expect((await alloc(m.id)).reduce((s, x) => s + Number(x.netMs), 0)).toBe(
        Number(a.netUniqueMs),
      );
      expect(await prisma.attendancePresenceConfirmation.count({ where: { personId: m.id } })).toBe(
        0,
      );
      expect(
        (await prisma.attendanceEvent.findMany({ where: { personId: m.id } })).map((e) => e.type),
      ).toEqual(['CLOCK_IN', 'CLOCK_OUT']);
      expect(clockIn.eventId).toBeDefined();
    });

    it('D1 inclusive: a session that clocks out exactly at the scheduled start covers it', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '12:00'));
      await act(m, 'CLOCK_IN');
      moveTo(at(date, '13:15') - 1_000);
      const who = await identify(m);
      moveTo(at(date, '13:15'));
      captured(await kHall.capture(who.interactionToken, 'CLOCK_OUT'));
      const s = await prisma.timedSession.findFirstOrThrow({ where: { personId: m.id } });
      expect(s.endAt?.getTime()).toBe(at(date, '13:15'));
      moveTo(at(date, '13:30'));
      await detectAll();
      expect(await prompts(m.id)).toEqual([]);
      // A session that ends one minute before the start does not.
      const n = await member({ office: true });
      const date2 = nextDay();
      await salah(n.masjid, date2, '13:15', '13:45');
      await publish(masjid, date2);
      moveTo(at(date2, '12:00'));
      await act(n, 'CLOCK_IN');
      moveTo(at(date2, '13:14'));
      await act(n, 'CLOCK_OUT');
      moveTo(at(date2, '13:30'));
      await detectAll();
      expect((await prompts(n.id)).map((p) => p.status)).toEqual(['OPEN']);
    });
  });

  // =============================================================================================
  describe('D5: configurable windows and historical policy revisions', () => {
    it('30/10 then 20/15 from an effective date: confirmations, prompts and coverage follow the revision in force', async () => {
      // First among the scenarios that record evidence after the setup: a new policy needs no
      // attendance on or after its effective date, and corrections (later scenarios) are stamped
      // by the real database clock.
      await freshOwner();
      const masjid2 = await t.program(owner, `Synthetic Masjid Two ${t.letters()}`);
      for (const l of [hall, campus]) await link(masjid2, l);
      const tomorrow = addDays(localDateOf(clock.now().getTime()), 1);
      const p = await policy('PRESENCE', presenceRules(30, 10), tomorrow);
      await bind(p.id, 'PROGRAM', masjid2, tomorrow);
      const A = nextDay();
      const B = nextDay();
      // The Owner edits the window in Attendance → Policies, effective from B.
      const revised = await call(owner)(
        'post',
        `/attendance/policies/${p.id}/revisions`,
        {
          version: p.version,
          mode: 'PRESENCE',
          rules: presenceRules(20, 15),
          effectiveFrom: B,
          reason: 'Synthetic: the Owner widens the late side',
        },
        randomUUID(),
      );
      ok(revised, 201, (v) => v);
      const people: Member[] = [];
      for (let i = 0; i < 8; i++) people.push(await member({ program: masjid2, office: true }));
      const [a1, a2, a3, a4, b1, b2, b3, b4] = people;
      const occ = new Map<string, string>();
      for (const [x, date] of [
        [a1, A],
        [a2, A],
        [a3, A],
        [a4, A],
        [b1, B],
        [b2, B],
        [b3, B],
        [b4, B],
      ] as const) {
        occ.set(x!.id, (await salah(x!.masjid, date, '15:00', '15:30')).id);
      }
      await publish(masjid2, A);
      await publish(masjid2, B);
      const confirmAt = async (x: Member, instant: number) => {
        moveTo(instant - 1_000);
        const who = await identify(x);
        moveTo(instant);
        return captured(
          await kHall.capture(who.interactionToken, 'PRESENCE_CONFIRM', {
            occurrenceId: occ.get(x.id),
          }),
        ).presence?.status;
      };
      // Day A (30/10): −30 and +10 inside; −31 and +11 flagged.
      expect(await confirmAt(a1!, at(A, '14:29'))).toBe('FLAGGED');
      expect(await confirmAt(a2!, at(A, '14:30'))).toBe('CONFIRMED');
      moveTo(at(A, '14:45'));
      await act(a4!, 'CLOCK_IN'); // a4 is covered (clocked in at the hall)
      expect(await confirmAt(a3!, at(A, '15:10'))).toBe('CONFIRMED');
      moveTo(at(A, '15:10') + 1);
      await detectAll();
      expect(await prompts(a4!.id)).toEqual([]);
      const [c2] = await prisma.attendancePresenceConfirmation.findMany({
        where: { personId: a2!.id },
      });
      expect(c2).toMatchObject({
        windowOpensAt: new Date(at(A, '14:30')),
        windowClosesAt: new Date(at(A, '15:10')),
      });
      // Day B (20/15): −30 is now flagged; +15 inside; a missed duty is prompted only after +15.
      expect(await confirmAt(b1!, at(B, '14:30'))).toBe('FLAGGED');
      moveTo(at(B, '14:50'));
      await act(b4!, 'CLOCK_IN');
      expect(await confirmAt(b2!, at(B, '15:15'))).toBe('CONFIRMED');
      const [cb2] = await prisma.attendancePresenceConfirmation.findMany({
        where: { personId: b2!.id },
      });
      expect(cb2).toMatchObject({
        windowOpensAt: new Date(at(B, '14:40')),
        windowClosesAt: new Date(at(B, '15:15')),
        withinWindow: true,
      });
      expect(cb2!.policyRevisionId).not.toBe(c2!.policyRevisionId);
      moveTo(at(B, '15:16'));
      await detectAll();
      expect((await prompts(b3!.id)).map((x) => x.status)).toEqual(['OPEN']);
      expect(await prompts(b4!.id)).toEqual([]);
      // Day A's records keep the revision they were judged under.
      expect(
        (
          await prisma.attendancePresenceConfirmation.findFirstOrThrow({
            where: { personId: a2!.id },
          })
        ).windowClosesAt,
      ).toEqual(new Date(at(A, '15:10')));
    });
  });

  // =============================================================================================
  describe('D2, D3: breaks, other and unknown locations', () => {
    it('on a break at the start, clocked in at another location, or a manual entry: not covered, prompt raised', async () => {
      const date = nextDay();
      const onBreak = await member({ office: true });
      const elsewhere = await member({ office: true });
      const paper = await member({ office: true });
      const noLocation = await member({ office: true });
      for (const x of [onBreak, elsewhere, paper]) await salah(x.masjid, date, '13:15', '13:45');
      await salah(noLocation.masjid, date, '13:15', '13:45', 'Dhuhr', null);
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(onBreak, 'CLOCK_IN');
      await act(elsewhere, 'CLOCK_IN', kCampus);
      await act(noLocation, 'CLOCK_IN');
      moveTo(at(date, '13:10'));
      await act(onBreak, 'BREAK_START');
      moveTo(at(date, '13:20'));
      // On break at the start: the kiosk does not show it as covered (D2).
      expect((await identify(onBreak)).presenceChoices[0]).toMatchObject({ alreadyCovered: false });
      await act(onBreak, 'BREAK_END');
      moveTo(at(date, '13:26'));
      await detectAll();
      for (const x of [onBreak, elsewhere, noLocation]) {
        expect((await prompts(x.id)).map((p) => p.status)).toEqual(['OPEN']);
      }
      // A manual (paper) session has no kiosk, so no known location (D3).
      moveTo(at(date, '16:30'));
      await act(onBreak, 'CLOCK_OUT');
      await act(elsewhere, 'CLOCK_OUT', kCampus);
      await act(noLocation, 'CLOCK_OUT');
      await manual(paper.id, 'CLOCK_IN', at(date, '09:00'));
      await manual(paper.id, 'CLOCK_OUT', at(date, '16:00'));
      await recomputeAll();
      expect((await prompts(paper.id)).map((p) => p.status)).toEqual(['OPEN']);
      for (const x of [onBreak, elsewhere, paper, noLocation]) {
        expect((await dayView(x.id, date)).presenceCoverage).toEqual([]);
      }
    });
  });

  // =============================================================================================
  describe('D2 break boundary (Owner decision 2027-01-02): break start ≤ Salah start < break end', () => {
    // Kiosk captures are stamped "now" (plus a 1 ms tick per request), so every break boundary is
    // first recorded at the kiosk and then set to its exact instant by a supervisor correction,
    // once the session is closed (an open session cannot be corrected). Detection runs only after
    // the corrections, so each prompt reflects the corrected evidence.
    async function withDhuhr(date: string): Promise<{ m: Member; dutyId: string }> {
      const m = await member({ office: true });
      const d = await salah(m.masjid, date, '13:15', '13:45');
      return { m, dutyId: d.id };
    }

    it('ends before, exactly at, or after the start; starts at or after the start: covered only when the start is outside [start, end)', async () => {
      const date = nextDay();
      const cases = [
        { name: 'ends 1 minute before', start: '13:00', end: '13:14', covered: true },
        { name: 'ends exactly at the start', start: '13:00', end: '13:15', covered: true },
        { name: 'ends 1 minute after', start: '13:00', end: '13:16', covered: false },
        { name: 'starts exactly at the start', start: '13:15', end: '13:30', covered: false },
        { name: 'starts 1 minute after', start: '13:16', end: '13:30', covered: true },
      ];
      const people = [];
      for (const c of cases) people.push({ c, ...(await withDhuhr(date)) });
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      for (const x of people) await act(x.m, 'CLOCK_IN');
      moveTo(at(date, '11:00'));
      const starts = [];
      for (const x of people) starts.push((await act(x.m, 'BREAK_START')).eventId);
      moveTo(at(date, '11:05'));
      const ends = [];
      for (const x of people) ends.push((await act(x.m, 'BREAK_END')).eventId);
      moveTo(at(date, '16:00'));
      for (const x of people) await act(x.m, 'CLOCK_OUT');
      // Set each break to its exact boundary (end first, so the break never ends before it starts).
      moveTo(at(date, '16:30'));
      for (const [i, x] of people.entries()) {
        await correct(ends[i]!, at(date, x.c.end));
        await correct(starts[i]!, at(date, x.c.start));
      }
      await recomputeAll();
      await detectAll();
      await recomputeAll();
      for (const x of people) {
        const coverage = (await dayView(x.m.id, date)).presenceCoverage;
        const p = await prompts(x.m.id);
        expect([x.c.name, coverage.map((c) => c.occurrenceId)]).toEqual([
          x.c.name,
          x.c.covered ? [x.dutyId] : [],
        ]);
        expect([x.c.name, p.map((y) => [y.occurrenceId, y.status])]).toEqual([
          x.c.name,
          x.c.covered ? [] : [[x.dutyId, 'OPEN']],
        ]);
      }
    });

    it('an open break at the start prevents coverage; a break end corrected to the start then covers (the prompt stays for review)', async () => {
      const date = nextDay();
      const { m, dutyId } = await withDhuhr(date);
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      moveTo(at(date, '13:10'));
      await act(m, 'BREAK_START');
      // The window closes while the break is still open: not covered (D2), the prompt is raised.
      moveTo(at(date, '13:26'));
      await detectAll();
      await recomputeAll();
      expect((await prompts(m.id)).map((p) => [p.occurrenceId, p.status])).toEqual([
        [dutyId, 'OPEN'],
      ]);
      expect((await dayView(m.id, date)).presenceCoverage).toEqual([]);
      moveTo(at(date, '14:00'));
      const end = await act(m, 'BREAK_END');
      moveTo(at(date, '16:00'));
      await act(m, 'CLOCK_OUT');
      await recomputeAll();
      // Still on break at 13:15 with the break ending at 14:00.
      expect((await dayView(m.id, date)).presenceCoverage).toEqual([]);
      // The supervisor corrects the break end to exactly 13:15: back on duty at the start.
      moveTo(at(date, '16:30'));
      await correct(end.eventId, at(date, '13:15'));
      await recomputeAll();
      await recomputeAll();
      expect((await dayView(m.id, date)).presenceCoverage.map((c) => c.occurrenceId)).toEqual([
        dutyId,
      ]);
      // D6: the obsolete prompt is not closed silently; a reviewer dismisses it.
      expect((await prompts(m.id)).map((p) => p.status)).toEqual(['OPEN']);
    });

    it('corrections that move a break boundary across the start: coverage follows; removal after a dismissal raises the prompt once', async () => {
      const date = nextDay();
      // A: break 13:00–13:10 (covered, no prompt), then its end is corrected to 13:20.
      const a = await withDhuhr(date);
      // B: break 13:00–13:20 (not covered, prompt), its end corrected to 13:10, the prompt
      // dismissed, then corrected back to 13:20.
      const b = await withDhuhr(date);
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      for (const x of [a, b]) await act(x.m, 'CLOCK_IN');
      moveTo(at(date, '13:00'));
      for (const x of [a, b]) await act(x.m, 'BREAK_START');
      moveTo(at(date, '13:10'));
      const aEnd = await act(a.m, 'BREAK_END');
      moveTo(at(date, '13:20'));
      const bEnd = await act(b.m, 'BREAK_END');
      moveTo(at(date, '13:26'));
      await detectAll();
      await recomputeAll();
      expect(await prompts(a.m.id)).toEqual([]);
      expect((await prompts(b.m.id)).map((p) => p.status)).toEqual(['OPEN']);
      moveTo(at(date, '16:00'));
      for (const x of [a, b]) await act(x.m, 'CLOCK_OUT');
      await recomputeAll();

      // A: 13:10 → 13:20 (start − 5 → start + 5): coverage removed, the prompt raised once.
      moveTo(at(date, '16:30'));
      await correct(aEnd.eventId, at(date, '13:20'));
      await recomputeAll();
      await recomputeAll();
      await detectAll();
      let pa = await prompts(a.m.id);
      expect(pa.map((p) => [p.occurrenceId, p.status, p.details])).toEqual([
        [a.dutyId, 'OPEN', { role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' }],
      ]);
      expect((await dayView(a.m.id, date)).presenceCoverage).toEqual([]);

      // B: 13:20 → 13:10 (start + 5 → start − 5): covered; the OPEN prompt stays for review (D6).
      const bFirst = await correct(bEnd.eventId, at(date, '13:10'));
      await recomputeAll();
      expect((await dayView(b.m.id, date)).presenceCoverage.map((c) => c.occurrenceId)).toEqual([
        b.dutyId,
      ]);
      let pb = await prompts(b.m.id);
      expect(pb.map((p) => p.status)).toEqual(['OPEN']);
      moveTo(at(date, '16:40'));
      await freshOwner();
      ok(
        await call(owner)('post', `/attendance/exceptions/${pb[0]!.id}/resolve`, {
          version: pb[0]!.version,
          resolution: 'DISMISSED',
          reason: 'Break ended before the start after correction (synthetic)',
        }),
        200,
        (v) => v,
      );
      await recomputeAll();
      // Moved back across the start after the dismissal: raised once more under a chained key.
      moveTo(at(date, '16:50'));
      await correct(bFirst.eventId, at(date, '13:20'));
      await recomputeAll();
      await recomputeAll();
      await detectAll();
      pb = await prompts(b.m.id);
      expect(pb.map((p) => p.status)).toEqual(['DISMISSED', 'OPEN']);
      expect(pb[1]!.dedupeKey).toBe(`${pb[0]!.dedupeKey}:R:${pb[0]!.id}`);
      expect(pb[1]!.details).toEqual({ role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' });
      // A repeat recompute changes nothing (idempotent).
      await recomputeAll();
      pa = await prompts(a.m.id);
      expect(pa).toHaveLength(1);
      expect(await prompts(b.m.id)).toHaveLength(2);
    });
  });

  // =============================================================================================
  describe('D2 auto-closed breaks (Owner decision 2027-01-02): a clock-out that closes a break at the start does not cover', () => {
    async function withDhuhr(date: string): Promise<{ m: Member; dutyId: string }> {
      const m = await member({ office: true });
      const d = await salah(m.masjid, date, '13:15', '13:45');
      return { m, dutyId: d.id };
    }
    const coveredIds = async (personId: string, date: string) =>
      (await dayView(personId, date)).presenceCoverage.map((c) => c.occurrenceId);
    const promptStates = async (personId: string) =>
      (await prompts(personId)).map((p) => [p.occurrenceId, p.status]);
    const autoClosedBreaks = (personId: string) =>
      prisma.sessionBreak.findMany({
        where: { personId, session: { status: { not: 'VOID' } } },
        select: { autoClosed: true },
      });
    async function dismiss(personId: string) {
      const [p] = (await prompts(personId)).filter((x) => x.status === 'OPEN');
      await freshOwner();
      ok(
        await call(owner)('post', `/attendance/exceptions/${p!.id}/resolve`, {
          version: p!.version,
          resolution: 'DISMISSED',
          reason: 'Reviewed (synthetic)',
        }),
        200,
        (v) => v,
      );
    }

    it('kiosk clock-outs corrected to exactly the start: an auto-closed break does not cover; an explicit return or no break does', async () => {
      const date = nextDay();
      const auto = await withDhuhr(date); // break 13:00, never ended; clock-out 13:15
      const both = await withDhuhr(date); // break 13:00–13:15 (explicit), clock-out 13:15
      const plain = await withDhuhr(date); // no break; clock-out 13:15
      const later = await withDhuhr(date); // break 13:00–13:15 (explicit), clock-out 16:00
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      for (const x of [auto, both, plain, later]) await act(x.m, 'CLOCK_IN');
      moveTo(at(date, '11:00'));
      const starts = new Map<Member, string>();
      for (const x of [auto, both, later]) starts.set(x.m, (await act(x.m, 'BREAK_START')).eventId);
      moveTo(at(date, '11:05'));
      const ends = new Map<Member, string>();
      for (const x of [both, later]) ends.set(x.m, (await act(x.m, 'BREAK_END')).eventId);
      moveTo(at(date, '16:00'));
      const outs = new Map<Member, string>();
      // The kiosk clock-out closes `auto`'s open break automatically (auto_closed).
      for (const x of [auto, both, plain, later])
        outs.set(x.m, (await act(x.m, 'CLOCK_OUT')).eventId);
      expect(await autoClosedBreaks(auto.m.id)).toEqual([{ autoClosed: true }]);
      expect(await autoClosedBreaks(both.m.id)).toEqual([{ autoClosed: false }]);

      // A supervisor corrects each to its exact instants (clock-out first, then break end, then
      // break start, so the chronology holds at every step).
      moveTo(at(date, '16:30'));
      for (const x of [auto, both, plain]) await correct(outs.get(x.m)!, at(date, '13:15'));
      for (const x of [both, later]) await correct(ends.get(x.m)!, at(date, '13:15'));
      for (const x of [auto, both, later]) await correct(starts.get(x.m)!, at(date, '13:00'));
      // The corrected auto-closed break still ends with the (corrected) clock-out.
      expect(await autoClosedBreaks(auto.m.id)).toEqual([{ autoClosed: true }]);
      await recomputeAll();
      await detectAll();
      await recomputeAll();

      expect(await coveredIds(auto.m.id, date)).toEqual([]);
      expect(await promptStates(auto.m.id)).toEqual([[auto.dutyId, 'OPEN']]);
      for (const x of [both, plain, later]) {
        expect(await coveredIds(x.m.id, date)).toEqual([x.dutyId]);
        expect(await prompts(x.m.id)).toEqual([]);
      }
    });

    it('supervisor-entered clock-outs: coverage is recalculated, the prompt is raised once and never duplicated', async () => {
      const date = nextDay();
      const auto = await withDhuhr(date); // paper: break from 13:00, clock-out 13:15
      const both = await withDhuhr(date); // paper: break 13:00–13:15, clock-out 13:16
      const plain = await withDhuhr(date); // paper: clock-out 13:15
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      for (const x of [auto, both, plain]) await act(x.m, 'CLOCK_IN');
      // At the window's close each open session covers provisionally: no prompt.
      moveTo(at(date, '13:26'));
      await detectAll();
      await recomputeAll();
      for (const x of [auto, both, plain]) {
        expect(await coveredIds(x.m.id, date)).toEqual([x.dutyId]);
        expect(await prompts(x.m.id)).toEqual([]);
      }

      // Later the supervisor enters the paper sheet (backdated manual events).
      moveTo(at(date, '16:30'));
      await manual(auto.m.id, 'BREAK_START', at(date, '13:00'));
      const autoOut = await manual(auto.m.id, 'CLOCK_OUT', at(date, '13:15'));
      await manual(both.m.id, 'BREAK_START', at(date, '13:00'));
      await manual(both.m.id, 'BREAK_END', at(date, '13:15'));
      // Manual entry needs each event strictly after the last, so a clock-out at the same instant
      // as the return is refused here (a correction can set it; see the previous test).
      await freshOwner();
      problem(
        await call(owner)(
          'post',
          '/attendance/events',
          {
            personId: both.m.id,
            type: 'CLOCK_OUT',
            occurredAt: new Date(at(date, '13:15')).toISOString(),
            reason: 'Synthetic paper sheet',
          },
          randomUUID(),
        ),
        409,
        'ATTENDANCE_CHRONOLOGY',
      );
      await manual(both.m.id, 'CLOCK_OUT', at(date, '13:16'));
      await manual(plain.m.id, 'CLOCK_OUT', at(date, '13:15'));
      expect(await autoClosedBreaks(auto.m.id)).toEqual([{ autoClosed: true }]);
      expect(await autoClosedBreaks(both.m.id)).toEqual([{ autoClosed: false }]);
      await recomputeAll();
      await recomputeAll();
      await detectAll();

      // The auto-closed break removes the provisional coverage: raised once.
      expect(await coveredIds(auto.m.id, date)).toEqual([]);
      expect((await prompts(auto.m.id)).map((p) => [p.occurrenceId, p.status, p.details])).toEqual([
        [auto.dutyId, 'OPEN', { role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' }],
      ]);
      // An explicit return at the start, or a clock-out at the start with no break: still covered,
      // no prompt.
      for (const x of [both, plain]) {
        expect(await coveredIds(x.m.id, date)).toEqual([x.dutyId]);
        expect(await prompts(x.m.id)).toEqual([]);
      }

      // Repeated recalculation and detection add nothing (idempotent, no duplicate).
      await recomputeAll();
      await detectAll();
      await recomputeAll();
      expect(await promptStates(auto.m.id)).toEqual([[auto.dutyId, 'OPEN']]);

      // Dismissed; then the clock-out is corrected later and back again. The Person was on the
      // break throughout, never covered since the dismissal: no new prompt.
      moveTo(at(date, '16:40'));
      await dismiss(auto.m.id);
      await recomputeAll();
      moveTo(at(date, '16:50'));
      const moved = await correct(autoOut.eventId, at(date, '13:20'));
      await recomputeAll();
      await recomputeAll();
      await detectAll();
      moveTo(at(date, '17:00'));
      await correct(moved.eventId, at(date, '13:15'));
      await recomputeAll();
      await recomputeAll();
      await detectAll();
      expect(await coveredIds(auto.m.id, date)).toEqual([]);
      expect(await promptStates(auto.m.id)).toEqual([[auto.dutyId, 'DISMISSED']]);
    });

    it('D6: a prompt dismissed during an open break is not re-raised when a backdated clock-out closes the break at or before the start', async () => {
      const date = nextDay();
      const atStart = await withDhuhr(date); // clock-out entered at 13:15
      const before = await withDhuhr(date); // clock-out entered at 13:10
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      for (const x of [atStart, before]) await act(x.m, 'CLOCK_IN');
      moveTo(at(date, '13:00'));
      for (const x of [atStart, before]) await act(x.m, 'BREAK_START');
      // On an open break when the window closes: not covered, the prompt is raised.
      moveTo(at(date, '13:26'));
      await detectAll();
      await recomputeAll();
      for (const x of [atStart, before]) {
        expect(await promptStates(x.m.id)).toEqual([[x.dutyId, 'OPEN']]);
      }
      moveTo(at(date, '14:00'));
      for (const x of [atStart, before]) await dismiss(x.m.id);
      await recomputeAll();
      // The supervisor enters the forgotten clock-outs; each closes the open break.
      moveTo(at(date, '16:30'));
      await manual(atStart.m.id, 'CLOCK_OUT', at(date, '13:15'));
      await manual(before.m.id, 'CLOCK_OUT', at(date, '13:10'));
      await recomputeAll();
      await recomputeAll();
      await detectAll();
      for (const x of [atStart, before]) {
        expect(await autoClosedBreaks(x.m.id)).toEqual([{ autoClosed: true }]);
        expect(await coveredIds(x.m.id, date)).toEqual([]);
        // Nothing covered it when it was dismissed, so nothing was removed: no re-raise.
        expect(await promptStates(x.m.id)).toEqual([[x.dutyId, 'DISMISSED']]);
      }
    });
  });

  // =============================================================================================
  describe('D1 safeguard: missing clock-out', () => {
    it('an open session covers provisionally; once unresolved it covers only up to its last evidence; a clock-out restores it', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const dhuhr = await salah(m.masjid, date, '13:15', '13:45', 'Dhuhr');
      const maghrib = await salah(m.masjid, date, '20:30', '20:50', 'Maghrib');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      moveTo(at(date, '14:00'));
      await act(m, 'BREAK_START');
      moveTo(at(date, '14:30'));
      await act(m, 'BREAK_END');
      // Both windows close while the session is open: provisionally covered, no prompt.
      moveTo(at(date, '20:45'));
      await detectAll();
      expect(await prompts(m.id)).toEqual([]);
      // The Person forgot to clock out. The maximum (960 minutes) passes at 01:00.
      moveTo(at(addDays(date, 1), '01:05'));
      await detectAll();
      expect((await jobs.detection.run()).failed).toBe(0);
      const s = await prisma.timedSession.findFirstOrThrow({ where: { personId: m.id } });
      expect(s.status).toBe('UNRESOLVED');
      await recomputeAll();
      // The last recorded evidence is the break end (14:30): Dhuhr stays covered, Maghrib is not.
      const p = await prompts(m.id);
      expect(p.map((x) => [x.occurrenceId, x.status, x.details])).toEqual([
        [maghrib.id, 'OPEN', { role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' }],
      ]);
      let view = await dayView(m.id, date);
      expect(view.presenceCoverage.map((c) => [c.occurrenceId, c.provisional])).toEqual([
        [dhuhr.id, true],
      ]);
      await manual(m.id, 'CLOCK_OUT', at(date, '21:00'));
      await recomputeAll();
      // The clock-out (recorded by an authorized manager) closes the session: both covered again.
      view = await dayView(m.id, date);
      expect(view.presenceCoverage.map((c) => [c.occurrenceId, c.provisional])).toEqual([
        [dhuhr.id, false],
        [maghrib.id, false],
      ]);
      // D6: the prompt raised meanwhile stays for a reviewer to dismiss (never closed silently).
      expect((await prompts(m.id)).map((x) => x.status)).toEqual(['OPEN']);
    });
  });

  // =============================================================================================
  describe('D6: corrections and voids re-evaluate the prompt', () => {
    it('a correction that removes coverage raises the prompt; restoring it leaves it for review; removal after a dismissal raises it once more', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      const clockIn = await act(m, 'CLOCK_IN');
      moveTo(at(date, '16:00'));
      await act(m, 'CLOCK_OUT');
      await detectAll();
      await recomputeAll();
      expect(await prompts(m.id)).toEqual([]);

      // The clock-in was really 13:30 (after the start): coverage removed.
      moveTo(at(date, '17:00'));
      const first = await correct(clockIn.eventId, at(date, '13:30'));
      await recomputeAll();
      let p = await prompts(m.id);
      expect(p.map((x) => [x.status, x.details])).toEqual([
        ['OPEN', { role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' }],
      ]);
      expect((await dayView(m.id, date)).presenceCoverage).toEqual([]);

      // Corrected back to 09:00: covered again; the prompt is obsolete but stays OPEN (D6).
      moveTo(at(date, '17:10'));
      const second = await correct(first.eventId, at(date, '09:00'));
      await recomputeAll();
      expect((await dayView(m.id, date)).presenceCoverage).toHaveLength(1);
      p = await prompts(m.id);
      expect(p.map((x) => x.status)).toEqual(['OPEN']);

      // The masjid program manager dismisses it (D10: program scope, not the Owner).
      const role = await customRole(
        app,
        'Masjid manager',
        ['workforce.read', 'attendance.read', 'attendance.manage'],
        ['PROGRAM'],
      );
      const manager = await scopedActor(app, 'Masjid Manager', role, 'PROGRAM', masjid);
      moveTo(at(date, '17:20'));
      ok(
        await call(await fresh(manager))('post', `/attendance/exceptions/${p[0]!.id}/resolve`, {
          version: p[0]!.version,
          resolution: 'DISMISSED',
          reason: 'Covered by the corrected timed session (synthetic)',
        }),
        200,
        (v) => v,
      );
      await recomputeAll();
      expect((await prompts(m.id)).map((x) => x.status)).toEqual(['DISMISSED']);

      // Coverage removed again after the dismissal: raised once more, under a chained key.
      moveTo(at(date, '17:30'));
      await correct(second.eventId, at(date, '13:40'));
      await recomputeAll();
      await recomputeAll();
      p = await prompts(m.id);
      expect(p.map((x) => x.status)).toEqual(['DISMISSED', 'OPEN']);
      expect(p[1]!.dedupeKey).toBe(`${p[0]!.dedupeKey}:R:${p[0]!.id}`);
    });

    it('a backdated clock-out that ends an open session before the start raises the prompt once (review H1)', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const dhuhr = await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      // The window closes (13:25) while the session is open: provisionally covered, no prompt.
      moveTo(at(date, '13:50'));
      await detectAll();
      await recomputeAll();
      expect(await prompts(m.id)).toEqual([]);
      const open = await prisma.timedSession.findFirstOrThrow({ where: { personId: m.id } });
      expect(open.status).toBe('OPEN');
      // The supervisor records the real departure, 13:00, from the paper sheet: the session is
      // closed in place (not voided) before the start, so the provisional coverage is gone.
      moveTo(at(date, '14:00'));
      await manual(m.id, 'CLOCK_OUT', at(date, '13:00'));
      await recomputeAll();
      const closed = await prisma.timedSession.findFirstOrThrow({ where: { personId: m.id } });
      expect(closed).toMatchObject({
        id: open.id,
        status: 'CLOSED',
        endAt: new Date(at(date, '13:00')),
      });
      expect((await dayView(m.id, date)).presenceCoverage).toEqual([]);
      let p = await prompts(m.id);
      expect(p.map((x) => [x.occurrenceId, x.status, x.details])).toEqual([
        [dhuhr.id, 'OPEN', { role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' }],
      ]);
      expect(p[0]!.dedupeKey).toMatch(
        new RegExp(`^PRESENCE_NOT_CONFIRMED:${m.id}:${dhuhr.id}:[0-9a-f]+$`),
      );
      // Neither the job nor another recompute raises it again.
      moveTo(at(date, '14:30'));
      await detectAll();
      await recomputeAll();
      p = await prompts(m.id);
      expect(p.map((x) => x.status)).toEqual(['OPEN']);
    });

    it('a prompt closed while an open session covered, then a backdated clock-out before the start: raised once more under a chained key (review H1)', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const dhuhr = await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      moveTo(at(date, '13:50'));
      await detectAll();
      await recomputeAll();
      expect(await prompts(m.id)).toEqual([]);
      // Fixture: a prompt under the job's own key for this duty, as if raised earlier, which a
      // reviewer then dismisses while the OPEN session still covers it provisionally. No API path
      // produces this pre-state (a kiosk clock-in is stamped now, an open session cannot be
      // corrected, and a manual clock-in has no kiosk location), so it is placed through the same
      // `raiseException` the job uses. Everything after it goes through the API and the jobs.
      const r = await presenceResponsibility(prisma, m.id, dhuhr.id);
      if (!r) throw new Error('no responsibility');
      await prisma.$transaction((tx) =>
        raiseException(tx, {
          personId: m.id,
          type: 'PRESENCE_NOT_CONFIRMED',
          localDate: r.localDate,
          occurrenceId: r.occurrenceId,
          ownerProgramId: r.ownerProgramId,
          dedupe: notConfirmedKey(m.id, r),
          details: { role: r.role },
          now: clock.now(),
        }),
      );
      let p = await prompts(m.id);
      expect(p).toHaveLength(1);
      moveTo(at(date, '13:55'));
      await freshOwner();
      ok(
        await call(owner)('post', `/attendance/exceptions/${p[0]!.id}/resolve`, {
          version: p[0]!.version,
          resolution: 'DISMISSED',
          reason: 'Covered by the open timed session (synthetic)',
        }),
        200,
        (v) => v,
      );
      await recomputeAll();
      expect((await prompts(m.id)).map((x) => x.status)).toEqual(['DISMISSED']);
      // The supervisor records the real departure, 13:00: the session is closed in place before
      // the start. The coverage the reviewer relied on is gone: raised again, chained, once.
      moveTo(at(date, '14:00'));
      await manual(m.id, 'CLOCK_OUT', at(date, '13:00'));
      await recomputeAll();
      await recomputeAll();
      moveTo(at(date, '14:30'));
      await detectAll();
      await recomputeAll();
      p = await prompts(m.id);
      expect(p.map((x) => [x.occurrenceId, x.status])).toEqual([
        [dhuhr.id, 'DISMISSED'],
        [dhuhr.id, 'OPEN'],
      ]);
      expect(p[1]!.dedupeKey).toBe(`${p[0]!.dedupeKey}:R:${p[0]!.id}`);
      expect(p[1]!.details).toEqual({ role: 'ORIGINAL', cause: 'TIMED_COVERAGE_REMOVED' });
    });

    it("a recompute between the job's Person-day commit and its watermark advance still raises the prompt (review M2)", async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const dhuhr = await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      // The job has caught up to 13:20, before the window closes (13:25).
      moveTo(at(date, '13:20'));
      await detectAll();
      // Mid-chunk: the job examines and commits this Person-day for (13:20, 13:50] (covered, so no
      // prompt) but has not yet moved its watermark past the window close.
      moveTo(at(date, '13:50'));
      const [w] = await prisma.$queryRaw<{ activated_at: Date; watermark: Date }[]>`
        SELECT activated_at, watermark FROM attendance_job_watermarks
        WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
      expect(w!.watermark).toEqual(new Date(at(date, '13:20')));
      expect(
        await jobs.presenceDetection.detectOne(
          m.id,
          date,
          w!.activated_at,
          w!.watermark,
          new Date(at(date, '13:50')),
        ),
      ).toBe(0);
      expect(await prompts(m.id)).toEqual([]);
      moveTo(at(date, '14:00'));
      await manual(m.id, 'CLOCK_OUT', at(date, '13:00'));
      await recomputeAll();
      let p = await prompts(m.id);
      expect(p.map((x) => [x.occurrenceId, x.status, x.details])).toEqual([
        [dhuhr.id, 'OPEN', { role: 'ORIGINAL' }],
      ]);
      // The job then completes the chunk: its watermark moves past the window close (as the job
      // does, forward only, after the chunk's Person-days), so it never examines this duty again.
      // Before the fix this is where the prompt was lost for good.
      await prisma.$executeRaw`
        UPDATE attendance_job_watermarks SET watermark = ${new Date(at(date, '13:50'))}::timestamptz
        WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION' AND watermark = ${w!.watermark}::timestamptz`;
      await detectAll();
      await recomputeAll();
      p = await prompts(m.id);
      expect(p.map((x) => [x.occurrenceId, x.status])).toEqual([[dhuhr.id, 'OPEN']]);
    });

    it('a voided clock-in voids the session: the prompt is raised; a Person without timed evidence is untouched', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      const clockIn = await act(m, 'CLOCK_IN');
      moveTo(at(date, '16:00'));
      await act(m, 'CLOCK_OUT');
      await detectAll();
      await recomputeAll();
      expect(await prompts(m.id)).toEqual([]);
      moveTo(at(date, '16:30'));
      await voidEvent(clockIn.eventId);
      await recomputeAll();
      expect(
        await prisma.timedSession.count({ where: { personId: m.id, status: { not: 'VOID' } } }),
      ).toBe(0);
      expect((await prompts(m.id)).map((x) => x.status)).toEqual(['OPEN']);
      expect((await dayView(m.id, date)).presenceCoverage).toEqual([]);
    });
  });

  // =============================================================================================
  describe('duplicates and counting (D4, D7)', () => {
    it('a covered duty confirmed at the kiosk: one confirmation, counted once, the session untouched', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const occ = await salah(m.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      const before = await prisma.timedSession.findFirstOrThrow({ where: { personId: m.id } });
      moveTo(at(date, '13:20'));
      const who = await identify(m);
      expect(who.presenceChoices).toEqual([
        expect.objectContaining({ occurrenceId: occ.id, alreadyCovered: true }),
      ]);
      const res = captured(
        await kHall.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }),
      );
      expect(res.presence?.status).toBe('CONFIRMED');
      expect((await identify(m)).presenceChoices).toEqual([]);
      expect(await prisma.timedSession.findFirstOrThrow({ where: { personId: m.id } })).toEqual(
        before,
      );
      moveTo(at(date, '17:00'));
      await act(m, 'CLOCK_OUT');
      await detectAll();
      await recomputeAll();
      expect(await prompts(m.id)).toEqual([]);
      const view = await dayView(m.id, date);
      expect(view.presence).toHaveLength(1);
      expect(view.presenceCoverage).toEqual([
        expect.objectContaining({ occurrenceId: occ.id, directlyConfirmed: true }),
      ]);
      expect(view.totals?.presence).toEqual({ expected: 1, confirmed: 1, flagged: 0 });
      expect(await prisma.attendancePresenceConfirmation.count({ where: { personId: m.id } })).toBe(
        1,
      );
    });
  });

  // =============================================================================================
  describe('D10: program-scoped review and visibility', () => {
    it('the masjid manager sees the coverage without the session; another program sees neither', async () => {
      const date = nextDay();
      const m = await member({ office: true });
      const missed = await member({ office: true });
      await salah(m.masjid, date, '13:15', '13:45');
      await salah(missed.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      await act(m, 'CLOCK_IN');
      await act(missed, 'CLOCK_IN', kCampus);
      moveTo(at(date, '15:00'));
      await act(m, 'CLOCK_OUT');
      await act(missed, 'CLOCK_OUT', kCampus);
      await detectAll();
      await recomputeAll();
      const masjidRole = await customRole(
        app,
        'Masjid manager',
        ['workforce.read', 'attendance.read', 'attendance.manage'],
        ['PROGRAM'],
      );
      const schoolRole = await customRole(
        app,
        'School manager',
        ['workforce.read', 'attendance.read', 'attendance.manage'],
        ['PROGRAM'],
      );
      const masjidMgr = await scopedActor(app, 'Masjid Mgr', masjidRole, 'PROGRAM', masjid);
      const schoolMgr = await scopedActor(app, 'School Mgr', schoolRole, 'PROGRAM', office);

      const clipped = await dayView(m.id, date, masjidMgr);
      expect(clipped.visibility).toBe('CLIPPED');
      expect(clipped.presenceCoverage).toEqual([
        expect.objectContaining({ provisional: false, directlyConfirmed: false, session: null }),
      ]);
      const other = await dayView(m.id, date, schoolMgr);
      expect(other.visibility).toBe('CLIPPED');
      expect(other.presenceCoverage).toEqual([]);
      expect((await dayView(m.id, date)).presenceCoverage[0]?.session?.workLocationId).toBe(hall);

      // The missed duty's prompt: reviewable by the masjid manager, invisible to the school's.
      const [prompt] = await prompts(missed.id);
      expect(prompt?.ownerProgramId).toBe(masjid);
      expect((await call(schoolMgr)('get', `/attendance/exceptions/${prompt!.id}`)).status).toBe(
        404,
      );
      ok(await call(masjidMgr)('get', `/attendance/exceptions/${prompt!.id}`), 200, (v) => v);
      ok(
        await call(masjidMgr)('post', `/attendance/exceptions/${prompt!.id}/resolve`, {
          version: prompt!.version,
          resolution: 'DISMISSED',
          reason: 'Confirmed with the Imam in person (synthetic)',
        }),
        200,
        (v) => v,
      );
      // Dismissed stays dismissed: nothing removed coverage, so no derivation re-raises it.
      moveTo(at(date, '16:00'));
      await manual(missed.id, 'CLOCK_IN', at(date, '15:30'));
      await manual(missed.id, 'CLOCK_OUT', at(date, '15:45'));
      await recomputeAll();
      expect((await prompts(missed.id)).map((x) => x.status)).toEqual(['DISMISSED']);
    });
  });

  // =============================================================================================
  describe('D3: a kiosk that has recorded attendance keeps its location', () => {
    it('refuses to move a used registration; allows an unused one, and other edits of a used one', async () => {
      await freshOwner();
      const device = await prisma.kioskDevice.findUniqueOrThrow({ where: { id: kHall.deviceId } });
      const refused = problem(
        await call(owner)('patch', `/attendance/kiosks/${kHall.deviceId}`, {
          version: device.version,
          workLocationId: campus,
        }),
        409,
        'CONFLICT',
      );
      expect(refused.detail).toMatch(/recorded attendance.*register a new kiosk/i);
      expect(
        (await prisma.kioskDevice.findUniqueOrThrow({ where: { id: kHall.deviceId } }))
          .workLocationId,
      ).toBe(hall);
      // The same location (no move) and other fields stay editable.
      ok(
        await call(owner)('patch', `/attendance/kiosks/${kHall.deviceId}`, {
          version: device.version,
          workLocationId: hall,
          name: `Renamed hall kiosk ${t.letters()}`,
        }),
        200,
        (v) => v,
      );
      // An unused registration can still be moved.
      const created = ok(
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Unused kiosk ${t.letters()}`,
            workLocationId: hall,
            permittedActions: ['CLOCK'],
          },
          randomUUID(),
        ),
        201,
        (v) => createKioskDeviceResponseSchema.parse(v),
      );
      ok(
        await call(owner)('patch', `/attendance/kiosks/${created.device.id}`, {
          version: created.device.version,
          workLocationId: campus,
        }),
        200,
        (v) => v,
      );
    });
  });
});
