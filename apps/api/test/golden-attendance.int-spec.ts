import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendanceDayView,
  type AttendancePolicyRules,
  attendanceApprovalListSchema,
  attendanceApprovalResultSchema,
  attendanceDayViewSchema,
  attendanceEventChangeResponseSchema,
  attendanceEventListSchema,
  attendanceIdentitySchema,
  attendanceRecalculationPreviewSchema,
  attendanceRecalculationSchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskCaptureResponseSchema,
  kioskIdentifyResponseSchema,
  manualAttendanceEventResponseSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';

/**
 * Golden attendance scenarios (INITIAL-DEPLOYMENT-PLAN §6.2): synthetic person-days whose
 * expected results were calculated BY HAND from the policy documents, before this test was run,
 * in docs/phase-4/GOLDEN-ATTENDANCE-SCENARIOS.md. Every number below is copied from that
 * worksheet (in minutes, as written there); none was obtained from the derivation code. When a
 * value disagrees, the worksheet is re-derived from the documents; the expectation is never
 * changed to match the system.
 *
 * Everything goes through the real HTTP API (policies, people, duties, publication, overlap
 * authorization, kiosk capture, manual entry, correction, void, approval, recalculation, reads)
 * and the real recompute consumer, against a disposable PostgreSQL scratch database. Only the
 * fixture Owner account is created directly, as in the other attendance suites, and the raw
 * event rows are read from the database to prove they are unchanged.
 *
 * Clock: a ManualClock starting 2027-03-01 12:00 Toronto (EST, UTC−5). Policies take effect on
 * 2027-03-02 (P4-D34). The scenarios then run in time order; S10 crosses the spring-forward
 * change on 2027-03-14 at 02:00 (EST → EDT, UTC−4). S5 (correction and void) runs in a second
 * installation anchored to the real date, because corrections are stamped by the database clock.
 * Value assertions are soft, so every mismatch of a scenario is reported, not only the first.
 */
const MIN = 60_000;
const ONSITE = { 'x-forwarded-for': '203.0.113.20' };

/** A Toronto wall-clock time on a date, with an explicit offset (EST −05:00, EDT −04:00). */
const est = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00-05:00`);
const edt = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00-04:00`);
const iso = (ms: number) => new Date(ms).toISOString();
/** The organization-local (Toronto) date of an instant. */
const torontoDate = (ms: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date(ms));
/** A Toronto wall-clock time on any date (EST or EDT, whichever is in force then). */
function toronto(date: string, hhmm: string): number {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  for (const offset of ['-05:00', '-04:00']) {
    const at = Date.parse(`${date}T${hhmm}:00${offset}`);
    const p = Object.fromEntries(fmt.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    if (`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` === `${date}T${hhmm}`) return at;
  }
  throw new Error(`${date} ${hhmm} does not exist in Toronto`);
}
const mins = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : ms / MIN);

const S1 = '2027-03-02';
const S2 = '2027-03-03'; // also S9's day
const S3 = '2027-03-04';
const S4 = '2027-03-05';
const S6 = '2027-03-09';
const S7 = '2027-03-10';
const S8 = '2027-03-11';
const S10 = '2027-03-13';

type Key =
  'p1' | 'p2' | 'p3' | 'p3b' | 'p4' | 'p5' | 'p6' | 'p7a' | 'p7b' | 'p7c' | 'p8' | 'p9' | 'p10';
interface Member {
  id: string;
  foundation?: string;
  school?: string;
  cred: { number: string; pin: string };
}

/**
 * One synthetic installation: a scratch database, the real application on the given manual
 * clock, a fixture Owner, the two Programs, and helpers that act only through the HTTP API (the
 * database is read only to prove raw-event preservation and exact recorded instants).
 * Policies and bindings created through it take effect on `effectiveFrom`.
 */
