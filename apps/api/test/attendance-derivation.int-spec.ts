import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  coverageAssignmentSchema,
  coverageRequirementSchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
  manualAttendanceEventResponseSchema,
} from '@iok/contracts';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import {
  PHYSICAL_CLAIM_LEASE_MS,
  PhysicalRecomputeJob,
} from '../src/attendance-jobs/physical-recompute.job.js';
import { deriveAndStore } from '../src/attendance-derivation/derivation.js';
import {
  inputWatermark,
  loadWindow,
  windowReadCache,
} from '../src/attendance-derivation/derivation-inputs.js';
import { loadPolicyFacts } from '../src/attendance/policy-resolution.js';
import { ManualClock } from '../src/common/clock.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  type OverlapState,
  overlapPairs,
  publicationOverlapCheck,
} from '../src/scheduling/overlap-detection.js';
import { dutyFacts } from '../src/scheduling/coverage-substitute.js';
import { slotNeedsOrganizationSql } from '../src/scheduling/slot-management.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackAttendance, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connect } from './support/schedule-sql.js';
import { assignmentVersion } from './support/schedules.js';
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
describe('full attendance derivation (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let t: ReturnType<typeof timetableClient>;
  let jobs: AttendanceJobsService;
  let owner: Actor;
  let locationId: string;
  let otherLocationId: string;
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
  /** Revoke at a chosen instant (the API stamps database time; the test clock lives in 2027). */
  async function revokeAt(authorizationId: string, instant: number) {
    await prisma.$executeRaw`
      UPDATE overlap_authorizations SET status = 'REVOKED', revoked_at = ${new Date(instant)}::timestamptz,
        revoked_by_id = ${owner.user.id}::uuid, revoke_reason = 'Synthetic revocation',
        version = version + 1
      WHERE id = ${authorizationId}::uuid`;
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
  const dayRow = (personId: string, date: string) =>
    prisma.attendanceDay.findUniqueOrThrow({
      where: { personId_localDate: { personId, localDate: new Date(`${date}T00:00:00Z`) } },
    });
  const assignmentDay = (personId: string, date: string, assignmentId: string) =>
    prisma.attendanceDayAssignment.findUniqueOrThrow({
      where: {
        personId_localDate_assignmentId: {
          personId,
          localDate: new Date(`${date}T00:00:00Z`),
          assignmentId,
        },
      },
    });
  const allocations = (personId: string) =>
    prisma.attendanceAllocation.findMany({
      where: { personId },
      orderBy: [{ startAt: 'asc' }, { role: 'asc' }, { assignmentId: 'asc' }],
    });
  const exceptions = (personId: string, type?: string) =>
    prisma.attendanceException.findMany({
      where: { personId, ...(type ? { type: type as never } : {}) },
      orderBy: { createdAt: 'asc' },
    });
  const ms = (n: bigint | null | undefined) => (n === null || n === undefined ? null : Number(n));
  /** School 08:30–15:30 and Hifdh 11:00–13:00, both published, overlap authorized. */
  /**
   * Batch 4.5P (C2): the 4.5A input watermark, verbatim (four UNION branches), as the reference the
   * optimized form must equal exactly.
   */
  async function referenceWatermark(
    tx: Prisma.TransactionClient,
    personId: string,
    center: string,
  ): Promise<string> {
    const from = addDays(center, -3);
    const to = addDays(center, 3);
    const rows = await tx.$queryRaw<{ w: string | null }[]>`
    WITH occ AS (
      SELECT o.id FROM shift_occurrences o
      WHERE o.person_id = ${personId}::uuid AND o.local_date BETWEEN ${from}::date AND ${to}::date
      UNION
      -- Review N2: also by the published revision's date (what forPerson reads).
      SELECT o.id FROM shift_occurrences o
      JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
      WHERE o.person_id = ${personId}::uuid AND r.local_date BETWEEN ${from}::date AND ${to}::date
      UNION
      SELECT c.occurrence_id FROM coverage_assignments c
      JOIN shift_occurrences o ON o.id = c.occurrence_id
      JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
      WHERE c.substitute_person_id = ${personId}::uuid AND r.local_date BETWEEN ${from}::date AND ${to}::date
      UNION
      SELECT c.occurrence_id FROM coverage_assignments c
      JOIN shift_occurrences o ON o.id = c.occurrence_id
      WHERE c.substitute_person_id = ${personId}::uuid AND o.local_date BETWEEN ${from}::date AND ${to}::date
    )
    SELECT md5(concat_ws('|',
      (SELECT string_agg(concat_ws(',', o.id, o.published_revision, o.published_live, o.version), ';' ORDER BY o.id)
         FROM shift_occurrences o WHERE o.id IN (SELECT id FROM occ)),
      (SELECT string_agg(concat_ws(',', c.id, c.published_revision, c.published_status, c.version), ';' ORDER BY c.id)
         FROM coverage_assignments c WHERE c.occurrence_id IN (SELECT id FROM occ)),
      (SELECT string_agg(concat_ws(',', q.id, q.published_revision, q.version), ';' ORDER BY q.id)
         FROM coverage_requirements q WHERE q.occurrence_id IN (SELECT id FROM occ)),
      -- Batch 4.5B-1 (M3, Owner option A): the slot's PUBLISHED revision only; a draft or a
      -- discarded draft changes neither this watermark nor the derivation.
      (SELECT string_agg(concat_ws(',', r.id, r.published_revision), ';' ORDER BY r.id)
         FROM responsibility_slots r WHERE r.id IN (SELECT o.slot_id FROM shift_occurrences o WHERE o.id IN (SELECT id FROM occ))),
      (SELECT string_agg(concat_ws(',', a.id, a.version), ';' ORDER BY a.id)
         FROM overlap_authorizations a WHERE a.person_id = ${personId}::uuid),
      (SELECT string_agg(concat_ws(',', a.id, a.version), ';' ORDER BY a.id)
         FROM assignments a WHERE a.person_id = ${personId}::uuid),
      (SELECT concat_ws(',', count(*), max(h.recorded_at), max(h.valid_to))
         FROM assignment_context_history h WHERE h.person_id = ${personId}::uuid),
      (SELECT concat_ws(',', count(*), max(b.created_at), sum(b.version), max(b.effective_to))
         FROM attendance_policy_bindings b),
      (SELECT concat_ws(',', count(*), max(v.created_at), max(v.effective_to))
         FROM attendance_policy_revisions v),
      (SELECT string_agg(timezone, ',') FROM organizations)
    )) AS w`;
    return rows[0]?.w ?? '';
  }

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
    scratch = await createScratchDatabase('derivation');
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
    otherLocationId = await t.location(owner);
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
  describe('the canonical School/Hifdh example (HRMS-SPEC case 1)', () => {
    it('AT20, AT21, AT21b, AT29: one clock-in — physical 7 h, unique 7 h, School 7 h + Hifdh 2 h; scheduled 7 h unique, 9 h attributed', async () => {
      const { m, date, auth, school, hif } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const dayR = await dayRow(m.id, date);
      expect(dayR.derivationState).toBe('FULL');
      expect(ms(dayR.physicalMs)).toBe(7 * H);
      expect(ms(dayR.netUniqueMs)).toBe(7 * H); // never 9 h
      expect(ms(dayR.uniqueScheduledMs)).toBe(7 * H);
      expect(ms(dayR.unscheduledMs)).toBe(0);
      expect(dayR.physicalMinutes).toBe(420);
      const s = await assignmentDay(m.id, date, m.a.school!);
      const h = await assignmentDay(m.id, date, m.a.hifdh!);
      expect([ms(s.attributedMs), ms(h.attributedMs)]).toEqual([7 * H, 2 * H]);
      expect([ms(s.attributedScheduledMs), ms(h.attributedScheduledMs)]).toEqual([7 * H, 2 * H]);
      expect(ms(s.attributedScheduledMs)! + ms(h.attributedScheduledMs)!).toBe(9 * H);
      expect([s.derivationState, h.derivationState]).toEqual(['FULL', 'FULL']);
      // The School allocation is cut where the overlap starts and ends; the overlap is AUTHORIZED
      // by the shared authorization (AT29); both allocations are kept.
      const allocs = await allocations(m.id);
      expect(
        allocs.map((a) => [
          a.occurrenceId === school.id ? 'S' : a.occurrenceId === hif.id ? 'H' : '?',
          new Date(a.startAt).toISOString(),
          new Date(a.endAt).toISOString(),
          a.overlapStatus,
          a.overlapAuthorizationIds,
        ]),
      ).toEqual([
        [
          'S',
          new Date(at(date, '08:30')).toISOString(),
          new Date(at(date, '11:00')).toISOString(),
          'NONE',
          [],
        ],
        [
          'S',
          new Date(at(date, '11:00')).toISOString(),
          new Date(at(date, '13:00')).toISOString(),
          'AUTHORIZED',
          [auth],
        ],
        [
          'H',
          new Date(at(date, '11:00')).toISOString(),
          new Date(at(date, '13:00')).toISOString(),
          'AUTHORIZED',
          [auth],
        ],
        [
          'S',
          new Date(at(date, '13:00')).toISOString(),
          new Date(at(date, '15:30')).toISOString(),
          'NONE',
          [],
        ],
      ]);
      expect(
        allocs.every((a) => a.role === 'ORIGINAL' && a.segmentFingerprint?.length === 32),
      ).toBe(true);
      // No unscheduled or overlap exception; the 7 h session took no unpaid break (REVIEW).
      const types = (await exceptions(m.id)).map((x) => x.type).sort();
      expect(types).toEqual(['REQUIRED_BREAK_NOT_TAKEN']);
      const req = await prisma.attendanceRecomputeRequest.findMany({ where: { personId: m.id } });
      expect(
        req.every(
          (r) => r.processedAt !== null && r.physicalProcessedGeneration === r.physicalGeneration,
        ),
      ).toBe(true);
    });

    it('AT16: an unpaid break under both policies is subtracted once — unique 6.5 h, School 6.5 h, Hifdh 1.5 h', async () => {
      const { m, date } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'), [
        [at(date, '12:00'), at(date, '12:30')],
      ]);
      await drain();
      const dayR = await dayRow(m.id, date);
      expect(ms(dayR.physicalMs)).toBe(7 * H);
      expect(ms(dayR.netUniqueMs)).toBe(6.5 * H);
      expect(ms(dayR.breakUnpaidMs)).toBe(30 * MIN);
      expect(ms(dayR.breakMixedMs)).toBe(0);
      expect(ms((await assignmentDay(m.id, date, m.a.school!)).attributedMs)).toBe(6.5 * H);
      expect(ms((await assignmentDay(m.id, date, m.a.hifdh!)).attributedMs)).toBe(1.5 * H);
      expect(ms((await assignmentDay(m.id, date, m.a.hifdh!)).unpaidBreakMs)).toBe(30 * MIN);
      // The required 30-minute unpaid break was taken: no exception (Owner clarification).
      expect(await exceptions(m.id, 'REQUIRED_BREAK_NOT_TAKEN')).toEqual([]);
      // Break evidence is unchanged.
      const b = await prisma.sessionBreak.findFirstOrThrow({ where: { personId: m.id } });
      expect([b.startAt.getTime(), b.endAt?.getTime()]).toEqual([
        at(date, '12:00'),
        at(date, '12:30'),
      ]);
    });

    it('AT79: a break paid under one allocation and unpaid under the other reduces only the unpaid attribution and not unique time; REQUIRED_BREAK_NOT_TAKEN (REVIEW)', async () => {
      const { m, date } = await schoolHifdh('hifdhPaid');
      await session(m.id, at(date, '08:30'), at(date, '15:30'), [
        [at(date, '12:00'), at(date, '12:30')],
      ]);
      await drain();
      const dayR = await dayRow(m.id, date);
      expect(ms(dayR.netUniqueMs)).toBe(7 * H);
      expect(ms(dayR.breakMixedMs)).toBe(30 * MIN);
      expect(ms(dayR.breakUnpaidMs)).toBe(0);
      expect(ms((await assignmentDay(m.id, date, m.a.school!)).attributedMs)).toBe(6.5 * H);
      const hp = await assignmentDay(m.id, date, m.a.hifdhPaid!);
      expect([ms(hp.attributedMs), ms(hp.paidBreakMs), ms(hp.unpaidBreakMs)]).toEqual([
        2 * H,
        30 * MIN,
        0,
      ]);
      const rb = await exceptions(m.id, 'REQUIRED_BREAK_NOT_TAKEN');
      expect(rb).toHaveLength(1);
      expect(rb[0]).toMatchObject({ severity: 'REVIEW', status: 'OPEN' });
      expect(rb[0]!.details).toMatchObject({
        meaning: 'REQUIRED_UNPAID_BREAK_NOT_SATISFIED',
        unpaidBreakMinutes: 0,
      });
    });
  });

  // =============================================================================================
  describe('breaks, unscheduled time and ambiguity', () => {
    it('AT15: a paid break is not subtracted; physical and net unique durations keep it; evidence kept', async () => {
      const m = await member(['hifdhPaid']);
      const date = nextDay();
      await duty(m.a.hifdhPaid!, date, '09:00', '12:00');
      await publish(programs.hifdhPaid, date);
      await session(m.id, at(date, '09:00'), at(date, '12:00'), [
        [at(date, '10:00'), at(date, '10:30')],
      ]);
      await drain();
      const dayR = await dayRow(m.id, date);
      expect([ms(dayR.physicalMs), ms(dayR.netUniqueMs), ms(dayR.breakPaidMs)]).toEqual([
        3 * H,
        3 * H,
        30 * MIN,
      ]);
      expect(ms((await assignmentDay(m.id, date, m.a.hifdhPaid!)).attributedMs)).toBe(3 * H);
    });

    it('AT14: time with no TIMED segment is UNSCHEDULED with an exception, no assignment and no occurrence; the declaration is stored, never applied', async () => {
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      moveTo(at(date, '09:00'));
      const who = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect(
        (await k.capture(who.interactionToken, 'CLOCK_IN', { declaredAssignmentId: m.a.school }))
          .status,
      ).toBe(201);
      moveTo(at(date, '10:00'));
      const who2 = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect((await k.capture(who2.interactionToken, 'CLOCK_OUT')).status).toBe(201);
      const occurrences = await prisma.shiftOccurrence.count();
      await drain();
      expect(await prisma.shiftOccurrence.count()).toBe(occurrences);
      const allocs = await allocations(m.id);
      expect(allocs).toHaveLength(1);
      expect(allocs[0]).toMatchObject({
        role: 'UNSCHEDULED',
        assignmentId: null,
        occurrenceId: null,
        ambiguous: false,
        declaredAssignmentId: m.a.school, // a hint for review only
      });
      const x = await exceptions(m.id, 'UNSCHEDULED_ATTENDANCE');
      expect(x).toHaveLength(1);
      expect(x[0]).toMatchObject({ severity: 'BLOCKS_APPROVAL', ownerProgramId: null });
      const dayR = await dayRow(m.id, date);
      expect([ms(dayR.unscheduledMs), ms(dayR.uniqueScheduledMs), ms(dayR.netUniqueMs)]).toEqual([
        H,
        0,
        H,
      ]);
      // The School assignment-day attributes nothing (the declaration is not applied).
      const sd = await prisma.attendanceDayAssignment.findMany({ where: { personId: m.id } });
      expect(sd.every((r) => Number(r.attributedMs ?? 0) === 0)).toBe(true);
    });

    it('P4-D15: with two TIMED assignments that could receive it, unscheduled time is AMBIGUOUS — never chosen', async () => {
      const m = await member(['school', 'hifdh']);
      const date = nextDay();
      await session(m.id, at(date, '16:00'), at(date, '17:00'));
      await drain();
      const allocs = await allocations(m.id);
      expect(allocs.map((a) => [a.role, a.ambiguous, a.assignmentId])).toEqual([
        ['UNSCHEDULED', true, null],
      ]);
      expect((await exceptions(m.id)).map((x) => x.type)).toEqual(['AMBIGUOUS_ALLOCATION']);
      expect(ms((await dayRow(m.id, date)).ambiguousMs)).toBe(H);
    });

    it('P4-D13: early arrival is unscheduled; grace periods classify late start and early departure (INFO) and never change durations', async () => {
      const m = await member(['graced']);
      const date = nextDay();
      await duty(m.a.graced!, date, '09:00', '12:00');
      await publish(programs.graced, date);
      // Early by 30 min; leaves 10 min early (beyond the 5-minute grace).
      await session(m.id, at(date, '08:30'), at(date, '11:50'));
      await drain();
      const allocs = await allocations(m.id);
      expect(allocs.map((a) => a.role)).toEqual(['UNSCHEDULED', 'ORIGINAL']);
      expect(ms((await assignmentDay(m.id, date, m.a.graced!)).attributedMs)).toBe(
        2 * H + 50 * MIN,
      );
      const types = (await exceptions(m.id)).map((x) => [x.type, x.severity]);
      expect(types).toContainEqual(['UNSCHEDULED_ATTENDANCE', 'BLOCKS_APPROVAL']);
      expect(types).toContainEqual(['EARLY_DEPARTURE', 'INFO']);
      expect(types.some(([t0]) => t0 === 'LATE_START')).toBe(false);
      // A late start: 09:10 > 09:00 + 5 min.
      const m2 = await member(['graced']);
      const date2 = nextDay();
      await duty(m2.a.graced!, date2, '09:00', '12:00');
      await publish(programs.graced, date2);
      await session(m2.id, at(date2, '09:10'), at(date2, '12:00'));
      await drain();
      expect((await exceptions(m2.id)).map((x) => [x.type, x.severity])).toEqual([
        ['LATE_START', 'INFO'],
      ]);
    });

    it('Q5: a break in unallocated time under an organization revision without a classification is UNCLASSIFIED — neither assumed unpaid nor deducted', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await session(m.id, at(date, '09:00'), at(date, '11:00'), [
        [at(date, '10:00'), at(date, '10:20')],
      ]);
      await drain();
      const dayR = await dayRow(m.id, date);
      expect([ms(dayR.netUniqueMs), ms(dayR.breakUnclassifiedMs), ms(dayR.breakUnpaidMs)]).toEqual([
        2 * H,
        20 * MIN,
        0,
      ]);
      const [a] = await allocations(m.id);
      expect([a!.role, ms(a!.unclassifiedBreakMs), ms(a!.unpaidBreakMs), ms(a!.netMs)]).toEqual([
        'UNSCHEDULED',
        20 * MIN,
        0,
        2 * H,
      ]);
      expect((await exceptions(m.id)).map((x) => x.type)).toEqual(['UNSCHEDULED_ATTENDANCE']);
    });
  });

  // =============================================================================================
  describe('published-only matching (AT27, AT28)', () => {
    it('AT27: a draft change to a duty changes no allocation until it is published', async () => {
      const m = await member(['school']);
      const date = nextDay();
      const occ = await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      // Draft: 09:00–15:00 (not published).
      const o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      await freshOwner();
      ok(
        await call(owner)('patch', `/schedules/occurrences/${occ.id}`, {
          version: o.version,
          localStartTime: '09:00',
          localEndTime: '15:00',
          reason: 'Synthetic draft re-time',
        }),
        200,
        (v) => v,
      );
      await session(m.id, at(date, '09:00'), at(date, '15:00'));
      await drain();
      expect(ms((await assignmentDay(m.id, date, m.a.school!)).attributedMs)).toBe(3 * H);
      expect(ms((await dayRow(m.id, date)).uniqueScheduledMs)).toBe(3 * H);
      expect(ms((await dayRow(m.id, date)).unscheduledMs)).toBe(3 * H);
    });

    it('AT28: ORIGINAL minus RELEASED for the holder, COVERAGE for the substitute, UNCOVERED never allocated, EXPLORING keeps the holder', async () => {
      const holder = await member(['school']);
      const sub = await member(['school']);
      const date = nextDay();
      const occ = await duty(holder.a.school!, date, '09:00', '15:00');
      const uncovered = await duty(holder.a.school!, nextDay(), '09:00', '12:00');
      const exploring = await duty(holder.a.school!, nextDay(), '09:00', '12:00');
      await publish(programs.school, date, addDays(date, 2));
      await freshOwner();
      // 11:00–13:00 released and covered by the substitute.
      const req = coverageRequirementSchema.parse(
        ok(
          await call(owner)('post', `/schedules/occurrences/${occ.id}/coverage-requirements`, {
            reasonCategory: 'ILLNESS',
            releaseState: 'RELEASED',
            localStartTime: '11:00',
            localEndTime: '13:00',
          }),
          201,
          (v) => v,
        ),
      );
      const cov = coverageAssignmentSchema.parse(
        ok(
          await call(owner)('post', `/schedules/coverage-requirements/${req.id}/assignments`, {
            substituteAssignmentId: sub.a.school,
            localStartTime: '11:00',
            localEndTime: '13:00',
            payArrangement: 'SEPARATELY_PAID',
          }),
          201,
          (v) => v,
        ),
      );
      // Released, nobody covering; and an EXPLORING request.
      ok(
        await call(owner)('post', `/schedules/occurrences/${uncovered.id}/coverage-requirements`, {
          reasonCategory: 'ILLNESS',
          releaseState: 'RELEASED',
        }),
        201,
        (v) => v,
      );
      ok(
        await call(owner)('post', `/schedules/occurrences/${exploring.id}/coverage-requirements`, {
          reasonCategory: 'ILLNESS',
          releaseState: 'EXPLORING',
        }),
        201,
        (v) => v,
      );
      await publish(programs.school, date, addDays(date, 2));
      await session(holder.id, at(date, '09:00'), at(date, '15:00'));
      await session(sub.id, at(date, '11:00'), at(date, '13:00'));
      await session(holder.id, at(addDays(date, 1), '09:00'), at(addDays(date, 1), '12:00'));
      await session(holder.id, at(addDays(date, 2), '09:00'), at(addDays(date, 2), '12:00'));
      await drain();
      const h = await allocations(holder.id);
      const onDate = (x: typeof h, dt: string) =>
        x
          .filter((a) => a.localDate.toISOString().slice(0, 10) === dt)
          .map((a) => [a.role, new Date(a.startAt).toISOString()]);
      expect(onDate(h, date)).toEqual([
        ['ORIGINAL', new Date(at(date, '09:00')).toISOString()],
        ['UNSCHEDULED', new Date(at(date, '11:00')).toISOString()],
        ['ORIGINAL', new Date(at(date, '13:00')).toISOString()],
      ]);
      const s = await allocations(sub.id);
      expect(s.map((a) => [a.role, a.assignmentId, a.coverageAssignmentId])).toEqual([
        ['COVERAGE', sub.a.school, cov.id],
      ]);
      expect(ms((await assignmentDay(sub.id, date, sub.a.school!)).attributedMs)).toBe(2 * H);
      // UNCOVERED: the holder's released interval is unscheduled for him and allocated to nobody.
      expect(onDate(h, addDays(date, 1)).map((x) => x[0])).toEqual(['UNSCHEDULED']);
      // EXPLORING never releases the holder.
      expect(onDate(h, addDays(date, 2)).map((x) => x[0])).toEqual(['ORIGINAL']);
      expect(
        ms((await assignmentDay(holder.id, date, holder.a.school!)).attributedScheduledMs),
      ).toBe(4 * H);
    });
  });

  // =============================================================================================
  describe('as-of overlap classification (Q2, AT30, AT74)', () => {
    it('AT74, AT30: an authorization revoked at 12:00 leaves the morning AUTHORIZED and the afternoon UNAUTHORIZED, with an exception per side; both allocations kept', async () => {
      const { m, date, auth } = await schoolHifdh();
      await revokeAt(auth, at(date, '12:00'));
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const allocs = (await allocations(m.id)).filter(
        (a) => a.startAt.getTime() >= at(date, '11:00') && a.endAt.getTime() <= at(date, '13:00'),
      );
      expect(
        allocs
          .map((a) => [
            a.assignmentId === m.a.school ? 'S' : 'H',
            new Date(a.startAt).toISOString(),
            a.overlapStatus,
          ])
          .sort((x, y) => (x[1]! + x[0]!).localeCompare(y[1]! + y[0]!)),
      ).toEqual(
        [
          ['H', new Date(at(date, '11:00')).toISOString(), 'AUTHORIZED'],
          ['S', new Date(at(date, '11:00')).toISOString(), 'AUTHORIZED'],
          ['H', new Date(at(date, '12:00')).toISOString(), 'UNAUTHORIZED'],
          ['S', new Date(at(date, '12:00')).toISOString(), 'UNAUTHORIZED'],
        ].sort((x, y) => (x[1]! + x[0]!).localeCompare(y[1]! + y[0]!)),
      );
      const x = await exceptions(m.id, 'UNAUTHORIZED_OVERLAP');
      expect(x).toHaveLength(2);
      expect(x.every((e) => e.severity === 'BLOCKS_APPROVAL')).toBe(true);
      expect(new Set(x.map((e) => e.ownerProgramId))).toEqual(
        new Set([programs.school, programs.hifdh]),
      );
      // Attribution is unchanged by the classification (allocations are kept, never removed).
      expect(ms((await assignmentDay(m.id, date, m.a.hifdh!)).attributedMs)).toBe(2 * H);
    });

    it('Q2: an authorization approved during the session authorizes only the later instants — never retroactively', async () => {
      const { m, date, auth } = await schoolHifdh();
      await revokeAt(auth, at(date, '08:00'));
      // A second authorization approved at 12:00 (inserted with that approval instant).
      const later = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
          program_a_id, program_b_id, kind, compatibility_statement, reason, approver_scope,
          approved_by_id, approved_at, status, version)
        SELECT ${later}::uuid, person_id, assignment_a_id, assignment_b_id, program_a_id, program_b_id,
          kind, compatibility_statement, reason, approver_scope, approved_by_id,
          ${new Date(at(date, '12:00'))}::timestamptz, 'ACTIVE', 1
        FROM overlap_authorizations WHERE id = ${auth}::uuid`;
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const h = (await allocations(m.id)).filter((a) => a.assignmentId === m.a.hifdh);
      expect(
        h.map((a) => [
          new Date(a.startAt).toISOString(),
          a.overlapStatus,
          a.overlapAuthorizationIds,
        ]),
      ).toEqual([
        [new Date(at(date, '11:00')).toISOString(), 'UNAUTHORIZED', []],
        [new Date(at(date, '12:00')).toISOString(), 'AUTHORIZED', [later]],
      ]);
    });

    it('the recalculation preview shares date-independent window reads only within one snapshot: same inputs as fresh reads', async () => {
      const { m, date, auth } = await schoolHifdh();
      await revokeAt(auth, at(date, '12:00'));
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000)
        .toISOString()
        .slice(0, 10);
      await prisma.$transaction(
        async (tx) => {
          const cache = await windowReadCache(tx);
          for (const d of [date, next, date]) {
            const shared = await loadWindow(tx, m.id, d, cache);
            expect(shared).toEqual(await loadWindow(tx, m.id, d));
            expect(shared.authorizations.length).toBeGreaterThan(0);
          }
          const keys = [...cache.reads.keys()].map((k) => k.replace(/:.*/, ''));
          expect(keys.sort()).toEqual([
            'assignments',
            'authorizations',
            'organization',
            'policyAssignments',
            'sessionRules',
          ]);
          expect(cache.reads.has(`assignments:${m.id}`)).toBe(true);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      // READ COMMITTED takes a new snapshot per statement: sharing reads there is refused.
      await expect(prisma.$transaction((tx) => windowReadCache(tx))).rejects.toThrow(
        /REPEATABLE READ/,
      );
    });

    it('the shared window reads are per Person: two Persons with different overlap authorizations in one snapshot', async () => {
      // A: authorized School/Hifdh overlap, valid all day. B: own authorization, revoked at noon.
      const a = await schoolHifdh();
      const b = await schoolHifdh();
      await revokeAt(b.auth, at(b.date, '12:00'));
      await session(a.m.id, at(a.date, '08:30'), at(a.date, '15:30'));
      await session(b.m.id, at(b.date, '08:30'), at(b.date, '15:30'));
      await drain();
      await prisma.$transaction(
        async (tx) => {
          const cache = await windowReadCache(tx);
          // Interleaved, as the preview's candidate loop does.
          for (const [p, d] of [
            [a.m.id, a.date],
            [b.m.id, b.date],
            [a.m.id, a.date],
            [b.m.id, b.date],
          ] as const) {
            const shared = await loadWindow(tx, p, d, cache);
            expect(shared).toEqual(await loadWindow(tx, p, d));
          }
          const sharedA = await loadWindow(tx, a.m.id, a.date, cache);
          const sharedB = await loadWindow(tx, b.m.id, b.date, cache);
          expect(sharedA.authorizations.map((x) => x.id)).toEqual([a.auth]);
          expect(sharedB.authorizations.map((x) => x.id)).toEqual([b.auth]);
          // B's authorization is revoked at noon; A's is not: a leak would carry the wrong one.
          expect(sharedA.authorizations[0]!.revokedAt).toBeNull();
          expect(sharedB.authorizations[0]!.revokedAt).toBe(at(b.date, '12:00'));
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
    });
  });

  // =============================================================================================
  describe('overnight and daylight saving (AT18, AT19)', () => {
    it('AT18: 22:00–06:00 belongs to its start date; allocations keep their segments’ dates', async () => {
      const m = await member(['school']);
      const date = nextDay();
      const next = addDays(date, 1);
      nextDay();
      await duty(m.a.school!, date, '22:00', '23:59');
      await duty(m.a.school!, next, '01:00', '06:00');
      await publish(programs.school, date, next);
      await session(m.id, at(date, '22:00'), at(next, '06:00'));
      await drain();
      const first = await dayRow(m.id, date);
      expect([first.sessionCount, ms(first.physicalMs)]).toEqual([1, 8 * H]);
      const allocs = await allocations(m.id);
      expect(
        allocs.map((a) => [
          a.role,
          a.ownerDate.toISOString().slice(0, 10),
          a.localDate.toISOString().slice(0, 10),
        ]),
      ).toEqual([
        ['ORIGINAL', date, date],
        ['UNSCHEDULED', date, date],
        ['ORIGINAL', date, next],
      ]);
      expect(ms((await assignmentDay(m.id, date, m.a.school!)).attributedMs)).toBe(H + 59 * MIN);
      expect(ms((await assignmentDay(m.id, next, m.a.school!)).attributedMs)).toBe(5 * H);
      const second = await dayRow(m.id, next);
      expect([second.sessionCount, ms(second.physicalMs), ms(second.uniqueScheduledMs)]).toEqual([
        0,
        0,
        5 * H,
      ]);
    });
  });

  // =============================================================================================
  describe('presence counts and exception supersession (Q4, Q10)', () => {
    it('Q4: a cause that disappears on re-derivation is SUPERSEDED with its reason and causal hash; the original is preserved; nothing else supersedes', async () => {
      // Two TIMED assignments: unscheduled time is AMBIGUOUS. One assignment is then cancelled
      // (a Phase 2 change), so the same interval has a single candidate on re-derivation.
      const m = await member(['school', 'hifdh']);
      const date = nextDay();
      await session(m.id, at(date, '09:00'), at(date, '10:00'));
      await drain();
      const [first] = await exceptions(m.id, 'AMBIGUOUS_ALLOCATION');
      expect(first).toMatchObject({
        status: 'OPEN',
        derivationOwnerDate: new Date(`${date}T00:00:00Z`),
      });
      await freshOwner();
      const a = await prisma.assignment.findUniqueOrThrow({ where: { id: m.a.hifdh! } });
      ok(
        await call(owner)(
          'post',
          `/assignments/${m.a.hifdh}/cancel`,
          { version: a.version, reason: 'Synthetic cancel' },
          randomUUID(),
        ),
        200,
        (v) => v,
      );
      // New evidence of the same day re-derives it (the 4.5B assignment trigger is not in this batch).
      await session(m.id, at(date, '11:00'), at(date, '11:30'));
      await drain();
      const old = (await exceptions(m.id, 'AMBIGUOUS_ALLOCATION')).find((x) => x.id === first!.id)!;
      expect(old).toMatchObject({
        status: 'SUPERSEDED',
        supersededReason: 'CAUSE_NO_LONGER_DERIVED',
      });
      expect(old.details).toEqual(first!.details);
      expect(old.dedupeKey).toBe(first!.dedupeKey);
      expect(Buffer.from(old.supersededDerivationHash!)).toEqual(
        Buffer.from((await dayRow(m.id, date)).derivationHash!),
      );
      const now = await exceptions(m.id, 'UNSCHEDULED_ATTENDANCE');
      expect(now.map((x) => x.status)).toEqual(['OPEN', 'OPEN']); // 09:00–10:00 and 11:00–11:30
      // Outside the derivation nothing may supersede, and capture-time exceptions never are.
      await expect(
        prisma.$executeRaw`UPDATE attendance_exceptions SET status = 'SUPERSEDED', superseded_at = now(), superseded_reason = 'CAUSE_NO_LONGER_DERIVED' WHERE id = ${now[0]!.id}::uuid`,
      ).rejects.toThrow(/only the derivation supersedes/);
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('iok.attendance_derivation', 'on', true)`;
          await tx.$executeRaw`
            INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, session_id, dedupe_key, details, created_at, updated_at)
            SELECT ${randomUUID()}::uuid, person_id, local_date, 'MISSING_CLOCK_OUT', 'BLOCKS_APPROVAL', id, ${'X:' + randomUUID()}, '{}', now(), now()
            FROM timed_sessions WHERE person_id = ${m.id}::uuid LIMIT 1`;
          await tx.$executeRaw`UPDATE attendance_exceptions SET status = 'SUPERSEDED', superseded_at = now(), superseded_reason = 'CAUSE_NO_LONGER_DERIVED' WHERE person_id = ${m.id}::uuid AND type = 'MISSING_CLOCK_OUT'`;
        }),
      ).rejects.toThrow(/cannot be superseded by derivation/);
    });

    it('Q10: expected, CONFIRMED and FLAGGED presence counts are separate; PRESENCE adds no scheduled or worked time', async () => {
      const m = await member(['masjid'], { pin: true });
      const date = nextDay();
      const onTime = await duty(m.a.masjid!, date, '13:00', '13:20');
      const early = await duty(m.a.masjid!, date, '18:00', '18:20');
      await duty(m.a.masjid!, date, '20:00', '20:20');
      await publish(programs.masjid, date);
      moveTo(at(date, '13:05'));
      const confirm = async (occurrenceId: string) => {
        const who = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
          kioskIdentifyResponseSchema.parse(v),
        );
        return k.capture(who.interactionToken, 'PRESENCE_CONFIRM', { occurrenceId });
      };
      expect((await confirm(onTime.id)).status).toBe(201);
      expect((await confirm(early.id)).status).toBe(201); // hours early: FLAGGED (R-4.4-2)
      await drain();
      const dayR = await dayRow(m.id, date);
      expect([
        dayR.presenceExpectedCount,
        dayR.presenceConfirmedCount,
        dayR.presenceFlaggedCount,
      ]).toEqual([3, 1, 1]);
      expect([ms(dayR.uniqueScheduledMs), ms(dayR.netUniqueMs), ms(dayR.physicalMs)]).toEqual([
        0, 0, 0,
      ]);
      const ad = await assignmentDay(m.id, date, m.a.masjid!);
      expect([
        ad.presenceExpectedCount,
        ad.presenceConfirmedCount,
        ad.presenceFlaggedCount,
        ms(ad.attributedScheduledMs),
      ]).toEqual([3, 1, 1, 0]);
    });

    it('Q4: PRESENCE_NOT_CONFIRMED is superseded only by a published cancellation or release — a re-timed responsibility keeps it OPEN', async () => {
      // Detection raises the prompt after a window closes, when Phase 3 no longer allows ordinary
      // edits of the started duty; to exercise the supersession predicate itself, the prompts are
      // fixtures raised for not-yet-started duties (synthetic), which can still be changed.
      const m = await member(['masjid']);
      const date = nextDay();
      nextDay();
      const cancelled = await duty(m.a.masjid!, date, '13:00', '13:20');
      const retimed = await duty(m.a.masjid!, date, '15:00', '15:20');
      await publish(programs.masjid, date);
      for (const occ of [cancelled, retimed]) {
        await prisma.$executeRaw`
          INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, occurrence_id,
            dedupe_key, details, created_at, updated_at)
          VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${date}::date, 'PRESENCE_NOT_CONFIRMED', 'REVIEW',
            ${occ.id}::uuid, ${'PRESENCE_NOT_CONFIRMED:fixture:' + occ.id}, '{"role":"ORIGINAL"}',
            ${clock.now()}::timestamptz, ${clock.now()}::timestamptz)`;
      }
      await freshOwner();
      const c = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: cancelled.id } });
      ok(
        await call(owner)('post', `/schedules/occurrences/${cancelled.id}/cancel`, {
          version: c.version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic cancellation',
        }),
        200,
        (v) => v,
      );
      const r = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: retimed.id } });
      ok(
        await call(owner)('patch', `/schedules/occurrences/${retimed.id}`, {
          version: r.version,
          localStartTime: '15:30',
          localEndTime: '15:50',
          reason: 'Synthetic re-time',
        }),
        200,
        (v) => v,
      );
      await publish(programs.masjid, date);
      // The 4.5B publication trigger is not in this batch: the test writes the request it will.
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${date}::date, 'PUBLICATION', ${clock.now()}::timestamptz)`;
      await drain();
      const x = await exceptions(m.id, 'PRESENCE_NOT_CONFIRMED');
      const byOcc = new Map(x.map((e) => [e.occurrenceId, e]));
      expect(byOcc.get(cancelled.id)).toMatchObject({
        status: 'SUPERSEDED',
        supersededReason: 'PUBLISHED_CANCELLATION',
      });
      expect(byOcc.get(retimed.id)).toMatchObject({ status: 'OPEN', supersededReason: null });
    });
  });

  // =============================================================================================
  describe('reproducibility, location and the queue (AT59, AT76)', () => {
    it('re-deriving unchanged inputs gives byte-identical hashes; evidence outside an assignment’s windows changes only the Person-day hash (clipping)', async () => {
      const { m, date } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      await drain();
      const snapshot = async () => ({
        day: Buffer.from((await dayRow(m.id, date)).derivationHash!).toString('hex'),
        school: Buffer.from(
          (await assignmentDay(m.id, date, m.a.school!)).derivationHash!,
        ).toString('hex'),
        hifdh: Buffer.from((await assignmentDay(m.id, date, m.a.hifdh!)).derivationHash!).toString(
          'hex',
        ),
      });
      const before = await snapshot();
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${m.id}::uuid FOR NO KEY UPDATE`;
        await deriveAndStore(tx, m.id, date, clock.now(), [date]);
      });
      expect(await snapshot()).toEqual(before);
      // A later unscheduled session the same day: a material change of the Person-day only.
      await session(m.id, at(date, '17:00'), at(date, '17:30'));
      await drain();
      const after = await snapshot();
      expect(after.day).not.toBe(before.day);
      expect([after.school, after.hifdh]).toEqual([before.school, before.hifdh]);
    });

    it('AT59: a kiosk location different from the duty’s work location raises LOCATION_MISMATCH (INFO) only', async () => {
      await freshOwner();
      ok(
        await call(owner)(
          'post',
          `/organization/programs/${programs.school}/work-locations`,
          { workLocationId: otherLocationId, startDate: d(-60) },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '12:00', { workLocationId: otherLocationId });
      await publish(programs.school, date);
      moveTo(at(date, '09:00'));
      const who = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect((await k.capture(who.interactionToken, 'CLOCK_IN')).status).toBe(201);
      moveTo(at(date, '12:00'));
      const who2 = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect((await k.capture(who2.interactionToken, 'CLOCK_OUT')).status).toBe(201);
      await drain();
      const x = await exceptions(m.id, 'LOCATION_MISMATCH');
      // The clock-in fell inside the duty (the clock-out, a few milliseconds after its end, did not).
      expect(x.map((e) => [e.severity, e.ownerProgramId])).toEqual([['INFO', programs.school]]);
      expect(ms((await assignmentDay(m.id, date, m.a.school!)).attributedMs)).toBeGreaterThan(0);
    });

    it('AT76: a transient failure keeps the physical projection (physical-only fallback), acknowledges nothing fully, and the retry derives FULL', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      await session(m.id, at(date, '09:00'), at(date, '12:00'));
      const original = jobs.recompute.processOne.bind(jobs.recompute);
      const spy = (jobs.recompute.processOne = (item, hooks) =>
        original(item, {
          ...hooks,
          beforeAcknowledge: () =>
            Promise.reject(Object.assign(new Error('boom'), { code: 'P2034' })),
        }));
      void spy;
      await jobs.recompute.run();
      jobs.recompute.processOne = original;
      const req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { personId: m.id },
      });
      expect(req).toMatchObject({
        processedAt: null,
        physicalAttempts: 1,
        physicalLastError: 'E_P2034',
      });
      expect(req.physicalProcessedGeneration).toBe(req.physicalGeneration);
      const fallback = await dayRow(m.id, date);
      expect(fallback).toMatchObject({
        derivationState: 'PHYSICAL_ONLY',
        physicalMinutes: 180,
        netUniqueMs: null,
      });
      expect(await allocations(m.id)).toEqual([]);
      clock.advance(5 * MIN);
      await drain();
      const done = await dayRow(m.id, date);
      expect(done.derivationState).toBe('FULL');
      expect(ms(done.netUniqueMs)).toBe(3 * H);
      expect(
        (await prisma.attendanceRecomputeRequest.findFirstOrThrow({ where: { personId: m.id } }))
          .processedAt,
      ).not.toBeNull();
    });

    it('Q11: an OPEN session makes the day PROVISIONAL from the closed evidence only — never a FULL figure', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '17:00');
      await publish(programs.school, date);
      moveTo(at(date, '14:00'));
      await manual(m.id, 'CLOCK_IN', at(date, '09:00'));
      await manual(m.id, 'CLOCK_OUT', at(date, '11:00'));
      await manual(m.id, 'CLOCK_IN', at(date, '12:00'));
      await drain();
      const dayR = await dayRow(m.id, date);
      expect([dayR.derivationState, ms(dayR.physicalMs), dayR.openSession]).toEqual([
        'PROVISIONAL',
        2 * H,
        true,
      ]);
      expect((await assignmentDay(m.id, date, m.a.school!)).derivationState).toBe('PROVISIONAL');
      // Late start / early departure are not judged while a session of the duty is open.
      expect(await exceptions(m.id, 'EARLY_DEPARTURE')).toEqual([]);
    });
  });

  // =============================================================================================
  // Batch 4.5B-1 (OPEN-DECISIONS §0j): durable recompute triggers, the attendance-evidence
  // publication warning (P4-D20 option B, W2) and the informational impact counts.
  // =============================================================================================
  describe('Batch 4.5B-1: recompute triggers, publication warning and impact counts', () => {
    const requestsOf = (personId: string) =>
      prisma.attendanceRecomputeRequest.findMany({
        where: { personId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    const pendingOf = async (personId: string) =>
      (await requestsOf(personId)).filter((r) => r.processedAt === null);
    const dateOf = (r: { localDate: Date }) => r.localDate.toISOString().slice(0, 10);
    async function clockIn(m: Member) {
      const who = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect((await k.capture(who.interactionToken, 'CLOCK_IN')).status).toBe(201);
    }
    async function clockOut(m: Member) {
      const who = ok(await k.identify(m.cred!.number, m.cred!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect((await k.capture(who.interactionToken, 'CLOCK_OUT')).status).toBe(201);
    }
    async function edit(occurrenceId: string, body: Record<string, unknown>) {
      await freshOwner();
      const occ = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
      ok(
        await call(owner)('patch', `/schedules/occurrences/${occurrenceId}`, {
          version: occ.version,
          reason: 'Synthetic change',
          ...body,
        }),
        200,
        (v) => v,
      );
    }
    async function previewOf(programId: string, date: string) {
      await freshOwner();
      return ok(
        await call(owner)(
          'get',
          `/schedules/publications/preview?programId=${programId}&from=${date}&to=${date}`,
        ),
        200,
        (v) =>
          v as {
            previewToken: string;
            warnings: { code: string; subjectIds: string[] }[];
          },
      );
    }
    const attendanceWarning = (p: { warnings: { code: string; subjectIds: string[] }[] }) =>
      p.warnings.find((w) => w.code === 'ATTENDANCE_EVIDENCE_AFFECTED') ?? null;
    async function sendPublication(
      programId: string,
      date: string,
      token: string,
      acknowledge: string[],
    ) {
      await freshOwner();
      return call(owner)(
        'post',
        '/schedules/publications',
        { programId, from: date, to: date, previewToken: token, acknowledgeWarnings: acknowledge },
        randomUUID(),
      );
    }
    const UND = 'UNDELIVERABLE_RECIPIENTS';
    const EVID = 'ATTENDANCE_EVIDENCE_AFFECTED';
    /** A school member clocked in early (08:50) for a 09:00–12:00 duty: open, unstarted duty. */
    async function arrivedEarly() {
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      const occ = await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      moveTo(at(date, '08:50'));
      await clockIn(m);
      await drain();
      return { m, date, occ };
    }

    it('AT60: a material re-time of a duty with evidence needs the acknowledgement; afterwards the processed day is re-derived', async () => {
      const { m, date, occ } = await arrivedEarly();
      // The day was processed (PROVISIONAL: the session is open); nothing is pending.
      expect(await pendingOf(m.id)).toEqual([]);
      await edit(occ.id, { localStartTime: '09:30', localEndTime: '12:00' });
      const p = await previewOf(programs.school, date);
      // Subjects are occurrence ids only (no Person, time or name).
      expect(attendanceWarning(p)).toEqual({ code: EVID, subjectIds: [occ.id] });
      const refused = await sendPublication(programs.school, date, p.previewToken, [UND]);
      expect([refused.status, (refused.body as { code?: string }).code]).toEqual([
        409,
        'WARNINGS_UNACKNOWLEDGED',
      ]);
      // Nothing was published or requested.
      expect(await pendingOf(m.id)).toEqual([]);
      expect(
        (await sendPublication(programs.school, date, p.previewToken, [UND, EVID, EVID])).status,
      ).toBe(201);
      // The durable request, written by the publication (the evidence is preserved).
      const pending = await pendingOf(m.id);
      expect(pending.map((r) => [dateOf(r), r.reason])).toEqual([[date, 'PUBLICATION']]);
      moveTo(at(date, '12:00'));
      await clockOut(m);
      await drain();
      const school = (await allocations(m.id)).filter((a) => a.assignmentId === m.a.school);
      expect(school.map((a) => [a.startAt.getTime(), a.endAt.getTime()])).toEqual([
        [at(date, '09:30'), at(date, '12:00')],
      ]);
      expect((await dayRow(m.id, date)).derivationState).toBe('FULL');
    });

    it('a cosmetic label change raises no warning and enqueues nothing; the hash is unchanged', async () => {
      const { m, date, occ } = await arrivedEarly();
      await edit(occ.id, { label: 'Synthetic relabelled duty' });
      const p = await previewOf(programs.school, date);
      expect(attendanceWarning(p)).toBeNull();
      expect((await sendPublication(programs.school, date, p.previewToken, [UND])).status).toBe(
        201,
      );
      expect(await pendingOf(m.id)).toEqual([]);
    });

    it('a cancellation with evidence warns; after publication the time becomes unscheduled', async () => {
      const { m, date, occ } = await arrivedEarly();
      await freshOwner();
      ok(
        await call(owner)('post', `/schedules/occurrences/${occ.id}/cancel`, {
          version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } }))
            .version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic cancellation',
        }),
        200,
        (v) => v,
      );
      const p = await previewOf(programs.school, date);
      expect(attendanceWarning(p)).toEqual({ code: EVID, subjectIds: [occ.id] });
      expect(
        (await sendPublication(programs.school, date, p.previewToken, [UND, EVID])).status,
      ).toBe(201);
      expect((await pendingOf(m.id)).map(dateOf)).toEqual([date]);
      moveTo(at(date, '10:00'));
      await clockOut(m);
      await drain();
      expect((await allocations(m.id)).map((a) => a.role)).toEqual(['UNSCHEDULED']);
    });

    it('a coverage-only change (AT75) warns and re-derives both the holder and the substitute', async () => {
      const m = await member(['school'], { pin: true });
      const sub = await member(['school'], { pin: true });
      const date = nextDay();
      const occ = await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      moveTo(at(date, '08:50'));
      await clockIn(m);
      await clockIn(sub);
      await drain();
      const before = (await dayRow(m.id, date)).derivationHash;
      await freshOwner();
      const req = coverageRequirementSchema.parse(
        ok(
          await call(owner)('post', `/schedules/occurrences/${occ.id}/coverage-requirements`, {
            reasonCategory: 'ILLNESS',
            releaseState: 'RELEASED',
            localStartTime: '10:00',
            localEndTime: '12:00',
          }),
          201,
          (v) => v,
        ),
      );
      ok(
        await call(owner)('post', `/schedules/coverage-requirements/${req.id}/assignments`, {
          substituteAssignmentId: sub.a.school,
          localStartTime: '10:00',
          localEndTime: '12:00',
          payArrangement: 'SEPARATELY_PAID',
        }),
        201,
        (v) => coverageAssignmentSchema.parse(v),
      );
      const p = await previewOf(programs.school, date);
      expect(attendanceWarning(p)).toEqual({ code: EVID, subjectIds: [occ.id] });
      expect(
        (await sendPublication(programs.school, date, p.previewToken, [UND, EVID])).status,
      ).toBe(201);
      expect((await pendingOf(m.id)).map(dateOf)).toEqual([date]);
      expect((await pendingOf(sub.id)).map(dateOf)).toEqual([date]);
      moveTo(at(date, '12:00'));
      await clockOut(m);
      await clockOut(sub);
      await drain();
      expect((await dayRow(m.id, date)).derivationHash).not.toEqual(before);
      const subAlloc = (await allocations(sub.id)).filter((a) => a.role === 'COVERAGE');
      expect(subAlloc.map((a) => [a.startAt.getTime(), a.endAt.getTime()])).toEqual([
        [at(date, '10:00'), at(date, '12:00')],
      ]);
    });

    it('W2: evidence recorded after the preview gives WARNINGS_UNACKNOWLEDGED; another change after it stays PUBLICATION_PREVIEW_STALE', async () => {
      // New evidence only.
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      const occ = await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      await edit(occ.id, { localStartTime: '09:15', localEndTime: '12:00' });
      const p = await previewOf(programs.school, date);
      expect(attendanceWarning(p)).toBeNull();
      moveTo(at(date, '08:50'));
      await clockIn(m);
      const r = await sendPublication(programs.school, date, p.previewToken, [UND, EVID]);
      expect([r.status, (r.body as { code?: string }).code]).toEqual([
        409,
        'WARNINGS_UNACKNOWLEDGED',
      ]);
      expect((r.body as { publicationWarnings?: unknown }).publicationWarnings).toEqual([
        { code: EVID, subjectIds: [occ.id] },
      ]);
      // An unrelated change after the preview (another duty edited): stale, as before.
      const other = await duty(m.a.school!, date, '13:00', '14:00');
      const p2 = await previewOf(programs.school, date);
      await edit(other.id, { localStartTime: '13:30', localEndTime: '14:00' });
      const r2 = await sendPublication(programs.school, date, p2.previewToken, [UND, EVID]);
      expect([r2.status, (r2.body as { code?: string }).code]).toEqual([
        409,
        'PUBLICATION_PREVIEW_STALE',
      ]);
      // Neither published anything.
      const occRow = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      expect(occRow.publishedRevision).not.toBe(occRow.revision);
    });

    it('a discard of a pending change enqueues nothing (no material published change)', async () => {
      const { m, occ } = await arrivedEarly();
      await edit(occ.id, { localStartTime: '09:30', localEndTime: '12:00' });
      await freshOwner();
      const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
      ok(
        await call(owner)('post', `/schedules/occurrences/${occ.id}/discard-change`, {
          version: row.version,
        }),
        200,
        (v) => v,
      );
      expect(await pendingOf(m.id)).toEqual([]);
    });

    it('an overnight session: re-timing the next-day duty requests the owner date (the day before)', async () => {
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      const next = addDays(date, 1);
      nextDay();
      const occ = await duty(m.a.school!, next, '01:00', '03:00');
      await publish(programs.school, next);
      // An open overnight session (owned by `date`) running into the next-day duty.
      moveTo(at(date, '22:00'));
      await clockIn(m);
      await drain();
      moveTo(at(next, '00:40'));
      await edit(occ.id, { localStartTime: '00:50', localEndTime: '03:00' });
      const p = await previewOf(programs.school, next);
      expect(attendanceWarning(p)).toEqual({ code: EVID, subjectIds: [occ.id] });
      expect(
        (await sendPublication(programs.school, next, p.previewToken, [UND, EVID])).status,
      ).toBe(201);
      expect((await pendingOf(m.id)).map(dateOf)).toContain(date);
    });

    it('AT61: the impact preview counts affected attendance days (no identities); Move counts too', async () => {
      const m = await member(['school', 'hifdh'], { pin: true });
      const date = nextDay();
      await duty(m.a.school!, date, '09:00', '12:00');
      await publish(programs.school, date);
      await session(m.id, at(date, '09:00'), at(date, '12:00'));
      // A date far from every derived window (no evidence or projection on it).
      nextDay();
      nextDay();
      nextDay();
      const later = nextDay();
      await duty(m.a.school!, later, '09:00', '12:00');
      await publish(programs.school, later);
      await drain();
      await freshOwner();
      const preview = ok(
        await call(owner)(
          'get',
          `/assignments/${m.a.school}/schedule-impact?change=END&date=${addDays(date, -1)}`,
        ),
        200,
        (v) => v as { counts: { attendanceDaysAffected: number } },
      );
      // The evidence day (and its derived neighbours) would be recomputed; no Person ids.
      expect(preview.counts.attendanceDaysAffected).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(preview.counts)).not.toContain(m.id);
      const mp = ok(
        await call(owner)(
          'get',
          `/schedules/assignments/${m.a.school}/move-future-duties/preview?toAssignmentId=${m.a.hifdh}&fromDate=${later}`,
        ),
        200,
        (v) => v as { attendanceDaysAffected: number },
      );
      expect(mp.attendanceDaysAffected).toBe(0);
    });

    it('AT74/Q5: an approval takes effect at the application clock after the Person lock, never retroactively; the creation and revocation enqueue the day', async () => {
      const m = await member(['school', 'hifdh'], { pin: true });
      const date = nextDay();
      // A first authorization lets the overlap be published; it is revoked at 10:00.
      const first = await authorize(m, m.a.school!, m.a.hifdh!);
      await duty(m.a.school!, date, '08:30', '15:30');
      await duty(m.a.hifdh!, date, '11:00', '13:00');
      await publish(programs.school, date);
      await publish(programs.hifdh, date);
      moveTo(at(date, '08:30'));
      await clockIn(m);
      await drain();
      moveTo(at(date, '10:00'));
      await freshOwner();
      const firstRow = await prisma.overlapAuthorization.findUniqueOrThrow({
        where: { id: first },
      });
      ok(
        await call(owner)('post', `/schedules/overlap-authorizations/${first}/revoke`, {
          version: firstRow.version,
          reason: 'Synthetic revocation',
        }),
        200,
        (v) => v,
      );
      expect((await pendingOf(m.id)).map((r) => [dateOf(r), r.reason])).toContainEqual([
        date,
        'OVERLAP_REVOKED',
      ]);
      await drain();
      // Approved again at 12:00 while the session is open: 11:00–12:00 stays UNAUTHORIZED.
      moveTo(at(date, '12:00'));
      const id = await authorize(m, m.a.school!, m.a.hifdh!);
      const row = await prisma.overlapAuthorization.findUniqueOrThrow({ where: { id } });
      expect(row.approvedAt.getTime()).toBeGreaterThanOrEqual(at(date, '12:00'));
      expect(row.approvedAt.getTime()).toBeLessThan(at(date, '12:01'));
      expect((await pendingOf(m.id)).map((r) => [dateOf(r), r.reason])).toContainEqual([
        date,
        'OVERLAP_AUTHORIZED',
      ]);
      moveTo(at(date, '15:30'));
      await clockOut(m);
      await drain();
      const h = (await allocations(m.id)).filter((a) => a.assignmentId === m.a.hifdh);
      expect(h.map((a) => [a.startAt.getTime(), a.overlapStatus])).toEqual([
        [at(date, '11:00'), 'UNAUTHORIZED'],
        [row.approvedAt.getTime(), 'AUTHORIZED'],
      ]);
      // A later revocation (after the session) changes nothing earlier (Q2).
      moveTo(at(date, '16:00'));
      await freshOwner();
      ok(
        await call(owner)('post', `/schedules/overlap-authorizations/${id}/revoke`, {
          version: row.version,
          reason: 'Synthetic revocation',
        }),
        200,
        (v) => v,
      );
      await drain();
      const h2 = (await allocations(m.id)).filter((a) => a.assignmentId === m.a.hifdh);
      expect(h2.map((a) => a.overlapStatus)).toEqual(['UNAUTHORIZED', 'AUTHORIZED']);
    });

    it('AT31 (Q7): an assignment end moved back over processed evidence re-derives those days; a backdated assignment does too', async () => {
      const m = await member(['school']);
      const date = nextDay();
      // Unscheduled evidence (no duty): the assignment is a candidate for it (P4-D15).
      await session(m.id, at(date, '09:00'), at(date, '12:00'));
      await drain();
      expect(await pendingOf(m.id)).toEqual([]);
      // Ending the assignment the day before the evidence, after the fact (Q7: current dates).
      await freshOwner();
      const a = await prisma.assignment.findUniqueOrThrow({ where: { id: m.a.school! } });
      const endBody = {
        version: a.version,
        endDate: addDays(date, -1),
        endReasonCategory: 'COMPLETED',
        reason: 'Synthetic end',
      };
      const first = await call(owner)('post', `/assignments/${a.id}/end`, endBody);
      const token = (first.body as { scheduleImpact?: { impactToken?: string } }).scheduleImpact
        ?.impactToken;
      const res = token
        ? await call(owner)(
            'post',
            `/assignments/${a.id}/end`,
            {
              ...endBody,
              scheduleResolution: {
                impactToken: token,
                uncovered: { action: 'CANCEL' },
                acknowledgeWarnings: [UND],
              },
            },
            randomUUID(),
          )
        : first;
      expect(res.status).toBe(200);
      expect((await pendingOf(m.id)).map((r) => [dateOf(r), r.reason])).toContainEqual([
        date,
        'ASSIGNMENT_CHANGED',
      ]);
      await drain();
      expect(await pendingOf(m.id)).toEqual([]);
      expect((await allocations(m.id)).map((x) => x.role)).toEqual(['UNSCHEDULED']);
      // A backdated new assignment far from the evidence requests nothing; one covering the
      // evidence day requests it again (it is a new candidate for the unscheduled time).
      const eng = a.engagementId;
      await t.assignment(owner, eng, {
        positionId: position,
        programId: programs.hifdh,
        startDate: addDays(date, -40),
        endDate: addDays(date, -35),
      });
      expect(await pendingOf(m.id)).toEqual([]);
      await t.assignment(owner, eng, {
        positionId: position,
        programId: programs.hifdh,
        startDate: addDays(date, -1),
      });
      const after = (await pendingOf(m.id)).map((r) => [dateOf(r), r.reason]);
      expect(after).toContainEqual([date, 'ASSIGNMENT_CHANGED']);
      expect(new Set(after.map((x) => x[1]))).toEqual(new Set(['ASSIGNMENT_CHANGED']));
    });

    it('M3 (Owner option A): the derivation uses the PUBLISHED slot management — a draft, a reverted draft and a later publication', async () => {
      const m = await member(['school', 'hifdh']);
      const date = nextDay();
      // A published, PROGRAM-managed School slot held by the member and an overlapping Hifdh
      // duty; the overlap is authorized at PROGRAM scope (valid only for program-managed slots).
      const cell = (management: 'PROGRAM' | 'ORGANIZATION') => ({
        programId: programs.school,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:dhuhr',
            localStartTime: '09:00',
            localEndTime: '10:00',
            holders: [{ assignmentId: m.a.school }],
            management,
          },
        ],
      });
      await freshOwner();
      await t.save(owner, cell('PROGRAM'));
      await duty(m.a.hifdh!, date, '09:30', '10:00');
      const [lo, hi] = [m.a.school!, m.a.hifdh!].sort();
      const program = (id: string) => (id === m.a.school ? programs.school : programs.hifdh);
      await prisma.$executeRaw`
        INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
          program_a_id, program_b_id, kind, compatibility_statement, reason, approver_scope,
          approved_by_id, approved_at)
        VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${lo}::uuid, ${hi}::uuid,
                ${program(lo!)}::uuid, ${program(hi!)}::uuid, 'STANDING',
                'Synthetic: compatible duties.', 'Synthetic program-scope approval', 'PROGRAM',
                ${owner.user.id}::uuid, ${new Date(at(date, '00:00') - 86_400_000)}::timestamptz)`;
      await publish(programs.school, date);
      await publish(programs.hifdh, date);
      const slot = await prisma.responsibilitySlot.findFirstOrThrow({
        where: { programId: programs.school, localDate: new Date(`${date}T00:00:00Z`) },
      });
      expect(slot.management).toBe('PROGRAM');
      // Before the slot starts, a DRAFT reclassifies it as organization-managed (never
      // published). Saving a draft enqueues nothing.
      await t.save(owner, cell('ORGANIZATION'));
      const draft = await prisma.responsibilitySlot.findUniqueOrThrow({ where: { id: slot.id } });
      expect([draft.management, draft.publishedRevision === draft.revision]).toEqual([
        'ORGANIZATION',
        false,
      ]);
      expect(await prisma.attendanceRecomputeRequest.count({ where: { personId: m.id } })).toBe(0);
      // The duties happen while the draft is pending.
      await session(m.id, at(date, '09:00'), at(date, '10:00'));
      await drain();
      // Published state only: the slot is PROGRAM-managed for attendance, so the program-scope
      // authorization holds. (The working value would make the overlap UNAUTHORIZED.)
      const hifdh = () =>
        allocations(m.id).then((rows) => rows.filter((a) => a.assignmentId === m.a.hifdh));
      expect((await hifdh()).map((a) => a.overlapStatus)).toEqual(['AUTHORIZED']);
      const derived = (await dayRow(m.id, date)).derivationHash;
      // Re-deriving while the draft is still pending reproduces the same result and hash.
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        VALUES (${randomUUID()}::uuid, ${m.id}::uuid, ${date}::date, 'RECALCULATION', now())`;
      await drain();
      expect((await hifdh()).map((a) => a.overlapStatus)).toEqual(['AUTHORIZED']);
      expect((await dayRow(m.id, date)).derivationHash).toEqual(derived);
      // The published revision is what counts: its recorded management is still PROGRAM.
      const published = await prisma.responsibilitySlotRevision.findUniqueOrThrow({
        where: { slotId_revision: { slotId: slot.id, revision: draft.publishedRevision! } },
      });
      expect(published.management).toBe('PROGRAM');
    });

    it('M3 (Owner option A): published slot state through draft, publication and a later contrary draft — inputs, watermark and the publication request', async () => {
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      const body = (management: 'PROGRAM' | 'ORGANIZATION') => ({
        programId: programs.school,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:asr',
            localStartTime: '15:00',
            localEndTime: '16:00',
            holders: [{ assignmentId: m.a.school }],
            management,
          },
        ],
      });
      await freshOwner();
      await t.save(owner, body('PROGRAM'));
      await publish(programs.school, date);
      const slot = await prisma.responsibilitySlot.findFirstOrThrow({
        where: {
          programId: programs.school,
          localDate: new Date(`${date}T00:00:00Z`),
          seriesKey: 'salah:asr',
        },
      });
      const probe = () =>
        prisma.$transaction(async (tx) => ({
          org: (await loadWindow(tx, m.id, date)).orgManagedSlots.has(slot.id),
          watermark: await inputWatermark(tx, m.id, date),
        }));
      const published = await probe();
      expect(published.org).toBe(false);
      // A draft reclassification changes neither the inputs nor the watermark.
      await t.save(owner, body('ORGANIZATION'));
      expect(await probe()).toEqual(published);
      // Reverting the draft (the draft is discarded by saving the published value back).
      await t.save(owner, body('PROGRAM'));
      expect(await probe()).toEqual(published);
      // Publishing the reclassification changes both, and enqueues the evidence-bearing day:
      // an early clock-in (open session) overlaps the slot duty.
      await t.save(owner, body('ORGANIZATION'));
      moveTo(at(date, '14:50'));
      await clockIn(m);
      await drain();
      await publish(programs.school, date);
      const after = await probe();
      expect(after.org).toBe(true);
      expect(after.watermark).not.toEqual(published.watermark);
      expect((await pendingOf(m.id)).map((r) => [dateOf(r), r.reason])).toEqual([
        [date, 'PUBLICATION'],
      ]);
      await drain();
      // Historical published state: a later contrary draft (with evidence on the day) changes
      // neither the published value nor the watermark, and enqueues nothing.
      await t.save(owner, body('PROGRAM'));
      expect(await probe()).toEqual(after);
      expect(await pendingOf(m.id)).toEqual([]);
    });

    // ---------------------------------------------------------------------------------------
    // PB8 / PB9 (Owner-approved corrections): Phase 3 reads a slot's management in the state it
    // checks — PUBLISHED: the published revision's; POST_PUBLICATION: the working management of
    // the slots the operation publishes, the published one of the others; WORKING: the draft.
    // Each assertion marked (W) fails if the check reads the WORKING management instead.
    // ---------------------------------------------------------------------------------------
    /**
     * A published School slot (`management`) held by a new member at 09:00–10:00, an
     * overlapping published Hifdh duty 09:30–10:00, and a STANDING authorization at `scope`.
     */
    async function pb8World(
      management: 'PROGRAM' | 'ORGANIZATION',
      scope: 'PROGRAM' | 'ORGANIZATION',
    ) {
      const m = await member(['school', 'hifdh']);
      const date = nextDay();
      const cell = (value: 'PROGRAM' | 'ORGANIZATION') => ({
        programId: programs.school,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:dhuhr',
            localStartTime: '09:00',
            localEndTime: '10:00',
            holders: [{ assignmentId: m.a.school }],
            management: value,
          },
        ],
      });
      await freshOwner();
      await t.save(owner, cell(management));
      await duty(m.a.hifdh!, date, '09:30', '10:00');
      // Published under an organization-wide approval (valid for either management), which is
      // then replaced by the approval at `scope` (one ACTIVE STANDING approval per pair).
      const setup = await pb8Authorize(m, date, 'ORGANIZATION');
      await publish(programs.school, date);
      await publish(programs.hifdh, date);
      await pb8Revoke(setup);
      const authId = await pb8Authorize(m, date, scope);
      const slot = await prisma.responsibilitySlot.findFirstOrThrow({
        where: { programId: programs.school, localDate: new Date(`${date}T00:00:00Z`) },
      });
      const hifdhDuty = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { assignmentId: m.a.hifdh!, localDate: new Date(`${date}T00:00:00Z`) },
      });
      expect([slot.management, slot.publishedRevision]).toEqual([management, slot.revision]);
      return { m, date, cell, slot, hifdhDuty: hifdhDuty.id, authId };
    }
    async function pb8Authorize(
      m: Member,
      date: string,
      scope: 'PROGRAM' | 'ORGANIZATION',
    ): Promise<string> {
      const [lo, hi] = [m.a.school!, m.a.hifdh!].sort();
      const program = (id: string) => (id === m.a.school ? programs.school : programs.hifdh);
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
          program_a_id, program_b_id, kind, compatibility_statement, reason, approver_scope,
          approved_by_id, approved_at)
        VALUES (${id}::uuid, ${m.id}::uuid, ${lo}::uuid, ${hi}::uuid,
                ${program(lo!)}::uuid, ${program(hi!)}::uuid, 'STANDING',
                'Synthetic: compatible duties.', 'Synthetic approval',
                ${scope}, ${owner.user.id}::uuid,
                ${new Date(at(date, '00:00') - 86_400_000)}::timestamptz)`;
      return id;
    }
    const pb8Revoke = (id: string) => prisma.$executeRaw`
      UPDATE overlap_authorizations SET status = 'REVOKED', revoked_at = now(),
        revoked_by_id = ${owner.user.id}::uuid, revoke_reason = 'Synthetic', version = version + 1
      WHERE id = ${id}::uuid`;
    /** The authorization applied to each of the member's overlaps in `state`. */
    const classify = async (m: Member, state: OverlapState) =>
      (await overlapPairs(prisma, state, { personIds: [m.id] })).map((r) => r.authorization_id);
    const needsOrg = async (slotId: string, requirePublished = false) =>
      (
        await prisma.$queryRaw<{ v: boolean }[]>`
          SELECT ${slotNeedsOrganizationSql(Prisma.sql`${slotId}::uuid`, { requirePublished })} AS v`
      )[0]!.v;
    async function previewBlocking(programId: string, date: string) {
      await freshOwner();
      const q = new URLSearchParams({ programId, from: date, to: date });
      return ok(
        await call(owner)('get', `/schedules/publications/preview?${q.toString()}`),
        200,
        (v) =>
          (v as { blocking: { code: string; subjectType: string; subjectId: string }[] }).blocking,
      );
    }
    async function publishResponse(programId: string, date: string) {
      await freshOwner();
      const body = await withPreviewToken(
        t,
        owner,
        ackAttendance({ programId, from: date, to: date }),
      );
      return call(owner)('post', '/schedules/publications', body, randomUUID());
    }

    it('PB8: a draft-only promotion never changes PUBLISHED or POST_PUBLICATION authorization; its publication is checked against the post-publication management; discarding it restores the preview', async () => {
      const w = await pb8World('PROGRAM', 'PROGRAM');
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([w.authId]);
      // A DRAFT reclassification (never published).
      await t.save(owner, w.cell('ORGANIZATION'));
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([w.authId]); // (W)
      expect(await classify(w.m, { kind: 'POST_PUBLICATION', ids: [w.hifdhDuty] })).toEqual([
        w.authId,
      ]); // (W): the slot is not published by this operation
      // The draft view shows what publishing the draft would do.
      expect(await classify(w.m, { kind: 'WORKING' })).toEqual([null]);
      expect(
        await classify(w.m, { kind: 'POST_PUBLICATION', ids: [], slots: [w.slot.id] }),
      ).toEqual([null]);
      // Publishing the Hifdh duty alone (its own program) is checked against the slot's
      // PUBLISHED management: still authorized. (W)
      expect(
        await publicationOverlapCheck(prisma, [w.hifdhDuty], [w.hifdhDuty], {
          includeCoverage: true,
        }),
      ).toEqual({ unauthorized: [], differentLocations: [], unauthorizedSlots: [] });
      // Organization-level restrictions outside a publication take the stricter of the two.
      expect(await needsOrg(w.slot.id)).toBe(true);
      // Publishing the slot would withdraw the program-scope authorization from its published
      // duty: the slot (never the other side) is reported, and nothing is published.
      const slotProblem = {
        code: 'OVERLAP_UNAUTHORIZED',
        subjectType: 'SLOT',
        subjectId: w.slot.id,
      };
      expect(await previewBlocking(programs.school, w.date)).toContainEqual(slotProblem);
      const refused = await publishResponse(programs.school, w.date);
      expect([refused.status, (refused.body as { code?: string }).code]).toEqual([
        422,
        'PUBLICATION_BLOCKED',
      ]);
      const unchanged = await prisma.responsibilitySlot.findUniqueOrThrow({
        where: { id: w.slot.id },
      });
      expect(unchanged.publishedRevision).toBe(w.slot.publishedRevision);
      // PB10 (Owner option A): the refusal is transactional and non-sensitive — it names only
      // the publisher's own slot (never the overlapping duty, its program or its Person), and
      // nothing was published or recorded.
      expect((refused.body as { publicationProblems?: unknown }).publicationProblems).toEqual([
        slotProblem,
      ]);
      expect(refused.text).not.toContain(w.hifdhDuty);
      expect(refused.text).not.toContain(w.m.id);
      expect(await prisma.schedulePublicationItem.count({ where: { subjectId: w.slot.id } })).toBe(
        1,
      );
      // Discarding the draft (saving the published value back) clears the problem.
      await t.save(owner, w.cell('PROGRAM'));
      expect(await previewBlocking(programs.school, w.date)).not.toContainEqual(slotProblem);
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([w.authId]);
      // With an organization-wide approval the promotion publishes, and from then on only that
      // approval applies.
      await t.save(owner, w.cell('ORGANIZATION'));
      await pb8Revoke(w.authId);
      const orgAuth = await pb8Authorize(w.m, w.date, 'ORGANIZATION');
      expect(await previewBlocking(programs.school, w.date)).not.toContainEqual(slotProblem);
      ok(await publishResponse(programs.school, w.date), 201, (v) => v);
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([orgAuth]);
      // A program-scope approval no longer applies to the now organization-managed slot.
      await pb8Revoke(orgAuth);
      await pb8Authorize(w.m, w.date, 'PROGRAM');
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([null]);
    });

    it('PB8: conflicting classifications — an unpublished demotion of an organization-managed slot authorizes nothing until it is published', async () => {
      const w = await pb8World('ORGANIZATION', 'PROGRAM');
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([null]);
      await t.save(owner, w.cell('PROGRAM'));
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([null]); // (W)
      expect(await classify(w.m, { kind: 'POST_PUBLICATION', ids: [w.hifdhDuty] })).toEqual([null]); // (W)
      expect(
        await publicationOverlapCheck(prisma, [w.hifdhDuty], [w.hifdhDuty], {
          includeCoverage: true,
        }),
      ).toMatchObject({ unauthorized: [w.hifdhDuty] }); // (W)
      expect(await classify(w.m, { kind: 'WORKING' })).toEqual([w.authId]);
      expect(
        await classify(w.m, { kind: 'POST_PUBLICATION', ids: [], slots: [w.slot.id] }),
      ).toEqual([w.authId]);
      // Approving or publishing outside a publication still needs organization authority
      // (the published management is ORGANIZATION). (W)
      expect(await needsOrg(w.slot.id)).toBe(true);
      // Through the API: an approver of both programs (program scope only) cannot approve a
      // one-time overlap of the slot's duty while only the demotion draft says PROGRAM. (W)
      const role = await customRole(
        app,
        'PB8 approver',
        ['schedules.read', 'schedules.manage', 'schedules.approve_overlap', 'workforce.read'],
        ['PROGRAM'],
      );
      const approver = await scopedActor(
        app,
        'Synthetic PB8 Approver',
        role,
        'PROGRAM',
        programs.school,
      );
      await grantRole(app, approver.user.id, { id: role }, 'PROGRAM', { scopeId: programs.hifdh });
      const schoolDuty = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { slotId: w.slot.id, assignmentId: w.m.a.school! },
      });
      const oneTime = await call(approver)('post', '/schedules/overlap-authorizations', {
        personId: w.m.id,
        assignmentAId: w.m.a.school,
        assignmentBId: w.m.a.hifdh,
        kind: 'ONE_TIME',
        occurrenceIds: [schoolDuty.id, w.hifdhDuty],
        compatibilityStatement: 'Synthetic: compatible duties.',
        reason: 'Synthetic one-time approval',
      });
      expect([oneTime.status, (oneTime.body as { code?: string }).code]).toEqual([
        403,
        'FORBIDDEN',
      ]);
      // An overlap that is unauthorized before AND after the publication is not caused by the
      // management change: without any approval, the slot is not reported.
      await pb8Revoke(w.authId);
      expect(
        (await previewBlocking(programs.school, w.date)).filter((p) => p.subjectType === 'SLOT'),
      ).toEqual([]);
      const authId = await pb8Authorize(w.m, w.date, 'PROGRAM');
      // Publishing the demotion authorizes the overlap; the slot is not reported.
      expect(
        (await previewBlocking(programs.school, w.date)).filter((p) => p.subjectType === 'SLOT'),
      ).toEqual([]);
      ok(await publishResponse(programs.school, w.date), 201, (v) => v);
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([authId]);
      expect(await needsOrg(w.slot.id)).toBe(false);
    });

    it('PB9: a published duty whose slot has no valid published revision receives no authorization, fails closed for organization checks and makes its day UNDERIVABLE', async () => {
      // Organization-wide approval, which would apply under either management.
      const w = await pb8World('PROGRAM', 'ORGANIZATION');
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([w.authId]);
      expect([await needsOrg(w.slot.id), await needsOrg(w.slot.id, true)]).toEqual([false, false]);
      // Synthetic corruption (bypassing the guards, test database only): the slot loses its
      // published revision while its duty stays published.
      const corrupt = async (status: string, published: number | null) =>
        prisma.$transaction(async (tx) => {
          // The scratch database of this suite only; the table's own guards are suspended for
          // this one statement inside the transaction.
          await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots DISABLE TRIGGER USER`);
          await tx.$executeRaw`
            UPDATE responsibility_slots SET status = ${status}::occurrence_status,
              published_revision = ${published}::int WHERE id = ${w.slot.id}::uuid`;
          await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots ENABLE TRIGGER USER`);
        });
      await corrupt('DRAFT', null);
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([null]);
      expect(await classify(w.m, { kind: 'POST_PUBLICATION', ids: [w.hifdhDuty] })).toEqual([null]);
      expect([await needsOrg(w.slot.id), await needsOrg(w.slot.id, true)]).toEqual([false, true]);
      const inputs = await prisma.$transaction((tx) => loadWindow(tx, w.m.id, w.date));
      expect(inputs.orgManagedSlots.has(w.slot.id)).toBe(false);
      expect(
        inputs.segments
          .filter((x) => x.slotId === w.slot.id)
          .map((x) => (x.resolution.ok ? 'ok' : x.resolution.code)),
      ).toEqual(['SLOT_PUBLICATION_INCONSISTENT']);
      await session(w.m.id, at(w.date, '09:00'), at(w.date, '10:00'));
      await drain();
      const day = await dayRow(w.m.id, w.date);
      expect([day.derivationState, day.underivableCode, day.derivationHash]).toEqual([
        'UNDERIVABLE',
        'SLOT_PUBLICATION_INCONSISTENT',
        null,
      ]);
      expect(await allocations(w.m.id)).toEqual([]);
      // Restoring the published revision restores the derivation (nothing sticky).
      await corrupt('PUBLISHED', w.slot.publishedRevision);
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        VALUES (${randomUUID()}::uuid, ${w.m.id}::uuid, ${w.date}::date, 'RECALCULATION', now())
        ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO NOTHING`;
      await drain();
      expect((await dayRow(w.m.id, w.date)).derivationState).toBe('FULL');
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([w.authId]);
      // A CANCELLED published revision under a live published duty is not valid either.
      const next = w.slot.revision + 1;
      await prisma.$executeRaw`
        INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
          congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
          change_reason, actor_user_id, correlation_id)
        SELECT slot_id, ${next}::int, program_id, series_key, congregation_key, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               work_location_id, holder_mode, management, 'CANCELLED', change_reason,
               actor_user_id, correlation_id
        FROM responsibility_slot_revisions
        WHERE slot_id = ${w.slot.id}::uuid AND revision = ${w.slot.revision}::int`;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots DISABLE TRIGGER USER`);
        await tx.$executeRaw`
          UPDATE responsibility_slots SET revision = ${next}::int, published_revision = ${next}::int
          WHERE id = ${w.slot.id}::uuid`;
        await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots ENABLE TRIGGER USER`);
      });
      expect(await classify(w.m, { kind: 'PUBLISHED' })).toEqual([null]);
      expect(await needsOrg(w.slot.id, true)).toBe(true);
      const cancelled = await prisma.$transaction((tx) => loadWindow(tx, w.m.id, w.date));
      expect(
        cancelled.segments
          .filter((x) => x.slotId === w.slot.id)
          .map((x) => (x.resolution.ok ? 'ok' : x.resolution.code)),
      ).toEqual(['SLOT_PUBLICATION_INCONSISTENT']);
    });

    it('PB11: coverage and workforce-impact management need organization authority when the working OR the published management is ORGANIZATION; a protected substitute needs both; an inconsistent slot fails closed', async () => {
      const role = await customRole(
        app,
        'PB11 program manager',
        ['schedules.read', 'schedules.manage', 'workforce.read', 'assignments.manage'],
        ['PROGRAM'],
      );
      const manager = await scopedActor(
        app,
        'Synthetic PB11 Manager',
        role,
        'PROGRAM',
        programs.school,
      );
      const schoolDuty = async (slotId: string) =>
        (await prisma.shiftOccurrence.findFirstOrThrow({ where: { slotId } })).id;
      /** What the protected-substitute check sees for the duty (ORGANIZATION admits one). */
      const safeguarding = async (dutyId: string) =>
        (await dutyFacts(prisma, dutyId))!.slotManagement;
      /** The program manager asks for cover (the coverage management permission). */
      const askCover = async (dutyId: string) =>
        (
          await call(manager)(
            'post',
            `/schedules/occurrences/${dutyId}/coverage-requirements`,
            { reasonCategory: 'UNAVAILABLE' },
            randomUUID(),
          )
        ).status;
      /**
       * The program manager ends the holder's School assignment: the 409 SCHEDULE_IMPACT carries
       * a resolution token only when they may resolve it (the workforce-impact permission).
       */
      const mayResolve = async (m: Member) => {
        const res = await call(manager)('post', `/assignments/${m.a.school}/end`, {
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
          version: await assignmentVersion(app, m.a.school!),
          endDate: d(0),
        });
        expect([res.status, (res.body as { code?: string }).code]).toEqual([
          409,
          'SCHEDULE_IMPACT',
        ]);
        return (
          typeof (res.body as { scheduleImpact?: { impactToken?: unknown } }).scheduleImpact
            ?.impactToken === 'string'
        );
      };

      // A. Promotion: published PROGRAM, then a draft ORGANIZATION.
      const a = await pb8World('PROGRAM', 'PROGRAM');
      const aDuty = await schoolDuty(a.slot.id);
      expect([await safeguarding(aDuty), await mayResolve(a.m)]).toEqual(['PROGRAM', true]);
      await t.save(owner, a.cell('ORGANIZATION'));
      // The protected-substitute check is not satisfied by the unpublished promotion (W: a
      // working-only read would admit a protected substitute here)…
      expect(await safeguarding(aDuty)).toBe('PROGRAM');
      // …and the program manager may neither arrange cover nor resolve the impact (also true
      // with working-only reads; the demotion case B below is the one those reads would fail).
      expect(await mayResolve(a.m)).toBe(false);
      expect(await askCover(aDuty)).toBe(403);
      // Published (with an organization-wide approval, PB10): organization-managed in every state.
      await pb8Revoke(a.authId);
      await pb8Authorize(a.m, a.date, 'ORGANIZATION');
      await publish(programs.school, a.date);
      expect(await safeguarding(aDuty)).toBe('ORGANIZATION');
      expect(await askCover(aDuty)).toBe(403);

      // B. Demotion: published ORGANIZATION, then a draft PROGRAM.
      const b = await pb8World('ORGANIZATION', 'PROGRAM');
      const bDuty = await schoolDuty(b.slot.id);
      expect(await safeguarding(bDuty)).toBe('ORGANIZATION');
      await t.save(owner, b.cell('PROGRAM'));
      // The unpublished demotion admits no protected substitute and keeps the organization
      // requirement for management (W: working-only would allow the program manager).
      expect(await safeguarding(bDuty)).toBe('PROGRAM');
      expect(await mayResolve(b.m)).toBe(false); // (W)
      expect(await askCover(bDuty)).toBe(403); // (W)
      // Published: program-managed in every state; the program manager may act.
      await publish(programs.school, b.date);
      expect(await mayResolve(b.m)).toBe(true);
      expect(await askCover(bDuty)).toBe(201);

      // C. Inconsistent published state (synthetic, guards suspended in this scratch database):
      // the slot loses its published revision while its duty stays published.
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots DISABLE TRIGGER USER`);
        await tx.$executeRaw`
          UPDATE responsibility_slots SET status = 'DRAFT', published_revision = NULL
          WHERE id = ${b.slot.id}::uuid`;
        await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots ENABLE TRIGGER USER`);
      });
      const needs = async (failClosed: boolean) =>
        (
          await prisma.$queryRaw<{ v: boolean }[]>`
            SELECT ${slotNeedsOrganizationSql(Prisma.sql`${b.slot.id}::uuid`, { failClosed })} AS v`
        )[0]!.v;
      expect([await needs(false), await needs(true)]).toEqual([false, true]);
      expect(await mayResolve(b.m)).toBe(false);
      expect(await safeguarding(bDuty)).toBe('PROGRAM');

      // D. A never-published DRAFT slot without published duties is consistent: its working
      // management governs (a program-managed draft needs no organization authority).
      const c = await member(['school']);
      const cDate = nextDay();
      await t.save(owner, {
        programId: programs.school,
        from: cDate,
        to: cDate,
        cells: [
          {
            localDate: cDate,
            seriesKey: 'salah:asr',
            localStartTime: '15:00',
            localEndTime: '16:00',
            holders: [{ assignmentId: c.a.school }],
            management: 'PROGRAM',
          },
        ],
      });
      const draftSlot = await prisma.responsibilitySlot.findFirstOrThrow({
        where: {
          programId: programs.school,
          localDate: new Date(`${cDate}T00:00:00Z`),
          seriesKey: 'salah:asr',
        },
      });
      expect(draftSlot.publishedRevision).toBeNull();
      // Owner option B (2026-11-28): the never-published-draft exception is for management
      // permissions only. An organization-managed never-published draft does NOT admit a
      // protected substitute, although its management permission follows its working value.
      const e = await member(['school']);
      await t.save(owner, {
        programId: programs.school,
        from: cDate,
        to: cDate,
        cells: [
          {
            localDate: cDate,
            seriesKey: 'salah:maghrib',
            localStartTime: '17:00',
            localEndTime: '17:30',
            holders: [{ assignmentId: e.a.school }],
            management: 'ORGANIZATION',
          },
        ],
      });
      const orgDraft = await prisma.responsibilitySlot.findFirstOrThrow({
        where: {
          programId: programs.school,
          localDate: new Date(`${cDate}T00:00:00Z`),
          seriesKey: 'salah:maghrib',
        },
      });
      expect(await safeguarding(await schoolDuty(orgDraft.id))).toBe('PROGRAM');
      expect(
        (
          await prisma.$queryRaw<{ v: boolean }[]>`
            SELECT ${slotNeedsOrganizationSql(Prisma.sql`${orgDraft.id}::uuid`, { failClosed: true })} AS v`
        )[0]!.v,
      ).toBe(true);
      expect(
        (
          await prisma.$queryRaw<{ v: boolean }[]>`
            SELECT ${slotNeedsOrganizationSql(Prisma.sql`${draftSlot.id}::uuid`, { failClosed: true })} AS v`
        )[0]!.v,
      ).toBe(false);
    });

    it('PB11: coverage of an organization-managed slot duty — an unpublished demotion neither lets a program manager resolve the substitute’s impact nor lets a REASSIGN_COVERAGE replacement be confirmed by a program-scope publisher', async () => {
      const holder = await member(['school']);
      const sub = await member(['school']);
      const target = await member(['school']);
      const date = nextDay();
      const cell = (management: 'PROGRAM' | 'ORGANIZATION') => ({
        programId: programs.school,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:fajr',
            localStartTime: '06:00',
            localEndTime: '07:00',
            holders: [{ assignmentId: holder.a.school }],
            management,
          },
        ],
      });
      await freshOwner();
      await t.save(owner, cell('ORGANIZATION'));
      await publish(programs.school, date);
      const slot = await prisma.responsibilitySlot.findFirstOrThrow({
        where: {
          programId: programs.school,
          localDate: new Date(`${date}T00:00:00Z`),
          seriesKey: 'salah:fajr',
        },
      });
      const dutyId = (await prisma.shiftOccurrence.findFirstOrThrow({ where: { slotId: slot.id } }))
        .id;
      const q = ok(
        await call(owner)(
          'post',
          `/schedules/occurrences/${dutyId}/coverage-requirements`,
          { reasonCategory: 'TRAINING', releaseState: 'RELEASED' },
          randomUUID(),
        ),
        201,
        (v) => v as { id: string },
      );
      ok(
        await call(owner)(
          'post',
          `/schedules/coverage-requirements/${q.id}/assignments`,
          {
            substituteAssignmentId: sub.a.school,
            localStartTime: '06:00',
            localEndTime: '07:00',
            payArrangement: 'SEPARATELY_PAID',
          },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
      await publish(programs.school, date);
      // The coverage is published and confirmed; the demotion is only a draft.
      await t.save(owner, cell('PROGRAM'));

      const managerRole = await customRole(
        app,
        'PB11 program manager',
        ['schedules.read', 'schedules.manage', 'workforce.read', 'assignments.manage'],
        ['PROGRAM'],
      );
      const manager = await scopedActor(
        app,
        'Synthetic PB11 Manager',
        managerRole,
        'PROGRAM',
        programs.school,
      );
      // An organization-wide manager who may publish only the School program.
      const hybrid = await actorWithPermissions(
        app,
        ['schedules.read', 'schedules.manage', 'workforce.read', 'assignments.manage'],
        'Synthetic PB11 Hybrid',
      );
      const publishRole = await customRole(
        app,
        'PB11 publisher',
        ['schedules.read', 'schedules.publish'],
        ['PROGRAM'],
      );
      await grantRole(app, hybrid.user.id, { id: publishRole }, 'PROGRAM', {
        scopeId: programs.school,
      });
      const endSub = async (actor: Actor, extra: Record<string, unknown> = {}) =>
        call(actor)(
          'post',
          `/assignments/${sub.a.school}/end`,
          {
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic end',
            version: await assignmentVersion(app, sub.a.school!),
            endDate: d(0),
            ...extra,
          },
          randomUUID(),
        );
      const tokenOf = (res: request.Response) =>
        (res.body as { scheduleImpact?: { impactToken?: unknown } }).scheduleImpact?.impactToken;

      // The program manager covers the substitute's coverage of the slot duty (S1): refused while
      // the slot is published ORGANIZATION, whatever the draft says. (W)
      const managed = await endSub(manager);
      expect([managed.status, typeof tokenOf(managed)]).toEqual([409, 'undefined']);

      // The hybrid may resolve it (organization-wide management) …
      const first = await endSub(hybrid);
      expect(first.status).toBe(409);
      const token = tokenOf(first);
      expect(typeof token).toBe('string');
      ok(
        await endSub(hybrid, {
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            providedCoverage: { action: 'REASSIGN_COVERAGE', toAssignmentId: target.a.school },
          },
        }),
        200,
        (v) => v,
      );
      // … but publishes only the School program: the replacement of coverage of a slot still
      // published ORGANIZATION is not confirmed by them (it stays a draft for an organization-wide
      // publisher). (W: with working-only reads the replacement is CONFIRMED here — mutant N8,
      // which is the positive control that nothing else holds it back.)
      const replacement = await prisma.coverageAssignment.findFirstOrThrow({
        where: { requirementId: q.id, substituteAssignmentId: target.a.school! },
      });
      expect(replacement.status).toBe('DRAFT');
    });

    it('PB11 (Owner option B): a protected substitute is admitted only on a slot with a valid published ORGANIZATION revision — positive control, never-published drafts, a PROGRAM slot and invalid published revisions', async () => {
      await freshOwner();
      // Volunteers, so the minor's volunteer engagement raises no other refusal.
      const volunteer = async (category: 'KNOWN_ADULT' | 'KNOWN_MINOR') => {
        const id = await t.person(owner, category);
        const eng = await t.engagement(owner, id, { kind: 'VOLUNTEER', startDate: d(-60) });
        const a = await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs.school,
          startDate: d(-60),
        });
        return { id, assignment: a.id };
      };
      const holder = await volunteer('KNOWN_ADULT');
      const minor = await volunteer('KNOWN_MINOR');
      const date = nextDay();
      const saveSlot = async (
        series: string,
        from: string,
        to: string,
        management: 'PROGRAM' | 'ORGANIZATION',
      ) => {
        await t.save(owner, {
          programId: programs.school,
          from: date,
          to: date,
          cells: [
            {
              localDate: date,
              seriesKey: series,
              localStartTime: from,
              localEndTime: to,
              holders: [{ assignmentId: holder.assignment }],
              management,
            },
          ],
        });
        const slot = await prisma.responsibilitySlot.findFirstOrThrow({
          where: {
            programId: programs.school,
            localDate: new Date(`${date}T00:00:00Z`),
            seriesKey: series,
          },
        });
        const duty = (await prisma.shiftOccurrence.findFirstOrThrow({ where: { slotId: slot.id } }))
          .id;
        return { slot, duty };
      };
      const admits = async (dutyId: string) =>
        (await dutyFacts(prisma, dutyId))!.slotManagement === 'ORGANIZATION';
      /** The owner (organization scope, read_minors) names the minor as the substitute. */
      const coverWithMinor = async (dutyId: string, from: string, to: string) => {
        const q = ok(
          await call(owner)(
            'post',
            `/schedules/occurrences/${dutyId}/coverage-requirements`,
            { reasonCategory: 'TRAINING', releaseState: 'RELEASED' },
            randomUUID(),
          ),
          201,
          (v) => v as { id: string },
        );
        return call(owner)(
          'post',
          `/schedules/coverage-requirements/${q.id}/assignments`,
          {
            substituteAssignmentId: minor.assignment,
            localStartTime: from,
            localEndTime: to,
            payArrangement: 'UNPAID_VOLUNTEER',
          },
          randomUUID(),
        );
      };
      const refusalsOf = (res: request.Response) =>
        (res.body as { coverageRefusals?: string[] }).coverageRefusals ?? [];

      // Never-published drafts admit no protected substitute, ORGANIZATION or PROGRAM. (Mutant:
      // restoring the draft exception makes the ORGANIZATION draft admit one.)
      const orgDraft = await saveSlot('salah:fajr', '06:00', '07:00', 'ORGANIZATION');
      const programDraft = await saveSlot('salah:dhuhr', '13:00', '14:00', 'PROGRAM');
      expect([orgDraft.slot.publishedRevision, programDraft.slot.publishedRevision]).toEqual([
        null,
        null,
      ]);
      expect(await admits(orgDraft.duty)).toBe(false);
      expect(await admits(programDraft.duty)).toBe(false);

      // Positive control: once published ORGANIZATION, the otherwise eligible minor is admitted
      // through the coverage API.
      await publish(programs.school, date);
      expect(await admits(orgDraft.duty)).toBe(true);
      const admitted = await coverWithMinor(orgDraft.duty, '06:00', '07:00');
      expect(admitted.status).toBe(201);
      // A published PROGRAM slot refuses the same minor (PROTECTED_PERSON_SLOT).
      expect(await admits(programDraft.duty)).toBe(false);
      const refused = await coverWithMinor(programDraft.duty, '13:00', '14:00');
      expect([refused.status, (refused.body as { code?: string }).code]).toEqual([
        422,
        'NOT_ELIGIBLE',
      ]);
      expect(refusalsOf(refused)).toContain('PROTECTED_PERSON_SLOT');

      // Invalid published revisions of the ORGANIZATION slot admit none (synthetic corruption in
      // this suite's scratch database): missing, then CANCELLED.
      const published = (
        await prisma.responsibilitySlot.findUniqueOrThrow({ where: { id: orgDraft.slot.id } })
      ).publishedRevision!;
      const setSlot = (status: string, rev: number | null, current: number) =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots DISABLE TRIGGER USER`);
          await tx.$executeRaw`
            UPDATE responsibility_slots SET status = ${status}::occurrence_status,
              published_revision = ${rev}::int, revision = ${current}::int
            WHERE id = ${orgDraft.slot.id}::uuid`;
          await tx.$executeRawUnsafe(`ALTER TABLE responsibility_slots ENABLE TRIGGER USER`);
        });
      await setSlot('DRAFT', null, published);
      expect(await admits(orgDraft.duty)).toBe(false);
      const cancelled = published + 1;
      await prisma.$executeRaw`
        INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
          congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
          change_reason, actor_user_id, correlation_id)
        SELECT slot_id, ${cancelled}::int, program_id, series_key, congregation_key, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               work_location_id, holder_mode, management, 'CANCELLED', change_reason,
               actor_user_id, correlation_id
        FROM responsibility_slot_revisions
        WHERE slot_id = ${orgDraft.slot.id}::uuid AND revision = ${published}::int`;
      await setSlot('PUBLISHED', cancelled, cancelled);
      expect(await admits(orgDraft.duty)).toBe(false);
      // Restored: admitted again (the check is not sticky).
      await setSlot('PUBLISHED', published, cancelled);
      expect(await admits(orgDraft.duty)).toBe(true);
    });

    it('Q3 (P1): a prospective policy binding with pre-existing future evidence enqueues without the Person lock', async () => {
      const m = await member(['school'], { pin: true });
      const date = nextDay();
      await duty(m.a.school!, date, '23:00', '23:59');
      await publish(programs.school, date);
      // An unrelated Person with evidence on the same dates (another program).
      const other = await member(['hifdh'], { pin: true });
      moveTo(at(date, '22:00'));
      await clockIn(m);
      await clockIn(other);
      await drain();
      const tomorrow = addDays(date, 1);
      await freshOwner();
      const pid = ok(
        await call(owner)(
          'post',
          '/attendance/policies',
          {
            name: `Derivation prospective ${t.letters()}`,
            reason: 'Synthetic test policy',
            revision: { mode: 'TIMED', rules: timed('PAID'), effectiveFrom: tomorrow },
          },
          randomUUID(),
        ),
        201,
        (v) => v as { id: string },
      ).id;
      // A raw connection holds the Person as the attendance actors do (capture, the consumer:
      // FOR NO KEY UPDATE). The policy write takes no Person serialization lock (P1), only the
      // KEY SHARE of its requests' foreign key, which never conflicts with it: no wait.
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [m.id]);
      ok(
        await call(owner)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: pid,
            level: 'ASSIGNMENT',
            targetId: m.a.school,
            effectiveFrom: tomorrow,
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
      await holder.query('COMMIT');
      // The open session owned by today runs into the binding's first day.
      expect((await pendingOf(m.id)).map((r) => [dateOf(r), r.reason])).toEqual([
        [date, 'POLICY_CHANGED'],
      ]);
      // The unrelated Person (evidence, but no assignment the target resolves through) gets
      // nothing.
      expect(await pendingOf(other.id)).toEqual([]);
    });
  });

  // =============================================================================================
  describe('races (deterministic barriers; the Person row is the single serialization point)', () => {
    async function waiting(n = 1): Promise<void> {
      for (let i = 0; i < 400; i++) {
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const r = await holder.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        );
        if (Number(r.rows[0]?.n) >= n) return;
        await new Promise((r2) => setTimeout(r2, 25));
      }
      throw new Error(`expected ${n} waiting transaction(s)`);
    }
    const lockPerson = async (personId: string) => {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [personId]);
    };
    const pendingItems = async (personId: string) =>
      (
        await prisma.attendanceRecomputeRequest.findMany({
          where: { personId, processedAt: null },
          orderBy: { localDate: 'asc' },
        })
      ).map((r) => ({ id: r.id, person_id: personId, local_date: r.localDate }));
    const invariants = () =>
      prisma.$queryRaw<unknown[]>`SELECT * FROM attendance_invariant_violations`;

    it('two workers on neighbouring windows of one overnight session are serialized: each allocation written once, every request acknowledged', async () => {
      const m = await member(['school']);
      const date = nextDay();
      const next = addDays(date, 1);
      nextDay();
      await duty(m.a.school!, date, '22:00', '23:59');
      await duty(m.a.school!, next, '01:00', '06:00');
      await publish(programs.school, date, next);
      await session(m.id, at(date, '22:00'), at(next, '06:00'));
      const items = await pendingItems(m.id);
      expect(items.map((x) => x.local_date.toISOString().slice(0, 10))).toEqual([date, next]);
      const a = new PhysicalRecomputeJob(prisma, clock, 50);
      const b = new PhysicalRecomputeJob(prisma, clock, 50);
      await lockPerson(m.id);
      const x = a.processOne(items[0]!);
      await waiting(1);
      const y = b.processOne(items[1]!);
      await waiting(2);
      await holder.query('COMMIT');
      const results = [await x, await y];
      // The first window (date ± 1) acknowledged both requests; the second found nothing left.
      expect(results).toEqual([true, false]);
      expect(await pendingItems(m.id)).toEqual([]);
      const allocs = await allocations(m.id);
      expect(allocs.filter((r) => r.role !== 'UNSCHEDULED')).toHaveLength(2);
      expect(ms((await assignmentDay(m.id, next, m.a.school!)).attributedMs)).toBe(5 * H);
      expect(await invariants()).toEqual([]);
    });

    it('break evidence races the derivation, both orders: the derived day never hides the break', async () => {
      for (const first of ['EVIDENCE', 'CONSUMER'] as const) {
        const m = await member(['school']);
        const date = nextDay();
        await duty(m.a.school!, date, '09:00', '17:00');
        await publish(programs.school, date);
        moveTo(at(date, '13:00'));
        await manual(m.id, 'CLOCK_IN', at(date, '09:00'));
        const [item] = await pendingItems(m.id);
        await lockPerson(m.id);
        const evidence = () => manual(m.id, 'BREAK_START', at(date, '12:00'));
        const consumer = () => jobs.recompute.processOne(item!);
        const x = first === 'EVIDENCE' ? evidence() : consumer();
        await waiting(1);
        const y = first === 'EVIDENCE' ? consumer() : evidence();
        await waiting(2);
        await holder.query('COMMIT');
        await Promise.all([x, y]);
        const pending = await pendingItems(m.id);
        // Consumer first: the break opened a new pending request (never lost); evidence first: the
        // consumer saw the break.
        expect(pending.length).toBe(first === 'CONSUMER' ? 1 : 0);
        await drain();
        const dayR = await dayRow(m.id, date);
        expect([dayR.derivationState, dayR.openBreak, dayR.breakCount]).toEqual([
          'PROVISIONAL',
          true,
          1,
        ]);
        expect(await pendingItems(m.id)).toEqual([]);
      }
    });

    it('an overlap revocation races the derivation, both orders: serialized on the Person, no deadlock; the derivation reflects exactly what committed before it', async () => {
      for (const first of ['REVOKE', 'CONSUMER'] as const) {
        const { m, date, auth } = await schoolHifdh();
        await session(m.id, at(date, '08:30'), at(date, '15:30'));
        const [item] = await pendingItems(m.id);
        await freshOwner();
        const row = await prisma.overlapAuthorization.findUniqueOrThrow({ where: { id: auth } });
        await lockPerson(m.id);
        // Started now (a supertest request is only sent once awaited).
        const revoke = async (): Promise<request.Response> =>
          await call(owner)('post', `/schedules/overlap-authorizations/${auth}/revoke`, {
            version: row.version,
            reason: 'Synthetic revocation',
          });
        const consumer = () => jobs.recompute.processOne(item!);
        const x = first === 'REVOKE' ? revoke() : consumer();
        await waiting(1);
        const y = first === 'REVOKE' ? consumer() : revoke();
        await waiting(2);
        await holder.query('COMMIT');
        const [rx, ry] = await Promise.all([x, y]);
        const revoked = first === 'REVOKE' ? rx : ry;
        expect((revoked as request.Response).status).toBe(200);
        await jobs.recompute.run();
        const h = (await allocations(m.id)).filter((a) => a.assignmentId === m.a.hifdh);
        // Batch 4.5B-1 (Q5, approved change): the revocation takes effect at the application
        // clock instant read after the Person lock (here after the session), never at an earlier
        // database time; it is not retroactive (Q2), so the whole session stays AUTHORIZED in
        // both orders. (Before 4.5B-1 the database-time stamp preceded the 2027 test instants
        // and made the revocation retroactive when it committed first.)
        const revokedAt = (
          await prisma.overlapAuthorization.findUniqueOrThrow({ where: { id: auth } })
        ).revokedAt;
        expect(revokedAt!.getTime()).toBeGreaterThan(at(date, '15:30'));
        expect(h.map((a) => a.overlapStatus)).toEqual(['AUTHORIZED']);
      }
    });

    it('a publication races the derivation of the same Person, both orders: serialized, both succeed', async () => {
      for (const first of ['PUBLISH', 'CONSUMER'] as const) {
        const m = await member(['school']);
        const date = nextDay();
        await duty(m.a.school!, date, '09:00', '12:00');
        await publish(programs.school, date);
        await session(m.id, at(date, '09:00'), at(date, '12:00'));
        const later = nextDay();
        await duty(m.a.school!, later, '09:00', '12:00');
        const [item] = await pendingItems(m.id);
        await freshOwner();
        const body = await withPreviewToken(
          t,
          owner,
          ackAttendance({ programId: programs.school, from: later, to: later }),
        );
        await lockPerson(m.id);
        const pub = async (): Promise<request.Response> =>
          await call(owner)('post', '/schedules/publications', body, randomUUID());
        const consumer = () => jobs.recompute.processOne(item!);
        const x = first === 'PUBLISH' ? pub() : consumer();
        await waiting(1);
        const y = first === 'PUBLISH' ? consumer() : pub();
        await waiting(2);
        await holder.query('COMMIT');
        const [rx, ry] = await Promise.all([x, y]);
        expect(((first === 'PUBLISH' ? rx : ry) as request.Response).status).toBe(201);
        expect((await dayRow(m.id, date)).derivationState).toBe('FULL');
      }
    });

    it('4.5P C2 equivalence: the optimized watermark equals the 4.5A form for every branch, and each branch is still observed', async () => {
      const holderM = await member(['school']);
      const sub = await member(['school']);
      // The window's earliest day (date − 3) must still be in the future when the duty is
      // created, however late in the suite this runs: reserve four days and centre on the last.
      const first = nextDay();
      for (let k = 0; k < 3; k++) nextDay();
      const date = addDays(first, 3);
      const far = addDays(date, 10);
      const own = await duty(holderM.a.school!, date, '08:00', '09:00');
      const ownFar = await duty(holderM.a.school!, far, '08:00', '09:00');
      const cov = await duty(holderM.a.school!, date, '11:00', '12:00');
      const covFar = await duty(holderM.a.school!, far, '11:00', '12:00');
      const edgeBefore = await duty(holderM.a.school!, addDays(date, -3), '08:00', '09:00');
      const edgeAfter = await duty(holderM.a.school!, addDays(date, 3), '08:00', '09:00');
      await publish(programs.school, date, far);
      await freshOwner();
      for (const o of [cov, covFar]) {
        const req = coverageRequirementSchema.parse(
          ok(
            await call(owner)('post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
              reasonCategory: 'ILLNESS',
              releaseState: 'RELEASED',
            }),
            201,
            (v) => v,
          ),
        );
        ok(
          await call(owner)('post', `/schedules/coverage-requirements/${req.id}/assignments`, {
            substituteAssignmentId: sub.a.school,
            localStartTime: '11:00',
            localEndTime: '12:00',
            payArrangement: 'SEPARATELY_PAID',
          }),
          201,
          (v) => v,
        );
      }
      await publish(programs.school, date, far);
      class Rollback extends Error {}
      // Each case runs in a transaction that is rolled back: the working date of one occurrence
      // diverges from its published revision's date, so it is reachable through ONE branch only.
      const cases: { name: string; move?: [string, string]; probe: string; person: string }[] = [
        { name: 'none', probe: own.id, person: holderM.id },
        {
          name: 'own, published date only',
          move: [own.id, far],
          probe: own.id,
          person: holderM.id,
        },
        {
          name: 'own, working date only',
          move: [ownFar.id, date],
          probe: ownFar.id,
          person: holderM.id,
        },
        {
          name: 'covered, published date only',
          move: [cov.id, far],
          probe: cov.id,
          person: sub.id,
        },
        {
          name: 'covered, working date only',
          move: [covFar.id, date],
          probe: covFar.id,
          person: sub.id,
        },
      ];
      for (const c of cases) {
        await prisma
          .$transaction(
            async (tx) => {
              if (c.move) {
                // A duty's date is immutable (the guard trigger); the review N2 branch exists
                // defensively. To observe each branch alone, the guard is disabled inside this
                // rolled-back transaction only (transactional DDL; nothing persists).
                await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
                await tx.$executeRawUnsafe(
                  'ALTER TABLE shift_occurrences DISABLE TRIGGER shift_occurrences_guard',
                );
                await tx.$executeRaw`UPDATE shift_occurrences SET local_date = ${c.move[1]}::date WHERE id = ${c.move[0]}::uuid`;
              }
              for (const personId of [holderM.id, sub.id]) {
                for (const center of [addDays(date, -1), date, addDays(date, 1)]) {
                  expect(await inputWatermark(tx, personId, center), c.name).toBe(
                    await referenceWatermark(tx, personId, center),
                  );
                }
              }
              // Sensitivity: a change to the occurrence reachable only through this branch
              // changes the watermark (an unsafe simplification would miss it).
              const before = await inputWatermark(tx, c.person, date);
              await tx.$executeRaw`UPDATE shift_occurrences SET version = version + 1 WHERE id = ${c.probe}::uuid`;
              const after = await inputWatermark(tx, c.person, date);
              expect(after, c.name).not.toBe(before);
              expect(after, c.name).toBe(await referenceWatermark(tx, c.person, date));
              throw new Rollback();
            },
            { timeout: 15_000 },
          )
          .catch((e: unknown) => {
            if (!(e instanceof Rollback)) throw e;
          });
      }
      // The window's edges (center ± 3) are watched: a change there changes the watermark.
      for (const edge of [edgeBefore, edgeAfter]) {
        await prisma
          .$transaction(async (tx) => {
            const before = await inputWatermark(tx, holderM.id, date);
            await tx.$executeRaw`UPDATE shift_occurrences SET version = version + 1 WHERE id = ${edge.id}::uuid`;
            expect(await inputWatermark(tx, holderM.id, date)).not.toBe(before);
            throw new Rollback();
          })
          .catch((e: unknown) => {
            if (!(e instanceof Rollback)) throw e;
          });
      }
      // The immutability guard is enabled again (the DDL was rolled back).
      const [guard] = await prisma.$queryRaw<{ enabled: string }[]>`
        SELECT tgenabled::text AS enabled FROM pg_trigger
        WHERE tgrelid = 'shift_occurrences'::regclass AND tgname = 'shift_occurrences_guard'`;
      expect(guard?.enabled).toBe('O');
    });

    it('4.5P C2 races: a change to an own or covered occurrence committed while the window is read rolls back; committed before, it is derived', async () => {
      const holderM = await member(['school']);
      const sub = await member(['school']);
      const date = nextDay();
      const own = await duty(holderM.a.school!, date, '08:00', '09:00');
      const cov = await duty(holderM.a.school!, date, '11:00', '12:00');
      await publish(programs.school, date);
      await freshOwner();
      const req = coverageRequirementSchema.parse(
        ok(
          await call(owner)('post', `/schedules/occurrences/${cov.id}/coverage-requirements`, {
            reasonCategory: 'ILLNESS',
            releaseState: 'RELEASED',
          }),
          201,
          (v) => v,
        ),
      );
      ok(
        await call(owner)('post', `/schedules/coverage-requirements/${req.id}/assignments`, {
          substituteAssignmentId: sub.a.school,
          localStartTime: '11:00',
          localEndTime: '12:00',
          payArrangement: 'SEPARATELY_PAID',
        }),
        201,
        (v) => v,
      );
      await publish(programs.school, date);
      await session(holderM.id, at(date, '08:00'), at(date, '09:00'));
      await session(sub.id, at(date, '11:00'), at(date, '12:00'));
      await drain();
      const bump = (occurrenceId: string) =>
        prisma.$executeRaw`UPDATE shift_occurrences SET version = version + 1 WHERE id = ${occurrenceId}::uuid`;
      for (const [personId, occurrenceId] of [
        [holderM.id, own.id],
        [sub.id, cov.id],
      ] as const) {
        // Order 1: committed between the two watermark reads (no Person lock involved).
        let calls = 0;
        await expect(
          prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
            const spy = new Proxy(tx, {
              get(target, key) {
                if (key === '$queryRaw') {
                  return async (...args: unknown[]) => {
                    calls++;
                    if (calls === 3) await bump(occurrenceId);
                    return (target.$queryRaw as (...a: unknown[]) => Promise<unknown>)(...args);
                  };
                }
                return Reflect.get(target, key) as unknown;
              },
            });
            await deriveAndStore(spy, personId, date, clock.now(), [date]);
          }),
        ).rejects.toMatchObject({ code: 'DERIVATION_INPUT_CHANGED' });
        // Order 2: committed before the window is read: derived, nothing to roll back.
        await bump(occurrenceId);
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
          await deriveAndStore(tx, personId, date, clock.now(), [date]);
        });
        expect((await dayRow(personId, date)).derivationState).toBe('FULL');
      }
    });

    it('4.5P C3 equivalence: policy facts with the window’s organization row equal a fresh read', async () => {
      const { m, date } = await schoolHifdh();
      // A Person without duties (a transfer needs none in the way).
      const t2 = await member(['school']);
      // A program transfer at 22:30 local (02:30 UTC the next day): its context boundary falls on a
      // different date in UTC, so a wrong time zone would change the facts.
      moveTo(at(date, '22:30'));
      await freshOwner();
      const current = await prisma.assignment.findUniqueOrThrow({ where: { id: t2.a.school! } });
      ok(
        await call(owner)('patch', `/assignments/${t2.a.school!}`, {
          version: current.version,
          reason: 'Synthetic transfer',
          programId: programs.hifdh,
        }),
        200,
        (v) => v,
      );
      await prisma.$transaction(async (tx) => {
        const input = {
          assignmentIds: [m.a.school!, m.a.hifdh!],
          from: addDays(date, -3),
          to: addDays(date, 3),
        };
        const [org] = await tx.$queryRaw<{ id: string; tz: string }[]>`
          SELECT id, timezone AS tz FROM organizations LIMIT 1`;
        expect(org).toBeDefined();
        const fresh = await loadPolicyFacts(tx, input);
        const shared = await loadPolicyFacts(tx, { ...input, organization: org! });
        expect(shared).toEqual(fresh);
        // The transferred Person: its context boundary is 22:30 local (02:30 UTC next day).
        expect((await loadWindow(tx, t2.id, date)).policyFacts).toEqual(
          await loadPolicyFacts(tx, {
            assignmentIds: [t2.a.school!],
            from: addDays(date, -3),
            to: addDays(date, 3),
          }),
        );
        // The window itself resolves the same facts (and reads the organization once).
        expect((await loadWindow(tx, m.id, date)).policyFacts).toEqual(
          await loadPolicyFacts(tx, {
            assignmentIds: [
              ...(
                await tx.$queryRaw<{ id: string }[]>`
                SELECT id FROM assignments WHERE person_id = ${m.id}::uuid ORDER BY id`
              ).map((r) => r.id),
            ],
            from: addDays(date, -3),
            to: addDays(date, 3),
          }),
        );
      });
    });

    it('review F3: an input the Person lock does not serialize, committed while the window is read, rolls the derivation back for a retry', async () => {
      const { m, date, auth } = await schoolHifdh();
      await session(m.id, at(date, '08:30'), at(date, '15:30'));
      let calls = 0;
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${m.id}::uuid FOR NO KEY UPDATE`;
          const spy = new Proxy(tx, {
            get(target, key) {
              if (key === '$queryRaw') {
                return async (...args: unknown[]) => {
                  calls++;
                  // After the first watermark read: an authorization revocation commits on
                  // another connection (no Person lock is involved).
                  if (calls === 3) await revokeAt(auth, at(date, '12:00'));
                  return (target.$queryRaw as (...a: unknown[]) => Promise<unknown>)(...args);
                };
              }
              return Reflect.get(target, key) as unknown;
            },
          });
          await deriveAndStore(spy, m.id, date, clock.now(), [date]);
        }),
      ).rejects.toMatchObject({ code: 'DERIVATION_INPUT_CHANGED' });
      // Nothing was written; the queue derives it consistently afterwards.
      expect(await allocations(m.id)).toEqual([]);
      await drain();
      const h = (await allocations(m.id)).filter((a) => a.assignmentId === m.a.hifdh);
      expect(h.map((a) => a.overlapStatus)).toEqual(['AUTHORIZED', 'UNAUTHORIZED']);
    });

    it('a worker that claimed and stopped: the lease expires and another worker derives the day', async () => {
      const m = await member(['school']);
      const date = nextDay();
      await session(m.id, at(date, '09:00'), at(date, '10:00'));
      const a = new PhysicalRecomputeJob(prisma, clock, 50);
      const b = new PhysicalRecomputeJob(prisma, clock, 50);
      const [mine] = await pendingItems(m.id);
      expect((await a.claim(1000)).some((c) => c.id === mine!.id)).toBe(true);
      expect((await b.claim(1000)).some((c) => c.id === mine!.id)).toBe(false);
      clock.advance(PHYSICAL_CLAIM_LEASE_MS + 1);
      const claimed = (await b.claim(1000)).filter((c) => c.person_id === m.id);
      expect(claimed.map((c) => c.id)).toEqual([mine!.id]);
      expect(await b.processOne(claimed[0]!)).toBe(true);
      expect((await dayRow(m.id, date)).derivationState).toBe('FULL');
      // The stopped worker resumes later: nothing is left for it to acknowledge.
      expect(await a.processOne(mine!)).toBe(false);
    });
  });
});
