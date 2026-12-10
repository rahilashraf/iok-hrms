import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendanceCorrectionAcceptResponse,
  attendanceCorrectionAcceptResponseSchema,
  type AttendancePolicyRules,
  attendanceCorrectionRequestSchema,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
  manualAttendanceEventResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { AuditService } from '../src/audit/audit.service.js';
import { ManualClock } from '../src/common/clock.js';
import { localDate } from '../src/common/local-date.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { customRole, fixtureLink, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Batch 4.6-min B, checkpoint 3: `POST /attendance/correction-requests/:id/accept`
 * (BATCH-4.6MIN-B-DESIGN §3.6, §5.2, §14.2, §14.3; B-5, B-6, B-18, B-19, D-1, D-3, D-15, D-18,
 * R-1, R-2, C-1, C-2). Real API and a scratch PostgreSQL database, synthetic data only.
 *
 * Chain events are stamped by the database clock, so the evidence lies a few days in the real
 * past; the setup runs 70 days back (policies are prospective only) and the clock then moves to
 * the real time.
 */
describe('correction-request acceptance (PostgreSQL)', () => {
  const SETUP_LEAD_MS = 70 * 24 * 3_600_000;
  const clock = new ManualClock(Date.now() - SETUP_LEAD_MS);
  const TZ = 'America/Toronto';
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let schoolManager: Actor;
  const programs = { school: '', office: '', kioskOnly: '' };
  let position: string;
  const TODAY = localDate(new Date(), TZ);
  const d = (n: number) => addDays(TODAY, n);
  /** The organization policy's second revision starts here (C-1). */
  const BOUNDARY = -10;

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: true },
  };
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
    session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL' as const],
    kioskActions: [] as never[],
    session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => w.call.bind(null, actor);
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };
  const accepted = (res: request.Response): AttendanceCorrectionAcceptResponse => {
    expect({ status: res.status, body: res.text.slice(0, 900) }).toMatchObject({ status: 200 });
    return attendanceCorrectionAcceptResponseSchema.parse(res.body);
  };
  async function at(date: string, hhmm: string): Promise<Date> {
    const rows = await prisma.$queryRaw<{ at: Date }[]>`
      SELECT ((${date}::date + ${hhmm}::time) AT TIME ZONE 'America/Toronto') AS at`;
    return rows[0]!.at;
  }
  const manual = async (personId: string, type: string, when: Date) => {
    const res = await call(owner)(
      'post',
      '/attendance/events',
      { personId, type, occurredAt: when.toISOString(), reason: 'Synthetic manual evidence' },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
    return manualAttendanceEventResponseSchema.parse(res.body);
  };
  const voidEvent = async (eventId: string) => {
    const res = await call(owner)(
      'post',
      `/attendance/events/${eventId}/void`,
      { voidScope: 'EVENT', reason: 'Recorded in error (synthetic)' },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
  };
  const DECISION = 'Checked against the sign-in sheet (synthetic)';
  const accept = (
    actor: Actor,
    id: string,
    extra: Record<string, unknown> = {},
    key: string = randomUUID(),
    version = 1,
  ) =>
    call(actor)(
      'post',
      `/attendance/correction-requests/${id}/accept`,
      { version, reason: DECISION, ...extra },
      key,
    );

  async function policy(mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Acceptance ${mode} ${w.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode, rules, effectiveFrom: d(-60) },
      },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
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
        effectiveFrom: d(-60),
        reason: 'Synthetic',
      },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
  }

  /** A Person in the given programs with a linked EMPLOYEE (SELF) account that files requests. */
  async function employee(
    programIds: string[] = [programs.school],
    age: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
  ) {
    const id = await w.person(owner, age);
    const eng = await w.engagement(owner, id, {
      kind: age === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-50),
    });
    for (const programId of programIds) {
      await w.assignment(owner, eng.id, { positionId: position, programId, startDate: d(-50) });
    }
    const actor = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
    await fixtureLink(prisma, actor.user.id, id);
    return { id, actor };
  }
  type Employee = Awaited<ReturnType<typeof employee>>;

  async function submit(e: Employee, body: Record<string, unknown>) {
    const res = await call(e.actor)(
      'post',
      '/me/attendance/correction-requests',
      body,
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
    return attendanceCorrectionRequestSchema.parse(res.body).id;
  }
  const missingPunch = async (e: Employee, type: string, when: Date) =>
    submit(e, {
      kind: 'MISSING_PUNCH',
      localDate: localDate(when, TZ),
      reason: 'I forgot to record this (synthetic)',
      proposed: { type, occurredAt: when.toISOString() },
    });
  const wrongTime = async (e: Employee, eventId: string, date: string, when: Date) =>
    submit(e, {
      kind: 'WRONG_TIME',
      localDate: date,
      reason: 'The recorded time is wrong (synthetic)',
      proposed: { eventId, correctedOccurredAt: when.toISOString() },
    });

  async function closedSession(
    personId: string,
    date: string,
    from: string,
    to: string,
    breaks: readonly [string, string][] = [],
  ) {
    const clockIn = await manual(personId, 'CLOCK_IN', await at(date, from));
    const breakIds: { start: string; end: string }[] = [];
    for (const [bs, be] of breaks) {
      const s = await manual(personId, 'BREAK_START', await at(date, bs));
      const e = await manual(personId, 'BREAK_END', await at(date, be));
      breakIds.push({ start: s.eventId, end: e.eventId });
    }
    const clockOut = await manual(personId, 'CLOCK_OUT', await at(date, to));
    return {
      sessionId: clockIn.sessionId,
      in: clockIn.eventId,
      out: clockOut.eventId,
      breaks: breakIds,
    };
  }

  const session = (id: string) => prisma.timedSession.findUniqueOrThrow({ where: { id } });
  const liveSessions = (personId: string) =>
    prisma.timedSession.findMany({
      where: { personId, status: { not: 'VOID' } },
      orderBy: { startAt: 'asc' },
    });
  const breaksOf = (sessionId: string) =>
    prisma.sessionBreak.findMany({ where: { sessionId }, orderBy: { startAt: 'asc' } });
  const exceptionsOf = (personId: string) =>
    prisma.attendanceException.findMany({ where: { personId }, orderBy: { createdAt: 'asc' } });
  const requestRow = (id: string) =>
    prisma.attendanceCorrectionRequest.findUniqueOrThrow({ where: { id } });
  const audits = (action: string, subjectId: string) =>
    prisma.auditEvent.findMany({ where: { action, subjectId } });
  const voided = async (rootId: string) =>
    (
      await prisma.$queryRaw<{ voided: boolean }[]>`
        SELECT voided FROM attendance_event_effective(${rootId}::uuid)`
    )[0]!.voided;
  /** Everything an acceptance could write for a Person (for "nothing written" checks). */
  async function fingerprint(personId: string) {
    const [events, sessions, breaks, exceptions, requests, audit] = await Promise.all([
      prisma.attendanceEvent.count({ where: { personId } }),
      prisma.timedSession.findMany({
        where: { personId },
        select: { id: true, status: true, version: true },
        orderBy: { id: 'asc' },
      }),
      prisma.sessionBreak.count({ where: { personId } }),
      prisma.attendanceException.findMany({
        where: { personId },
        select: { id: true, status: true },
        orderBy: { id: 'asc' },
      }),
      prisma.attendanceCorrectionRequest.findMany({
        where: { personId },
        select: { id: true, status: true, version: true },
        orderBy: { id: 'asc' },
      }),
      prisma.auditEvent.count({ where: { action: 'attendance.correction_request.accepted' } }),
    ]);
    return JSON.stringify({ events, sessions, breaks, exceptions, requests, audit });
  }

  /**
   * Sessions captured at a real (synthetic) kiosk: d(-6) 09:00–17:00 with a 12:00 break, and
   * d(KIOSK_BOUNDARY) 00:30–08:00 just after the kiosk-only policy's second revision.
   */
  let kioskCase: {
    e: Employee;
    sessionId: string;
    in: string;
    out: string;
    boundary: { sessionId: string; in: string };
  };
  /** The kiosk-only policy's second revision starts here (a real KIOSK-set change). */
  const KIOSK_BOUNDARY = -8;
  async function kioskSessionSetup() {
    const e = await employee([programs.school, programs.kioskOnly]);
    const numbered = await call(owner)('post', `/attendance/identities/${e.id}/number`, {
      reason: 'Synthetic',
    });
    expect({ status: numbered.status, body: numbered.text.slice(0, 500) }).toMatchObject({
      status: 200,
    });
    const number = attendanceIdentitySchema.parse(numbered.body).attendanceNumber as string;
    const pinRes = await call(owner)(
      'post',
      `/attendance/identities/${e.id}/pin`,
      { reason: 'Synthetic' },
      randomUUID(),
    );
    expect({ status: pinRes.status, body: pinRes.text.slice(0, 500) }).toMatchObject({
      status: 200,
    });
    const pin = issuePinResponseSchema.parse(pinRes.body).pin;
    const created = await call(owner)(
      'post',
      '/attendance/kiosks',
      {
        name: `Acceptance kiosk ${w.letters()}`,
        workLocationId: await w.location(owner),
        permittedActions: ['CLOCK', 'BREAK'],
      },
      randomUUID(),
    );
    expect({ status: created.status, body: created.text.slice(0, 500) }).toMatchObject({
      status: 201,
    });
    const device = createKioskDeviceResponseSchema.parse(created.body);
    const key = await newKioskKey();
    const enrolled = await enrollRequest(app, device.enrollmentCode, key, {
      'x-forwarded-for': '198.51.100.77',
    });
    expect(enrolled.status).toBe(200);
    const k = new TestKiosk(app, device.device.id, key, 1);
    k.tick = () => clock.advance(1);
    const act = async (day: string, hhmm: string, action: string) => {
      clock.advance((await at(day, hhmm)).getTime() - clock.now().getTime());
      const who = kioskIdentifyResponseSchema.parse(
        (await k.identify(number, pin)).body as unknown,
      );
      const res = await k.capture(who.interactionToken, action);
      expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status: 201 });
      return (res.body as { eventId: string }).eventId;
    };
    const early = d(KIOSK_BOUNDARY);
    const boundaryIn = await act(early, '00:30', 'CLOCK_IN');
    await act(early, '03:00', 'BREAK_START');
    await act(early, '03:30', 'BREAK_END');
    await act(early, '08:00', 'CLOCK_OUT');
    const day = d(-6);
    const clockIn = await act(day, '09:00', 'CLOCK_IN');
    await act(day, '12:00', 'BREAK_START');
    await act(day, '12:30', 'BREAK_END');
    const clockOut = await act(day, '17:00', 'CLOCK_OUT');
    const [s] = await prisma.timedSession.findMany({ where: { startEventId: clockIn } });
    const [b] = await prisma.timedSession.findMany({ where: { startEventId: boundaryIn } });
    kioskCase = {
      e,
      sessionId: s!.id,
      in: clockIn,
      out: clockOut,
      boundary: { sessionId: b!.id, in: boundaryIn },
    };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('attaccept');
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
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    programs.school = await w.program(owner, `School ${w.letters()}`);
    programs.office = await w.program(owner, `Office ${w.letters()}`);
    position = await w.position(owner, `Synthetic role ${w.letters()}`);
    const org = await policy('NONE', orgRules);
    await bind(org.id, 'ORGANIZATION');
    // C-1: a second organization revision (identical rules, a new revision id) from BOUNDARY.
    const revised = await call(owner)(
      'post',
      `/attendance/policies/${org.id}/revisions`,
      {
        version: org.version,
        mode: 'NONE',
        rules: orgRules,
        effectiveFrom: d(BOUNDARY),
        reason: 'Synthetic revision',
      },
      randomUUID(),
    );
    expect({ status: revised.status, body: revised.text.slice(0, 700) }).toMatchObject({
      status: 201,
    });
    const timedPolicy = await policy('TIMED', timedRules);
    await bind(timedPolicy.id, 'PROGRAM', programs.school);
    await bind(timedPolicy.id, 'PROGRAM', programs.office);
    // Review finding 1: a KIOSK-only TIMED policy, so a kiosk session's revision set (every
    // KIOSK-eligible revision) differs from the MANUAL-eligible set at the same instant.
    programs.kioskOnly = await w.program(owner, `Kiosk site ${w.letters()}`);
    const kioskOnly = await policy('TIMED', { ...timedRules, recordingMethods: ['KIOSK'] });
    await bind(kioskOnly.id, 'PROGRAM', programs.kioskOnly);
    const kioskRevised = await call(owner)(
      'post',
      `/attendance/policies/${kioskOnly.id}/revisions`,
      {
        version: kioskOnly.version,
        mode: 'TIMED',
        rules: { ...timedRules, recordingMethods: ['KIOSK'] },
        effectiveFrom: d(KIOSK_BOUNDARY),
        reason: 'Synthetic revision',
      },
      randomUUID(),
    );
    expect({ status: kioskRevised.status, body: kioskRevised.text.slice(0, 700) }).toMatchObject({
      status: 201,
    });
    await kioskSessionSetup();
    const managerRole = await customRole(
      app,
      'School attendance manager',
      ['attendance.read', 'attendance.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolManager = await scopedActor(
      app,
      'School manager',
      managerRole,
      'PROGRAM',
      programs.school,
    );
    clock.advance(Date.now() + 60_000 - clock.now().getTime());
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    schoolManager = { user: schoolManager.user, session: await signIn(app, schoolManager.user) };
    kioskCase.e = {
      ...kioskCase.e,
      actor: { user: kioskCase.e.actor.user, session: await signIn(app, kioskCase.e.actor.user) },
    };
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('WRONG_TIME (§3.6, B-6, D-3)', () => {
    it('appends the decider’s CORRECTION against the recorded head and replaces the session', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00', [['12:00', '12:30']]);
      const id = await wrongTime(e, s.out, day, await at(day, '16:30'));
      expect(await requestRow(id)).toMatchObject({ basisHeadEventId: s.out });
      const key = randomUUID();
      const res = accepted(await accept(schoolManager, id, {}, key));
      expect(res.request).toMatchObject({
        status: 'ACCEPTED',
        version: 2,
        decisionReason: DECISION,
        decidedByUserId: schoolManager.user.id,
      });
      expect(res).toMatchObject({
        voidedSessionId: s.sessionId,
        voidEventId: null,
        recoveredSessionId: null,
        carriedBreakCount: null,
      });
      const correction = await prisma.attendanceEvent.findUniqueOrThrow({
        where: { id: res.resultEventId },
      });
      expect(correction).toMatchObject({
        type: 'CORRECTION',
        source: 'MANUAL',
        actorUserId: schoolManager.user.id,
        reason: DECISION,
        supersedesEventId: s.out,
        correctedOccurredAt: await at(day, '16:30'),
      });
      expect(await requestRow(id)).toMatchObject({ resultEventId: res.resultEventId });
      const r = await session(res.sessionId!);
      expect(r).toMatchObject({
        origin: 'RECONSTRUCTED',
        replacesSessionId: s.sessionId,
        endAt: await at(day, '16:30'),
        endEventId: s.out,
      });
      expect((await breaksOf(r.id)).map((b) => b.startEventId)).toEqual([s.breaks[0]!.start]);
      const [audit] = await audits('attendance.correction_request.accepted', id);
      expect(audit).toMatchObject({ actorUserId: schoolManager.user.id, reason: DECISION });
      expect(audit!.details).toMatchObject({
        kind: 'WRONG_TIME',
        resultEventId: res.resultEventId,
        voidedSpanId: s.sessionId,
        resultSpanId: r.id,
      });
      expect(await audits('attendance.event.corrected', res.resultEventId)).toHaveLength(1);
      // Idempotent replay; a second decision is refused by version, then by state.
      const replay = await accept(schoolManager, id, {}, key);
      expect(replay.status).toBe(200);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(attendanceCorrectionAcceptResponseSchema.parse(replay.body)).toEqual(res);
      problem(await accept(schoolManager, id), 409, 'CONFLICT');
      problem(
        await accept(schoolManager, id, {}, randomUUID(), 2),
        409,
        'CORRECTION_REQUEST_STATE',
      );
      expect(await prisma.attendanceEvent.count({ where: { supersedesEventId: s.out } })).toBe(1);
    });

    it('a replay needs the caller’s current authority; a protected replay is audited (review L1)', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00');
      const id = await wrongTime(e, s.out, day, await at(day, '16:30'));
      const key = randomUUID();
      const res = accepted(await accept(schoolManager, id, {}, key));
      // The Person gains an Office assignment on that date, which the school manager does not
      // cover: the stored acceptance is not released again (the decider's 404, as Batch A).
      const eng = await prisma.engagement.findFirstOrThrow({ where: { personId: e.id } });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: day,
        endDate: day,
      });
      problem(await accept(schoolManager, id, {}, key), 404, 'NOT_FOUND');
      expect((await requestRow(id)).resultEventId).toBe(res.resultEventId);

      const m = await employee([programs.school], 'KNOWN_MINOR');
      const ms = await closedSession(m.id, day, '09:00', '12:00');
      const mid = await wrongTime(m, ms.out, day, await at(day, '11:30'));
      const mkey = randomUUID();
      accepted(await accept(owner, mid, {}, mkey));
      const again = await accept(owner, mid, {}, mkey);
      expect(again.status).toBe(200);
      expect(again.headers['idempotency-replayed']).toBe('true');
      const viewed = await prisma.auditEvent.findMany({
        where: { action: 'attendance.correction_request.protected_viewed', subjectId: m.id },
      });
      expect(
        viewed.map((a) => (a.details as { replayed?: boolean }).replayed ?? false).sort(),
      ).toEqual([false, true]);
    });

    it('a request whose evidence changed after submission is CORRECTION_REQUEST_STALE; reject still works', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00');
      const id = await wrongTime(e, s.in, day, await at(day, '08:30'));
      const res = await call(owner)(
        'post',
        `/attendance/events/${s.in}/correct`,
        { correctedOccurredAt: (await at(day, '08:45')).toISOString(), reason: 'Synthetic fix' },
        randomUUID(),
      );
      expect(res.status).toBe(201);
      const before = await fingerprint(e.id);
      problem(await accept(owner, id), 409, 'CORRECTION_REQUEST_STALE');
      expect(await fingerprint(e.id)).toBe(before);
      const rejected = await call(owner)('post', `/attendance/correction-requests/${id}/reject`, {
        version: 1,
        reason: 'Already corrected (synthetic)',
      });
      expect(rejected.status).toBe(200);
    });

    it('voided evidence cannot be the subject of a new request (409 EVENT_VOIDED)', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00');
      await voidEvent(s.in);
      const res = await call(e.actor)(
        'post',
        '/me/attendance/correction-requests',
        {
          kind: 'WRONG_TIME',
          localDate: day,
          reason: 'The recorded time is wrong (synthetic)',
          proposed: { eventId: s.in, correctedOccurredAt: (await at(day, '08:30')).toISOString() },
        },
        randomUUID(),
      );
      problem(res, 409, 'EVENT_VOIDED');
    });
  });

  // =============================================================================================
  describe('MISSING_PUNCH CLOCK_OUT and B-19 versus administrative resolution (R-1)', () => {
    async function unresolved(e: Employee, day: string, withBreak = false) {
      const opened = await manual(e.id, 'CLOCK_IN', await at(day, '09:00'));
      if (withBreak) await manual(e.id, 'BREAK_START', await at(day, '12:00'));
      await jobs.detection.run();
      const s = await session(opened.sessionId);
      expect(s.status).toBe('UNRESOLVED');
      const mco = (await exceptionsOf(e.id)).find(
        (x) => x.type === 'MISSING_CLOCK_OUT' && x.sessionId === s.id,
      )!;
      expect(mco.status).toBe('OPEN');
      return { s, mco, clockIn: opened.eventId };
    }

    it('closes the UNRESOLVED session in place and resolves its MISSING_CLOCK_OUT by the decider, audited', async () => {
      const e = await employee();
      const day = d(-4);
      const { s, mco } = await unresolved(e, day, true);
      const id = await missingPunch(e, 'CLOCK_OUT', await at(day, '17:00'));
      const res = accepted(await accept(owner, id));
      expect(res).toMatchObject({ sessionId: s.id, voidedSessionId: null });
      const closed = await session(s.id);
      expect(closed).toMatchObject({
        status: 'CLOSED',
        endEventId: res.resultEventId,
        endAt: await at(day, '17:00'),
        origin: 'CAPTURE',
      });
      // The open break is auto-closed by the accepted clock-out (A32) and flagged.
      const [b] = await breaksOf(s.id);
      expect(b).toMatchObject({ autoClosed: true, endEventId: res.resultEventId });
      const after = await exceptionsOf(e.id);
      expect(after.find((x) => x.id === mco.id)).toMatchObject({
        status: 'RESOLVED',
        resolvedById: owner.user.id,
        resolutionReason: DECISION,
      });
      expect(
        after.filter((x) => x.type === 'BREAK_END_MISSING' && x.status === 'OPEN'),
      ).toHaveLength(1);
      const [resolvedAudit] = await audits('attendance.exception.resolved', mco.id);
      expect(resolvedAudit).toMatchObject({ actorUserId: owner.user.id, reason: DECISION });
      expect(resolvedAudit!.details).toMatchObject({
        basis: 'correction_request_accepted',
        correctionRequestId: id,
      });
      const event = await prisma.attendanceEvent.findUniqueOrThrow({
        where: { id: res.resultEventId },
      });
      expect(event).toMatchObject({
        type: 'CLOCK_OUT',
        source: 'MANUAL',
        actorUserId: owner.user.id,
        occurredAt: await at(day, '17:00'),
        supersedesEventId: null,
      });
      // N1: the B-19 resolution is durable; reopening it is a clean 409.
      const reopen = await call(owner)('post', `/attendance/exceptions/${mco.id}/reopen`, {
        version: 2,
        reason: 'Synthetic reopen',
      });
      problem(reopen, 409, 'EXCEPTION_STATE');
    });

    it('a reviewer’s administrative resolution writes no event and leaves the session UNRESOLVED (R-1)', async () => {
      const e = await employee();
      const day = d(-3);
      const { s, mco } = await unresolved(e, day);
      const events = await prisma.attendanceEvent.count({ where: { personId: e.id } });
      const res = await call(owner)('post', `/attendance/exceptions/${mco.id}/resolve`, {
        version: 1,
        resolution: 'RESOLVED',
        reason: 'Spoke with the employee (synthetic)',
      });
      expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status: 200 });
      expect(await session(s.id)).toMatchObject({ status: 'UNRESOLVED', endAt: null });
      expect(await prisma.attendanceEvent.count({ where: { personId: e.id } })).toBe(events);
      const [audit] = await audits('attendance.exception.resolved', mco.id);
      expect(audit!.details).toMatchObject({ basis: 'administrative_review' });
      // It can still be reopened under the 4.6A rules.
      const reopen = await call(owner)('post', `/attendance/exceptions/${mco.id}/reopen`, {
        version: 2,
        reason: 'Synthetic reopen',
      });
      expect(reopen.status).toBe(200);
    });

    it('closes a RECONSTRUCTED unresolved session (only an accepted request may) and resolves the re-raised flag', async () => {
      const e = await employee();
      const day = d(-2);
      const { s, clockIn } = await unresolved(e, day);
      const fix = await call(owner)(
        'post',
        `/attendance/events/${clockIn}/correct`,
        { correctedOccurredAt: (await at(day, '08:30')).toISOString(), reason: 'Synthetic fix' },
        randomUUID(),
      );
      expect(fix.status).toBe(201);
      const replacement = (fix.body as { replacementSessionId: string }).replacementSessionId;
      expect(await session(replacement)).toMatchObject({
        status: 'UNRESOLVED',
        replacesSessionId: s.id,
      });
      const reraised = (await exceptionsOf(e.id)).find(
        (x) => x.type === 'MISSING_CLOCK_OUT' && x.sessionId === replacement,
      )!;
      expect(reraised.status).toBe('OPEN');
      const id = await missingPunch(e, 'CLOCK_OUT', await at(day, '16:00'));
      const res = accepted(await accept(owner, id));
      expect(res.sessionId).toBe(replacement);
      expect(await session(replacement)).toMatchObject({
        status: 'CLOSED',
        origin: 'RECONSTRUCTED',
        endEventId: res.resultEventId,
      });
      expect((await exceptionsOf(e.id)).find((x) => x.id === reraised.id)).toMatchObject({
        status: 'RESOLVED',
        resolvedById: owner.user.id,
      });
    });

    it('refuses a time outside every unresolved session (CORRECTION_NOT_APPLICABLE), writing nothing', async () => {
      const e = await employee();
      const day = d(-3);
      await unresolved(e, day);
      const id = await missingPunch(e, 'CLOCK_OUT', await at(day, '08:00'));
      const before = await fingerprint(e.id);
      problem(await accept(owner, id), 409, 'CORRECTION_NOT_APPLICABLE');
      expect(await fingerprint(e.id)).toBe(before);
    });
  });

  // =============================================================================================
  describe('MISSING_PUNCH CLOCK_IN: recovery (B-18, D-18 i) and C-2', () => {
    it('recovers a RECONSTRUCTED session ending at the orphan clock-out and supersedes its flag', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00');
      await voidEvent(s.in);
      const [mci] = (await exceptionsOf(e.id)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      expect(mci!.status).toBe('OPEN');
      const id = await missingPunch(e, 'CLOCK_IN', await at(day, '08:30'));
      const res = accepted(await accept(owner, id));
      const r = await session(res.sessionId!);
      expect(r).toMatchObject({
        status: 'CLOSED',
        origin: 'RECONSTRUCTED',
        replacesSessionId: null,
        startEventId: res.resultEventId,
        startAt: await at(day, '08:30'),
        endEventId: s.out,
        endAt: await at(day, '17:00'),
      });
      expect(res).toMatchObject({
        voidedSessionId: null,
        voidEventId: null,
        recoveredSessionId: null,
      });
      expect((await exceptionsOf(e.id)).find((x) => x.id === mci!.id)).toMatchObject({
        status: 'SUPERSEDED',
      });
      expect((await liveSessions(e.id)).map((x) => x.id)).toEqual([r.id]);
    });

    it('C-2: refuses a standalone recovery after a CLOCK_IN void that voided breaks; the flag stays OPEN', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00', [['12:00', '12:30']]);
      await voidEvent(s.in);
      const id = await missingPunch(e, 'CLOCK_IN', await at(day, '08:30'));
      const before = await fingerprint(e.id);
      problem(await accept(owner, id), 409, 'RECOVERY_BREAKS_VOIDED');
      expect(await fingerprint(e.id)).toBe(before);
      expect(await requestRow(id)).toMatchObject({ status: 'SUBMITTED', version: 1 });
      const mci = (await exceptionsOf(e.id)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      expect(mci.map((x) => x.status)).toEqual(['OPEN']);
      expect(await liveSessions(e.id)).toEqual([]);
    });

    it('(g) an orphan corrected across midnight is recovered from the evening before; one flag throughout', async () => {
      const e = await employee();
      const s = await closedSession(e.id, d(-6), '20:00', '23:30');
      await voidEvent(s.in);
      const moved = await call(owner)(
        'post',
        `/attendance/events/${s.out}/correct`,
        { correctedOccurredAt: (await at(d(-5), '00:20')).toISOString(), reason: 'Synthetic fix' },
        randomUUID(),
      );
      expect(moved.status).toBe(201);
      const open = (await exceptionsOf(e.id)).filter(
        (x) => x.type === 'MISSING_CLOCK_IN' && x.status === 'OPEN',
      );
      expect(open.map((x) => x.localDate.toISOString().slice(0, 10))).toEqual([d(-5)]);
      const id = await missingPunch(e, 'CLOCK_IN', await at(d(-6), '22:00'));
      const res = accepted(await accept(owner, id));
      const r = await session(res.sessionId!);
      expect(r).toMatchObject({
        localDate: new Date(`${d(-6)}T00:00:00.000Z`),
        startAt: await at(d(-6), '22:00'),
        endEventId: s.out,
        endAt: await at(d(-5), '00:20'),
      });
      expect(
        (await exceptionsOf(e.id)).filter(
          (x) => x.type === 'MISSING_CLOCK_IN' && x.status === 'OPEN',
        ),
      ).toEqual([]);
    });

    it('no orphan to pair: CORRECTION_NOT_APPLICABLE', async () => {
      const e = await employee();
      const day = d(-6);
      await closedSession(e.id, day, '09:00', '17:00');
      const id = await missingPunch(e, 'CLOCK_IN', await at(day, '18:00'));
      problem(await accept(owner, id), 409, 'CORRECTION_NOT_APPLICABLE');
    });
  });

  // =============================================================================================
  describe('the combined void-and-recovery (§14.3, R-2, C-1)', () => {
    it('voids the CLOCK_IN and recovers the session from the accepted instant, carrying every break', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00', [
        ['10:00', '10:15'],
        ['12:00', '12:30'],
      ]);
      const original = await session(s.sessionId);
      const oldBreaks = await breaksOf(s.sessionId);
      const id = await missingPunch(e, 'CLOCK_IN', await at(day, '08:30'));
      const res = accepted(
        await accept(owner, id, {
          voidClockIn: { eventId: s.in, sessionVersion: original.version },
        }),
      );
      expect(res).toMatchObject({
        voidedSessionId: s.sessionId,
        recoveredSessionId: res.sessionId,
        carriedBreakCount: 2,
      });
      expect(await session(s.sessionId)).toMatchObject({
        status: 'VOID',
        voidReason: 'EVIDENCE_VOIDED',
        voidedByEventId: res.voidEventId,
      });
      expect(await voided(s.in)).toBe(true);
      // The break evidence is carried, not voided; the voided session's rows are history.
      for (const b of s.breaks) {
        expect(await voided(b.start)).toBe(false);
        expect(await voided(b.end)).toBe(false);
      }
      expect(await breaksOf(s.sessionId)).toEqual(oldBreaks);
      const r = await session(res.recoveredSessionId!);
      expect(r).toMatchObject({
        origin: 'RECONSTRUCTED',
        replacesSessionId: null,
        startEventId: res.resultEventId,
        startAt: await at(day, '08:30'),
        endEventId: s.out,
        sessionRulesRevisionId: original.sessionRulesRevisionId,
        policyRevisionIds: original.policyRevisionIds,
      });
      // (f) the unpaid-break deduction is unchanged: same break intervals, same evidence.
      const carried = await breaksOf(r.id);
      expect(
        carried.map((b) => [b.startEventId, b.endEventId, b.startAt, b.endAt, b.autoClosed]),
      ).toEqual(
        oldBreaks.map((b) => [b.startEventId, b.endEventId, b.startAt, b.endAt, b.autoClosed]),
      );
      expect(
        (await exceptionsOf(e.id)).filter(
          (x) => x.type === 'MISSING_CLOCK_IN' && x.status === 'OPEN',
        ),
      ).toEqual([]);
      const [voidAudit] = await audits('attendance.event.voided', res.voidEventId!);
      expect(voidAudit!.details).toMatchObject({
        rootEventId: s.in,
        combinedWithRequestId: id,
        carriedBreakCount: 2,
        voidedSpanId: s.sessionId,
      });
      const [acceptAudit] = await audits('attendance.correction_request.accepted', id);
      expect(acceptAudit!.details).toMatchObject({
        voidEventId: res.voidEventId,
        recoveredSpanId: r.id,
      });
      expect(
        [...(acceptAudit!.details as { carriedBreakIds: string[] }).carriedBreakIds].sort(),
      ).toEqual(carried.map((b) => b.id).sort());
    });

    it('refuses with the documented codes and writes nothing (§14.3 validation)', async () => {
      const e = await employee();
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00', [['10:00', '10:15']]);
      const version = (await session(s.sessionId)).version;
      const early = await missingPunch(e, 'CLOCK_IN', await at(day, '08:30'));
      const late = await missingPunch(e, 'CLOCK_IN', await at(day, '10:30'));
      const before = await fingerprint(e.id);
      problem(
        await accept(owner, early, { voidClockIn: { eventId: s.in, sessionVersion: version + 1 } }),
        409,
        'ATTENDANCE_CHANGED',
      );
      // A break before the new start would be dropped: refused, never discarded.
      problem(
        await accept(owner, late, { voidClockIn: { eventId: s.in, sessionVersion: version } }),
        409,
        'ATTENDANCE_CHRONOLOGY',
      );
      problem(
        await accept(owner, early, { voidClockIn: { eventId: s.out, sessionVersion: version } }),
        409,
        'CORRECTION_NOT_APPLICABLE',
      );
      problem(
        await accept(owner, early, {
          voidClockIn: { eventId: randomUUID(), sessionVersion: version },
        }),
        404,
        'NOT_FOUND',
      );
      const outReq = await missingPunch(e, 'CLOCK_OUT', await at(day, '18:00'));
      problem(
        await accept(owner, outReq, { voidClockIn: { eventId: s.in, sessionVersion: version } }),
        409,
        'CORRECTION_NOT_APPLICABLE',
      );
      // The CLOCK_OUT request added one row; nothing else changed.
      const now = JSON.parse(await fingerprint(e.id)) as { requests: unknown[] };
      const was = JSON.parse(before) as { requests: unknown[] };
      expect({ ...now, requests: now.requests.length }).toEqual({
        ...was,
        requests: was.requests.length + 1,
      });
    });

    it('C-1: a different policy revision at the new start is ATTENDANCE_POLICY_CHANGED; breaks are never reclassified', async () => {
      const e = await employee();
      // The recorded clock-in is just after the revision boundary; the true start was before it.
      const s = await closedSession(e.id, d(BOUNDARY), '00:30', '08:00', [['03:00', '03:30']]);
      const original = await session(s.sessionId);
      const id = await missingPunch(e, 'CLOCK_IN', await at(d(BOUNDARY - 1), '23:30'));
      const before = await fingerprint(e.id);
      problem(
        await accept(owner, id, {
          voidClockIn: { eventId: s.in, sessionVersion: original.version },
        }),
        409,
        'ATTENDANCE_POLICY_CHANGED',
      );
      expect(await fingerprint(e.id)).toBe(before);
      expect(await requestRow(id)).toMatchObject({ status: 'SUBMITTED' });
      expect(await voided(s.in)).toBe(false);
    });

    it('C-1 resolves the set as the session was captured: a kiosk session is recovered when nothing changed', async () => {
      const { e, sessionId, in: clockIn, out } = kioskCase;
      const original = await session(sessionId);
      expect(original.status).toBe('CLOSED');
      // The kiosk set holds both TIMED revisions; only one of them allows MANUAL entry, so a
      // comparison with the MANUAL-eligible set would refuse although no policy changed.
      expect(original.policyRevisionIds).toHaveLength(2);
      const id = await missingPunch(e, 'CLOCK_IN', await at(d(-6), '08:30'));
      const res = accepted(
        await accept(owner, id, {
          voidClockIn: { eventId: clockIn, sessionVersion: original.version },
        }),
      );
      expect(res).toMatchObject({ voidedSessionId: sessionId, carriedBreakCount: 1 });
      expect(await session(res.recoveredSessionId!)).toMatchObject({
        origin: 'RECONSTRUCTED',
        startEventId: res.resultEventId,
        endEventId: out,
        sessionRulesRevisionId: original.sessionRulesRevisionId,
        policyRevisionIds: original.policyRevisionIds,
      });
      // Recovered again (recheck finding): the recovered session starts at a MANUAL punch but
      // keeps the kiosk set; its basis is the original kiosk capture, so nothing changed.
      const recovered = await session(res.recoveredSessionId!);
      const again = await missingPunch(e, 'CLOCK_IN', await at(d(-6), '08:00'));
      const res2 = accepted(
        await accept(owner, again, {
          voidClockIn: { eventId: res.resultEventId, sessionVersion: recovered.version },
        }),
      );
      expect(res2).toMatchObject({ voidedSessionId: recovered.id, carriedBreakCount: 1 });
      expect(await session(res2.recoveredSessionId!)).toMatchObject({
        startAt: await at(d(-6), '08:00'),
        endEventId: out,
        policyRevisionIds: original.policyRevisionIds,
      });
    });

    it('C-1: a real change in a kiosk session’s KIOSK-eligible revisions still refuses', async () => {
      const { e, boundary } = kioskCase;
      const original = await session(boundary.sessionId);
      // The kiosk-only policy's revision differs across the boundary; the MANUAL set does not.
      const id = await missingPunch(e, 'CLOCK_IN', await at(d(KIOSK_BOUNDARY - 1), '23:30'));
      const before = await fingerprint(e.id);
      problem(
        await accept(owner, id, {
          voidClockIn: { eventId: boundary.in, sessionVersion: original.version },
        }),
        409,
        'ATTENDANCE_POLICY_CHANGED',
      );
      expect(await fingerprint(e.id)).toBe(before);
      expect(await voided(boundary.in)).toBe(false);
    });

    it('a failed audit write rolls the whole combined operation back (503)', async () => {
      const e = await employee();
      const day = d(-5);
      const s = await closedSession(e.id, day, '09:00', '17:00', [['12:00', '12:30']]);
      const version = (await session(s.sessionId)).version;
      const id = await missingPunch(e, 'CLOCK_IN', await at(day, '08:30'));
      const before = await fingerprint(e.id);
      const auditService = app.get(AuditService);
      const original = auditService.record.bind(auditService);
      const spy = vi.spyOn(auditService, 'record').mockImplementation(async (event, tx) => {
        if (event.action === 'attendance.correction_request.accepted') {
          throw new Error('synthetic audit outage');
        }
        return original(event, tx);
      });
      try {
        problem(
          await accept(owner, id, { voidClockIn: { eventId: s.in, sessionVersion: version } }),
          503,
          'SERVICE_UNAVAILABLE',
        );
      } finally {
        spy.mockRestore();
      }
      expect(await fingerprint(e.id)).toBe(before);
      expect(await voided(s.in)).toBe(false);
    });

    it('two concurrent acceptances of one request: exactly one commits', async () => {
      const e = await employee();
      const day = d(-5);
      const s = await closedSession(e.id, day, '09:00', '17:00', [['12:00', '12:30']]);
      const version = (await session(s.sessionId)).version;
      const id = await missingPunch(e, 'CLOCK_IN', await at(day, '08:30'));
      const body = { voidClockIn: { eventId: s.in, sessionVersion: version } };
      const results = await Promise.all([accept(owner, id, body), accept(schoolManager, id, body)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await liveSessions(e.id)).length).toBe(1);
      expect(await requestRow(id)).toMatchObject({ status: 'ACCEPTED', version: 2 });
    });
  });

  // =============================================================================================
  describe('MISSING_PUNCH BREAK_END and non-applicable kinds', () => {
    it('ends an auto-closed break at the accepted instant in a replacement session', async () => {
      const e = await employee();
      const day = d(-6);
      await manual(e.id, 'CLOCK_IN', await at(day, '09:00'));
      const bs = await manual(e.id, 'BREAK_START', await at(day, '12:00'));
      const out = await manual(e.id, 'CLOCK_OUT', await at(day, '17:00'));
      const [bem] = (await exceptionsOf(e.id)).filter((x) => x.type === 'BREAK_END_MISSING');
      expect(bem!.status).toBe('OPEN');
      const id = await missingPunch(e, 'BREAK_END', await at(day, '12:30'));
      const res = accepted(await accept(owner, id));
      expect(await session(out.sessionId)).toMatchObject({
        status: 'VOID',
        voidReason: 'EVIDENCE_CORRECTED',
        voidedByEventId: res.resultEventId,
      });
      const [b] = await breaksOf(res.sessionId!);
      expect(b).toMatchObject({
        startEventId: bs.eventId,
        endEventId: res.resultEventId,
        endAt: await at(day, '12:30'),
        autoClosed: false,
      });
      expect((await exceptionsOf(e.id)).find((x) => x.id === bem!.id)).toMatchObject({
        status: 'SUPERSEDED',
      });
    });

    it('BREAK_START and OTHER requests cannot be accepted (CORRECTION_NOT_APPLICABLE)', async () => {
      const e = await employee();
      const day = d(-6);
      await closedSession(e.id, day, '09:00', '17:00');
      const bs = await missingPunch(e, 'BREAK_START', await at(day, '12:00'));
      problem(await accept(owner, bs), 409, 'CORRECTION_NOT_APPLICABLE');
      const other = await submit(e, {
        kind: 'OTHER',
        localDate: day,
        reason: 'Something else (synthetic)',
        proposed: {},
      });
      problem(await accept(owner, other), 409, 'CORRECTION_NOT_APPLICABLE');
    });
  });

  // =============================================================================================
  describe('authorization (§5.2)', () => {
    it('never the requester or an account ever linked to the Person (403 SELF_APPROVAL, no override)', async () => {
      const id0 = await w.person(owner, 'KNOWN_ADULT');
      const eng = await w.engagement(owner, id0, { kind: 'EMPLOYMENT', startDate: d(-50) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-50),
      });
      const self = await actorWith(app, ['EMPLOYEE', 'OWNER'], 'Synthetic Owner Employee');
      await fixtureLink(prisma, self.user.id, id0);
      const e = { id: id0, actor: self };
      const day = d(-6);
      const s = await closedSession(e.id, day, '09:00', '17:00');
      const id = await wrongTime(e, s.out, day, await at(day, '16:30'));
      problem(await accept(self, id), 403, 'SELF_APPROVAL');
      // Unlinked later: still refused (history).
      await fixtureLink(prisma, self.user.id, id0, 'unlink');
      problem(await accept(self, id), 403, 'SELF_APPROVAL');
      expect(await requestRow(id)).toMatchObject({ status: 'SUBMITTED' });
    });

    it('needs coverage of every assignment on the request date (404 otherwise) and on every affected date', async () => {
      const both = await employee([programs.school, programs.office]);
      const day = d(-6);
      const s = await closedSession(both.id, day, '09:00', '17:00');
      const id = await wrongTime(both, s.out, day, await at(day, '16:30'));
      problem(await accept(schoolManager, id), 404, 'NOT_FOUND');
      accepted(await accept(owner, id));
    });

    it('a refusal never reveals evidence on a date the decider does not cover (§3.3 R9)', async () => {
      // School throughout; an office assignment (not covered by the school manager) from d(-3).
      const id = await w.person(owner, 'KNOWN_ADULT');
      const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-50) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-50),
      });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: d(-3),
      });
      const actor = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
      await fixtureLink(prisma, actor.user.id, id);
      const e = { id, actor };
      // No orphan after 20:00 on d(-4): the manager covers d(-4) only, so the search window
      // (into d(-3)) is not covered and the refusal is the audited 403, not NOT_APPLICABLE.
      const none = await missingPunch(e, 'CLOCK_IN', await at(d(-4), '20:00'));
      problem(await accept(schoolManager, none), 403, 'FORBIDDEN');
      expect((await audits('access.denied', id)).map((a) => a.details)).toEqual([
        expect.objectContaining({ where: 'attendance_event_all_assignments' }),
      ]);
      problem(await accept(owner, none), 409, 'CORRECTION_NOT_APPLICABLE');
      // An orphan on d(-3) gives the manager the same 403: the two cases are indistinguishable.
      const s = await closedSession(id, d(-3), '01:00', '02:00');
      await voidEvent(s.in);
      const some = await missingPunch(e, 'CLOCK_IN', await at(d(-4), '21:00'));
      problem(await accept(schoolManager, some), 403, 'FORBIDDEN');
      accepted(await accept(owner, some));
    });

    it('C-2 and a missing CLOCK_OUT search also need the earlier date covered (§3.3 R9)', async () => {
      // School throughout; an office assignment (not the manager's) that ended on d(-5).
      const id = await w.person(owner, 'KNOWN_ADULT');
      const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-50) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-50),
      });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: d(-50),
        endDate: d(-5),
      });
      const actor = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
      await fixtureLink(prisma, actor.user.id, id);
      const e = { id, actor };
      // A session from d(-5) 22:00 to d(-4) 06:00 with a break; its CLOCK_IN is voided (D-15).
      const clockIn = await manual(id, 'CLOCK_IN', await at(d(-5), '22:00'));
      await manual(id, 'BREAK_START', await at(d(-4), '01:00'));
      await manual(id, 'BREAK_END', await at(d(-4), '01:15'));
      await manual(id, 'CLOCK_OUT', await at(d(-4), '06:00'));
      await voidEvent(clockIn.eventId);
      // C-2 concerns the voided session that began on d(-5): the manager covers only d(-4).
      const recovery = await missingPunch(e, 'CLOCK_IN', await at(d(-4), '00:30'));
      problem(await accept(schoolManager, recovery), 403, 'FORBIDDEN');
      problem(await accept(owner, recovery), 409, 'RECOVERY_BREAKS_VOIDED');
      // No unresolved session can end at d(-4) 02:00; the search reaches back into d(-5).
      const out = await missingPunch(e, 'CLOCK_OUT', await at(d(-4), '02:00'));
      problem(await accept(schoolManager, out), 403, 'FORBIDDEN');
      problem(await accept(owner, out), 409, 'CORRECTION_NOT_APPLICABLE');
    });

    it('a combined recovery needs only its own session’s dates, not those of an earlier void', async () => {
      // School throughout; an office assignment (not the manager's) that ended on d(-5).
      const id = await w.person(owner, 'KNOWN_ADULT');
      const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-50) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-50),
      });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: d(-50),
        endDate: d(-5),
      });
      const actor = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
      await fixtureLink(prisma, actor.user.id, id);
      const e = { id, actor };
      const clockIn = await manual(id, 'CLOCK_IN', await at(d(-5), '23:00'));
      await manual(id, 'CLOCK_OUT', await at(d(-4), '06:00'));
      // The owner recovers it from d(-4) 00:30: the voided session (on d(-5)) is history.
      const first = await missingPunch(e, 'CLOCK_IN', await at(d(-4), '00:30'));
      const r1 = accepted(
        await accept(owner, first, {
          voidClockIn: {
            eventId: clockIn.eventId,
            sessionVersion: (await session(clockIn.sessionId)).version,
          },
        }),
      );
      // The manager covers d(-4), all the recovered session and the new one touch.
      const second = await missingPunch(e, 'CLOCK_IN', await at(d(-4), '01:00'));
      const r2 = accepted(
        await accept(schoolManager, second, {
          voidClockIn: {
            eventId: r1.resultEventId,
            sessionVersion: (await session(r1.recoveredSessionId!)).version,
          },
        }),
      );
      expect(await session(r2.recoveredSessionId!)).toMatchObject({
        startAt: await at(d(-4), '01:00'),
      });
    });

    it('a protected Person: accept needs workforce.read_minors and records the protected view', async () => {
      const minor = await employee([programs.school], 'KNOWN_MINOR');
      const day = d(-6);
      const s = await closedSession(minor.id, day, '09:00', '12:00');
      const id = await wrongTime(minor, s.out, day, await at(day, '11:30'));
      problem(await accept(schoolManager, id), 404, 'NOT_FOUND');
      accepted(await accept(owner, id));
      const viewed = await prisma.auditEvent.findMany({
        where: {
          action: 'attendance.correction_request.protected_viewed',
          subjectId: minor.id,
          actorUserId: owner.user.id,
        },
      });
      expect(viewed.map((v) => (v.details as { operation: string }).operation)).toContain('accept');
    });
  });
});