function goldenWorld(clock: ManualClock, effectiveFrom: string) {
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let t: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let ownerSignedInAt = 0;
  let kiosk: TestKiosk;
  const ids = { foundation: '', school: '', position: '', location: '', recalcPolicy: '' };
  const m = {} as Record<Key, Member>;

  // ---------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------
  const call = (actor: Actor) => t.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    if (res.status !== status) {
      throw new Error(`expected ${status}, got ${res.status}: ${res.text.slice(0, 600)}`);
    }
    return parse(res.body);
  };
  const any = (v: unknown) => v;

  async function freshOwner(): Promise<Actor> {
    if (clock.nowMs() - ownerSignedInAt >= 10 * MIN) {
      owner = { user: owner.user, session: await signIn(app, owner.user) };
      ownerSignedInAt = clock.nowMs();
    }
    return owner;
  }
  function moveTo(instant: number): void {
    const delta = instant - clock.nowMs();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  }

  const rules = (classification: 'PAID' | 'UNPAID', grace: number): AttendancePolicyRules => ({
    rounding: 'NONE',
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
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

  async function policy(name: string, r: AttendancePolicyRules): Promise<string> {
    return ok(
      await call(await freshOwner())(
        'post',
        '/attendance/policies',
        {
          name: `${name} ${t.letters()}`,
          reason: 'Synthetic golden scenario policy',
          revision: { mode: 'TIMED', rules: r, effectiveFrom },
        },
        randomUUID(),
      ),
      201,
      (v) => (v as { id: string }).id,
    );
  }
  async function bind(policyId: string, level: string, targetId?: string): Promise<void> {
    ok(
      await call(await freshOwner())(
        'post',
        '/attendance/policy-bindings',
        {
          policyId,
          level,
          ...(targetId ? { targetId } : {}),
          effectiveFrom,
          reason: 'Synthetic golden scenario binding',
        },
        randomUUID(),
      ),
      201,
      any,
    );
  }
  async function member(programs: ('foundation' | 'school')[]): Promise<Member> {
    const o = await freshOwner();
    const id = await t.person(o, 'KNOWN_ADULT');
    const eng = await t.engagement(o, id, {
      kind: 'EMPLOYMENT',
      startDate: addDays(effectiveFrom, -60),
    });
    const out: Partial<Member> = { id };
    for (const p of programs) {
      out[p] = (
        await t.assignment(o, eng.id, {
          positionId: ids.position,
          programId: ids[p],
          startDate: addDays(effectiveFrom, -60),
        })
      ).id;
    }
    const identity = ok(
      await call(o)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }),
      200,
      (v) => attendanceIdentitySchema.parse(v),
    );
    const pin = ok(
      await call(o)(
        'post',
        `/attendance/identities/${id}/pin`,
        { reason: 'Synthetic' },
        randomUUID(),
      ),
      200,
      (v) => issuePinResponseSchema.parse(v),
    ).pin;
    return { ...(out as Member), cred: { number: identity.attendanceNumber as string, pin } };
  }
  async function duty(assignmentId: string, date: string, from: string, to: string, next = 0) {
    await t.duty(await freshOwner(), {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      endDayOffset: next,
      label: 'Golden duty',
    });
  }
  async function publish(programId: string, from: string, to: string): Promise<void> {
    const o = await freshOwner();
    const body = await withPreviewToken(t, o, ackAttendance({ programId, from, to }));
    ok(await call(o)('post', '/schedules/publications', body, randomUUID()), 201, any);
  }

  /**
   * Kiosk punches, recorded exactly at their instants: the clock is set to the instant and does
   * not move during the punch (no `TestKiosk.tick`), so several people can punch in the same
   * minute, as at a real kiosk. Punches are applied in time order; each recorded instant is
   * checked.
   */
  async function punches(list: [Key, number, string][]): Promise<void> {
    for (const [who, at, action] of [...list].sort((a, b) => a[1] - b[1])) {
      moveTo(at);
      const idRes = await kiosk.identify(m[who].cred.number, m[who].cred.pin);
      const token = ok(idRes, 200, (v) => kioskIdentifyResponseSchema.parse(v)).interactionToken;
      ok(await kiosk.capture(token, action, {}, { headers: ONSITE }), 201, (v) =>
        kioskCaptureResponseSchema.parse(v),
      );
      const last = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: m[who].id, type: action as never },
        orderBy: [{ receivedAt: 'desc' }, { occurredAt: 'desc' }],
      });
      expect(iso(last.occurredAt.getTime()), `${who} ${action}`).toBe(iso(at));
    }
  }
  async function manual(personId: string, type: string, at: number) {
    return ok(
      await call(await freshOwner())(
        'post',
        '/attendance/events',
        {
          personId,
          type,
          occurredAt: iso(at),
          reason: 'Recorded from the supervisor confirmation (synthetic)',
        },
        randomUUID(),
      ),
      201,
      (v) => manualAttendanceEventResponseSchema.parse(v),
    );
  }
  /** Run every attendance job until the recompute queue is empty (the scheduler's own code). */
  async function runJobs(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      const out = await jobs.runAll();
      if ((out.PHYSICAL_RECOMPUTE?.details?.claimed ?? 0) === 0) return;
    }
    throw new Error('the derivation queue did not drain');
  }
  async function day(personId: string, date: string): Promise<AttendanceDayView> {
    return ok(
      await call(await freshOwner())('get', `/attendance/people/${personId}/day?date=${date}`),
      200,
      (v) => attendanceDayViewSchema.parse(v),
    );
  }
  type Assignments = Record<string, string | undefined>;
  /** The day view reduced to the worksheet's figures, in minutes. */
  function summary(v: AttendanceDayView, assignments: Assignments) {
    const tot = v.totals;
    const perAssignment: Record<string, unknown> = {};
    for (const [label, id] of Object.entries(assignments)) {
      if (!id) continue;
      const a = v.assignments.find((x) => x.assignmentId === id);
      perAssignment[label] = a
        ? {
            attributed: mins(a.attributedMs),
            scheduled: mins(a.attributedScheduledMs),
            paidBreak: mins(a.paidBreakMs),
            unpaidBreak: mins(a.unpaidBreakMs),
          }
        : null;
    }
    return {
      state: v.derivation.state,
      physical: mins(tot?.physicalMs),
      net: mins(tot?.netUniqueMs),
      uniqueScheduled: mins(tot?.uniqueScheduledMs),
      unscheduled: mins(tot?.unscheduledMs),
      ambiguous: mins(tot?.ambiguousMs),
      breaks: tot
        ? {
            paid: mins(tot.breaks.paidMs),
            unpaid: mins(tot.breaks.unpaidMs),
            mixed: mins(tot.breaks.mixedMs),
            unclassified: mins(tot.breaks.unclassifiedMs),
          }
        : null,
      assignments: perAssignment,
    };
  }
  /** The day's exceptions as `TYPE SEVERITY STATUS`, sorted. */
  const exceptionList = (v: AttendanceDayView) =>
    v.exceptions.map((x) => `${x.type} ${x.severity} ${x.status}`).sort();
  const interval = (x: { startAt: string | null; endAt: string | null }) => [
    x.startAt === null ? null : iso(Date.parse(x.startAt)),
    x.endAt === null ? null : iso(Date.parse(x.endAt)),
  ];
  async function approvalItem(personId: string, date: string, assignmentId: string) {
    const list = ok(
      await call(await freshOwner())(
        'get',
        `/attendance/approvals?personId=${personId}&from=${date}&to=${date}`,
      ),
      200,
      (v) => attendanceApprovalListSchema.parse(v),
    );
    return list.items.find((i) => i.assignmentId === assignmentId);
  }
  async function approve(
    personId: string,
    date: string,
    assignmentId: string,
    override?: string,
  ): Promise<string> {
    const item = await approvalItem(personId, date, assignmentId);
    const res = await call(await freshOwner())(
      'post',
      '/attendance/approvals',
      {
        items: [
          {
            personId,
            date,
            assignmentId,
            derivationHash: item?.derivationHash ?? '0'.repeat(64),
            ...(override ? { separationOverride: { reason: override } } : {}),
          },
        ],
      },
      randomUUID(),
    );
    return ok(res, 200, (v) => attendanceApprovalResultSchema.parse(v)).results[0]!.outcome;
  }
  const rawEvents = (personId: string) =>
    prisma.attendanceEvent.findMany({
      where: { personId },
      orderBy: [{ occurredAt: 'asc' }, { receivedAt: 'asc' }, { type: 'asc' }],
      select: {
        id: true,
        type: true,
        source: true,
        occurredAt: true,
        receivedAt: true,
        supersedesEventId: true,
        correctedOccurredAt: true,
        actorUserId: true,
      },
    });

  async function start(label: string): Promise<void> {
    db = await createScratchDatabase(label);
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
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    ownerSignedInAt = clock.nowMs();
  }

  async function stop(): Promise<void> {
    try {
      if (prisma) {
        expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
      }
    } finally {
      await app?.close();
      await db?.drop();
    }
  }

  /** The two Programs, a position and a campus, and the ORG (UNPAID) and School (PAID) policies. */
  async function organization(): Promise<void> {
    const o = await freshOwner();
    ids.foundation = await t.program(o, `IOK Foundation (synthetic ${t.letters()})`);
    ids.school = await t.program(o, `IOK Islamic School (synthetic ${t.letters()})`);
    ids.position = await t.position(o, `Synthetic Staff ${t.letters()}`);
    ids.location = await t.location(o, `Synthetic Campus ${t.letters()}`);
    await bind(await policy('Golden ORG', rules('UNPAID', 5)), 'ORGANIZATION');
    await bind(await policy('Golden School', rules('PAID', 5)), 'PROGRAM', ids.school);
  }

  /** One kiosk on the campus network. */
  async function installKiosk(): Promise<void> {
    const created = ok(
      await call(await freshOwner())(
        'post',
        '/attendance/kiosks',
        {
          name: `Golden kiosk ${t.letters()}`,
          workLocationId: ids.location,
          permittedActions: ['CLOCK', 'BREAK'],
        },
        randomUUID(),
      ),
      201,
      (v) => createKioskDeviceResponseSchema.parse(v),
    );
    const key = await newKioskKey();
    ok(await enrollRequest(app, created.enrollmentCode, key, ONSITE), 200, any);
    kiosk = new TestKiosk(app, created.device.id, key, 1);
    ok(
      await call(await freshOwner())('put', `/attendance/kiosk-networks/${ids.location}`, {
        cidrs: ['203.0.113.0/24'],
      }),
      200,
      any,
    );
  }

  return {
    start,
    stop,
    organization,
    installKiosk,
    ids,
    m,
    call,
    ok,
    any,
    freshOwner,
    ownerId: () => owner.user.id,
    moveTo,
    rules,
    policy,
    bind,
    member,
    duty,
    publish,
    punches,
    manual,
    runJobs,
    day,
    summary,
    exceptionList,
    interval,
    approvalItem,
    approve,
    rawEvents,
  };
}

