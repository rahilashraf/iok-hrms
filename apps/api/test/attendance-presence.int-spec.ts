import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  coverageAssignmentSchema,
  coverageRequirementSchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskCaptureResponseSchema,
  kioskIdentifyResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { presenceResponsibilities } from '../src/attendance-presence/presence-responsibilities.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { presenceDifferentialSweep } from './support/presence-differential.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * Phase 4, Batch 4.4: generic responsibility check-ins (ARCHITECTURE §6; OPEN-DECISIONS §0h,
 * 4.4-Q1..Q8; P4-D11). Real API, real Phase 3 scheduling, coverage and publication (no mocked
 * publication path), signed kiosk requests (IOK-KIOSK-V2), a PostgreSQL scratch database and
 * synthetic data only.
 *
 * The clock starts at 2027-06-01 12:00 Toronto (EDT, UTC−4); policies take effect the next day
 * (P4-D34). Every scenario schedules and publishes its duties on its own later summer date,
 * then moves the clock (forwards only) to the instants it needs. The program and occurrence
 * labels are synthetic configuration; nothing in the engine depends on them.
 */
describe('responsibility check-ins (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let jobs: AttendanceJobsService;
  let owner: Actor;
  let locationId: string;
  let masjid: string;
  let office: string;
  let imamPosition: string;
  let adminPosition: string;
  let k: TestKiosk;
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  const MIN = 60_000;
  /** An instant in Toronto summer time (EDT, UTC−4). */
  const at = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00.000-04:00`);
  let day = 8;
  /**
   * A fresh scenario date: strictly later each time, and always after the clock's current
   * Toronto date (a scenario may have moved the clock several days ahead).
   */
  const nextDay = () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(
      clock.now(),
    );
    while (d(day) <= today) day++;
    return d(day++);
  };

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };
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
    session: { maxSessionMinutes: 600, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL'],
    kioskActions: [],
    session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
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
  function moveTo(instant: number): void {
    const delta = instant - clock.now().getTime();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  }

  async function policy(mode: 'TIMED' | 'PRESENCE' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Synthetic ${mode} ${t.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode, rules, effectiveFrom: d(1) },
      },
      randomUUID(),
    );
    expect(res.status).toBe(201);
    return res.body as { id: string; version: number };
  }
  async function bind(policyId: string, level: string, targetId?: string) {
    const res = await call(owner)(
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
    );
    expect(res.status).toBe(201);
  }

  interface Member {
    readonly id: string;
    readonly cred: { number: string; pin: string };
    readonly masjid: string;
    readonly office?: string;
  }
  /** A synthetic Person with a masjid (PRESENCE) assignment and optionally an office (TIMED) one. */
  async function member(
    opts: { office?: boolean; supply?: boolean; age?: 'KNOWN_ADULT' | 'KNOWN_MINOR' } = {},
  ): Promise<Member> {
    await freshOwner();
    const id = await t.person(owner, opts.age ?? 'KNOWN_ADULT');
    const eng = await t.engagement(owner, id, {
      kind: opts.supply ? 'TEMPORARY_PAID' : 'EMPLOYMENT',
      startDate: d(-60),
    });
    const m = (
      await t.assignment(owner, eng.id, {
        positionId: imamPosition,
        programId: masjid,
        startDate: d(-60),
        ...(opts.supply ? { kind: 'SUPPLY_POOL' } : {}),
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
    return {
      id,
      cred: { number: identity.attendanceNumber as string, pin: issued.pin },
      masjid: m,
      ...(o ? { office: o } : {}),
    };
  }

  async function duty(
    assignmentId: string,
    date: string,
    from: string,
    to: string,
    label = 'Synthetic responsibility',
  ) {
    await freshOwner();
    return t.duty(owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      label,
    });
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
  async function releaseAndCover(
    occurrenceId: string,
    substituteAssignmentId: string | null,
    window?: { from: string; to: string },
  ) {
    await freshOwner();
    const req = coverageRequirementSchema.parse(
      t.ok(
        await call(owner)('post', `/schedules/occurrences/${occurrenceId}/coverage-requirements`, {
          reasonCategory: 'ILLNESS',
          releaseState: 'RELEASED',
          ...(window ? { localStartTime: window.from, localEndTime: window.to } : {}),
        }),
        201,
      ).body,
    );
    if (!substituteAssignmentId) return { requirementId: req.id, coverageId: null };
    const occ = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
    const hhmm = (dt: Date) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/Toronto',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(dt);
    const cov = coverageAssignmentSchema.parse(
      t.ok(
        await call(owner)('post', `/schedules/coverage-requirements/${req.id}/assignments`, {
          substituteAssignmentId,
          localStartTime: window?.from ?? hhmm(occ.startAt),
          localEndTime: window?.to ?? hhmm(occ.endAt),
          payArrangement: 'SEPARATELY_PAID',
        }),
        201,
      ).body,
    );
    return { requirementId: req.id, coverageId: cov.id };
  }
  async function cancelDuty(occurrenceId: string) {
    await freshOwner();
    const occ = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
    t.ok(
      await call(owner)('post', `/schedules/occurrences/${occurrenceId}/cancel`, {
        version: occ.version,
        reasonCategory: 'SCHEDULE_CHANGE',
        reason: 'Synthetic cancellation',
      }),
      200,
    );
  }

  async function enrolledKiosk(actions: string[] = ['CLOCK', 'BREAK', 'PRESENCE']) {
    await freshOwner();
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Presence kiosk ${t.letters()}${randomUUID().slice(0, 4)}`,
          workLocationId: locationId,
          permittedActions: actions,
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
  async function identify(cred: { number: string; pin: string }, kiosk = k) {
    return ok(await kiosk.identify(cred.number, cred.pin), 200, (v) =>
      kioskIdentifyResponseSchema.parse(v),
    );
  }
  async function confirm(m: Member, occurrenceId: string | null, kiosk = k) {
    const who = await identify(m.cred, kiosk);
    return kiosk.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId });
  }

  const confirmations = (personId: string) =>
    prisma.attendancePresenceConfirmation.findMany({
      where: { personId },
      orderBy: { createdAt: 'asc' },
    });
  const exceptions = (personId: string, type?: string) =>
    prisma.attendanceException.findMany({
      where: { personId, ...(type ? { type: type as never } : {}) },
      orderBy: { createdAt: 'asc' },
    });
  /** Run detection until its watermark reaches the present (bounded chunks per run). */
  async function detectAll(): Promise<number> {
    let raised = 0;
    for (let i = 0; i < 60; i++) {
      const [w] = await prisma.$queryRaw<{ watermark: Date }[]>`
        SELECT watermark FROM attendance_job_watermarks WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
      if (w && w.watermark.getTime() >= clock.now().getTime()) return raised;
      const outcome = await jobs.presenceDetection.run();
      expect(outcome.failed).toBe(0);
      raised += outcome.processed;
    }
    throw new Error('detection did not catch up');
  }
  const events = (personId: string) =>
    prisma.attendanceEvent.findMany({ where: { personId }, orderBy: { occurredAt: 'asc' } });

  beforeAll(async () => {
    scratch = await createScratchDatabase('presence');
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
    locationId = await t.location(owner);
    masjid = await t.program(owner, `Synthetic Masjid ${t.letters()}`);
    office = await t.program(owner, `Synthetic Office ${t.letters()}`);
    imamPosition = await t.position(owner, `Synthetic Imam ${t.letters()}`);
    adminPosition = await t.position(owner, `Synthetic Administrator ${t.letters()}`);
    await bind((await policy('NONE', orgRules)).id, 'ORGANIZATION');
    await bind((await policy('PRESENCE', presenceRules)).id, 'PROGRAM', masjid);
    await bind((await policy('TIMED', timedRules)).id, 'PROGRAM', office);
    clock.advance(2 * 86_400_000); // 2027-06-03 12:00 Toronto
    // The detection watermark starts at this database's migration instant (real time); the test
    // clock lives in 2027, so move the watermark forward to the test's present (allowed: it never
    // moves back), as a deployment's first run would start at its own activation.
    await prisma.$executeRaw`
      UPDATE attendance_job_watermarks SET watermark = ${clock.now()}::timestamptz
      WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
    ownerSignedInAt = 0;
    await freshOwner();
    k = await enrolledKiosk();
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
  describe('scheduled confirmation (AT22, AT23, P4-D11 windows)', () => {
    it('AT22: confirms the Person’s own published responsibility — CONFIRMED, zero duration, exact identity', async () => {
      const date = nextDay();
      const imam = await member();
      const occ = await duty(imam.masjid, date, '13:15', '13:45', 'Dhuhr');
      await publish(masjid, date);
      moveTo(at(date, '13:05'));
      const who = await identify(imam.cred);
      expect(who.actions).toEqual(['PRESENCE']);
      expect(who.presenceChoices).toEqual([
        {
          occurrenceId: occ.id,
          label: 'Dhuhr',
          slotLabel: null,
          congregation: null,
          startAt: new Date(at(date, '13:15')).toISOString(),
          endAt: new Date(at(date, '13:45')).toISOString(),
          withinWindow: true,
        },
      ]);
      const now = clock.now();
      const res = captured(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }),
      );
      expect(res).toMatchObject({
        action: 'PRESENCE_CONFIRM',
        presence: { occurrenceId: occ.id, status: 'CONFIRMED', withinWindow: true },
        state: { session: 'NONE', break: 'NONE' },
      });
      const published = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      const [ev] = await events(imam.id);
      expect(ev).toMatchObject({
        id: res.eventId,
        type: 'PRESENCE_CONFIRM',
        source: 'KIOSK',
        occurrenceId: occ.id,
        occurrenceRevision: published.publishedRevision,
        deviceId: k.deviceId,
        declaredAssignmentId: null,
      });
      const [c] = await confirmations(imam.id);
      expect(c).toMatchObject({
        eventId: res.eventId,
        occurrenceId: occ.id,
        occurrenceRevision: published.publishedRevision,
        assignmentId: imam.masjid,
        segmentRole: 'ORIGINAL',
        coverageAssignmentId: null,
        coverageRevision: null,
        segmentStartAt: new Date(at(date, '13:15')),
        segmentEndAt: new Date(at(date, '13:45')),
        windowOpensAt: new Date(at(date, '12:45')),
        windowClosesAt: new Date(at(date, '14:15')),
        withinWindow: true,
        status: 'CONFIRMED',
        flagReason: null,
        fingerprintVersion: 1,
        ownerProgramId: masjid,
        confirmedAt: now,
      });
      expect(c?.segmentFingerprint?.length).toBe(32);
      expect(c?.policyRevisionId).not.toBeNull();
      // No physical session or minute; a durable recompute request for the day.
      expect(await prisma.timedSession.count({ where: { personId: imam.id } })).toBe(0);
      const req = await prisma.attendanceRecomputeRequest.findFirst({
        where: { personId: imam.id, localDate: new Date(`${date}T00:00:00Z`) },
      });
      expect(req?.processedAt).toBeNull();
      await jobs.recompute.run();
      const dayRow = await prisma.attendanceDay.findUniqueOrThrow({
        where: {
          personId_localDate: { personId: imam.id, localDate: new Date(`${date}T00:00:00Z`) },
        },
      });
      // Batch 4.5A: fully derived; a confirmation adds no time; the counts are separate (Q10).
      expect(dayRow).toMatchObject({
        derivationState: 'FULL',
        physicalMinutes: 0,
        sessionCount: 0,
        physicalMs: 0n,
        netUniqueMs: 0n,
        uniqueScheduledMs: 0n,
        presenceExpectedCount: 1,
        presenceConfirmedCount: 1,
        presenceFlaggedCount: 0,
      });
      expect(await exceptions(imam.id)).toEqual([]);
      const audit = await prisma.auditEvent.findFirst({
        where: { subjectId: res.eventId, action: 'attendance.event.captured' },
      });
      expect(audit).toMatchObject({ actorType: 'DEVICE', actorDeviceId: k.deviceId });
      // Confirmed: no longer offered.
      expect((await identify(imam.cred)).presenceChoices).toEqual([]);
    });

    it('P4-D11: both window ends are inside; one millisecond outside is FLAGGED early or late, never refused', async () => {
      const date = nextDay();
      const [a, b, c, e] = [await member(), await member(), await member(), await member()];
      const occA = await duty(a.masjid, date, '15:00', '15:30');
      const occB = await duty(b.masjid, date, '15:00', '15:30');
      const occC = await duty(c.masjid, date, '15:00', '15:30');
      const occE = await duty(e.masjid, date, '15:00', '15:30');
      await publish(masjid, date);
      // Identification costs a few ticks (1 ms each): identify shortly before, then move to the
      // exact instant (the interaction lasts 60 s).
      moveTo(at(date, '14:30') - 1_000);
      const early = await identify(c.cred);
      expect(early.presenceChoices).toEqual([]); // the window has not opened: not listed
      moveTo(at(date, '14:30') - 1);
      const earlyRes = captured(
        await k.capture(early.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occC.id }),
      );
      expect(earlyRes.presence).toEqual({
        occurrenceId: occC.id,
        status: 'FLAGGED',
        withinWindow: false,
      });
      const whoA = await identify(a.cred);
      moveTo(at(date, '14:30'));
      expect(
        captured(
          await k.capture(whoA.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occA.id }),
        ).presence,
      ).toEqual({ occurrenceId: occA.id, status: 'CONFIRMED', withinWindow: true });
      moveTo(at(date, '16:00') - 1_000);
      const whoB = await identify(b.cred);
      moveTo(at(date, '16:00'));
      expect(
        captured(
          await k.capture(whoB.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occB.id }),
        ).presence,
      ).toEqual({ occurrenceId: occB.id, status: 'CONFIRMED', withinWindow: true });
      const whoE = await identify(e.cred);
      // Listed (its window has opened); confirming now would still be inside at this instant.
      expect(whoE.presenceChoices.map((x) => x.occurrenceId)).toEqual([occE.id]);
      moveTo(at(date, '16:00') + 1);
      expect(
        captured(
          await k.capture(whoE.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occE.id }),
        ).presence,
      ).toEqual({ occurrenceId: occE.id, status: 'FLAGGED', withinWindow: false });
      const flaggedC = await exceptions(c.id, 'PRESENCE_OUTSIDE_WINDOW');
      expect(flaggedC).toHaveLength(1);
      expect(flaggedC[0]).toMatchObject({
        severity: 'BLOCKS_APPROVAL',
        status: 'OPEN',
        occurrenceId: occC.id,
        ownerProgramId: masjid,
        details: { timing: 'EARLY' },
      });
      expect((await exceptions(e.id, 'PRESENCE_OUTSIDE_WINDOW'))[0]?.details).toEqual({
        timing: 'LATE',
      });
      expect(await exceptions(a.id)).toEqual([]);
      expect(await exceptions(b.id)).toEqual([]);
      const [cc] = await confirmations(c.id);
      expect(cc).toMatchObject({
        status: 'FLAGGED',
        flagReason: 'OUTSIDE_WINDOW',
        withinWindow: false,
      });
    });

    it('AT23: confirming during an open office session, and during an open break, changes no timed row', async () => {
      const date = nextDay();
      const imam = await member({ office: true });
      const occ = await duty(imam.masjid, date, '13:15', '13:45', 'Dhuhr');
      const occ2 = await duty(imam.masjid, date, '16:00', '16:20', 'Asr');
      await publish(masjid, date);
      moveTo(at(date, '09:00'));
      let who = await identify(imam.cred);
      expect(who.actions).toEqual(['CLOCK', 'BREAK', 'PRESENCE']);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      const [before] = await prisma.timedSession.findMany({ where: { personId: imam.id } });
      moveTo(at(date, '13:10'));
      who = await identify(imam.cred);
      expect(who.state.session).toBe('OPEN');
      const res = captured(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }),
      );
      expect(res.state.session).toBe('OPEN');
      const sessions = await prisma.timedSession.findMany({ where: { personId: imam.id } });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toEqual(before);
      // A break, then a confirmation while it is open: the break stays open and unchanged.
      moveTo(at(date, '15:50'));
      who = await identify(imam.cred);
      captured(await k.capture(who.interactionToken, 'BREAK_START'));
      // Evidence is strictly ordered per Person (4.3A): a later instant, as at a real kiosk.
      clock.advance(1_000);
      const [openBreak] = await prisma.sessionBreak.findMany({ where: { personId: imam.id } });
      expect(
        captured(
          await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ2.id }),
        ).state,
      ).toMatchObject({ session: 'OPEN', break: 'OPEN' });
      expect(await prisma.sessionBreak.findMany({ where: { personId: imam.id } })).toEqual([
        openBreak,
      ]);
      expect(await prisma.timedSession.findMany({ where: { personId: imam.id } })).toEqual([
        before,
      ]);
      // The physical day counts the session only; presence adds nothing.
      clock.advance(1_000);
      captured(await k.capture(who.interactionToken, 'BREAK_END'));
      moveTo(at(date, '17:00'));
      who = await identify(imam.cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      await jobs.recompute.run();
      const dayRow = await prisma.attendanceDay.findUniqueOrThrow({
        where: {
          personId_localDate: { personId: imam.id, localDate: new Date(`${date}T00:00:00Z`) },
        },
      });
      expect(dayRow).toMatchObject({ sessionCount: 1, physicalMinutes: 8 * 60 });
      expect((await confirmations(imam.id)).map((c) => c.status)).toEqual([
        'CONFIRMED',
        'CONFIRMED',
      ]);
    });
  });

  // =============================================================================================
  describe('identity: congregations, JOINT holders, substitutes (AT24, AT25, AT25b)', () => {
    it('AT24: two congregations are two choices and two identities; confirming one leaves the other', async () => {
      const date = nextDay();
      const imam = await member();
      await freshOwner();
      await t.save(owner, {
        programId: masjid,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:jumuah',
            congregationKey: 'main',
            localStartTime: '13:30',
            localEndTime: '14:00',
            holders: [{ assignmentId: imam.masjid }],
          },
          {
            localDate: date,
            seriesKey: 'salah:jumuah',
            congregationKey: 'second',
            localStartTime: '14:30',
            localEndTime: '15:00',
            holders: [{ assignmentId: imam.masjid }],
          },
        ],
      });
      await publish(masjid, date);
      moveTo(at(date, '14:05'));
      const who = await identify(imam.cred);
      expect(who.presenceChoices.map((c) => [c.slotLabel, c.congregation, c.withinWindow])).toEqual(
        [
          ['salah:jumuah', 'main', true],
          ['salah:jumuah', 'second', true],
        ],
      );
      const [first, second] = who.presenceChoices;
      expect(first?.occurrenceId).not.toBe(second?.occurrenceId);
      captured(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', {
          occurrenceId: first?.occurrenceId,
        }),
      );
      const again = await identify(imam.cred);
      expect(again.presenceChoices.map((c) => c.occurrenceId)).toEqual([second?.occurrenceId]);
      expect((await confirmations(imam.id)).map((c) => c.occurrenceId)).toEqual([
        first?.occurrenceId,
      ]);
    });

    it('AT25b: JOINT holders each confirm their own occurrence; neither satisfies or reaches the other', async () => {
      const date = nextDay();
      const [a, b] = [await member(), await member()];
      await freshOwner();
      await t.save(owner, {
        programId: masjid,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:taraweeh',
            localStartTime: '20:00',
            localEndTime: '22:00',
            holderMode: 'JOINT',
            holders: [
              { assignmentId: a.masjid, localStartTime: '20:00', localEndTime: '21:00' },
              { assignmentId: b.masjid, localStartTime: '21:00', localEndTime: '22:00' },
            ],
          },
        ],
      });
      await publish(masjid, date);
      moveTo(at(date, '20:40'));
      // One interaction per kiosk: B is identified first, then A.
      const whoB = await identify(b.cred);
      const whoA = await identify(a.cred);
      expect(whoA.presenceChoices).toHaveLength(1);
      expect(whoB.presenceChoices).toHaveLength(1);
      const occA = whoA.presenceChoices[0]!.occurrenceId;
      const occB = whoB.presenceChoices[0]!.occurrenceId;
      expect(occA).not.toBe(occB);
      // B's window (21:00 − 30 min) has opened; A confirms only A's own.
      problem(
        await k.capture(whoA.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occB }),
        409,
        'OCCURRENCE_NOT_ELIGIBLE',
      );
      captured(await k.capture(whoA.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occA }));
      expect(await confirmations(b.id)).toEqual([]);
      expect((await identify(b.cred)).presenceChoices.map((c) => c.occurrenceId)).toEqual([occB]);
      const res = await confirm(b, occB);
      expect(captured(res).presence?.status).toBe('CONFIRMED');
      expect((await confirmations(a.id)).map((c) => c.occurrenceId)).toEqual([occA]);
      expect((await confirmations(b.id)).map((c) => c.occurrenceId)).toEqual([occB]);
    });

    it('AT25: published confirmed coverage moves the responsibility to the substitute; EXPLORING moves nothing', async () => {
      const date = nextDay();
      const holder = await member();
      const sub = await member({ supply: true });
      const occ = await duty(holder.masjid, date, '13:15', '13:45', 'Dhuhr');
      await publish(masjid, date);
      // EXPLORING (unpublished, never releases): the holder remains responsible.
      await freshOwner();
      t.ok(
        await call(owner)('post', `/schedules/occurrences/${occ.id}/coverage-requirements`, {
          reasonCategory: 'ILLNESS',
        }),
        201,
      );
      moveTo(at(date, '08:00'));
      const exploringReq = await prisma.coverageRequirement.findFirstOrThrow({
        where: { occurrenceId: occ.id },
      });
      expect(exploringReq.releaseState).toBe('EXPLORING');
      await freshOwner();
      t.ok(
        await call(owner)('post', `/schedules/coverage-requirements/${exploringReq.id}/withdraw`, {
          version: exploringReq.version,
          reason: 'Synthetic withdrawal',
        }),
        200,
      );
      // An unpublished (draft) release and coverage: still the holder's.
      const { coverageId } = await releaseAndCover(occ.id, sub.masjid);
      moveTo(at(date, '13:00'));
      expect((await identify(holder.cred)).presenceChoices.map((c) => c.occurrenceId)).toEqual([
        occ.id,
      ]);
      expect((await identify(sub.cred)).presenceChoices).toEqual([]);
      problem(await confirm(sub, occ.id), 409, 'OCCURRENCE_NOT_ELIGIBLE');
      // Published: the substitute's responsibility, under the substitute's own assignment.
      await publish(masjid, date);
      expect((await identify(holder.cred)).presenceChoices).toEqual([]);
      problem(await confirm(holder, occ.id), 409, 'OCCURRENCE_NOT_ELIGIBLE');
      const subWho = await identify(sub.cred);
      expect(subWho.presenceChoices.map((c) => c.occurrenceId)).toEqual([occ.id]);
      captured(
        await k.capture(subWho.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }),
      );
      const [c] = await confirmations(sub.id);
      expect(c).toMatchObject({
        segmentRole: 'COVERAGE',
        coverageAssignmentId: coverageId,
        coverageRevision: (
          await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: coverageId as string } })
        ).publishedRevision,
        assignmentId: sub.masjid,
        occurrenceId: occ.id,
      });
      expect(await confirmations(holder.id)).toEqual([]);
    });

    it('partial release: the holder’s window is measured from the remaining segment; the substitute’s from the covered part', async () => {
      const date = nextDay();
      const holder = await member();
      const sub = await member({ supply: true });
      const occ = await duty(holder.masjid, date, '10:00', '12:00', 'Lesson');
      await publish(masjid, date);
      await releaseAndCover(occ.id, sub.masjid, { from: '10:00', to: '11:00' });
      await publish(masjid, date);
      moveTo(at(date, '10:20'));
      // Holder: remaining 11:00–12:00, window opens 10:30 → not yet listed.
      expect((await identify(holder.cred)).presenceChoices).toEqual([]);
      const subChoices = (await identify(sub.cred)).presenceChoices;
      expect(subChoices.map((c) => [c.startAt, c.endAt, c.withinWindow])).toEqual([
        [
          new Date(at(date, '10:00')).toISOString(),
          new Date(at(date, '11:00')).toISOString(),
          true,
        ],
      ]);
      moveTo(at(date, '10:35'));
      const holderChoices = (await identify(holder.cred)).presenceChoices;
      expect(holderChoices.map((c) => [c.startAt, c.endAt])).toEqual([
        [new Date(at(date, '11:00')).toISOString(), new Date(at(date, '12:00')).toISOString()],
      ]);
      captured(await confirm(holder, occ.id));
      const [c] = await confirmations(holder.id);
      expect(c).toMatchObject({
        segmentStartAt: new Date(at(date, '11:00')),
        windowOpensAt: new Date(at(date, '10:30')),
        status: 'CONFIRMED',
      });
      expect((c?.segmentContext as { releaseRequests: unknown[] }).releaseRequests).toHaveLength(1);
    });
  });

  // =============================================================================================
  describe('cancellation, publication and duplicates (AT26, AT26b, AT52 integration)', () => {
    it('AT26: a cancelled responsibility is not offered and cannot be confirmed', async () => {
      const date = nextDay();
      const imam = await member();
      const occ = await duty(imam.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      await cancelDuty(occ.id);
      // The cancellation is a draft: the published duty is still the responsibility.
      moveTo(at(date, '13:00'));
      expect((await identify(imam.cred)).presenceChoices.map((c) => c.occurrenceId)).toEqual([
        occ.id,
      ]);
      await publish(masjid, date);
      expect((await identify(imam.cred)).presenceChoices).toEqual([]);
      const p = problem(await confirm(imam, occ.id), 409, 'OCCURRENCE_NOT_ELIGIBLE');
      expect(p.detail).toBe('This responsibility is not available for you to confirm.');
      expect(await events(imam.id)).toEqual([]);
    });

    it('AT26: cancellation after confirmation keeps the evidence and raises SCHEDULE_CHANGED_AFTER_CAPTURE once', async () => {
      const date = nextDay();
      const imam = await member();
      const occ = await duty(imam.masjid, date, '18:00', '18:30');
      await publish(masjid, date);
      moveTo(at(date, '17:45'));
      captured(await confirm(imam, occ.id));
      const [before] = await confirmations(imam.id);
      const [ev] = await events(imam.id);
      await jobs.recompute.run();
      expect(await exceptions(imam.id)).toEqual([]);
      await cancelDuty(occ.id);
      await publish(masjid, date);
      const req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { personId: imam.id, localDate: new Date(`${date}T00:00:00Z`), processedAt: null },
      });
      expect(
        req.reason === 'PUBLICATION' || req.physicalGeneration > req.physicalProcessedGeneration,
      ).toBe(true);
      await jobs.recompute.run();
      await jobs.recompute.run();
      const changed = await exceptions(imam.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE');
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        severity: 'REVIEW',
        status: 'OPEN',
        confirmationId: before?.id,
        occurrenceId: occ.id,
        eventId: ev?.id,
        ownerProgramId: masjid,
        details: { change: 'NO_LONGER_EXPECTED' },
      });
      expect(await confirmations(imam.id)).toEqual([before]);
      expect(await events(imam.id)).toEqual([ev]);
    });

    it('a coverage-only change after confirmation changes the fingerprint and raises the exception', async () => {
      const date = nextDay();
      const holder = await member();
      const sub = await member({ supply: true });
      const occ = await duty(holder.masjid, date, '13:00', '15:00');
      await publish(masjid, date);
      moveTo(at(date, '12:40'));
      captured(await confirm(holder, occ.id));
      await releaseAndCover(occ.id, sub.masjid, { from: '14:00', to: '15:00' });
      await publish(masjid, date);
      await jobs.recompute.run();
      const changed = await exceptions(holder.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE');
      expect(changed).toHaveLength(1);
      expect(changed[0]?.details).toEqual({ change: 'EXPECTATION_CHANGED' });
    });

    it('a republication that changes nothing the Person must do (discarded draft, label edit) raises nothing', async () => {
      const date = nextDay();
      const imam = await member();
      const occ = await duty(imam.masjid, date, '18:00', '18:30', 'Before');
      await publish(masjid, date);
      moveTo(at(date, '17:40'));
      captured(await confirm(imam, occ.id));
      // A draft re-timing, discarded: the restored duty is republished under a new revision.
      await freshOwner();
      let o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      t.ok(
        await call(owner)('patch', `/schedules/occurrences/${occ.id}`, {
          version: o.version,
          localStartTime: '18:10',
          localEndTime: '18:40',
          reason: 'Synthetic draft',
        }),
        200,
      );
      o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      t.ok(
        await call(owner)('post', `/schedules/occurrences/${occ.id}/discard-change`, {
          version: o.version,
        }),
        200,
      );
      // A label-only edit, published.
      o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      t.ok(
        await call(owner)('patch', `/schedules/occurrences/${occ.id}`, {
          version: o.version,
          label: 'After',
          reason: 'Synthetic relabel',
        }),
        200,
      );
      await publish(masjid, date);
      const after = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      const [c] = await confirmations(imam.id);
      expect(after.publishedRevision).toBeGreaterThan(c?.occurrenceRevision as number);
      await jobs.recompute.run();
      expect(await exceptions(imam.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).toEqual([]);
      // A move to another work location is a change of the responsibility (review F2).
      await freshOwner();
      const elsewhere = await t.location(owner);
      t.ok(
        await call(owner)(
          'post',
          `/organization/programs/${masjid}/work-locations`,
          { workLocationId: elsewhere, startDate: d(-60) },
          randomUUID(),
        ),
        201,
      );
      o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      t.ok(
        await call(owner)('patch', `/schedules/occurrences/${occ.id}`, {
          version: o.version,
          workLocationId: elsewhere,
          reason: 'Synthetic relocation',
        }),
        200,
      );
      await publish(masjid, date);
      await jobs.recompute.run();
      expect(
        (await exceptions(imam.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).map((x) => x.details),
      ).toEqual([{ change: 'EXPECTATION_CHANGED' }]);
    });

    it('AT26b: a duplicate is 409 ALREADY_CONFIRMED with the earlier time; nothing is written or consumed', async () => {
      const date = nextDay();
      const imam = await member();
      const occ = await duty(imam.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '13:00'));
      const who = await identify(imam.cred);
      const first = captured(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }),
      );
      const left = (
        await prisma.kioskInteractionToken.findFirst({ where: { deviceId: k.deviceId } })
      )?.actionsRemaining;
      const p = problem(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }),
        409,
        'ALREADY_CONFIRMED',
      );
      expect(p.presenceConfirmedAt).toBe(first.recordedAt);
      expect(p.attendanceState).toBeDefined();
      expect(await events(imam.id)).toHaveLength(1);
      expect(
        (await prisma.kioskInteractionToken.findFirst({ where: { deviceId: k.deviceId } }))
          ?.actionsRemaining,
      ).toBe(left);
      // A committed replay returns the stored response, writes nothing, consumes nothing.
      const key = randomUUID();
      const who2 = await identify(imam.cred);
      const occ2 = await duty(imam.masjid, nextDay(), '09:00', '09:30');
      const firstKey = await k.call(
        'post',
        '/kiosk/actions',
        { idempotencyKey: key, action: 'PRESENCE_CONFIRM', occurrenceId: null },
        { interaction: who2.interactionToken },
      );
      const stored = captured(firstKey);
      const replay = await k.call(
        'post',
        '/kiosk/actions',
        { idempotencyKey: key, action: 'PRESENCE_CONFIRM', occurrenceId: null },
        { interaction: who2.interactionToken },
      );
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(stored);
      expect(await events(imam.id)).toHaveLength(2);
      // The same key for another occurrence is a different request: 409 CONFLICT.
      problem(
        await k.call(
          'post',
          '/kiosk/actions',
          { idempotencyKey: key, action: 'PRESENCE_CONFIRM', occurrenceId: occ2.id },
          { interaction: who2.interactionToken },
        ),
        409,
        'CONFLICT',
      );
    });
  });

  // =============================================================================================
  describe('unscheduled presence, draft isolation and refusals (AT71, 4.4-Q6, Q7)', () => {
    it('AT71: two eligible occurrences are both listed, never auto-selected; unscheduled is FLAGGED and unmatched', async () => {
      const date = nextDay();
      const imam = await member();
      const one = await duty(imam.masjid, date, '13:10', '13:30', 'First');
      const two = await duty(imam.masjid, date, '13:40', '14:00', 'Second');
      await publish(masjid, date);
      moveTo(at(date, '13:20'));
      const who = await identify(imam.cred);
      expect(who.presenceChoices.map((c) => c.occurrenceId)).toEqual([one.id, two.id]);
      const res = captured(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: null }),
      );
      expect(res.presence).toEqual({ occurrenceId: null, status: 'FLAGGED', withinWindow: null });
      const [c] = await confirmations(imam.id);
      expect(c).toMatchObject({
        occurrenceId: null,
        assignmentId: null,
        segmentRole: null,
        status: 'FLAGGED',
        flagReason: 'UNSCHEDULED',
        policyRevisionId: null,
      });
      expect(c?.policyRevisionIds.length).toBe(1);
      const [ev] = await events(imam.id);
      expect(ev).toMatchObject({ occurrenceId: null, occurrenceRevision: null });
      const [x] = await exceptions(imam.id);
      expect(x).toMatchObject({
        type: 'UNSCHEDULED_PRESENCE',
        severity: 'BLOCKS_APPROVAL',
        confirmationId: c?.id,
        occurrenceId: null,
        ownerProgramId: null,
      });
      // Both occurrences remain unconfirmed and offered.
      expect((await identify(imam.cred)).presenceChoices.map((c2) => c2.occurrenceId)).toEqual([
        one.id,
        two.id,
      ]);
    });

    it('draft isolation: an unpublished duty is not offered, and an unpublished edit is invisible', async () => {
      const date = nextDay();
      const imam = await member();
      const draft = await duty(imam.masjid, date, '11:00', '11:30');
      const pub = await duty(imam.masjid, date, '13:15', '13:45', 'Published');
      // Both are published; a further duty created afterwards stays a draft, and an edit of a
      // published duty stays unpublished.
      await publish(masjid, date);
      const unpublished = await duty(imam.masjid, date, '12:00', '12:20');
      await freshOwner();
      const p = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: pub.id } });
      t.ok(
        await call(owner)('patch', `/schedules/occurrences/${pub.id}`, {
          version: p.version,
          localStartTime: '13:20',
          localEndTime: '13:50',
          reason: 'Synthetic draft edit',
        }),
        200,
      );
      moveTo(at(date, '12:50'));
      const who = await identify(imam.cred);
      expect(who.presenceChoices.map((c) => c.occurrenceId)).toEqual([draft.id, pub.id]);
      expect(who.presenceChoices.find((c) => c.occurrenceId === pub.id)?.startAt).toBe(
        new Date(at(date, '13:15')).toISOString(),
      );
      problem(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: unpublished.id }),
        409,
        'OCCURRENCE_NOT_ELIGIBLE',
      );
      problem(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: randomUUID() }),
        409,
        'OCCURRENCE_NOT_ELIGIBLE',
      );
    });

    it('refusals: no PRESENCE policy or device action, malformed bodies, and another program’s duty', async () => {
      const date = nextDay();
      // A TIMED-only Person (office): presence is not permitted, scheduled or not.
      await freshOwner();
      const timedOnly = await t.person(owner, 'KNOWN_ADULT');
      const eng = await t.engagement(owner, timedOnly, { kind: 'EMPLOYMENT', startDate: d(-60) });
      const officeAssignment = (
        await t.assignment(owner, eng.id, {
          positionId: adminPosition,
          programId: office,
          startDate: d(-60),
        })
      ).id;
      const num = ok(
        await call(owner)('post', `/attendance/identities/${timedOnly}/number`, {
          reason: 'Synthetic',
        }),
        200,
        (v) => attendanceIdentitySchema.parse(v),
      );
      const pin = ok(
        await call(owner)(
          'post',
          `/attendance/identities/${timedOnly}/pin`,
          { reason: 'Synthetic' },
          randomUUID(),
        ),
        200,
        (v) => issuePinResponseSchema.parse(v),
      );
      const officeDuty = await duty(officeAssignment, date, '13:15', '13:45');
      await publish(office, date);
      moveTo(at(date, '13:00'));
      const who = await identify({ number: num.attendanceNumber as string, pin: pin.pin });
      expect(who.presenceChoices).toEqual([]);
      problem(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: null }),
        403,
        'ACTION_NOT_PERMITTED',
      );
      // A TIMED duty is not a presence responsibility.
      problem(
        await k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId: officeDuty.id }),
        409,
        'OCCURRENCE_NOT_ELIGIBLE',
      );
      // A device without PRESENCE: a Person with both kinds is offered only CLOCK there, and a
      // presence confirmation is refused (KIOSK-SECURITY §2.1).
      const clockOnly = await enrolledKiosk(['CLOCK']);
      const imam = await member({ office: true });
      const occ = await duty(imam.masjid, nextDay(), '09:00', '09:30');
      const onClockOnly = await identify(imam.cred, clockOnly);
      expect(onClockOnly.actions).toEqual(['CLOCK']);
      expect(onClockOnly.presenceChoices).toEqual([]);
      problem(
        await clockOnly.capture(onClockOnly.interactionToken, 'PRESENCE_CONFIRM', {
          occurrenceId: null,
        }),
        403,
        'ACTION_NOT_PERMITTED',
      );
      // Strict body rules (400 before anything is read).
      const who2 = await identify(imam.cred);
      for (const body of [
        { action: 'PRESENCE_CONFIRM' },
        { action: 'PRESENCE_CONFIRM', occurrenceId: occ.id, declaredAssignmentId: imam.masjid },
        { action: 'CLOCK_IN', occurrenceId: occ.id },
        { action: 'PRESENCE_CONFIRM', occurrenceId: 'not-a-uuid' },
      ]) {
        problem(
          await k.call(
            'post',
            '/kiosk/actions',
            { idempotencyKey: randomUUID(), ...body },
            {
              interaction: who2.interactionToken,
            },
          ),
          400,
          'VALIDATION_FAILED',
        );
      }
      expect(await events(imam.id)).toEqual([]);
    });
  });

  // =============================================================================================
  describe('missing confirmation detection (4.4-Q5)', () => {
    it('raises one REVIEW prompt per unconfirmed responsibility after its window, never for confirmed, cancelled or released ones', async () => {
      const date = nextDay();
      const missed = await member();
      const done = await member();
      const cancelled = await member();
      const holder = await member();
      const sub = await member({ supply: true });
      const occMissed = await duty(missed.masjid, date, '09:00', '09:30');
      const occDone = await duty(done.masjid, date, '09:00', '09:30');
      const occCancelled = await duty(cancelled.masjid, date, '09:00', '09:30');
      const occCovered = await duty(holder.masjid, date, '09:00', '09:30');
      await publish(masjid, date);
      await cancelDuty(occCancelled.id);
      await releaseAndCover(occCovered.id, sub.masjid);
      await publish(masjid, date);
      moveTo(at(date, '09:10'));
      captured(await confirm(done, occDone.id));
      // Before the window closes (10:00): nothing.
      moveTo(at(date, '09:59'));
      await detectAll();
      expect(await exceptions(missed.id)).toEqual([]);
      moveTo(at(date, '10:01'));
      expect(await detectAll()).toBe(2);
      const prompts = await exceptions(missed.id, 'PRESENCE_NOT_CONFIRMED');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        severity: 'REVIEW',
        status: 'OPEN',
        occurrenceId: occMissed.id,
        eventId: null,
        confirmationId: null,
        ownerProgramId: masjid,
      });
      expect(await exceptions(done.id)).toEqual([]);
      expect(await exceptions(cancelled.id)).toEqual([]);
      expect(await exceptions(holder.id)).toEqual([]);
      // The substitute had the responsibility and did not confirm.
      expect(
        (await exceptions(sub.id, 'PRESENCE_NOT_CONFIRMED')).map((x) => x.occurrenceId),
      ).toEqual([occCovered.id]);
      // No synthetic evidence; repeated runs add nothing.
      expect(await events(missed.id)).toEqual([]);
      await detectAll();
      await jobs.presenceDetection.detectOne(
        missed.id,
        date,
        new Date(0),
        new Date(at(date, '09:00')),
        clock.now(),
      );
      expect(await exceptions(missed.id, 'PRESENCE_NOT_CONFIRMED')).toHaveLength(1);
      // A late confirmation is recorded and flagged; the prompt stays OPEN and is referenced.
      moveTo(at(date, '11:00'));
      expect(captured(await confirm(missed, occMissed.id)).presence?.status).toBe('FLAGGED');
      const late = await exceptions(missed.id, 'PRESENCE_OUTSIDE_WINDOW');
      expect(late[0]?.details).toEqual({ timing: 'LATE', notConfirmedExceptionId: prompts[0]?.id });
      expect((await exceptions(missed.id, 'PRESENCE_NOT_CONFIRMED'))[0]?.status).toBe('OPEN');
    });

    it('JOINT: a co-holder’s confirmation never suppresses the other holder’s prompt', async () => {
      const date = nextDay();
      const [a, b] = [await member(), await member()];
      await freshOwner();
      await t.save(owner, {
        programId: masjid,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:fajr',
            localStartTime: '05:00',
            localEndTime: '05:30',
            holderMode: 'JOINT',
            holders: [{ assignmentId: a.masjid }, { assignmentId: b.masjid }],
          },
        ],
      });
      await publish(masjid, date);
      moveTo(at(date, '05:05'));
      const occA = (await identify(a.cred)).presenceChoices[0]!.occurrenceId;
      captured(await confirm(a, occA));
      moveTo(at(date, '06:30'));
      await detectAll();
      expect(await exceptions(a.id, 'PRESENCE_NOT_CONFIRMED')).toEqual([]);
      const prompts = await exceptions(b.id, 'PRESENCE_NOT_CONFIRMED');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.occurrenceId).not.toBe(occA);
    });

    it('a scheduler outage is caught up from the durable watermark; the activation boundary is respected', async () => {
      const date = nextDay();
      const imam = await member();
      const occ = await duty(imam.masjid, date, '06:00', '06:20');
      await publish(masjid, date);
      await detectAll();
      // Three days pass without a run.
      moveTo(at(addDays(date, 3), '12:00'));
      // Bounded chunks: several runs catch up the whole outage, nothing is skipped.
      let total = 0;
      let runs = 0;
      for (;;) {
        const [w] = await prisma.$queryRaw<{ watermark: Date }[]>`
          SELECT watermark FROM attendance_job_watermarks WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
        if (w && w.watermark.getTime() >= clock.now().getTime()) break;
        total += (await jobs.presenceDetection.run()).processed;
        runs++;
        expect(runs).toBeLessThan(40);
      }
      expect(runs).toBeGreaterThanOrEqual(2);
      expect(total).toBeGreaterThanOrEqual(1);
      expect(
        (await exceptions(imam.id, 'PRESENCE_NOT_CONFIRMED')).map((x) => x.occurrenceId),
      ).toEqual([occ.id]);
      const [wm] = await prisma.$queryRaw<{ watermark: Date }[]>`
        SELECT watermark FROM attendance_job_watermarks WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
      expect(wm?.watermark.getTime()).toBe(clock.now().getTime());
      // A responsibility starting before the activation boundary is never reported.
      const other = await member();
      const date2 = nextDay();
      const occ2 = await duty(other.masjid, date2, '06:00', '06:20');
      await publish(masjid, date2);
      moveTo(at(date2, '08:00'));
      const raised = await jobs.presenceDetection.detectOne(
        other.id,
        date2,
        new Date(at(date2, '06:00') + 1),
        new Date(at(date2, '06:00')),
        clock.now(),
      );
      expect(raised).toBe(0);
      expect(occ2.id).toBeDefined();
    });
  });

  // =============================================================================================
  describe('database invariants (AI5, AI13; 4.4 guards)', () => {
    it('refuses another Person’s occurrence, changed evidence, deletion and a backwards watermark', async () => {
      const date = nextDay();
      const a = await member();
      const b = await member();
      const occB = await duty(b.masjid, date, '13:15', '13:45');
      await publish(masjid, date);
      moveTo(at(date, '13:00'));
      captured(await confirm(b, occB.id));
      const [cb] = await confirmations(b.id);
      const tryRaw = (sql: TemplateStringsArray, ...v: unknown[]) =>
        prisma.$executeRaw(sql, ...v).then(
          () => 'ok',
          (e: unknown) => String((e as { meta?: { message?: string } }).meta?.message ?? e),
        );
      // An event for A naming B's occurrence.
      expect(
        await tryRaw`
          INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
            device_id, idempotency_scope, idempotency_key, request_hash, occurrence_id, occurrence_revision)
          VALUES (${randomUUID()}::uuid, ${a.id}::uuid, 'PRESENCE_CONFIRM', 'KIOSK', now(), now(),
            attendance_local_date(now()), ${k.deviceId}::uuid, ${`device:${k.deviceId}`}, ${randomUUID()}::uuid,
            decode(repeat('ab', 32), 'hex'), ${occB.id}::uuid, 1)`,
      ).toMatch(/own published occurrence/);
      // Evidence never changes; nothing is deleted; status only moves to a 4.6 review outcome.
      expect(
        await tryRaw`UPDATE presence_confirmations SET within_window = false WHERE id = ${cb?.id}::uuid`,
      ).toMatch(/never changes/);
      expect(
        await tryRaw`UPDATE presence_confirmations SET status = 'FLAGGED' WHERE id = ${cb?.id}::uuid`,
      ).toMatch(/not allowed/);
      expect(await tryRaw`DELETE FROM presence_confirmations WHERE id = ${cb?.id}::uuid`).toMatch(
        /never deleted/,
      );
      // AI5: a second live confirmation of the same (Person, occurrence), on a second valid
      // event of B, is refused by the partial unique index (rolled back, nothing kept).
      const second = randomUUID();
      const ai5 = await prisma
        .$transaction(async (tx) => {
          await tx.$executeRaw`
            INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
              device_id, idempotency_scope, idempotency_key, request_hash, occurrence_id, occurrence_revision)
            SELECT ${second}::uuid, person_id, 'PRESENCE_CONFIRM', 'KIOSK', confirmed_at, confirmed_at,
              attendance_local_date(confirmed_at), ${k.deviceId}::uuid, ${`device:${k.deviceId}`},
              ${randomUUID()}::uuid, decode(repeat('cd', 32), 'hex'), occurrence_id, occurrence_revision
            FROM presence_confirmations WHERE id = ${cb?.id}::uuid`;
          await tx.$executeRaw`
            INSERT INTO presence_confirmations (id, person_id, event_id, confirmed_at, occurrence_id,
              occurrence_revision, occurrence_local_date, assignment_id, segment_role, segment_start_at,
              segment_end_at, segment_context, segment_fingerprint, fingerprint_version, window_opens_at,
              window_closes_at, within_window, policy_revision_id, status)
            SELECT ${randomUUID()}::uuid, person_id, ${second}::uuid, confirmed_at, occurrence_id,
              occurrence_revision, occurrence_local_date, assignment_id, segment_role, segment_start_at,
              segment_end_at, segment_context, segment_fingerprint, fingerprint_version, window_opens_at,
              window_closes_at, within_window, policy_revision_id, status
            FROM presence_confirmations WHERE id = ${cb?.id}::uuid`;
          return 'ok';
        })
        .catch((e: unknown) => String((e as { meta?: { message?: string } }).meta?.message ?? e));
      expect(ai5).toMatch(/presence_confirmations_live_key/);
      expect(await prisma.attendanceEvent.count({ where: { id: second } })).toBe(0);
      // An exception about B's occurrence on A's record.
      expect(
        await tryRaw`
          INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, occurrence_id, dedupe_key)
          VALUES (${randomUUID()}::uuid, ${a.id}::uuid, ${date}::date, 'PRESENCE_NOT_CONFIRMED', 'REVIEW',
                  ${occB.id}::uuid, ${`synthetic:${randomUUID()}`})`,
      ).toMatch(/own Person/);
      expect(
        await tryRaw`UPDATE attendance_job_watermarks SET watermark = watermark - interval '1 minute'`,
      ).toMatch(/never moves back/);
      // The published-only reader never returns another Person's responsibility.
      const asA = await prisma.$transaction((tx) => presenceResponsibilities(tx, a.id, date, date));
      expect(asA).toEqual([]);
    });
  });
  // Kiosk capture performance remediation (O2): differential sweep over every state this suite
  // built (published, draft-only, cancelled, re-timed, released, covered, slots, JOINT holders).
  it('O2 differential: the single-occurrence read equals the original for every (Person, occurrence) pair', async () => {
    const r = await presenceDifferentialSweep(prisma);
    process.stdout.write(`O2-DIFFERENTIAL presence ${JSON.stringify(r)}\n`);
    expect(r.pairs).toBeGreaterThan(40);
    expect(r.eligible).toBeGreaterThan(0);
    expect(r.roles.ORIGINAL ?? 0).toBeGreaterThan(0);
    expect(r.roles.COVERAGE ?? 0).toBeGreaterThan(0);
    expect(r.withSlot).toBeGreaterThan(0);
  }, 600_000);
});
