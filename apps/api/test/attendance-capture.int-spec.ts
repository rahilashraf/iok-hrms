import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  KIOSK_ROUTES,
  kioskCaptureResponseSchema,
  kioskIdentifyResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.3A: attendance capture core (ARCHITECTURE §3–§5, §8; CONCURRENCY §2–§5;
 * KIOSK-SECURITY §4.5–§4.6; OPEN-DECISIONS §0f). Real API, PostgreSQL scratch database, synthetic
 * data, signed kiosk requests (IOK-KIOSK-V2) from a WebCrypto test kiosk.
 *
 * The clock starts at 2027-06-01 12:00 Toronto; policies take effect the next day (P4-D34) and
 * the clock moves two days forward. Later tests move it to the 2027 autumn and 2028 spring
 * daylight-saving changes, then past the organization revision that removes session rules.
 */
describe('attendance capture (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let locationId: string;
  const programs = { school: '', office: '', hifdh: '' };
  let position: string;
  let orgPolicy: { id: string; version: number };
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  const MIN = 60_000;

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };
  const timed = (breaks: boolean) =>
    ({
      ...base,
      recordingMethods: ['KIOSK', 'MANUAL'],
      kioskActions: breaks ? ['CLOCK', 'BREAK'] : ['CLOCK'],
      timed: {
        graceLateMinutes: null,
        graceEarlyDepartureMinutes: null,
        earlyArrival: 'UNSCHEDULED',
        unscheduledTimed: 'FLAG',
      },
      breaks: { kioskBreaksEnabled: breaks, classification: 'UNPAID' },
      // An assignment policy's own session block is never used for sessions (P4-D29).
      session: { maxSessionMinutes: 120, longSessionMinutes: 60, requiredBreaks: [] },
    }) satisfies AttendancePolicyRules;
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
  // The ORGANIZATION default: NONE, carrying the whole-session rules (P4-D29).
  const orgRules = (session: boolean) =>
    ({
      ...base,
      recordingMethods: ['MANUAL'],
      kioskActions: [],
      ...(session
        ? { session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] } }
        : {}),
    }) satisfies AttendancePolicyRules;

  const call = (actor: Actor) => w.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status });
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };
  const captured = (res: request.Response) =>
    ok(res, 201, (v) => kioskCaptureResponseSchema.parse(v));

  async function policy(mode: 'TIMED' | 'PRESENCE' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Synthetic ${mode} ${w.letters()}`,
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
  async function person(
    programIds: string[],
    opts: { age?: 'KNOWN_ADULT' | 'KNOWN_MINOR'; end?: string } = {},
  ): Promise<string> {
    // The test clock jumps hours and days ahead; a fresh owner session avoids idle expiry.
    await freshOwner();
    const id = await w.person(owner, opts.age ?? 'KNOWN_ADULT');
    const eng = await w.engagement(owner, id, {
      kind: opts.age === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-60),
    });
    for (const programId of programIds) {
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId,
        startDate: d(-60),
        ...(opts.end ? { endDate: opts.end } : {}),
      });
    }
    return id;
  }
  async function credential(personId: string): Promise<{ number: string; pin: string }> {
    await freshOwner();
    const identity = ok(
      await call(owner)('post', `/attendance/identities/${personId}/number`, {
        reason: 'Synthetic',
      }),
      200,
      (v) => attendanceIdentitySchema.parse(v),
    );
    const issued = ok(
      await call(owner)(
        'post',
        `/attendance/identities/${personId}/pin`,
        { reason: 'Synthetic' },
        randomUUID(),
      ),
      200,
      (v) => issuePinResponseSchema.parse(v),
    );
    return { number: identity.attendanceNumber as string, pin: issued.pin };
  }
  let ownerSignedInAt = 0;
  /**
   * A fresh owner session after the test clock jumped ahead (idle expiry). Signing in again within
   * the same TOTP window would replay the code, so only when at least ten minutes have passed.
   */
  async function freshOwner(): Promise<void> {
    if (clock.now().getTime() - ownerSignedInAt < 10 * MIN) return;
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    ownerSignedInAt = clock.now().getTime();
  }
  /** The next instant (strictly later than now) at `hour`:00 UTC. */
  function nextUtcHour(hour: number): number {
    const now = clock.now().getTime();
    const day = Date.UTC(
      clock.now().getUTCFullYear(),
      clock.now().getUTCMonth(),
      clock.now().getUTCDate(),
      hour,
    );
    return day > now ? day : day + 86_400_000;
  }
  /** Move the test clock forward to an instant (never backwards). */
  function moveTo(instant: number): void {
    const delta = instant - clock.now().getTime();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  }
  async function enrolledKiosk(actions: string[] = ['CLOCK', 'BREAK', 'PRESENCE']) {
    await freshOwner();
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Capture kiosk ${w.letters()}${randomUUID().slice(0, 4)}`,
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
  /** Identify and return the parsed response (token, state, actions). */
  async function identify(k: TestKiosk, cred: { number: string; pin: string }) {
    return ok(await k.identify(cred.number, cred.pin), 200, (v) =>
      kioskIdentifyResponseSchema.parse(v),
    );
  }
  const events = (personId: string) =>
    prisma.attendanceEvent.findMany({ where: { personId }, orderBy: [{ occurredAt: 'asc' }] });
  const sessions = (personId: string) =>
    prisma.timedSession.findMany({ where: { personId }, orderBy: { startAt: 'asc' } });
  const exceptions = (personId: string) =>
    prisma.attendanceException.findMany({ where: { personId }, orderBy: { createdAt: 'asc' } });
  const tokenActions = async (deviceId: string) =>
    (await prisma.kioskInteractionToken.findFirst({ where: { deviceId } }))?.actionsRemaining;

  let k: TestKiosk;

  beforeAll(async () => {
    scratch = await createScratchDatabase('capture');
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
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    locationId = await w.location(owner);
    programs.school = await w.program(owner, `School ${w.letters()}`);
    programs.office = await w.program(owner, `Office ${w.letters()}`);
    programs.hifdh = await w.program(owner, `Hifdh ${w.letters()}`);
    position = await w.position(owner, `Synthetic role ${w.letters()}`);
    orgPolicy = await policy('NONE', orgRules(true));
    await bind(orgPolicy.id, 'ORGANIZATION');
    await bind((await policy('TIMED', timed(true))).id, 'PROGRAM', programs.school);
    await bind((await policy('TIMED', timed(false))).id, 'PROGRAM', programs.office);
    await bind((await policy('PRESENCE', presenceRules)).id, 'PROGRAM', programs.hifdh);
    // Revision 2 of the organization default, from 2028-04-01, has no session rules (4.3-Q3).
    const rev = await call(owner)(
      'post',
      `/attendance/policies/${orgPolicy.id}/revisions`,
      {
        version: orgPolicy.version,
        mode: 'NONE',
        rules: orgRules(false),
        effectiveFrom: '2028-04-01',
        reason: 'Synthetic: session rules withdrawn',
      },
      randomUUID(),
    );
    expect(rev.status).toBe(201);
    clock.advance(2 * 86_400_000); // 2027-06-03 12:00 Toronto
    ownerSignedInAt = 0;
    await freshOwner();
    k = await enrolledKiosk();
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('clock-in and clock-out (AT8, AT9, AT10, AT11)', () => {
    it('records a clock-in at server time: one event, one OPEN session, rules from the organization', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      expect(who.state).toEqual({
        session: 'NONE',
        sessionStartedAt: null,
        stale: false,
        clockOutAllowed: false,
        break: 'NONE',
        breakStartedAt: null,
      });
      const at = clock.now();
      // The device clock is wrong by an hour: it is stored, never used (ARCHITECTURE §3.3).
      const res = captured(
        await k.capture(who.interactionToken, 'CLOCK_IN', {
          clientTime: new Date(at.getTime() - 3_600_000).toISOString(),
        }),
      );
      expect(res).toMatchObject({
        result: 'RECORDED',
        action: 'CLOCK_IN',
        recordedAt: at.toISOString(),
        state: { session: 'OPEN', sessionStartedAt: at.toISOString(), stale: false },
      });
      const [ev] = await events(id);
      expect(ev).toMatchObject({
        id: res.eventId,
        type: 'CLOCK_IN',
        source: 'KIOSK',
        occurredAt: at,
        receivedAt: at,
        clientReportedAt: new Date(at.getTime() - 3_600_000),
        deviceId: k.deviceId,
        actorUserId: null,
      });
      const [s] = await sessions(id);
      const orgRev = await prisma.attendancePolicyRevision.findFirstOrThrow({
        where: { policyId: orgPolicy.id, revision: 1 },
      });
      expect(s).toMatchObject({
        status: 'OPEN',
        startAt: at,
        horizonAt: new Date(at.getTime() + 960 * MIN),
        maxSessionMinutes: 960,
        longSessionMinutes: 600,
        sessionRulesRevisionId: orgRev.id,
        startEventId: res.eventId,
      });
      expect(ev!.sessionRulesRevisionId).toBe(orgRev.id);
      expect(ev!.policyRevisionIds.length).toBe(1);
      // Durable recompute request in the same transaction (AI19); not drained (4.3-Q9).
      expect(
        await prisma.attendanceRecomputeRequest.findMany({ where: { personId: id } }),
      ).toMatchObject([{ reason: 'EVENT', processedAt: null, sourceRef: res.eventId }]);
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.event.captured', subjectId: res.eventId },
      });
      expect(audit).toMatchObject({ actorType: 'DEVICE', actorDeviceId: k.deviceId });
      expect(await tokenActions(k.deviceId)).toBe(2);
    });

    it('refuses a second clock-in (409 with the state); nothing is written and no action is used', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      const p = problem(
        await k.capture(who.interactionToken, 'CLOCK_IN'),
        409,
        'ALREADY_CLOCKED_IN',
      );
      expect(p.attendanceState).toMatchObject({ session: 'OPEN', stale: false });
      expect(await events(id)).toHaveLength(1);
      expect(await sessions(id)).toHaveLength(1);
      expect(await tokenActions(k.deviceId)).toBe(2);
    });

    it('closes the session on clock-out; a second clock-out is refused; "record anyway" is an orphan', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      const inAt = clock.now();
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(7 * 60 * MIN);
      who = await identify(k, cred);
      expect(who.state).toMatchObject({ session: 'OPEN', clockOutAllowed: true });
      const out = captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      expect(out.state).toMatchObject({ session: 'NONE' });
      const [s] = await sessions(id);
      expect(s).toMatchObject({ status: 'CLOSED', endEventId: out.eventId });
      expect(s!.endAt!.getTime() - inAt.getTime()).toBeGreaterThanOrEqual(7 * 60 * MIN);
      // No LONG_SESSION below the organization threshold (600 min).
      expect(await exceptions(id)).toEqual([]);
      problem(await k.capture(who.interactionToken, 'CLOCK_OUT'), 409, 'NOT_CLOCKED_IN');
      clock.advance(1_000); // evidence of one Person is strictly ordered in time (review M1)
      const orphan = captured(await k.capture(who.interactionToken, 'RECORD_ORPHAN_CLOCK_OUT'));
      const evs = await events(id);
      expect(evs.map((e) => e.type)).toEqual(['CLOCK_IN', 'CLOCK_OUT', 'CLOCK_OUT']);
      // The orphan never fabricates a clock-in or a session.
      expect(await sessions(id)).toHaveLength(1);
      expect(await exceptions(id)).toMatchObject([
        { type: 'MISSING_CLOCK_IN', severity: 'REVIEW', status: 'OPEN', eventId: orphan.eventId },
      ]);
      // An orphan is refused while a session is open (clock out instead).
      who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      problem(
        await k.capture(who.interactionToken, 'RECORD_ORPHAN_CLOCK_OUT'),
        409,
        'ALREADY_CLOCKED_IN',
      );
    });

    it('raises LONG_SESSION past the organization threshold, under the maximum (AT57 capture part)', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(601 * MIN);
      who = await identify(k, cred);
      const out = captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      const [s] = await sessions(id);
      expect(await exceptions(id)).toMatchObject([
        {
          type: 'LONG_SESSION',
          severity: 'REVIEW',
          sessionId: s!.id,
          eventId: out.eventId,
          details: { durationMinutes: 601, thresholdMinutes: 600 },
        },
      ]);
    });

    it('one physical clock-in covers several assignments (single clock-in across programs)', async () => {
      const id = await person([programs.school, programs.office]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      const [ev] = await events(id);
      // Both assignments' policies are recorded on the single event and session.
      expect(ev!.policyRevisionIds).toHaveLength(2);
      const [s] = await sessions(id);
      expect(s!.policyRevisionIds).toEqual(ev!.policyRevisionIds);
      problem(await k.capture(who.interactionToken, 'CLOCK_IN'), 409, 'ALREADY_CLOCKED_IN');
      expect(await sessions(id)).toHaveLength(1);
    });
  });

  // =============================================================================================
  describe('breaks (AT17; P4-D14; 4.3-Q4)', () => {
    it('starts and ends a break inside the session; duplicates are refused without evidence', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      problem(await k.capture(who.interactionToken, 'BREAK_START'), 409, 'NOT_CLOCKED_IN');
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(60 * MIN);
      who = await identify(k, cred);
      const started = captured(await k.capture(who.interactionToken, 'BREAK_START'));
      expect(started.state).toMatchObject({ break: 'OPEN' });
      problem(await k.capture(who.interactionToken, 'BREAK_START'), 409, 'BREAK_ALREADY_OPEN');
      clock.advance(30 * MIN);
      who = await identify(k, cred);
      expect(who.state).toMatchObject({ break: 'OPEN' });
      captured(await k.capture(who.interactionToken, 'BREAK_END'));
      problem(await k.capture(who.interactionToken, 'BREAK_END'), 409, 'NO_OPEN_BREAK');
      const [b] = await prisma.sessionBreak.findMany({ where: { personId: id } });
      expect(b!.endAt!.getTime() - b!.startAt.getTime()).toBe(30 * MIN + 1);
      expect(b!.autoClosed).toBe(false);
      expect((await events(id)).map((e) => e.type)).toEqual([
        'CLOCK_IN',
        'BREAK_START',
        'BREAK_END',
      ]);
    });

    it('a clock-out during a break closes it at the same instant with BREAK_END_MISSING; nothing is deducted', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(60 * MIN);
      who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'BREAK_START'));
      clock.advance(10 * MIN);
      who = await identify(k, cred);
      const out = captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      const [s] = await sessions(id);
      const [b] = await prisma.sessionBreak.findMany({ where: { personId: id } });
      expect(b).toMatchObject({ autoClosed: true, endEventId: out.eventId, endAt: s!.endAt });
      expect(await exceptions(id)).toMatchObject([
        { type: 'BREAK_END_MISSING', severity: 'REVIEW', breakId: b!.id, sessionId: s!.id },
      ]);
      // The physical break is evidence only: no paid/unpaid classification, no deduction column.
      expect(Object.keys(b!)).not.toContain('paid');
      expect(
        await prisma.attendanceException.count({
          where: { personId: id, type: 'REQUIRED_BREAK_NOT_TAKEN' },
        }),
      ).toBe(0);
    });

    it('evidence is strictly ordered: a second write in the same millisecond is refused for retry, not stored (review M1)', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(10_000);
      captured(await k.capture(who.interactionToken, 'BREAK_START'));
      // Same instant: closing the session would end the break at its own start.
      const p = problem(await k.capture(who.interactionToken, 'CLOCK_OUT'), 409, 'CONFLICT');
      expect(p.detail).toMatch(/try again/);
      expect(await events(id)).toHaveLength(2);
      clock.advance(1_000);
      who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
    });

    it('break actions need a device and a policy that allow breaks', async () => {
      const noBreaks = await enrolledKiosk(['CLOCK']);
      const id = await person([programs.office]); // office policy: CLOCK only
      const cred = await credential(id);
      let who = await identify(noBreaks, cred);
      captured(await noBreaks.capture(who.interactionToken, 'CLOCK_IN'));
      problem(
        await noBreaks.capture(who.interactionToken, 'BREAK_START'),
        403,
        'ACTION_NOT_PERMITTED',
      );
      who = await identify(k, cred);
      expect(who.actions).toEqual(['CLOCK']);
      problem(await k.capture(who.interactionToken, 'BREAK_START'), 403, 'ACTION_NOT_PERMITTED');
      expect((await events(id)).map((e) => e.type)).toEqual(['CLOCK_IN']);
    });
  });

  // =============================================================================================
  describe('eligibility (KIOSK-SECURITY §4.6; AT49 capture part)', () => {
    it('a Person without a TIMED kiosk policy cannot clock in', async () => {
      const id = await person([programs.hifdh]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      expect(who.actions).toEqual(['PRESENCE']);
      problem(await k.capture(who.interactionToken, 'CLOCK_IN'), 403, 'ACTION_NOT_PERMITTED');
      expect(await events(id)).toEqual([]);
      expect(await prisma.attendanceRecomputeRequest.count({ where: { personId: id } })).toBe(0);
    });

    it('a lapsed Person can still close the open session, and nothing else', async () => {
      // The next 19:00 Toronto (23:00Z): 13 hours later is the next local day (within 16 hours).
      const evening = nextUtcHour(23);
      const lastDay = new Date(evening - 4 * 3_600_000).toISOString().slice(0, 10);
      const id = await person([programs.school], { end: lastDay });
      const cred = await credential(id);
      moveTo(evening);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(10_000);
      captured(await k.capture(who.interactionToken, 'BREAK_START'));
      // Next day: the assignment has ended; the session is still open (overnight, within 16 h).
      clock.advance(13 * 60 * MIN);
      who = await identify(k, cred);
      expect(who.state).toMatchObject({
        session: 'OPEN',
        stale: true,
        clockOutAllowed: true,
        break: 'OPEN',
      });
      expect(who.actions).toEqual(['CLOCK', 'BREAK']);
      problem(
        await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE'),
        403,
        'ACTION_NOT_PERMITTED',
      );
      // Review L5: a declaration of the Person's own, now ended, assignment never blocks closing.
      const ended = await prisma.assignment.findFirstOrThrow({ where: { personId: id } });
      captured(
        await k.capture(who.interactionToken, 'BREAK_END', { declaredAssignmentId: ended.id }),
      );
      problem(await k.capture(who.interactionToken, 'BREAK_START'), 403, 'ACTION_NOT_PERMITTED');
      clock.advance(1_000);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      // With nothing left to close, identification fails generically again.
      problem(await k.identify(cred.number, cred.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
    });

    it('a declared assignment must be the Person’s own current one; it is stored, never applied', async () => {
      const id = await person([programs.school]);
      const other = await person([programs.school]);
      const own = await prisma.assignment.findFirstOrThrow({ where: { personId: id } });
      const foreign = await prisma.assignment.findFirstOrThrow({ where: { personId: other } });
      const cred = await credential(id);
      const who = await identify(k, cred);
      problem(
        await k.capture(who.interactionToken, 'CLOCK_IN', { declaredAssignmentId: foreign.id }),
        400,
        'VALIDATION_FAILED',
      );
      const res = captured(
        await k.capture(who.interactionToken, 'CLOCK_IN', { declaredAssignmentId: own.id }),
      );
      const ev = await prisma.attendanceEvent.findUniqueOrThrow({ where: { id: res.eventId } });
      expect(ev.declaredAssignmentId).toBe(own.id);
    });
  });

  // =============================================================================================
  describe('stale sessions (P4-D12; 4.3-Q7; AT72 capture part)', () => {
    it('overnight within the maximum: stale, clock-out still allowed; START_NEW horizon = the new clock-in', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      moveTo(nextUtcHour(0)); // 20:00 Toronto (summer time)
      let who = await identify(k, cred);
      const first = captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(14 * 60 * MIN); // the next local day, 14 h later (< 16 h)
      who = await identify(k, cred);
      expect(who.state).toMatchObject({ stale: true, clockOutAllowed: true });
      const p = problem(
        await k.capture(who.interactionToken, 'CLOCK_IN'),
        409,
        'ALREADY_CLOCKED_IN',
      );
      expect(p.attendanceState).toMatchObject({ stale: true });
      const at = clock.now();
      const key = randomUUID();
      const res = captured(
        await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE', { idempotencyKey: key }),
      );
      const [old, fresh] = await sessions(id);
      expect(old).toMatchObject({ status: 'UNRESOLVED', horizonAt: at, endAt: null });
      expect(fresh).toMatchObject({ status: 'OPEN', startAt: at, startEventId: res.eventId });
      const evs = await events(id);
      expect(evs.map((e) => e.type)).toEqual(['CLOCK_IN', 'SESSION_ABANDONED', 'CLOCK_IN']);
      expect(old!.unresolvedEventId).toBe(evs[1]!.id);
      expect(await exceptions(id)).toMatchObject([
        {
          type: 'MISSING_CLOCK_OUT',
          severity: 'BLOCKS_APPROVAL',
          status: 'OPEN',
          sessionId: old!.id,
        },
      ]);
      expect(first.eventId).toBe(evs[0]!.id);
      // Replay of START_NEW: the stored response, nothing new (idempotency).
      const replay = await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE', {
        idempotencyKey: key,
      });
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(res);
      expect(await events(id)).toHaveLength(3);
      // The exclusion constraint refuses any session overlapping the old horizon.
      await expect(
        prisma.$executeRaw`UPDATE timed_sessions SET horizon_at = horizon_at + interval '1 minute' WHERE id = ${old!.id}::uuid`,
      ).rejects.toThrow();
    });

    it('past the maximum: clock-out is refused; START_NEW horizon = start + maximum (never extended)', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      const [opened] = await sessions(id);
      clock.advance(17 * 60 * MIN);
      who = await identify(k, cred);
      expect(who.state).toMatchObject({ stale: true, clockOutAllowed: false });
      // Nothing can extend the session beyond its maximum: no clock-out, no break.
      expect(who.actions).toEqual(['CLOCK', 'BREAK']);
      problem(await k.capture(who.interactionToken, 'CLOCK_OUT'), 409, 'SESSION_MAX_EXCEEDED');
      problem(await k.capture(who.interactionToken, 'BREAK_START'), 409, 'SESSION_MAX_EXCEEDED');
      captured(await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE'));
      const [old] = await sessions(id);
      expect(old).toMatchObject({ status: 'UNRESOLVED', horizonAt: opened!.horizonAt });
      expect(old!.horizonAt.getTime()).toBe(opened!.startAt.getTime() + 960 * MIN);
    });

    it('exactly at the maximum the clock-out is allowed (end = horizon)', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      const [opened] = await sessions(id);
      // Identification advances the test clock by 1 ms; land exactly on the horizon.
      clock.advance(opened!.horizonAt.getTime() - clock.now().getTime() - 1);
      who = await identify(k, cred);
      expect(clock.now().getTime()).toBe(opened!.horizonAt.getTime());
      expect(who.state).toMatchObject({ clockOutAllowed: true });
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      const [closed] = await sessions(id);
      expect(closed).toMatchObject({ status: 'CLOSED', endAt: opened!.horizonAt });
      // A long session at the maximum is still a LONG_SESSION review item.
      expect((await exceptions(id)).map((x) => x.type)).toEqual(['LONG_SESSION']);
    });

    it('exactly at the maximum a break cannot start (it must start before the horizon); the clock-out can', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      const [opened] = await sessions(id);
      clock.advance(opened!.horizonAt.getTime() - clock.now().getTime() - 1);
      who = await identify(k, cred);
      expect(clock.now().getTime()).toBe(opened!.horizonAt.getTime());
      problem(await k.capture(who.interactionToken, 'BREAK_START'), 409, 'SESSION_MAX_EXCEEDED');
      expect(await prisma.sessionBreak.count({ where: { personId: id } })).toBe(0);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
    });

    it('START_NEW with an open break flags that break with BREAK_END_MISSING; no end is invented', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(10_000);
      captured(await k.capture(who.interactionToken, 'BREAK_START'));
      clock.advance(17 * 60 * MIN);
      who = await identify(k, cred);
      problem(await k.capture(who.interactionToken, 'BREAK_END'), 409, 'SESSION_MAX_EXCEEDED');
      captured(await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE'));
      const [old] = await sessions(id);
      const brk = await prisma.sessionBreak.findFirstOrThrow({ where: { personId: id } });
      expect(brk).toMatchObject({ sessionId: old!.id, endAt: null });
      const found = await exceptions(id);
      expect(found.map((x) => x.type).sort()).toEqual(['BREAK_END_MISSING', 'MISSING_CLOCK_OUT']);
      expect(found.find((x) => x.type === 'BREAK_END_MISSING')).toMatchObject({
        breakId: brk.id,
        sessionId: old!.id,
        severity: 'REVIEW',
      });
    });

    it('START_NEW is refused when the open session is not stale, or when there is none', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      problem(
        await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE'),
        409,
        'NO_STALE_SESSION',
      );
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      problem(
        await k.capture(who.interactionToken, 'START_NEW_AFTER_STALE'),
        409,
        'NO_STALE_SESSION',
      );
      expect(await sessions(id)).toHaveLength(1);
    });
  });

  // =============================================================================================
  describe('signed device-scoped idempotency (4.3-Q2; AT12b serial part)', () => {
    it('replays a committed action unchanged, without a new event or token action, even after the token expires', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      const key = randomUUID();
      const first = await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key });
      expect(first.status).toBe(201);
      expect(first.headers['idempotency-replayed']).toBeUndefined();
      expect(await tokenActions(k.deviceId)).toBe(2);
      const again = await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key });
      expect(again.status).toBe(201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(again.body).toEqual(first.body);
      expect(await tokenActions(k.deviceId)).toBe(2);
      clock.advance(5 * MIN); // the interaction token has expired
      const late = await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key });
      expect(late.status).toBe(201);
      expect(late.body).toEqual(first.body);
      expect(await events(id)).toHaveLength(1);
      // A new request with the expired token is refused.
      problem(await k.capture(who.interactionToken, 'CLOCK_OUT'), 401, 'INTERACTION_EXPIRED');
    });

    it('refuses a key whose stored response has expired (24 h); it is never silently reused', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      const key = randomUUID();
      captured(await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key }));
      clock.advance(10_000);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      clock.advance(24 * 60 * MIN + 1);
      who = await identify(k, cred);
      const p = problem(
        await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key }),
        409,
        'CONFLICT',
      );
      expect(p.detail).toMatch(/expired/);
      expect(await events(id)).toHaveLength(2);
      expect(await tokenActions(k.deviceId)).toBe(3);
    });

    it('refuses the same key for a different request, or under another interaction token', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      let who = await identify(k, cred);
      const key = randomUUID();
      captured(await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key }));
      problem(
        await k.capture(who.interactionToken, 'CLOCK_OUT', { idempotencyKey: key }),
        409,
        'CONFLICT',
      );
      problem(
        await k.capture(who.interactionToken, 'CLOCK_IN', {
          idempotencyKey: key,
          clientTime: clock.now().toISOString(),
        }),
        409,
        'CONFLICT',
      );
      who = await identify(k, cred); // a new token
      problem(
        await k.capture(who.interactionToken, 'CLOCK_IN', { idempotencyKey: key }),
        409,
        'CONFLICT',
      );
      expect(await events(id)).toHaveLength(1);
    });

    it('binds the key by signature: a substituted body or an Idempotency-Key header is refused before the nonce', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      const signedBody = JSON.stringify({ idempotencyKey: randomUUID(), action: 'CLOCK_IN' });
      const n = await k.nonce();
      // The body sent differs from the one signed (another key): refused, nothing consumed.
      problem(
        await k.call(
          'post',
          KIOSK_ROUTES.actions,
          { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
          { nonce: n, interaction: who.interactionToken, signedBody },
        ),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call(
          'post',
          KIOSK_ROUTES.actions,
          { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
          {
            nonce: n,
            interaction: who.interactionToken,
            headers: { 'idempotency-key': randomUUID() },
          },
        ),
        400,
        'BAD_REQUEST',
      );
      // An unsigned token header (signed without line 6) is refused too.
      problem(
        await k.call(
          'post',
          KIOSK_ROUTES.actions,
          { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
          { nonce: n, interaction: who.interactionToken, signedInteraction: null },
        ),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      expect(await events(id)).toEqual([]);
      // The nonce survived every refusal: the genuine request succeeds once.
      captured(
        await k.call(
          'post',
          KIOSK_ROUTES.actions,
          { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
          { nonce: n, interaction: who.interactionToken },
        ),
      );
    });

    it('rejects unknown fields and presence confirmation (Batch 4.4) in the body', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      problem(await k.capture(who.interactionToken, 'PRESENCE_CONFIRM'), 400, 'VALIDATION_FAILED');
      problem(
        await k.capture(who.interactionToken, 'CLOCK_IN', { occurredAt: '2020-01-01T00:00:00Z' }),
        400,
        'VALIDATION_FAILED',
      );
      expect(await events(id)).toEqual([]);
    });
  });

  // =============================================================================================
  describe('device and credential state (AT50 capture part)', () => {
    it('a suspended, revoked or rotated device and a reset PIN record nothing', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const dev = await enrolledKiosk();
      let who = await identify(dev, cred);
      const version = async () =>
        (await prisma.kioskDevice.findUniqueOrThrow({ where: { id: dev.deviceId } })).version;
      // PIN reset: the outstanding token is bound to the old PIN version.
      ok(
        await call(owner)(
          'post',
          `/attendance/identities/${id}/pin`,
          { reason: 'Reset' },
          randomUUID(),
        ),
        200,
        (v) => v,
      );
      problem(await dev.capture(who.interactionToken, 'CLOCK_IN'), 401, 'INTERACTION_EXPIRED');
      const fresh = await prisma.attendanceIdentity.findUniqueOrThrow({ where: { personId: id } });
      expect(fresh.pinVersion).toBe(2);
      // Suspension (with the new PIN).
      const reissued = ok(
        await call(owner)(
          'post',
          `/attendance/identities/${id}/pin`,
          { reason: 'Reissue' },
          randomUUID(),
        ),
        200,
        (v) => issuePinResponseSchema.parse(v),
      );
      who = await identify(dev, { number: cred.number, pin: reissued.pin });
      ok(
        await call(owner)(
          'post',
          `/attendance/kiosks/${dev.deviceId}/suspend`,
          { version: await version(), reason: 'Synthetic' },
          randomUUID(),
        ),
        200,
        (v) => v,
      );
      problem(await dev.capture(who.interactionToken, 'CLOCK_IN'), 403, 'DEVICE_SUSPENDED');
      // Revocation: a nonce obtained before it is useless afterwards.
      const early = await dev.nonce();
      ok(
        await call(owner)(
          'post',
          `/attendance/kiosks/${dev.deviceId}/revoke`,
          { version: await version(), reason: 'Synthetic' },
          randomUUID(),
        ),
        200,
        (v) => v,
      );
      problem(
        await dev.capture(who.interactionToken, 'CLOCK_IN', {}, { nonce: early }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      expect(await events(id)).toEqual([]);
    });

    it('a token is bound to its device and allows at most three committed actions', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const other = await enrolledKiosk();
      const who = await identify(k, cred);
      problem(await other.capture(who.interactionToken, 'CLOCK_IN'), 401, 'INTERACTION_EXPIRED');
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      clock.advance(MIN / 6);
      captured(await k.capture(who.interactionToken, 'BREAK_START'));
      clock.advance(MIN / 6);
      captured(await k.capture(who.interactionToken, 'BREAK_END'));
      problem(await k.capture(who.interactionToken, 'CLOCK_OUT'), 401, 'INTERACTION_EXPIRED');
      expect(await events(id)).toHaveLength(3);
    });
  });

  // =============================================================================================
  describe('network flag mode (P4-D7, review F7; AT47 capture part)', () => {
    it('a capture from outside the allowlist is recorded with an approval-blocking exception', async () => {
      ok(
        await call(owner)('put', `/attendance/kiosk-networks/${locationId}`, {
          cidrs: ['203.0.113.0/24'],
        }),
        200,
        (v) => v,
      );
      const id = await person([programs.school]);
      const cred = await credential(id);
      const who = await identify(k, cred);
      const res = captured(
        await k.capture(
          who.interactionToken,
          'CLOCK_IN',
          {},
          {
            headers: { 'x-forwarded-for': '192.0.2.44' },
          },
        ),
      );
      expect(await exceptions(id)).toMatchObject([
        {
          type: 'NETWORK_UNEXPECTED',
          severity: 'BLOCKS_APPROVAL',
          eventId: res.eventId,
          ownerProgramId: null,
          details: {},
        },
      ]);
      // An allowed address raises nothing.
      clock.advance(MIN);
      const who2 = await identify(k, cred);
      captured(
        await k.capture(
          who2.interactionToken,
          'CLOCK_OUT',
          {},
          {
            headers: { 'x-forwarded-for': '203.0.113.7' },
          },
        ),
      );
      expect(await exceptions(id)).toHaveLength(1);
      ok(
        await call(owner)('put', `/attendance/kiosk-networks/${locationId}`, {
          cidrs: [],
        }),
        200,
        (v) => v,
      );
    });
  });

  // =============================================================================================
  describe('privacy (KIOSK-SECURITY §5; AT41/AT42 capture part)', () => {
    it('responses carry only the Person’s own result and state; an age-protected Person is captured the same way', async () => {
      const id = await person([programs.school], { age: 'KNOWN_MINOR' });
      const cred = await credential(id);
      const who = await identify(k, cred);
      const res = await k.capture(who.interactionToken, 'CLOCK_IN');
      expect(Object.keys(res.body as object).sort()).toEqual(
        ['action', 'eventId', 'message', 'recordedAt', 'result', 'state'].sort(),
      );
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.text).not.toMatch(/school|office|hifdh|assignment|program/i);
    });
  });

  // =============================================================================================
  describe('overnight and daylight-saving (AT19 capture part; S6)', () => {
    it('autumn: 22:00 → 06:00 across the change is 9 h, attributed to the start date', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      // 2027-11-06 22:00 EDT = 2027-11-07 02:00Z.
      moveTo(Date.UTC(2027, 10, 7, 2, 0, 0));
      await freshOwner();
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      // 2027-11-07 06:00 EST = 11:00Z.
      moveTo(Date.UTC(2027, 10, 7, 11, 0, 0));
      who = await identify(k, cred);
      expect(who.state).toMatchObject({ stale: true, clockOutAllowed: true });
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      const [s] = await sessions(id);
      expect(s!.localDate.toISOString().slice(0, 10)).toBe('2027-11-06');
      expect(Math.round((s!.endAt!.getTime() - s!.startAt.getTime()) / MIN)).toBe(9 * 60);
      const evs = await events(id);
      expect(evs.map((e) => e.localDate.toISOString().slice(0, 10))).toEqual([
        '2027-11-06',
        '2027-11-07',
      ]);
      const reqs = await prisma.attendanceRecomputeRequest.findMany({ where: { personId: id } });
      expect(reqs.map((r) => r.localDate.toISOString().slice(0, 10)).sort()).toEqual([
        '2027-11-06',
        '2027-11-07',
      ]);
    });

    it('spring: 22:00 → 06:00 across the change is 7 h', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      // 2028-03-11 22:00 EST = 2028-03-12 03:00Z; 2028-03-12 06:00 EDT = 10:00Z.
      moveTo(Date.UTC(2028, 2, 12, 3, 0, 0));
      await freshOwner();
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      moveTo(Date.UTC(2028, 2, 12, 10, 0, 0));
      who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      const [s] = await sessions(id);
      expect(s!.localDate.toISOString().slice(0, 10)).toBe('2028-03-11');
      expect(Math.round((s!.endAt!.getTime() - s!.startAt.getTime()) / MIN)).toBe(7 * 60);
    });
  });

  // =============================================================================================
  describe('organization session rules withdrawn (4.3-Q3)', () => {
    it('a new session fails closed with a diagnostic; an open session still closes under its recorded rules', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      // 2028-03-31 20:00 EDT: clock in under revision 1 (with session rules).
      moveTo(Date.UTC(2028, 3, 1, 0, 0, 0));
      await freshOwner();
      let who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_IN'));
      // 2028-04-01 02:00 EDT: revision 2 (no session rules) is in force.
      clock.advance(6 * 60 * MIN);
      who = await identify(k, cred);
      captured(await k.capture(who.interactionToken, 'CLOCK_OUT'));
      const [s] = await sessions(id);
      expect(s).toMatchObject({ status: 'CLOSED', maxSessionMinutes: 960 });
      who = await identify(k, cred);
      const before = await events(id);
      problem(await k.capture(who.interactionToken, 'CLOCK_IN'), 409, 'SESSION_RULES_UNAVAILABLE');
      expect(await events(id)).toHaveLength(before.length);
      const diag = await prisma.auditEvent.findFirstOrThrow({
        where: {
          action: 'attendance.capture.session_rules_unavailable',
          actorDeviceId: k.deviceId,
        },
        orderBy: { occurredAt: 'desc' },
      });
      expect(diag.outcome).toBe('FAILURE');
      expect(diag.details).toMatchObject({ cause: 'NO_SESSION_RULES', date: '2028-04-01' });
      // The refused action used no token action.
      expect(await tokenActions(k.deviceId)).toBe(3);
    });
  });

  // =============================================================================================
  describe('database integrity (AI1–AI4, AI9, AI11, AI19)', () => {
    it('keeps evidence append-only and enforces the session, break and exception invariants', async () => {
      const ev = await prisma.attendanceEvent.findFirstOrThrow({ where: { type: 'CLOCK_IN' } });
      await expect(
        prisma.$executeRaw`UPDATE attendance_events SET occurred_at = occurred_at - interval '1 minute' WHERE id = ${ev.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        prisma.$executeRaw`DELETE FROM attendance_events WHERE id = ${ev.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(prisma.$executeRaw`TRUNCATE attendance_events CASCADE`).rejects.toThrow();
      // A KIOSK event stamped with anything but the server receipt time is refused.
      await expect(
        prisma.$executeRaw`INSERT INTO attendance_events (id, person_id, type, source, occurred_at,
          received_at, local_date, device_id, idempotency_scope, idempotency_key, request_hash)
          VALUES (${randomUUID()}::uuid, ${ev.personId}::uuid, 'CLOCK_IN', 'KIOSK',
                  now() - interval '1 hour', now(), attendance_local_date(now() - interval '1 hour'),
                  ${k.deviceId}::uuid, ${`device:${k.deviceId}`}, ${randomUUID()}::uuid,
                  ${Buffer.alloc(32)})`,
      ).rejects.toThrow(/source_check/);
      // A wrong local date is refused.
      await expect(
        prisma.$executeRaw`INSERT INTO attendance_events (id, person_id, type, source, occurred_at,
          received_at, local_date)
          VALUES (${randomUUID()}::uuid, ${ev.personId}::uuid, 'SESSION_UNRESOLVED', 'SYSTEM',
                  now(), now(), DATE '2000-01-01')`,
      ).rejects.toThrow(/local date/);
      // Sessions: no delete, no reopening, no horizon extension, one OPEN per Person.
      const closed = await prisma.timedSession.findFirstOrThrow({ where: { status: 'CLOSED' } });
      await expect(
        prisma.$executeRaw`UPDATE timed_sessions SET status = 'OPEN', end_at = NULL, end_event_id = NULL WHERE id = ${closed.id}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`DELETE FROM timed_sessions WHERE id = ${closed.id}::uuid`,
      ).rejects.toThrow(/never deleted/);
      const open = await prisma.timedSession.findFirstOrThrow({ where: { status: 'OPEN' } });
      await expect(
        prisma.$executeRaw`UPDATE timed_sessions SET horizon_at = horizon_at + interval '1 minute' WHERE id = ${open.id}::uuid`,
      ).rejects.toThrow();
      // Exceptions: one per dedupe key across OPEN, RESOLVED and DISMISSED.
      const x = await prisma.attendanceException.findFirstOrThrow({});
      await expect(
        prisma.$executeRaw`INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity,
          event_id, session_id, break_id, dedupe_key)
          VALUES (${randomUUID()}::uuid, ${x.personId}::uuid, ${x.localDate}::date, ${x.type}::attendance_exception_type,
                  ${x.severity}::attendance_exception_severity, ${x.eventId}::uuid, ${x.sessionId}::uuid,
                  ${x.breakId}::uuid, ${x.dedupeKey})`,
      ).rejects.toThrow(/dedupe/);
      await expect(
        prisma.$executeRaw`UPDATE attendance_exceptions SET details = '{"x":1}' WHERE id = ${x.id}::uuid`,
      ).rejects.toThrow(/never changes/);
      // Recompute requests and stored responses are never rewritten or removed early.
      await expect(prisma.$executeRaw`DELETE FROM attendance_recompute_requests`).rejects.toThrow();
      await expect(
        prisma.$executeRaw`UPDATE attendance_request_keys SET response_status = 200`,
      ).rejects.toThrow(/never changes/);
      await expect(prisma.$executeRaw`DELETE FROM attendance_request_keys`).rejects.toThrow(
        /until it expires/,
      );
    });

    it('leaves the invariant view empty', async () => {
      expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
    });
  });
});