describe('golden attendance scenarios: hand-calculated expectations (PostgreSQL)', () => {
  const clock = new ManualClock(est('2027-03-01', '12:00'));
  const w = goldenWorld(clock, S1);
  const {
    ids,
    m,
    call,
    ok,
    any,
    freshOwner,
    ownerId,
    moveTo,
    rules,
    policy,
    bind,
    member,
    duty,
    publish,
    punches,
    manual,
    runJobs,
    day,
    summary,
    exceptionList,
    interval,
    approvalItem,
    approve,
    rawEvents,
  } = w;

  beforeAll(() => w.start('b6g'), 300_000);
  afterAll(() => w.stop());

  // ---------------------------------------------------------------------------------------------
  it('setup (2027-03-01): two Programs, policies, people, duties, overlap authorizations, kiosk', async () => {
    await w.organization();
    const keys: [Key, ('foundation' | 'school')[]][] = [
      ['p1', ['foundation']],
      ['p2', ['foundation', 'school']],
      ['p3', ['foundation']],
      ['p3b', ['foundation']],
      ['p4', ['foundation']],
      ['p6', ['foundation']],
      ['p7a', ['foundation', 'school']],
      ['p7b', ['foundation', 'school']],
      ['p7c', ['foundation', 'school']],
      ['p8', ['foundation']],
      ['p9', ['foundation']],
      ['p10', ['foundation']],
    ];
    for (const [k, programs] of keys) m[k] = await member(programs);

    // Policies (worksheet §2): ORG UNPAID; School PAID; two ASSIGNMENT bindings.
    await bind(
      await policy('Golden School override', rules('UNPAID', 5)),
      'ASSIGNMENT',
      m.p7c.school,
    );
    ids.recalcPolicy = await policy('Golden recalculation', rules('UNPAID', 5));
    await bind(ids.recalcPolicy, 'ASSIGNMENT', m.p9.foundation);

    // Duties (worksheet §3).
    await duty(m.p1.foundation!, S1, '09:00', '17:00');
    await duty(m.p2.foundation!, S2, '08:00', '12:00');
    await duty(m.p2.school!, S2, '12:00', '16:00');
    await duty(m.p9.foundation!, S2, '09:00', '17:00');
    await duty(m.p3.foundation!, S3, '09:00', '17:00');
    await duty(m.p3b.foundation!, S3, '09:00', '17:00');
    await duty(m.p4.foundation!, S4, '09:00', '17:00');
    await duty(m.p6.foundation!, S6, '08:00', '16:00');
    for (const k of ['p7a', 'p7b', 'p7c'] as const) {
      ok(
        await call(await freshOwner())('post', '/schedules/overlap-authorizations', {
          personId: m[k].id,
          assignmentAId: m[k].school,
          assignmentBId: m[k].foundation,
          kind: 'STANDING',
          compatibilityStatement: 'Synthetic: the Foundation hour is held in the classroom.',
          reason: 'Synthetic overlap approval',
        }),
        201,
        any,
      );
      await duty(m[k].school!, S7, '08:30', '15:30');
      await duty(m[k].foundation!, S7, '11:00', '13:00');
    }
    await duty(m.p8.foundation!, S8, '09:00', '12:00');
    await duty(m.p10.foundation!, S10, '22:00', '06:00', 1);
    await publish(ids.foundation, S1, S10);
    await publish(ids.school, S1, S10);
    await w.installKiosk();
  });

  // ---------------------------------------------------------------------------------------------
  it('S1 normal day (2027-03-02): 480 physical, 30 unpaid, 450 net and attributed; approved', async () => {
    await punches([
      ['p1', est(S1, '09:00'), 'CLOCK_IN'],
      ['p1', est(S1, '12:00'), 'BREAK_START'],
      ['p1', est(S1, '12:30'), 'BREAK_END'],
      ['p1', est(S1, '17:00'), 'CLOCK_OUT'],
    ]);
    moveTo(est(S1, '17:30'));
    await runJobs();
    const v = await day(m.p1.id, S1);
    expect.soft(summary(v, { foundation: m.p1.foundation })).toEqual({
      state: 'FULL',
      physical: 480,
      net: 450,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 30, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 450, scheduled: 480, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(v)).toEqual([]);
    expect.soft(await approve(m.p1.id, S1, m.p1.foundation!)).toBe('APPROVED');
    expect
      .soft(await approvalItem(m.p1.id, S1, m.p1.foundation!))
      .toMatchObject({ approvalStatus: 'APPROVED', settled: true });
  });

  // ---------------------------------------------------------------------------------------------
  it('S2 paid and unpaid breaks (2027-03-03): net 455; Foundation 215, School 240; S9 v1 captured', async () => {
    await punches([
      ['p2', est(S2, '08:00'), 'CLOCK_IN'],
      ['p2', est(S2, '09:30'), 'BREAK_START'],
      ['p2', est(S2, '09:45'), 'BREAK_END'],
      ['p2', est(S2, '11:50'), 'BREAK_START'],
      ['p2', est(S2, '12:10'), 'BREAK_END'],
      ['p2', est(S2, '14:00'), 'BREAK_START'],
      ['p2', est(S2, '14:15'), 'BREAK_END'],
      ['p2', est(S2, '16:00'), 'CLOCK_OUT'],
      // S9 (same date): under policy "Golden recalculation" v1.
      ['p9', est(S2, '09:10'), 'CLOCK_IN'],
      ['p9', est(S2, '12:00'), 'BREAK_START'],
      ['p9', est(S2, '12:30'), 'BREAK_END'],
      ['p9', est(S2, '17:00'), 'CLOCK_OUT'],
    ]);
    moveTo(est(S2, '17:30'));
    await runJobs();
    const v = await day(m.p2.id, S2);
    expect.soft(summary(v, { foundation: m.p2.foundation, school: m.p2.school })).toEqual({
      state: 'FULL',
      physical: 480,
      net: 455,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 25, unpaid: 25, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 215, scheduled: 240, paidBreak: 0, unpaidBreak: 25 },
        school: { attributed: 240, scheduled: 240, paidBreak: 25, unpaidBreak: 0 },
      },
    });
    expect.soft(exceptionList(v)).toEqual([]);

    // S9 under v1 (worksheet S9, first table).
    const v9 = await day(m.p9.id, S2);
    expect.soft(summary(v9, { foundation: m.p9.foundation })).toEqual({
      state: 'FULL',
      physical: 470,
      net: 440,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 30, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 440, scheduled: 480, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(v9)).toEqual(['LATE_START INFO OPEN']);
    expect.soft(await approve(m.p9.id, S2, m.p9.foundation!)).toBe('APPROVED');
  });

  // ---------------------------------------------------------------------------------------------
  it('S3 early arrival, late departure and grace (2027-03-04)', async () => {
    await punches([
      ['p3', est(S3, '08:40'), 'CLOCK_IN'],
      ['p3', est(S3, '17:25'), 'CLOCK_OUT'],
      ['p3b', est(S3, '09:04'), 'CLOCK_IN'],
      ['p3b', est(S3, '16:48'), 'CLOCK_OUT'],
    ]);
    moveTo(est(S3, '17:45'));
    await runJobs();

    // S3a: 525 physical; 480 attributed; 45 unscheduled in two flagged intervals.
    const a = await day(m.p3.id, S3);
    expect.soft(summary(a, { foundation: m.p3.foundation })).toEqual({
      state: 'FULL',
      physical: 525,
      net: 525,
      uniqueScheduled: 480,
      unscheduled: 45,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 0, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 480, scheduled: 480, paidBreak: 0, unpaidBreak: 0 },
      },
    });
    expect
      .soft(exceptionList(a))
      .toEqual([
        'UNSCHEDULED_ATTENDANCE BLOCKS_APPROVAL OPEN',
        'UNSCHEDULED_ATTENDANCE BLOCKS_APPROVAL OPEN',
      ]);
    expect
      .soft(
        a.exceptions
          .filter((x) => x.type === 'UNSCHEDULED_ATTENDANCE')
          .map(interval)
          .sort((p, q) => String(p[0]).localeCompare(String(q[0]))),
      )
      .toEqual([
        [iso(est(S3, '08:40')), iso(est(S3, '09:00'))],
        [iso(est(S3, '17:00')), iso(est(S3, '17:25'))],
      ]);
    expect
      .soft(
        a.allocations
          .filter((x) => x.role === 'UNSCHEDULED')
          .map((x) => [iso(Date.parse(x.startAt)), iso(Date.parse(x.endAt)), x.assignmentId])
          .sort((p, q) => String(p[0]).localeCompare(String(q[0]))),
      )
      .toEqual([
        [iso(est(S3, '08:40')), iso(est(S3, '09:00')), null],
        [iso(est(S3, '17:00')), iso(est(S3, '17:25')), null],
      ]);
    expect.soft(await approve(m.p3.id, S3, m.p3.foundation!)).toBe('BLOCKING_EXCEPTIONS');

    // S3b: late 4 min (within grace 5): nothing; early 12 min (beyond 5): EARLY_DEPARTURE (INFO).
    const b = await day(m.p3b.id, S3);
    expect.soft(summary(b, { foundation: m.p3b.foundation })).toEqual({
      state: 'FULL',
      physical: 464,
      net: 464,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 0, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 464, scheduled: 480, paidBreak: 0, unpaidBreak: 0 },
      },
    });
    expect.soft(exceptionList(b)).toEqual(['EARLY_DEPARTURE INFO OPEN']);
    expect.soft(await approve(m.p3b.id, S3, m.p3b.foundation!)).toBe('APPROVED');
  });

  // ---------------------------------------------------------------------------------------------
  it('S4 missing clock-out (2027-03-05): no end invented; flagged; closed by an administrator', async () => {
    await punches([['p4', est(S4, '09:00'), 'CLOCK_IN']]);

    // Stage A: still open at 18:00.
    moveTo(est(S4, '18:00'));
    await runJobs();
    const a = await day(m.p4.id, S4);
    expect
      .soft({
        state: a.derivation.state,
        physical: mins(a.totals?.physicalMs),
        sessions: a.sessions.map((s) => [s.status, iso(Date.parse(s.startAt)), s.endAt]),
        allocations: a.allocations.length,
        exceptions: exceptionList(a),
      })
      .toEqual({
        state: 'PROVISIONAL',
        physical: 0,
        sessions: [['OPEN', iso(est(S4, '09:00')), null]],
        allocations: 0,
        exceptions: [],
      });

    // Stage B: 16 h after 09:00 (01:00) has passed.
    moveTo(est('2027-03-06', '01:30'));
    await runJobs();
    const b = await day(m.p4.id, S4);
    expect
      .soft({
        state: b.derivation.state,
        physical: mins(b.totals?.physicalMs),
        sessions: b.sessions.map((s) => [s.status, iso(Date.parse(s.startAt)), s.endAt]),
        allocations: b.allocations.length,
        exceptions: exceptionList(b),
      })
      .toEqual({
        state: 'PROVISIONAL',
        physical: 0,
        sessions: [['UNRESOLVED', iso(est(S4, '09:00')), null]],
        allocations: 0,
        exceptions: ['MISSING_CLOCK_OUT BLOCKS_APPROVAL OPEN'],
      });

    // Stage C: the administrator records the confirmed end.
    const closed = await manual(m.p4.id, 'CLOCK_OUT', est(S4, '17:00'));
    expect.soft(closed).toMatchObject({ sessionStatus: 'CLOSED', localDate: S4 });
    await runJobs();
    const c = await day(m.p4.id, S4);
    expect.soft(summary(c, { foundation: m.p4.foundation })).toEqual({
      state: 'FULL',
      physical: 480,
      net: 480,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 0, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 480, scheduled: 480, paidBreak: 0, unpaidBreak: 0 },
      },
    });
    expect.soft(exceptionList(c)).toEqual(['MISSING_CLOCK_OUT BLOCKS_APPROVAL OPEN']);
  });

  // ---------------------------------------------------------------------------------------------
  it('S6 manual entry (2027-03-09): 450 net; MANUAL evidence; author approves only with override', async () => {
    moveTo(est(S6, '18:00'));
    await manual(m.p6.id, 'CLOCK_IN', est(S6, '08:00'));
    await manual(m.p6.id, 'BREAK_START', est(S6, '12:00'));
    await manual(m.p6.id, 'BREAK_END', est(S6, '12:30'));
    await manual(m.p6.id, 'CLOCK_OUT', est(S6, '16:00'));
    await runJobs();
    const v = await day(m.p6.id, S6);
    expect.soft(summary(v, { foundation: m.p6.foundation })).toEqual({
      state: 'FULL',
      physical: 480,
      net: 450,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 30, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 450, scheduled: 480, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(v)).toEqual([]);
    const evs = await rawEvents(m.p6.id);
    expect
      .soft(evs.map((e) => [e.type, e.source, e.actorUserId, iso(e.occurredAt.getTime())]))
      .toEqual([
        ['CLOCK_IN', 'MANUAL', ownerId(), iso(est(S6, '08:00'))],
        ['BREAK_START', 'MANUAL', ownerId(), iso(est(S6, '12:00'))],
        ['BREAK_END', 'MANUAL', ownerId(), iso(est(S6, '12:30'))],
        ['CLOCK_OUT', 'MANUAL', ownerId(), iso(est(S6, '16:00'))],
      ]);
    for (const e of evs)
      expect.soft(e.receivedAt.getTime()).toBeGreaterThanOrEqual(est(S6, '18:00'));
    expect.soft(await approve(m.p6.id, S6, m.p6.foundation!)).toBe('SEPARATION_OF_DUTIES');
    expect
      .soft(
        await approve(
          m.p6.id,
          S6,
          m.p6.foundation!,
          'Entry confirmed by the supervisor (synthetic)',
        ),
      )
      .toBe('APPROVED');
  });

  // ---------------------------------------------------------------------------------------------
  it('S7 overlapping authorized assignments in both Programs (2027-03-10): time counted once', async () => {
    await punches([
      ['p7a', est(S7, '08:30'), 'CLOCK_IN'],
      ['p7a', est(S7, '15:30'), 'CLOCK_OUT'],
      ['p7b', est(S7, '08:30'), 'CLOCK_IN'],
      ['p7b', est(S7, '12:00'), 'BREAK_START'],
      ['p7b', est(S7, '12:30'), 'BREAK_END'],
      ['p7b', est(S7, '15:30'), 'CLOCK_OUT'],
      ['p7c', est(S7, '08:30'), 'CLOCK_IN'],
      ['p7c', est(S7, '12:00'), 'BREAK_START'],
      ['p7c', est(S7, '12:30'), 'BREAK_END'],
      ['p7c', est(S7, '15:30'), 'CLOCK_OUT'],
    ]);
    moveTo(est(S7, '16:00'));
    await runJobs();

    const a = await day(m.p7a.id, S7);
    expect.soft(summary(a, { school: m.p7a.school, foundation: m.p7a.foundation })).toEqual({
      state: 'FULL',
      physical: 420,
      net: 420,
      uniqueScheduled: 420,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 0, mixed: 0, unclassified: 0 },
      assignments: {
        school: { attributed: 420, scheduled: 420, paidBreak: 0, unpaidBreak: 0 },
        foundation: { attributed: 120, scheduled: 120, paidBreak: 0, unpaidBreak: 0 },
      },
    });
    expect.soft(exceptionList(a)).toEqual([]);
    const label = (id: string | null) =>
      id === m.p7a.school ? 'school' : id === m.p7a.foundation ? 'foundation' : String(id);
    expect
      .soft(
        a.allocations
          .map((x) => [
            label(x.assignmentId),
            iso(Date.parse(x.startAt)),
            iso(Date.parse(x.endAt)),
            x.role,
            x.overlapStatus,
          ])
          .sort((p, q) => `${p[0]}${p[1]}`.localeCompare(`${q[0]}${q[1]}`)),
      )
      .toEqual([
        ['foundation', iso(est(S7, '11:00')), iso(est(S7, '13:00')), 'ORIGINAL', 'AUTHORIZED'],
        ['school', iso(est(S7, '08:30')), iso(est(S7, '11:00')), 'ORIGINAL', 'NONE'],
        ['school', iso(est(S7, '11:00')), iso(est(S7, '13:00')), 'ORIGINAL', 'AUTHORIZED'],
        ['school', iso(est(S7, '13:00')), iso(est(S7, '15:30')), 'ORIGINAL', 'NONE'],
      ]);

    const b = await day(m.p7b.id, S7);
    expect.soft(summary(b, { school: m.p7b.school, foundation: m.p7b.foundation })).toEqual({
      state: 'FULL',
      physical: 420,
      net: 420,
      uniqueScheduled: 420,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 0, mixed: 30, unclassified: 0 },
      assignments: {
        school: { attributed: 420, scheduled: 420, paidBreak: 30, unpaidBreak: 0 },
        foundation: { attributed: 90, scheduled: 120, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(b)).toEqual([]);

    const c = await day(m.p7c.id, S7);
    expect.soft(summary(c, { school: m.p7c.school, foundation: m.p7c.foundation })).toEqual({
      state: 'FULL',
      physical: 420,
      net: 390,
      uniqueScheduled: 420,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 30, mixed: 0, unclassified: 0 },
      assignments: {
        school: { attributed: 390, scheduled: 420, paidBreak: 0, unpaidBreak: 30 },
        foundation: { attributed: 90, scheduled: 120, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(c)).toEqual([]);
  });

  // ---------------------------------------------------------------------------------------------
  it('S8 unscheduled punch (2027-03-11): flagged, not given to an assignment; blocks approval', async () => {
    await punches([
      ['p8', est(S8, '09:00'), 'CLOCK_IN'],
      ['p8', est(S8, '12:00'), 'CLOCK_OUT'],
      ['p8', est(S8, '13:00'), 'CLOCK_IN'],
      ['p8', est(S8, '15:00'), 'CLOCK_OUT'],
    ]);
    moveTo(est(S8, '15:30'));
    await runJobs();
    const v = await day(m.p8.id, S8);
    expect.soft(summary(v, { foundation: m.p8.foundation })).toEqual({
      state: 'FULL',
      physical: 300,
      net: 300,
      uniqueScheduled: 180,
      unscheduled: 120,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 0, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 180, scheduled: 180, paidBreak: 0, unpaidBreak: 0 },
      },
    });
    expect.soft(exceptionList(v)).toEqual(['UNSCHEDULED_ATTENDANCE BLOCKS_APPROVAL OPEN']);
    expect
      .soft(v.exceptions.map(interval))
      .toEqual([[iso(est(S8, '13:00')), iso(est(S8, '15:00'))]]);
    expect
      .soft(
        v.allocations
          .map((x) => [
            x.role,
            x.assignmentId,
            iso(Date.parse(x.startAt)),
            iso(Date.parse(x.endAt)),
          ])
          .sort((p, q) => String(p[2]).localeCompare(String(q[2]))),
      )
      .toEqual([
        ['ORIGINAL', m.p8.foundation, iso(est(S8, '09:00')), iso(est(S8, '12:00'))],
        ['UNSCHEDULED', null, iso(est(S8, '13:00')), iso(est(S8, '15:00'))],
      ]);
    expect.soft(v.sessions.length).toBe(2);
    expect.soft(await approve(m.p8.id, S8, m.p8.foundation!)).toBe('BLOCKING_EXCEPTIONS');
  });

  // ---------------------------------------------------------------------------------------------
  it('S10 overnight shift across the spring DST change (2027-03-13/14): 420 physical, 390 net', async () => {
    await punches([
      ['p10', est(S10, '22:00'), 'CLOCK_IN'],
      ['p10', est('2027-03-14', '00:30'), 'BREAK_START'],
      ['p10', est('2027-03-14', '01:00'), 'BREAK_END'],
      ['p10', edt('2027-03-14', '06:00'), 'CLOCK_OUT'],
    ]);
    // The instants are those the worksheet converted by hand (S10 step 1).
    expect(iso(est(S10, '22:00'))).toBe('2027-03-14T03:00:00.000Z');
    expect(iso(edt('2027-03-14', '06:00'))).toBe('2027-03-14T10:00:00.000Z');
    moveTo(edt('2027-03-14', '06:30'));
    await runJobs();
    const v = await day(m.p10.id, S10);
    expect.soft(summary(v, { foundation: m.p10.foundation })).toEqual({
      state: 'FULL',
      physical: 420,
      net: 390,
      uniqueScheduled: 420,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 30, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 390, scheduled: 420, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(v)).toEqual([]);
    expect.soft(v.sessions.map((s) => [s.ownerDate, s.status])).toEqual([[S10, 'CLOSED']]);
    expect
      .soft(v.allocations.map((x) => [x.ownerDate, x.localDate, x.role]))
      .toEqual([[S10, S10, 'ORIGINAL']]);
  });

  // ---------------------------------------------------------------------------------------------
  it('S9 policy-version change and recalculation (on 2027-03-15, effective 2027-03-03)', async () => {
    moveTo(edt('2027-03-15', '12:00'));
    const o = await freshOwner();
    const current = ok(
      await call(o)('get', `/attendance/policies/${ids.recalcPolicy}`),
      200,
      (v) => v as { version: number },
    );
    const proposal = {
      policyId: ids.recalcPolicy,
      version: current.version,
      mode: 'TIMED',
      rules: rules('PAID', 15),
      effectiveFrom: S2,
      reason: 'Breaks are paid and the grace is 15 minutes from 3 March (synthetic)',
    };
    const preview = ok(
      await call(o)('post', '/attendance/recalculations/preview', proposal),
      200,
      (v) => attendanceRecalculationPreviewSchema.parse(v),
    );
    expect.soft(preview.counts).toMatchObject({
      changedPersonDays: 1,
      changedAssignmentDays: 1,
      approvalsInvalidated: { approved: 1, rejected: 0 },
      exceptionsRaised: 0,
      exceptionsSuperseded: 1,
    });
    expect.soft(preview.counts.affectedPersonDays).toBeGreaterThanOrEqual(1);
    const record = ok(
      await call(o)(
        'post',
        '/attendance/recalculations',
        { ...proposal, previewToken: preview.previewToken, counts: preview.counts },
        randomUUID(),
      ),
      201,
      (v) => attendanceRecalculationSchema.parse(v),
    );
    expect.soft(record).toMatchObject({ revision: 2, effectiveFrom: S2 });

    const evidenceBefore = await rawEvents(m.p9.id);
    await runJobs();
    const v = await day(m.p9.id, S2);
    expect.soft(summary(v, { foundation: m.p9.foundation })).toEqual({
      state: 'FULL',
      physical: 470,
      net: 470,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 30, unpaid: 0, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 470, scheduled: 480, paidBreak: 30, unpaidBreak: 0 },
      },
    });
    expect.soft(exceptionList(v)).toEqual([]);
    expect
      .soft(await approvalItem(m.p9.id, S2, m.p9.foundation!))
      .toMatchObject({ approvalStatus: 'PENDING', settled: false });
    // Evidence untouched; both revisions kept, each effective on its own dates.
    expect.soft(await rawEvents(m.p9.id)).toEqual(evidenceBefore);
    expect.soft(evidenceBefore.length).toBe(4);
    const resolve = async (date: string) =>
      ok(
        await call(await freshOwner())(
          'get',
          `/attendance/policy-resolution?assignmentId=${m.p9.foundation}&date=${date}`,
        ),
        200,
        (r) => r as { policyId: string; revisionId: string; level: string },
      );
    const r1 = await resolve(S1);
    const r2 = await resolve(S2);
    expect
      .soft([r1.policyId, r1.level, r2.policyId, r2.level])
      .toEqual([ids.recalcPolicy, 'ASSIGNMENT', ids.recalcPolicy, 'ASSIGNMENT']);
    expect.soft(r2.revisionId).toBe(record.revisionId);
    expect.soft(r1.revisionId).not.toBe(record.revisionId);
  });
});

