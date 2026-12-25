import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceApprovalListSchema,
  attendanceApprovalResultSchema,
  attendanceDayListSchema,
  attendanceExceptionListSchema,
  attendanceIdentitySchema,
  attendanceTimesheetListSchema,
  attendanceTimesheetSchema,
  createKioskDeviceResponseSchema,
  invitationIssuedResponseSchema,
  issuePinResponseSchema,
  kioskCaptureResponseSchema,
  kioskIdentifyResponseSchema,
  manualAttendanceEventResponseSchema,
  mfaEnrollmentSetupSchema,
  problemDetailsSchema,
  roleSchema,
  setOwnPinResponseSchema,
} from '@iok/contracts';
import { Secret } from 'otpauth';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { timeStep, totpAt } from '../src/auth/mfa/totp.js';
import { runCli } from '../src/cli/iok-cli.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, roleId } from './support/access.js';
import { authenticators, signIn } from './support/identity.js';
import { NEW_PASSWORD, publicPost, tokenFromLink } from './support/invitations.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * MVP chain acceptance (docs/phase-4/MVP-ACCEPTANCE-AND-GATE-PLAN.md §4, PR-1): one deterministic
 * run of the whole employee and attendance workflow against the real API and PostgreSQL 17, in a
 * disposable scratch database. Synthetic people, accounts, devices, keys and PINs only.
 *
 * Every workflow step goes through HTTP, except the first Owner, which is created by the
 * operator CLI (`bootstrap-owner`, the documented first-run procedure; no HTTP endpoint exists by
 * design). There are no SQL fixtures: the database is only read, to assert evidence and audit.
 *
 * The clock is a ManualClock: it starts on 2027-06-01 at 12:00 Toronto, when the policy and its
 * binding are created to take effect the next day (P4-D34, enforced by the API, not bypassed),
 * and then moves forward. Day 1 (2027-06-02) is a complete kiosk day; day 2 (2027-06-03) has a
 * missing clock-out that an administrator resolves. Assertions are outcomes, authorization
 * boundaries and audit records, never timings.
 */