/**
 * S5 runs on its own installation anchored to the real date. Corrections and voids are stamped
 * by the database clock (ARCHITECTURE §3.3, K-T) and the database requires the corrected instant
 * to be in its past, so this scenario cannot run in the 2027 timeline above (a correction there is
 * refused by the database). Day D is three days before the run; the times and the expected values
 * are exactly those of the worksheet (S5).
 */
const D5 = addDays(torontoDate(Date.now()), -3);
describe('golden attendance scenario S5 on a recent real date (PostgreSQL)', () => {
  const clock = new ManualClock(toronto(addDays(D5, -2), '12:00'));
  const w = goldenWorld(clock, addDays(D5, -1));
  const {
    ids,
    m,
    call,
    ok,
    freshOwner,
    moveTo,
    member,
    duty,
    publish,
    punches,
    runJobs,
    day,
    summary,
    exceptionList,
    rawEvents,
  } = w;

  beforeAll(() => w.start('b6g'), 300_000);
  afterAll(() => w.stop());

  it('setup (day D − 2): the Programs, the ORG policy from D − 1, P5 and the duty on D, kiosk', async () => {
    await w.organization();
    m.p5 = await member(['foundation']);
    await duty(m.p5.foundation!, D5, '09:00', '17:00');
    await publish(ids.foundation, addDays(D5, -1), D5);
    await w.installKiosk();
  });

  // ---------------------------------------------------------------------------------------------
  it('S5 correction and void (day D): 428 → 450 net; original rows unchanged', async () => {
    await punches([
      ['p5', toronto(D5, '09:20'), 'CLOCK_IN'],
      ['p5', toronto(D5, '12:00'), 'BREAK_START'],
      ['p5', toronto(D5, '12:30'), 'BREAK_END'],
      ['p5', toronto(D5, '14:00'), 'BREAK_START'],
      ['p5', toronto(D5, '14:02'), 'BREAK_END'],
      ['p5', toronto(D5, '17:00'), 'CLOCK_OUT'],
    ]);
    moveTo(toronto(D5, '17:20'));
    await runJobs();
    const before = await day(m.p5.id, D5);
    expect.soft(summary(before, { foundation: m.p5.foundation })).toEqual({
      state: 'FULL',
      physical: 460,
      net: 428,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 32, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 428, scheduled: 480, paidBreak: 0, unpaidBreak: 32 },
      },
    });
    expect.soft(exceptionList(before)).toEqual(['LATE_START INFO OPEN']);

    const original = await rawEvents(m.p5.id);
    expect(original.map((e) => e.type)).toEqual([
      'CLOCK_IN',
      'BREAK_START',
      'BREAK_END',
      'BREAK_START',
      'BREAK_END',
      'CLOCK_OUT',
    ]);
    const clockIn = original[0]!;
    const strayBreak = original[3]!;

    // The changes are made now (real time): the database stamps them and requires a past instant.
    moveTo(Date.now() + MIN);
    const corrected = ok(
      await call(await freshOwner())(
        'post',
        `/attendance/events/${clockIn.id}/correct`,
        {
          correctedOccurredAt: iso(toronto(D5, '09:00')),
          reason: 'Arrived 09:00; the kiosk queue delayed the punch (synthetic)',
        },
        randomUUID(),
      ),
      201,
      (v) => attendanceEventChangeResponseSchema.parse(v),
    );
    expect.soft(corrected).toMatchObject({ result: 'CORRECTED', rootEventId: clockIn.id });
    const voided = ok(
      await call(await freshOwner())(
        'post',
        `/attendance/events/${strayBreak.id}/void`,
        { voidScope: 'EVENT', reason: 'Break pressed by mistake (synthetic)' },
        randomUUID(),
      ),
      201,
      (v) => attendanceEventChangeResponseSchema.parse(v),
    );
    expect.soft(voided).toMatchObject({ result: 'VOIDED', breakPairsVoided: 1 });
    await runJobs();

    const after = await day(m.p5.id, D5);
    expect.soft(summary(after, { foundation: m.p5.foundation })).toEqual({
      state: 'FULL',
      physical: 480,
      net: 450,
      uniqueScheduled: 480,
      unscheduled: 0,
      ambiguous: 0,
      breaks: { paid: 0, unpaid: 30, mixed: 0, unclassified: 0 },
      assignments: {
        foundation: { attributed: 450, scheduled: 480, paidBreak: 0, unpaidBreak: 30 },
      },
    });
    expect.soft(exceptionList(after)).toEqual([]);
    expect
      .soft(
        after.sessions.map((s) => [
          s.status,
          iso(Date.parse(s.startAt)),
          s.endAt && iso(Date.parse(s.endAt)),
          s.breaks.length,
        ]),
      )
      .toEqual([['CLOSED', iso(toronto(D5, '09:00')), iso(toronto(D5, '17:00')), 1]]);

    // Raw-event preservation (worksheet S5, as corrected in §4): the six original rows are exactly
    // as before; three are appended: the CORRECTION of the CLOCK_IN and one VOID for each event of
    // the voided break pair (each VOID heads the chain of the event it voids).
    const strayEnd = original[4]!;
    const name = new Map([
      [clockIn.id, 'CLOCK_IN 09:20'],
      [strayBreak.id, 'BREAK_START 14:00'],
      [strayEnd.id, 'BREAK_END 14:02'],
    ]);
    const now = await rawEvents(m.p5.id);
    expect.soft(now.slice(0, 6)).toEqual(original);
    expect.soft(iso(now[0]!.occurredAt.getTime())).toBe(iso(toronto(D5, '09:20')));
    expect
      .soft(
        now
          .slice(6)
          .map((e) => [
            e.type,
            name.get(e.supersedesEventId ?? '') ?? e.supersedesEventId,
            e.correctedOccurredAt && iso(e.correctedOccurredAt.getTime()),
          ])
          .sort((p, q) => String(p[1]).localeCompare(String(q[1]))),
      )
      .toEqual([
        ['VOID', 'BREAK_END 14:02', null],
        ['VOID', 'BREAK_START 14:00', null],
        ['CORRECTION', 'CLOCK_IN 09:20', iso(toronto(D5, '09:00'))],
      ]);
    const history = ok(
      await call(await freshOwner())(
        'get',
        `/attendance/people/${m.p5.id}/events?from=${D5}&to=${D5}`,
      ),
      200,
      (v) => attendanceEventListSchema.parse(v),
    );
    const root = (id: string) => history.items.find((i) => i.id === id)!;
    expect.soft(iso(Date.parse(root(clockIn.id).occurredAt))).toBe(iso(toronto(D5, '09:20')));
    expect.soft(root(clockIn.id).effective).toMatchObject({ voided: false });
    expect
      .soft(iso(Date.parse(root(clockIn.id).effective!.effectiveOccurredAt!)))
      .toBe(iso(toronto(D5, '09:00')));
    expect.soft(root(strayBreak.id).effective).toMatchObject({ voided: true });
    expect.soft(root(strayEnd.id).effective).toMatchObject({ voided: true });
  });
});