const HOUR = 3_600_000;
const START = '2027-06-01';
const D1 = addDays(START, 1);
const D2 = addDays(START, 2);
/** 2027-06 is EDT (UTC-4): a Toronto wall-clock time on a date, as an instant. */
const toronto = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00-04:00`);
const TOKEN_IN_LINK = /#token=([A-Za-z0-9_-]{43})/;
/** The location's authorized network and an address outside it (documentation ranges). */
const ONSITE = { 'x-forwarded-for': '203.0.113.20' };
const OFFSITE = { 'x-forwarded-for': '192.0.2.44' };

class Capture {
  text = '';
  constructor(readonly isTTY: boolean) {}
  write(chunk: string) {
    this.text += chunk;
    return true;
  }
}

describe('MVP chain acceptance: Person to timesheet (PostgreSQL)', () => {
  const clock = new ManualClock(toronto(START, '12:00'));
  const tag = randomUUID().slice(0, 8);
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let t: ReturnType<typeof scheduleClient>;

  let owner: Actor;
  let employee: Actor;
  let supervisor: Actor;
  const ids = { school: '', office: '', position: '', location: '' };
  const people = { employee: '', supervisor: '', outsider: '' };
  const assignments = { employee: '', supervisor: '', outsider: '' };
  const creds: Record<keyof typeof people, { number: string; pin: string }> = {
    employee: { number: '', pin: '' },
    supervisor: { number: '', pin: '' },
    outsider: { number: '', pin: '' },
  };
  let kiosk: TestKiosk;

  const call = (actor: Actor) => t.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe(code);
  };
  const any = (v: unknown) => v;

  /** Move the clock forward to a Toronto wall-clock time (never backwards). */
  function moveTo(date: string, hhmm: string): void {
    const delta = toronto(date, hhmm) - clock.nowMs();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  }
  /**
   * Set the clock so that the next kiosk action is recorded exactly at the given time: each
   * identification moves the test clock on by 1 ms (see `TestKiosk.tick`).
   */
  function atKiosk(date: string, hhmm: string): void {
    const delta = toronto(date, hhmm) - 1 - clock.nowMs();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  }
  /** New sessions after the clock moved (sessions expire when idle; MFA steps are fresh). */
  async function signInAgain(): Promise<void> {
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    supervisor = { user: supervisor.user, session: await signIn(app, supervisor.user) };
    employee = { user: employee.user, session: await signIn(app, employee.user) };
  }
  async function activate(url: string): Promise<void> {
    const res = await publicPost(app, '/activation/complete', {
      token: tokenFromLink(url),
      password: NEW_PASSWORD,
    });
    expect(res.status, res.text).toBe(200);
  }
  async function actor(email: string): Promise<Actor> {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    const password = NEW_PASSWORD;
    return {
      user: { id: user.id, email, password },
      session: await signIn(app, { email, password }),
    };
  }
  /** Invite with a SELF employee role, activate through the link, sign in. */
  async function invitedEmployee(label: string): Promise<Actor> {
    const email = `${label}.${tag}@example.test`;
    const issued = ok(
      await call(owner)('post', '/invitations', {
        email,
        displayName: `Synthetic ${label}`,
        roles: [{ roleId: await roleId(app, 'EMPLOYEE'), scopeType: 'SELF' }],
      }),
      201,
      (v) => invitationIssuedResponseSchema.parse(v),
    );
    await activate(issued.activationUrl ?? '');
    return actor(email);
  }
  async function person(given: string): Promise<string> {
    const res = await call(owner)('post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: given,
      legalFamilyName: `Chain${t.letters()}`,
      ageCategory: 'KNOWN_ADULT',
    });
    return ok(res, 201, (v) => (v as { id: string }).id);
  }
  async function work(personId: string, programId: string): Promise<string> {
    const eng = await t.engagement(owner, personId, { kind: 'EMPLOYMENT', startDate: START });
    return (
      await t.assignment(owner, eng.id, { positionId: ids.position, programId, startDate: START })
    ).id;
  }
  async function linkAccount(personId: string, userId: string): Promise<void> {
    const p = ok(
      await call(owner)('get', `/people/${personId}`),
      200,
      (v) => v as { version: number },
    );
    const u = ok(
      await call(owner)('get', `/users/${userId}`),
      200,
      (v) => v as { version: number },
    );
    ok(
      await call(owner)('post', `/people/${personId}/account-link`, {
        userId,
        personVersion: p.version,
        userVersion: u.version,
        reason: 'Identity confirmed in person (synthetic)',
      }),
      200,
      any,
    );
  }
  async function issueCredential(personId: string): Promise<{ number: string; pin: string }> {
    const identity = ok(
      await call(owner)('get', `/attendance/identities?personId=${personId}`),
      200,
      (v) => attendanceIdentitySchema.parse(v),
    );
    const issued = ok(
      await call(owner)(
        'post',
        `/attendance/identities/${personId}/pin`,
        { reason: 'Synthetic onboarding' },
        randomUUID(),
      ),
      200,
      (v) => issuePinResponseSchema.parse(v),
    );
    return { number: identity.attendanceNumber as string, pin: issued.pin };
  }
  /** Identify at the kiosk, then one action, from a network (as a person at the tablet). */
  async function punch(
    who: keyof typeof people,
    action: string,
    network: Record<string, string> = ONSITE,
  ) {
    const id = ok(await kiosk.identify(creds[who].number, creds[who].pin), 200, (v) =>
      kioskIdentifyResponseSchema.parse(v),
    );
    return kiosk.capture(id.interactionToken, action, {}, { headers: network });
  }
  const captured = (res: request.Response) =>
    ok(res, 201, (v) => kioskCaptureResponseSchema.parse(v));
  /** Run every attendance job until the derivation queue is empty (the scheduler's own code). */
  async function runJobs(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      const out = await jobs.runAll();
      if ((out.PHYSICAL_RECOMPUTE?.details?.claimed ?? 0) === 0) return;
    }
    throw new Error('the derivation queue did not drain');
  }
  const dayList = async (a: Actor, date: string, programId?: string) =>
    ok(
      await call(a)(
        'get',
        `/attendance/day?date=${date}${programId ? `&programId=${programId}` : ''}`,
      ),
      200,
      (v) => attendanceDayListSchema.parse(v),
    );
  const row = <T extends { personId: string }>(list: { items: T[] }, personId: string) =>
    list.items.find((i) => i.personId === personId);
  /**
   * The instants the server recorded for a Person's clock and break events on a local date, in
   * order; each must be exactly the wall-clock time it was meant to be (see `atKiosk`).
   */
  async function recorded(personId: string, date: string, expected: [string, string][]) {
    const evs = await prisma.attendanceEvent.findMany({
      where: {
        personId,
        type: { in: ['CLOCK_IN', 'BREAK_START', 'BREAK_END', 'CLOCK_OUT'] },
        occurredAt: {
          gte: new Date(toronto(date, '00:00')),
          lt: new Date(toronto(addDays(date, 1), '00:00')),
        },
      },
      orderBy: { occurredAt: 'asc' },
    });
    expect(evs.map((e) => e.type)).toEqual(expected.map(([type]) => type));
    return evs.map((e, i) => {
      const at = e.occurredAt.getTime();
      expect(new Date(at).toISOString(), e.type).toBe(
        new Date(toronto(date, expected[i]![1])).toISOString(),
      );
      return at;
    });
  }
  /** The Owner's queue of OPEN exceptions for a date (one page suffices here), for one Person. */
  const exceptionsOf = async (personId: string, date: string) =>
    ok(
      await call(owner)('get', `/attendance/exceptions?from=${date}&to=${date}&limit=100`),
      200,
      (v) => attendanceExceptionListSchema.parse(v),
    ).items.filter((x) => x.personId === personId);
  /** Approve one assignment-day as listed to the caller (who must see it, except their own). */
  async function decide(a: Actor, personId: string, date: string, assignmentId: string) {
    const list = ok(
      await call(a)('get', `/attendance/approvals?personId=${personId}&from=${date}&to=${date}`),
      200,
      (v) => attendanceApprovalListSchema.parse(v),
    );
    const item = list.items.find((i) => i.assignmentId === assignmentId);
    if (personId !== people.supervisor) expect(item, 'listed to the approver').toBeDefined();
    const res = await call(a)(
      'post',
      '/attendance/approvals',
      {
        items: [
          {
            personId,
            date,
            assignmentId,
            derivationHash: item?.derivationHash ?? '0'.repeat(64),
          },
        ],
      },
      randomUUID(),
    );
    return ok(res, 200, (v) => attendanceApprovalResultSchema.parse(v)).results[0]!;
  }
  const auditActions = async () =>
    new Set((await prisma.auditEvent.findMany({ select: { action: true } })).map((e) => e.action));

  beforeAll(async () => {
    db = await createScratchDatabase('mvp');
    app = await startApp(
      testConfig({
        DATABASE_URL: db.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    jobs = app.get(AttendanceJobsService);
    t = scheduleClient(app);
  }, 120_000);

  // The steps form one chain: after a failure the later steps are skipped, not reported as
  // misleading follow-on failures.
  let chainBroken = false;
  /** The instants the server recorded for the employee on day 1: in, break, back, out. */
  let day1: number[] = [];
  beforeEach((ctx) => {
    if (chainBroken) ctx.skip();
  });
  afterEach((ctx) => {
    if (ctx.task.result?.state === 'fail') chainBroken = true;
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('A1–A2: the first Owner is bootstrapped by the operator CLI, activates and enrols MFA', async () => {
    const email = `owner.${tag}@example.test`;
    const stdout = new Capture(true);
    const stderr = new Capture(false);
    const code = await runCli(
      [
        'bootstrap-owner',
        '--email',
        email,
        '--name',
        'Synthetic Owner',
        '--operator',
        'Synthetic Operator',
      ],
      { env: { ...db.env, NODE_ENV: 'test', LOG_LEVEL: 'error' }, stdout, stderr, clock },
    );
    expect(code).toBe(0);
    const link = TOKEN_IN_LINK.exec(stdout.text);
    expect(link).not.toBeNull();
    await activate(`http://localhost:3000/activate${link?.[0] ?? ''}`);
    owner = await actor(email); // the ENROLL challenge enrols a synthetic authenticator
    expect(owner.session.body.mfa).toMatchObject({
      required: true,
      enrolled: true,
      verified: true,
    });
  });

  it('A3–A9: organization, policy, people, accounts, links, work and a scoped supervisor', async () => {
    ids.school = await t.program(owner, `Synthetic Islamic School ${t.letters()}`);
    ids.office = await t.program(owner, `Synthetic Office ${t.letters()}`);
    ids.position = await t.position(owner, `Synthetic Teacher ${t.letters()}`);
    ids.location = await t.location(owner, `Synthetic Campus ${t.letters()}`);

    // An ORGANIZATION TIMED policy and binding, effective tomorrow (the earliest the API accepts).
    const rules = {
      rounding: 'NONE',
      approval: { required: true, blockingExceptionTypes: [] },
      corrections: { employeeRequestsEnabled: false },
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
    const today = {
      name: 'Same-day',
      reason: 'Synthetic',
      revision: { mode: 'TIMED', rules, effectiveFrom: START },
    };
    problem(
      await call(owner)('post', '/attendance/policies', today, randomUUID()),
      400,
      'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
    );
    const policy = ok(
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Synthetic staff policy ${t.letters()}`,
          reason: 'Synthetic',
          revision: { ...today.revision, effectiveFrom: D1 },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    );
    ok(
      await call(owner)(
        'post',
        '/attendance/policy-bindings',
        { policyId: policy.id, level: 'ORGANIZATION', effectiveFrom: D1, reason: 'Synthetic' },
        randomUUID(),
      ),
      201,
      any,
    );

    people.employee = await person('Employeetest');
    people.supervisor = await person('Supervisortest');
    people.outsider = await person('Outsidertest');
    assignments.employee = await work(people.employee, ids.school);
    assignments.supervisor = await work(people.supervisor, ids.school);
    assignments.outsider = await work(people.outsider, ids.office);

    employee = await invitedEmployee('employee');
    expect(employee.session.body.mfa.required).toBe(false);
    await linkAccount(people.employee, employee.user.id);
    // Linking signs the account out everywhere (decision B13-8); the employee signs in again.
    expect((await call(employee)('get', '/auth/me')).status).toBe(401);
    employee = { user: employee.user, session: await signIn(app, employee.user) };

    // The supervisor: a custom role created through the API, granted for the school only.
    const role = ok(
      await call(owner)('post', '/access/roles', {
        name: `Synthetic school supervisor ${t.letters()}`,
        permissionKeys: ['attendance.read', 'attendance.approve', 'workforce.read'],
        grantableScopes: ['PROGRAM'],
      }),
      201,
      (v) => roleSchema.parse(v),
    );
    const sup = await invitedEmployee('supervisor');
    await linkAccount(people.supervisor, sup.user.id);
    ok(
      await call(owner)('post', '/access/grants', {
        userId: sup.user.id,
        roleId: role.id,
        scopeType: 'PROGRAM',
        scopeId: ids.school,
        reason: 'Synthetic school supervisor',
      }),
      201,
      any,
    );
    supervisor = { user: sup.user, session: await signIn(app, sup.user) }; // now enrols MFA
    expect(supervisor.session.body.mfa).toMatchObject({ required: true, enrolled: true });

    // Published duties for both days: the school's 09:00–17:00 day for the employee, a morning
    // for the supervisor. The outsider (office) has no duty.
    for (const date of [D1, D2]) {
      await t.duty(owner, {
        assignmentId: assignments.employee,
        localDate: date,
        localStartTime: '09:00',
        localEndTime: '17:00',
        label: 'School day',
      });
      await t.duty(owner, {
        assignmentId: assignments.supervisor,
        localDate: date,
        localStartTime: '09:00',
        localEndTime: '12:00',
        label: 'Morning',
      });
    }
    const pub = await withPreviewToken(
      t,
      owner,
      ackAttendance({ programId: ids.school, from: D1, to: D2 }),
    );
    ok(await call(owner)('post', '/schedules/publications', pub, randomUUID()), 201, any);
  });

  it('B: number and PIN, the employee’s own PIN, kiosk registration, enrollment and network', async () => {
    for (const who of ['employee', 'supervisor', 'outsider'] as const) {
      creds[who] = await issueCredential(people[who]);
    }
    // The employee enrols an authenticator voluntarily, then replaces the issued PIN with
    // password + a fresh authenticator code (P4-D4 self-service).
    const setup = mfaEnrollmentSetupSchema.parse(
      ok(
        await call(employee)('post', '/auth/mfa/enrollment', { currentPassword: NEW_PASSWORD }),
        200,
        any,
      ),
    );
    const employeeSecret = new Uint8Array(Secret.fromBase32(setup.secret).buffer);
    const confirmed = ok(
      await call(employee)('post', '/auth/mfa/enrollment/confirm', {
        code: totpAt(employeeSecret, clock.nowMs()),
      }),
      200,
      (v) => v as { recoveryCodes: string[] },
    );
    authenticators.set(employee.user.email.toLowerCase(), {
      secret: employeeSecret,
      lastStep: timeStep(clock.nowMs()),
      recoveryCodes: [...confirmed.recoveryCodes],
    });
    clock.advance(31_000);
    const ownPin = '582914';
    const set = ok(
      await call(employee)('post', '/me/attendance/pin', {
        currentPassword: NEW_PASSWORD,
        totpCode: totpAt(employeeSecret, clock.nowMs()),
        newPin: ownPin,
      }),
      200,
      (v) => setOwnPinResponseSchema.parse(v),
    );
    authenticators.get(employee.user.email.toLowerCase())!.lastStep = timeStep(clock.nowMs());
    expect(set.attendanceNumber).toBe(creds.employee.number);
    creds.employee = { number: creds.employee.number, pin: ownPin };

    // Register a tablet: the one-time code enrols a non-extractable key exactly once.
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Synthetic entrance tablet ${tag}`,
          workLocationId: ids.location,
          permittedActions: ['CLOCK', 'BREAK'],
        },
        randomUUID(),
      ),
      201,
      (v) => createKioskDeviceResponseSchema.parse(v),
    );
    expect(created.device.status).toBe('PENDING_ENROLLMENT');
    const key = await newKioskKey();
    ok(await enrollRequest(app, created.enrollmentCode, key, ONSITE), 200, any);
    problem(
      await enrollRequest(app, created.enrollmentCode, await newKioskKey(), ONSITE),
      401,
      'ENROLLMENT_INVALID',
    );
    kiosk = new TestKiosk(app, created.device.id, key, 1);
    kiosk.tick = () => clock.advance(1);
    const device = ok(
      await call(owner)('get', `/attendance/kiosks/${created.device.id}`),
      200,
      (v) => v as { status: string },
    );
    expect(device.status).toBe('ACTIVE');
    ok(
      await call(owner)('put', `/attendance/kiosk-networks/${ids.location}`, {
        cidrs: ['203.0.113.0/24'],
      }),
      200,
      any,
    );

    // The policy takes effect tomorrow: today the kiosk fails closed for an otherwise valid PIN.
    problem(
      await kiosk.identify(creds.employee.number, creds.employee.pin),
      401,
      'KIOSK_IDENTIFICATION_FAILED',
    );
    // The stored attempt shows why: the right PIN, but no policy in force yet (not a PIN failure).
    const attempts = await prisma.kioskAuthAttempt.findMany({
      where: { personId: people.employee },
      select: { outcome: true },
    });
    expect(attempts.map((a) => a.outcome)).toEqual(['INELIGIBLE']);
    expect(await prisma.attendanceEvent.count({ where: { personId: people.employee } })).toBe(0);
  });

  it('C–D: day 1 at the kiosk: clock in, break, refusals, clock out; the network is checked', async () => {
    moveTo(D1, '08:55');
    await signInAgain();
    atKiosk(D1, '09:00');
    captured(await punch('employee', 'CLOCK_IN'));
    // A wrong PIN identifies nobody. Its signed request's nonce is spent: replaying it is refused
    // before any PIN check, even with the right PIN (the existing replay protection, AT3b).
    const nonce = await kiosk.nonce();
    problem(
      await kiosk.identify(creds.employee.number, '135790', { nonce }),
      401,
      'KIOSK_IDENTIFICATION_FAILED',
    );
    problem(
      await kiosk.identify(creds.employee.number, creds.employee.pin, { nonce }),
      401,
      'DEVICE_NOT_REGISTERED',
    );
    captured(await punch('supervisor', 'CLOCK_IN'));
    problem(await punch('employee', 'CLOCK_IN'), 409, 'ALREADY_CLOCKED_IN');
    problem(await punch('employee', 'BREAK_END'), 409, 'NO_OPEN_BREAK');
    // The outsider punches from outside the authorized network: recorded and flagged.
    const offsite = captured(await punch('outsider', 'CLOCK_IN', OFFSITE));

    atKiosk(D1, '11:59');
    captured(await punch('supervisor', 'CLOCK_OUT'));
    atKiosk(D1, '12:00');
    captured(await punch('employee', 'BREAK_START'));
    atKiosk(D1, '12:30');
    captured(await punch('employee', 'BREAK_END'));
    moveTo(D1, '13:00');
    captured(await punch('outsider', 'CLOCK_OUT'));
    atKiosk(D1, '17:00');
    const out = captured(await punch('employee', 'CLOCK_OUT'));
    expect(out.state).toMatchObject({ session: 'NONE', break: 'NONE' });
    await signInAgain(); // the administrators' sessions went idle during the day

    day1 = await recorded(people.employee, D1, [
      ['CLOCK_IN', '09:00'],
      ['BREAK_START', '12:00'],
      ['BREAK_END', '12:30'],
      ['CLOCK_OUT', '17:00'],
    ]);
    const sources = await prisma.attendanceEvent.findMany({
      where: { personId: people.employee },
      select: { source: true },
    });
    expect(new Set(sources.map((e) => e.source))).toEqual(new Set(['KIOSK']));
    expect((await exceptionsOf(people.employee, D1)).map((x) => x.type)).not.toContain(
      'NETWORK_UNEXPECTED',
    );
    expect(await exceptionsOf(people.outsider, D1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'NETWORK_UNEXPECTED', eventId: offsite.eventId }),
      ]),
    );
  });

  it('E: derivation, the daily list (FULL and CLIPPED), timesheets and approval state', async () => {
    moveTo(D1, '17:30');
    await runJobs();
    await signInAgain();

    // The Owner sees every Person, FULL, with the derived day: 8 h present, 7.5 h net of the
    // unpaid half-hour break.
    const [inAt, breakAt, backAt, outAt] = day1;
    const physical = outAt! - inAt!;
    const net = physical - (backAt! - breakAt!);
    // The duty is 09:00–17:00: the time the school may see is the session clipped to it.
    const covered = Math.min(outAt!, toronto(D1, '17:00')) - Math.max(inAt!, toronto(D1, '09:00'));
    expect([physical, net, covered]).toEqual([8 * HOUR, 7.5 * HOUR, 8 * HOUR]);
    const all = await dayList(owner, D1);
    const e = row(all, people.employee)!;
    expect(e).toMatchObject({
      visibility: 'FULL',
      status: 'CLOCKED_OUT',
      sessions: { count: 1, firstStartAt: new Date(inAt!).toISOString() },
      derivation: { current: true, recomputePending: false },
      totals: { physicalMs: physical, netUniqueMs: net },
    });
    expect(Date.parse(e.sessions.lastEndAt!)).toBe(outAt);
    expect(row(all, people.outsider)).toBeDefined();
    // Attributed to the assignment: the time inside its duty, less the unpaid break. Awaiting a
    // decision (PENDING, the stored state when none exists) and not settled.
    expect(e.assignments).toEqual([
      expect.objectContaining({
        assignmentId: assignments.employee,
        attributedMs: covered - (backAt! - breakAt!),
        approvalStatus: 'PENDING',
        settled: false,
      }),
    ]);

    // The school supervisor sees the school's rows only, CLIPPED: no live status, no Person-level
    // totals, only the time within the school's duties; the office Person is absent.
    const school = await dayList(supervisor, D1, ids.school);
    expect(row(school, people.outsider)).toBeUndefined();
    expect(row(school, people.employee)).toMatchObject({
      visibility: 'CLIPPED',
      status: null,
      totals: null,
      coveredSessionMs: covered,
    });
    expect(row(await dayList(supervisor, D1), people.outsider)).toBeUndefined();
    // A program the supervisor holds no grant on lists nothing (no refusal that would confirm it).
    expect((await dayList(supervisor, D1, ids.office)).items).toEqual([]);
    problem(
      await call(supervisor)(
        'get',
        `/attendance/people/${people.outsider}/timesheet?from=${D1}&to=${D1}`,
      ),
      404,
      'NOT_FOUND',
    );
    // The employee's own timesheet, read by the supervisor, is CLIPPED too: no Person totals.
    expect(
      ok(
        await call(supervisor)(
          'get',
          `/attendance/people/${people.employee}/timesheet?from=${D1}&to=${D1}`,
        ),
        200,
        (v) => attendanceTimesheetSchema.parse(v),
      ),
    ).toMatchObject({ visibility: 'CLIPPED', totals: null });
    // The outsider had no duty: the time is recorded and flagged, never attributed.
    expect((await exceptionsOf(people.outsider, D1)).map((x) => x.type)).toContain(
      'UNSCHEDULED_ATTENDANCE',
    );

    // Timesheets: the Person's (Owner), the employee's own, and the school's (supervisor).
    const sheet = ok(
      await call(owner)(
        'get',
        `/attendance/people/${people.employee}/timesheet?from=${D1}&to=${D1}`,
      ),
      200,
      (v) => attendanceTimesheetSchema.parse(v),
    );
    expect(sheet).toMatchObject({
      visibility: 'FULL',
      totals: { physicalMs: physical, netUniqueMs: net, daysWithoutTotals: 0 },
    });
    const mine = ok(
      await call(employee)('get', `/me/attendance/timesheet?from=${D1}&to=${D1}`),
      200,
      (v) => attendanceTimesheetSchema.parse(v),
    );
    expect(mine.totals).toEqual(sheet.totals);
    const program = ok(
      await call(supervisor)(
        'get',
        `/attendance/timesheets?programId=${ids.school}&from=${D1}&to=${D1}`,
      ),
      200,
      (v) => attendanceTimesheetListSchema.parse(v),
    );
    expect(program.items.map((i) => i.personId).sort()).toEqual(
      [people.employee, people.supervisor].sort(),
    );
    // The employee's row is CLIPPED to the school; the supervisor's own row is FULL (SELF).
    expect(Object.fromEntries(program.items.map((i) => [i.personId, i.visibility]))).toEqual({
      [people.employee]: 'CLIPPED',
      [people.supervisor]: 'FULL',
    });
    expect(program.items.find((i) => i.personId === people.employee)?.coveredSessionMs).toBe(
      covered,
    );
  });

  it('F1: approval of day 1; self-approval is refused', async () => {
    expect((await decide(supervisor, people.supervisor, D1, assignments.supervisor)).outcome).toBe(
      'SELF_APPROVAL',
    );
    expect((await decide(supervisor, people.employee, D1, assignments.employee)).outcome).toBe(
      'APPROVED',
    );
    const e = row(await dayList(owner, D1), people.employee)!;
    // Settled (§0aa decision 5): APPROVED and still matching the current derivation, with nothing
    // pending or blocking. It is eligibility for later consumers; Phase 4 has no payroll output.
    expect(e.assignments[0]).toMatchObject({ approvalStatus: 'APPROVED', settled: true });
  });

  it('F2: day 2 missing clock-out: detected, closed by an administrator, then approved', async () => {
    moveTo(D2, '08:55');
    await signInAgain();
    atKiosk(D2, '09:00');
    captured(await punch('employee', 'CLOCK_IN'));
    // Past the 16-hour maximum the job marks the session UNRESOLVED and raises the exception.
    moveTo(addDays(D2, 1), '01:30');
    await runJobs();
    await signInAgain();
    expect(row(await dayList(owner, D2), people.employee)).toMatchObject({ status: 'UNRESOLVED' });
    const [missing] = (await exceptionsOf(people.employee, D2)).filter(
      (x) => x.type === 'MISSING_CLOCK_OUT',
    );
    expect(missing).toMatchObject({ status: 'OPEN' });

    // The employee cannot record their own time; the Owner records the confirmed end.
    problem(
      await call(employee)(
        'post',
        '/attendance/events',
        {
          personId: people.employee,
          type: 'CLOCK_OUT',
          occurredAt: new Date(toronto(D2, '17:00')).toISOString(),
          reason: 'x',
        },
        randomUUID(),
      ),
      403,
      'FORBIDDEN',
    );
    const closed = ok(
      await call(owner)(
        'post',
        '/attendance/events',
        {
          personId: people.employee,
          type: 'CLOCK_OUT',
          occurredAt: new Date(toronto(D2, '17:00')).toISOString(),
          reason: 'Supervisor confirmed the end of the day (synthetic)',
        },
        randomUUID(),
      ),
      201,
      (v) => manualAttendanceEventResponseSchema.parse(v),
    );
    expect(closed).toMatchObject({ sessionStatus: 'CLOSED', localDate: D2 });
    await runJobs();
    const [in2, out2] = await recorded(people.employee, D2, [
      ['CLOCK_IN', '09:00'],
      ['CLOCK_OUT', '17:00'],
    ]);
    const physical2 = out2! - in2!;
    const fixed = row(await dayList(owner, D2), people.employee)!;
    expect(fixed).toMatchObject({
      status: 'CLOCKED_OUT',
      derivation: { current: true, recomputePending: false },
      totals: { physicalMs: physical2, netUniqueMs: physical2 },
    });

    // The open exception still blocks approval until it is resolved.
    expect((await decide(supervisor, people.employee, D2, assignments.employee)).outcome).toBe(
      'BLOCKING_EXCEPTIONS',
    );
    ok(
      await call(owner)('post', `/attendance/exceptions/${missing!.id}/resolve`, {
        version: missing!.version,
        resolution: 'RESOLVED',
        reason: 'Clock-out recorded from the supervisor’s confirmation (synthetic)',
      }),
      200,
      any,
    );
    expect((await decide(supervisor, people.employee, D2, assignments.employee)).outcome).toBe(
      'APPROVED',
    );

    expect(row(await dayList(owner, D2), people.employee)!.assignments[0]).toMatchObject({
      approvalStatus: 'APPROVED',
      settled: true,
    });

    const week = ok(
      await call(owner)(
        'get',
        `/attendance/people/${people.employee}/timesheet?from=${D1}&to=${D2}`,
      ),
      200,
      (v) => attendanceTimesheetSchema.parse(v),
    );
    const [inAt, breakAt, backAt, outAt] = day1;
    const physical1 = outAt! - inAt!;
    expect(week.totals).toMatchObject({
      physicalMs: physical1 + physical2,
      netUniqueMs: physical1 - (backAt! - breakAt!) + physical2,
      daysWithoutTotals: 0,
    });
  });

  it('records the whole workflow in the audit log; the invariant views stay empty', async () => {
    const actions = await auditActions();
    for (const action of [
      'identity.bootstrap.owner_invited',
      'identity.account.activated',
      'auth.mfa.enrollment_confirmed',
      'identity.invitation.created',
      'workforce.account.linked',
      'access.role.created',
      'access.grant.created',
      'attendance.policy.created',
      'attendance.policy_binding.created',
      'attendance.pin.issued',
      'attendance.pin.self_set',
      'attendance.kiosk.created',
      'attendance.kiosk.enrolled',
      'attendance.kiosk.networks_replaced',
      'attendance.event.recorded',
      'attendance.session.unresolved',
      'attendance.exception.resolved',
      'attendance.approval.approved',
    ]) {
      expect(actions.has(action), action).toBe(true);
    }
    // The refused self-approval is audited as a denial and left no decision: exactly the
    // employee's two days were approved.
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'access.denied',
          subjectId: people.supervisor,
          details: { path: ['where'], equals: 'self_approval' },
        },
      }),
    ).toBe(1);
    expect(
      await prisma.auditEvent.count({ where: { action: 'attendance.approval.approved' } }),
    ).toBe(2);
    expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
  });
});
