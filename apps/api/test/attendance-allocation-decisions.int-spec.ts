import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendanceAllocationDecision,
  attendanceAllocationDecisionHistorySchema,
  attendanceAllocationDecisionResultSchema,
  attendanceApprovalResultSchema,
  type AttendancePolicyRules,
  manualAttendanceEventResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LINK_HISTORY_UNVERIFIED } from '../src/attendance-review/self-links.js';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { localDate } from '../src/common/local-date.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connect } from './support/schedule-sql.js';
import { customRole, fixtureLink, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * Phase 4.6C PR-1: allocation decisions (API-CONTRACTS §5b; OPEN-DECISIONS §0ac C1–C5; AT85;
 * BATCH-4.6C-NOTES.md). Real API, real Phase 3 publication, the real recompute consumer, a
 * scratch PostgreSQL database and synthetic data only.
 *
 * As in the approvals suite, the setup runs 70 days back (policies, people, duties, publication),
 * then the application clock moves to the real time and evidence is recorded in the real past.
 * The C2 boundary test runs last: it moves the clock forward again.
 */
describe('attendance allocation decisions (PostgreSQL)', () => {
  const SETUP_LEAD_MS = 70 * 24 * 3_600_000;
  const clock = new ManualClock(Date.now() - SETUP_LEAD_MS);
  const TZ = 'America/Toronto';
  const TODAY = localDate(new Date(), TZ);
  const d = (n: number) => addDays(TODAY, n);
  const FIRST_DAY = -45;
  const LAST_DAY = -14;
  let nextOffset = FIRST_DAY;
  const nextDate = () => {
    if (nextOffset > LAST_DAY) throw new Error('out of scenario dates');
    return d(nextOffset++);
  };
  const ZERO_HASH = '0'.repeat(64);
  const REASON = 'Covered the front desk before class (synthetic)';

  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let t: ReturnType<typeof timetableClient>;
  let holder: pg.Client;
  let holder2: pg.Client;
  let position: string;
  const programs = { school: '', hifdh: '', plain: '' };
  type P = keyof typeof programs;

  let owner: Actor;
  let clerk: Actor;
  let allocator: Actor;
  let allocator2: Actor;
  let allocatorMinors: Actor;
  let orgApprover: Actor;
  let orgOverrider: Actor;
  let schoolManager: Actor;
  let schoolReader: Actor;
  let reader: Actor;
  let selfCurrent: Actor;
  let selfHistory: Actor;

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
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL' as const],
    kioskActions: [] as never[],
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => t.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    if (res.status !== status)
      throw new Error(`expected ${status}, got ${res.status}: ${res.text.slice(0, 900)}`);
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 900) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };

  async function at(date: string, hhmm: string): Promise<Date> {
    const rows = await prisma.$queryRaw<{ at: Date }[]>`
      SELECT ((${date}::date + ${hhmm}::time) AT TIME ZONE 'America/Toronto') AS at`;
    return rows[0]!.at;
  }

  async function policy(mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    return ok(
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Allocation ${mode} ${t.letters()}`,
          reason: 'Synthetic test policy',
          revision: { mode, rules, effectiveFrom: d(-60) },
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
          effectiveFrom: d(-60),
          reason: 'Synthetic',
        },
        randomUUID(),
      ),
      201,
      (v) => v,
    );
  }

  interface World {
    readonly id: string;
    readonly date: string;
    readonly a: Partial<Record<P, string>>;
    /** A VOLUNTEER assignment of the same Person (school program), when asked for. */
    readonly volunteer: string | null;
  }
  const worlds = new Map<string, World>();
  const w = (name: string): World => {
    const found = worlds.get(name);
    if (!found) throw new Error(`no world ${name}`);
    return found;
  };

  /**
   * A Person with one assignment per listed program and a published duty for each of `duties`
   * (school 09:00–12:00, hifdh 12:00–15:00) on a fresh date. Runs during the setup.
   */
  async function world(
    name: string,
    list: P[],
    opts: { duties?: P[]; age?: 'KNOWN_ADULT' | 'UNKNOWN'; volunteer?: boolean } = {},
  ): Promise<World> {
    const id = await t.person(owner, opts.age ?? 'KNOWN_ADULT');
    const eng = await t.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
    const date = nextDate();
    const a: World['a'] = {};
    for (const p of list) {
      a[p] = (
        await t.assignment(owner, eng.id, {
          positionId: position,
          programId: programs[p],
          startDate: d(-60),
        })
      ).id;
    }
    for (const p of opts.duties ?? (['school'] as P[]).filter((x) => list.includes(x))) {
      await t.duty(owner, {
        assignmentId: a[p]!,
        localDate: date,
        localStartTime: p === 'school' ? '09:00' : '12:00',
        localEndTime: p === 'school' ? '12:00' : '15:00',
        label: 'Synthetic duty',
      });
    }
    let volunteer: string | null = null;
    if (opts.volunteer) {
      const v = await t.engagement(owner, id, { kind: 'VOLUNTEER', startDate: d(-60) });
      volunteer = (
        await t.assignment(owner, v.id, {
          positionId: position,
          programId: programs.school,
          startDate: d(-60),
        })
      ).id;
    }
    const made = { id, date, a, volunteer };
    worlds.set(name, made);
    return made;
  }

  async function manual(personId: string, type: string, when: Date, actor: Actor = clerk) {
    return ok(
      await call(actor)(
        'post',
        '/attendance/events',
        { personId, type, occurredAt: when.toISOString(), reason: 'Synthetic manual evidence' },
        randomUUID(),
      ),
      201,
      (v) => manualAttendanceEventResponseSchema.parse(v),
    );
  }
  async function session(x: World, from: string, to: string) {
    await manual(x.id, 'CLOCK_IN', await at(x.date, from));
    await manual(x.id, 'CLOCK_OUT', await at(x.date, to));
  }
  const eventOf = (x: World, type: 'CLOCK_IN' | 'CLOCK_OUT') =>
    prisma.attendanceEvent.findFirstOrThrow({
      where: { personId: x.id, type },
      orderBy: { occurredAt: 'asc' },
    });
  const correctBody = (when: Date) => ({
    correctedOccurredAt: when.toISOString(),
    reason: 'The kiosk clock was wrong (synthetic)',
  });
  async function drain(): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const r = await jobs.recompute.run();
      if ((r.details?.claimed ?? 0) === 0) return;
    }
    throw new Error('the recompute queue did not drain');
  }

  /** The Person-day (owner date) derivation the reviewer sees. */
  async function personDay(x: World) {
    const rows = await prisma.$queryRaw<{ state: string; hash: string | null; version: number }[]>`
      SELECT derivation_state::text AS state, encode(derivation_hash, 'hex') AS hash,
             derivation_version AS version
      FROM attendance_days WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date`;
    if (!rows[0]) throw new Error('no attendance day');
    return rows[0];
  }
  async function assignmentDay(x: World, p: P) {
    const rows = await prisma.$queryRaw<
      { hash: string | null; attributed_ms: bigint; state: string }[]
    >`
      SELECT encode(derivation_hash, 'hex') AS hash, attributed_ms,
             derivation_state::text AS state
      FROM attendance_day_assignments
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date
        AND assignment_id = ${x.a[p]!}::uuid`;
    if (!rows[0]) throw new Error('no assignment-day');
    return rows[0];
  }
  /** DECIDED allocation rows of the owner date, as `assignment start–end decision`. */
  async function decided(x: World) {
    const rows = await prisma.$queryRaw<
      { assignment_id: string; start_at: Date; end_at: Date; decision: string }[]
    >`
      SELECT assignment_id, start_at, end_at, allocation_decision_id AS decision
      FROM attendance_allocations
      WHERE person_id = ${x.id}::uuid AND owner_date = ${x.date}::date AND role = 'DECIDED'
      ORDER BY start_at`;
    return rows.map((r) => ({
      assignmentId: r.assignment_id,
      start: r.start_at.toISOString(),
      end: r.end_at.toISOString(),
      decision: r.decision,
    }));
  }
  async function openUnscheduled(x: World) {
    const rows = await prisma.$queryRaw<{ type: string; details: Record<string, unknown> }[]>`
      SELECT type::text AS type, details FROM attendance_exceptions
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date AND status = 'OPEN'
        AND type IN ('UNSCHEDULED_ATTENDANCE', 'AMBIGUOUS_ALLOCATION')
      ORDER BY details->>'startAt'`;
    return rows;
  }
  async function decisionRows(x: World) {
    return prisma.$queryRaw<
      { id: string; assignment_id: string | null; supersedes: string | null }[]
    >`
      SELECT id, assignment_id, supersedes_decision_id AS supersedes
      FROM attendance_allocation_decisions WHERE person_id = ${x.id}::uuid ORDER BY decided_at, id`;
  }
  async function pendingRequests(x: World) {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_recompute_requests
      WHERE person_id = ${x.id}::uuid AND processed_at IS NULL`;
    return rows[0]!.n;
  }

  interface ItemIn {
    from: string;
    to: string;
    assignmentId: string | null;
    supersedesDecisionId?: string;
  }
  async function body(x: World, items: ItemIn[], extra: Record<string, unknown> = {}) {
    const day = await personDay(x);
    return {
      personId: x.id,
      ownerDate: x.date,
      derivationVersion: day.version ?? 1,
      derivationHash: day.hash ?? ZERO_HASH,
      items: await Promise.all(
        items.map(async (i) => ({
          startAt: (await at(x.date, i.from)).toISOString(),
          endAt: (await at(x.date, i.to)).toISOString(),
          assignmentId: i.assignmentId,
          ...(i.supersedesDecisionId ? { supersedesDecisionId: i.supersedesDecisionId } : {}),
        })),
      ),
      reason: REASON,
      ...extra,
    };
  }
  const post = (actor: Actor, b: object, key: string | null = randomUUID()) =>
    call(actor)('post', '/attendance/allocation-decisions', b, key ?? undefined);
  async function record(actor: Actor, x: World, items: ItemIn[]) {
    return ok(await post(actor, await body(x, items)), 201, (v) =>
      attendanceAllocationDecisionResultSchema.parse(v),
    ).decisions;
  }
  const historyRes = (actor: Actor, x: World | string, from?: string, to?: string) => {
    const id = typeof x === 'string' ? x : x.id;
    const date = typeof x === 'string' ? d(-30) : x.date;
    return call(actor)(
      'get',
      `/attendance/people/${id}/allocation-decisions?from=${from ?? date}&to=${to ?? date}`,
    );
  };
  const history = async (actor: Actor, x: World) =>
    ok(await historyRes(actor, x), 200, (v) => attendanceAllocationDecisionHistorySchema.parse(v))
      .items;
  const approve = async (actor: Actor, x: World, p: P, extra: Record<string, unknown> = {}) =>
    ok(
      await call(actor)(
        'post',
        '/attendance/approvals',
        {
          items: [
            {
              personId: x.id,
              date: x.date,
              assignmentId: x.a[p]!,
              derivationHash: (await assignmentDay(x, p)).hash ?? ZERO_HASH,
              ...extra,
            },
          ],
        },
        randomUUID(),
      ),
      200,
      (v) => attendanceApprovalResultSchema.parse(v),
    ).results[0]!;
  const approvalRow = (x: World, p: P) =>
    prisma.attendanceApproval.findUnique({
      where: {
        personId_localDate_assignmentId: {
          personId: x.id,
          localDate: new Date(`${x.date}T00:00:00Z`),
          assignmentId: x.a[p]!,
        },
      },
    });
  async function dismissUnscheduled(x: World) {
    const rows = await prisma.$queryRaw<{ id: string; version: number }[]>`
      SELECT id, version FROM attendance_exceptions
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date AND status = 'OPEN'
        AND type IN ('UNSCHEDULED_ATTENDANCE', 'AMBIGUOUS_ALLOCATION')`;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      ok(
        await call(owner)('post', `/attendance/exceptions/${r.id}/resolve`, {
          version: r.version,
          resolution: 'DISMISSED',
          reason: 'Reviewed with the supervisor (synthetic)',
        }),
        200,
        (v) => v,
      );
    }
  }
  const denials = (personId: string, where: string) =>
    prisma.auditEvent.findMany({
      where: {
        action: 'access.denied',
        subjectId: personId,
        details: { path: ['where'], equals: where },
      },
    });

  async function waitForLockWaiters(n = 1): Promise<void> {
    const probe = await connect(scratch.url);
    try {
      for (let i = 0; i < 500; i++) {
        const r = await probe.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        );
        if (Number(r.rows[0]?.n ?? 0) >= n) return;
        await new Promise((r2) => setTimeout(r2, 10));
      }
      throw new Error(`fewer than ${n} lock waiters appeared`);
    } finally {
      await probe.end();
    }
  }

  /** Hashes of the worlds no decision ever touches (byte-identical at the end). */
  const untouched = ['plainDay', 'plainAmbiguous'];
  const untouchedHashes = new Map<string, string>();

  beforeAll(async () => {
    scratch = await createScratchDatabase('attalloc');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    jobs = app.get(AttendanceJobsService);
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    position = await t.position(owner, `Synthetic Teacher ${t.letters()}`);
    programs.school = await t.program(owner, `Synthetic school ${t.letters()}`);
    programs.hifdh = await t.program(owner, `Synthetic hifdh ${t.letters()}`);
    programs.plain = await t.program(owner, `Synthetic office ${t.letters()}`);
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    const timed = await policy('TIMED', timedRules);
    await bind(timed, 'PROGRAM', programs.school);
    await bind(timed, 'PROGRAM', programs.hifdh);

    // The C2 boundary worlds take the two oldest dates (−45 and −44).
    await world('old63', ['school']);
    await world('edge62', ['school']);
    await world('at85', ['school', 'hifdh'], { duties: ['school'] });
    await world('c5', ['school', 'plain'], { volunteer: true });
    await world('sql', ['school'], { volunteer: true });
    await world('minor', ['school'], { age: 'UNKNOWN' });
    for (const name of [
      'appr',
      'stale',
      'scope',
      'selfCur',
      'selfHist',
      'void',
      'raceDD',
      'raceDC1',
      'raceDC2',
      'raceDA1',
      'raceDA2',
      'dbrace',
      'plainDay',
      'breaks',
    ]) {
      await world(name, ['school']);
    }
    await world('plainAmbiguous', ['school', 'hifdh'], { duties: ['school'] });

    for (const p of [programs.school, programs.hifdh]) {
      const b = await withPreviewToken(
        t,
        owner,
        ackAttendance({ programId: p, from: d(FIRST_DAY), to: d(LAST_DAY) }),
      );
      ok(await call(owner)('post', '/schedules/publications', b, randomUUID()), 201, (v) => v);
    }

    const managerRole = await customRole(
      app,
      'Attendance recorder',
      ['attendance.manage', 'attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolManager = await scopedActor(
      app,
      'Synthetic School Recorder',
      managerRole,
      'PROGRAM',
      programs.school,
    );
    const readerRole = await customRole(
      app,
      'Attendance reader',
      ['attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolReader = await scopedActor(
      app,
      'Synthetic School Reader',
      readerRole,
      'PROGRAM',
      programs.school,
    );
    clerk = await actorWithPermissions(
      app,
      ['attendance.manage', 'attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Synthetic Clerk',
    );
    const managePerms = ['attendance.manage', 'attendance.read', 'workforce.read'] as const;
    allocator = await actorWithPermissions(app, [...managePerms], 'Synthetic Allocator');
    allocator2 = await actorWithPermissions(app, [...managePerms], 'Synthetic Second Allocator');
    allocatorMinors = await actorWithPermissions(
      app,
      [...managePerms, 'workforce.read_minors'],
      'Synthetic Minors Allocator',
    );
    orgApprover = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.read', 'workforce.read'],
      'Synthetic Org Approver',
    );
    orgOverrider = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.manage', 'attendance.read', 'workforce.read'],
      'Synthetic Org Overrider',
    );
    reader = await actorWithPermissions(
      app,
      ['attendance.read', 'workforce.read'],
      'Synthetic Org Reader',
    );
    selfCurrent = await actorWithPermissions(app, [...managePerms], 'Synthetic Linked Allocator');
    selfHistory = await actorWithPermissions(
      app,
      [...managePerms],
      'Synthetic Formerly Linked Allocator',
    );

    clock.advance(Date.now() + 60_000 - clock.now().getTime());
    const refresh = async (a: Actor): Promise<Actor> => ({
      user: a.user,
      session: await signIn(app, a.user),
    });
    owner = await refresh(owner);
    clerk = await refresh(clerk);
    allocator = await refresh(allocator);
    allocator2 = await refresh(allocator2);
    allocatorMinors = await refresh(allocatorMinors);
    orgApprover = await refresh(orgApprover);
    orgOverrider = await refresh(orgOverrider);
    schoolManager = await refresh(schoolManager);
    schoolReader = await refresh(schoolReader);
    reader = await refresh(reader);
    selfCurrent = await refresh(selfCurrent);
    selfHistory = await refresh(selfHistory);

    // Evidence: 08:00–12:00 (one unscheduled hour before the school duty) unless noted.
    for (const [name, x] of worlds) {
      if (name === 'at85') {
        await session(x, '07:00', '13:00');
      } else if (name === 'breaks') {
        // A 15-minute break inside the unscheduled hour (C4).
        await manual(x.id, 'CLOCK_IN', await at(x.date, '08:00'));
        await manual(x.id, 'BREAK_START', await at(x.date, '08:10'));
        await manual(x.id, 'BREAK_END', await at(x.date, '08:25'));
        await manual(x.id, 'CLOCK_OUT', await at(x.date, '12:00'));
      } else {
        await session(x, '08:00', '12:00');
      }
    }
    await drain();

    await fixtureLink(prisma, selfCurrent.user.id, w('selfCur').id);
    await fixtureLink(prisma, selfHistory.user.id, w('selfHist').id);
    await fixtureLink(prisma, selfHistory.user.id, w('selfHist').id, 'unlink');
    for (const name of untouched) untouchedHashes.set(name, (await personDay(w(name))).hash!);
    holder = await connect(scratch.url);
    holder2 = await connect(scratch.url);
  }, 600_000);

  afterEach(async () => {
    await holder?.query('ROLLBACK');
    await holder2?.query('ROLLBACK');
  });

  afterAll(async () => {
    await holder?.end();
    await holder2?.end();
    if (prisma) {
      const violations = await prisma.$queryRaw<
        unknown[]
      >`SELECT * FROM attendance_invariant_violations`;
      expect(violations).toEqual([]);
    }
    await app?.close();
    await scratch?.drop();
  });

  const iso = async (x: World, hhmm: string) => (await at(x.date, hhmm)).toISOString();

  // =============================================================================================
  describe('AT85 and the derivation', () => {
    it('every scenario day is FULL with unscheduled (or ambiguous) time flagged', async () => {
      for (const [name, x] of worlds) {
        expect({ name, state: (await personDay(x)).state }).toEqual({ name, state: 'FULL' });
      }
      expect((await openUnscheduled(w('at85'))).map((e) => e.type)).toEqual([
        'AMBIGUOUS_ALLOCATION',
        'AMBIGUOUS_ALLOCATION',
      ]);
      expect((await openUnscheduled(w('plainDay'))).map((e) => e.type)).toEqual([
        'UNSCHEDULED_ATTENDANCE',
      ]);
    });

    it('AT85: two unscheduled intervals of one session are allocated separately; a later clock-in correction keeps the decision; a superseding decision replaces one; the hash changes each time', async () => {
      const x = w('at85');
      const hashes = [(await personDay(x)).hash!];
      const schoolBefore = (await assignmentDay(x, 'school')).attributed_ms;

      const [a] = await record(allocator, x, [
        { from: '07:00', to: '09:00', assignmentId: x.a.school! },
      ]);
      expect(a!.current).toBe(true);
      // The second interval waits for the recomputation of the first (no settled hash yet).
      problem(
        await post(
          allocator,
          await body(x, [{ from: '12:00', to: '13:00', assignmentId: x.a.hifdh! }]),
        ),
        409,
        'ATTENDANCE_RECOMPUTE_PENDING',
      );
      await drain();
      hashes.push((await personDay(x)).hash!);
      const [b] = await record(allocator, x, [
        { from: '12:00', to: '13:00', assignmentId: x.a.hifdh! },
      ]);
      await drain();
      hashes.push((await personDay(x)).hash!);
      expect(await decided(x)).toEqual([
        {
          assignmentId: x.a.school!,
          start: await iso(x, '07:00'),
          end: await iso(x, '09:00'),
          decision: a!.id,
        },
        {
          assignmentId: x.a.hifdh!,
          start: await iso(x, '12:00'),
          end: await iso(x, '13:00'),
          decision: b!.id,
        },
      ]);
      expect(await openUnscheduled(x)).toEqual([]);
      expect((await assignmentDay(x, 'school')).attributed_ms - schoolBefore).toBe(
        BigInt(2 * 3_600_000),
      );

      // A later clock-in correction (07:00 → 07:30) replaces the session; the decision still
      // applies to the unscheduled time it covers (B-17).
      const clockIn = await eventOf(x, 'CLOCK_IN');
      ok(
        await call(owner)(
          'post',
          `/attendance/events/${clockIn.id}/correct`,
          correctBody(await at(x.date, '07:30')),
          randomUUID(),
        ),
        201,
        (v) => v,
      );
      await drain();
      hashes.push((await personDay(x)).hash!);
      expect((await decided(x)).map((r) => [r.start, r.decision])).toEqual([
        [await iso(x, '07:30'), a!.id],
        [await iso(x, '12:00'), b!.id],
      ]);

      // A superseding decision gives 12:00–13:00 to the school assignment instead.
      const [b2] = await record(allocator, x, [
        { from: '12:00', to: '13:00', assignmentId: x.a.school!, supersedesDecisionId: b!.id },
      ]);
      expect(b2!.supersedesDecisionId).toBe(b!.id);
      await drain();
      hashes.push((await personDay(x)).hash!);
      expect((await decided(x)).map((r) => [r.assignmentId, r.decision])).toEqual([
        [x.a.school!, a!.id],
        [x.a.school!, b2!.id],
      ]);

      // Superseding an already superseded decision is refused (the history stays linear).
      problem(
        await post(
          allocator,
          await body(x, [
            { from: '12:00', to: '13:00', assignmentId: x.a.hifdh!, supersedesDecisionId: b!.id },
          ]),
        ),
        409,
        'CONFLICT',
      );

      // A revocation returns the time to AMBIGUOUS, flagged again.
      await record(allocator, x, [
        { from: '07:00', to: '09:00', assignmentId: null, supersedesDecisionId: a!.id },
      ]);
      await drain();
      hashes.push((await personDay(x)).hash!);
      expect((await decided(x)).map((r) => r.decision)).toEqual([b2!.id]);
      expect((await openUnscheduled(x)).map((e) => e.type)).toEqual(['AMBIGUOUS_ALLOCATION']);
      expect(new Set(hashes).size).toBe(hashes.length);

      // History: every decision, current, superseded and revoking, auditable.
      const h = await history(allocator, x);
      expect(h).toHaveLength(4);
      const byId = new Map(h.map((r) => [r.id, r] as const));
      expect(byId.get(a!.id)).toMatchObject({ current: false, assignmentId: x.a.school });
      expect(byId.get(b!.id)).toMatchObject({ current: false, supersededByDecisionId: b2!.id });
      expect(byId.get(b2!.id)).toMatchObject({ current: true, supersedesDecisionId: b!.id });
      const revocation = h.find((r) => r.assignmentId === null)!;
      expect(revocation).toMatchObject({ current: true, supersedesDecisionId: a!.id });
      // The revocation keeps the (since replaced) session of the decision it revokes.
      expect(revocation.sessionId).toBe(a!.sessionId);
      const audits = await prisma.auditEvent.findMany({
        where: {
          action: 'attendance.allocation_decision.recorded',
          subjectId: { in: [...byId.keys()] },
        },
      });
      expect(audits).toHaveLength(4);
    });

    it('review M1: a PROGRAM reader sees DECIDED time of its program only, never the ambiguity flag or unscheduled time', async () => {
      const x = w('at85');
      type View = {
        visibility: string;
        allocations: { role: string; assignmentId: string | null; ambiguous: boolean }[];
      };
      const view = async (a: Actor) =>
        ok(
          await call(a)('get', `/attendance/people/${x.id}/day?date=${x.date}`),
          200,
          (v) => v as View,
        );
      const full = await view(allocator);
      expect(full.visibility).toBe('FULL');
      expect(full.allocations.some((r) => r.role === 'DECIDED' && r.ambiguous)).toBe(true);
      const clipped = await view(schoolReader);
      expect(clipped.visibility).toBe('CLIPPED');
      expect(clipped.allocations.filter((r) => r.role === 'DECIDED')).toHaveLength(1);
      expect(clipped.allocations.every((r) => !r.ambiguous && r.role !== 'UNSCHEDULED')).toBe(true);
      expect(clipped.allocations.every((r) => r.assignmentId === x.a.school)).toBe(true);
    });

    it('C4: break time inside allocated time follows the target policy (UNPAID here)', async () => {
      const x = w('breaks');
      await record(allocator, x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      await drain();
      const rows = await prisma.$queryRaw<
        { net_ms: bigint; unpaid_break_ms: bigint; unclassified_break_ms: bigint }[]
      >`
        SELECT net_ms, unpaid_break_ms, unclassified_break_ms FROM attendance_allocations
        WHERE person_id = ${x.id}::uuid AND owner_date = ${x.date}::date AND role = 'DECIDED'`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        net_ms: BigInt(45 * 60_000),
        unpaid_break_ms: BigInt(15 * 60_000),
        unclassified_break_ms: 0n,
      });
    });

    it('C5 and C3: scheduled time, time outside a closed session, a volunteer, NONE-mode, foreign or unknown target are all refused alike; nothing written', async () => {
      const x = w('c5');
      const before = await personDay(x);
      const pending = await pendingRequests(x);
      const attempts: ItemIn[] = [
        { from: '08:00', to: '10:00', assignmentId: x.a.school! }, // reaches the school duty
        { from: '07:00', to: '08:30', assignmentId: x.a.school! }, // before the session
        { from: '08:00', to: '09:00', assignmentId: x.volunteer! }, // C3
        { from: '08:00', to: '09:00', assignmentId: x.a.plain! }, // NONE mode
        { from: '08:00', to: '09:00', assignmentId: w('at85').a.school! }, // another Person's
        { from: '08:00', to: '09:00', assignmentId: randomUUID() }, // unknown
      ];
      const details = new Set<string>();
      for (const item of attempts) {
        const p = problem(
          await post(allocator, await body(x, [item])),
          409,
          'ALLOCATION_NOT_APPLICABLE',
        );
        details.add(p.detail ?? '');
      }
      expect(details.size).toBe(1);
      expect(await decisionRows(x)).toEqual([]);
      expect(await pendingRequests(x)).toBe(pending);
      expect(await personDay(x)).toEqual(before);
      // Correction-request acceptance as WRONG_ASSIGNMENT stays refused (C5): exception resolve
      // still rejects allocateToAssignmentId.
      const ex = await prisma.$queryRaw<{ id: string; version: number }[]>`
        SELECT id, version FROM attendance_exceptions WHERE person_id = ${x.id}::uuid
          AND status = 'OPEN' LIMIT 1`;
      const res = await call(owner)('post', `/attendance/exceptions/${ex[0]!.id}/resolve`, {
        version: ex[0]!.version,
        resolution: 'RESOLVED',
        reason: 'Allocate to school (synthetic)',
        allocateToAssignmentId: x.a.school!,
      });
      expect(res.status).toBe(400);
    });

    it('the decisions of other Persons leave their days byte-identical', async () => {
      await drain();
      for (const name of untouched) {
        expect({ name, hash: (await personDay(w(name))).hash }).toEqual({
          name,
          hash: untouchedHashes.get(name),
        });
      }
    });
  });

  // =============================================================================================
  describe('binding, idempotency and C2', () => {
    it('a stale hash or version → ATTENDANCE_CHANGED; nothing written', async () => {
      const x = w('stale');
      const item = { from: '08:00', to: '09:00', assignmentId: x.a.school! };
      problem(
        await post(allocator, await body(x, [item], { derivationHash: 'ab'.repeat(32) })),
        409,
        'ATTENDANCE_CHANGED',
      );
      problem(
        await post(allocator, await body(x, [item], { derivationVersion: 2 })),
        409,
        'ATTENDANCE_CHANGED',
      );
      expect(await decisionRows(x)).toEqual([]);
    });

    it('Idempotency-Key: required; a replay returns the stored result with the replay header; another body → 409', async () => {
      const x = w('stale');
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      problem(await post(allocator, b, null), 400, 'VALIDATION_FAILED');
      const key = randomUUID();
      const first = await post(allocator, b, key);
      expect(first.status).toBe(201);
      expect(first.headers['cache-control']).toBe('no-store');
      const again = await post(allocator, b, key);
      expect(again.status).toBe(201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(again.body).toEqual(first.body);
      problem(await post(allocator, { ...b, reason: `${REASON}!` }, key), 409, 'CONFLICT');
      expect(await decisionRows(x)).toHaveLength(1);
      // The day is not settled until the consumer runs.
      problem(await post(allocator, b), 409, 'ATTENDANCE_RECOMPUTE_PENDING');
      await drain();
    });

    it('C2: a future owner date is refused (CORRECTION_OUT_OF_RANGE)', async () => {
      const x = w('stale');
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      problem(await post(allocator, { ...b, ownerDate: d(1) }), 409, 'CORRECTION_OUT_OF_RANGE');
    });

    it('history: ORGANIZATION attendance.read; at most 63 days; no-store', async () => {
      const x = w('stale');
      const res = await historyRes(reader, x);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      problem(await historyRes(reader, x, d(-80), d(-10)), 400, 'VALIDATION_FAILED');
    });
  });

  // =============================================================================================
  describe('authorization and privacy', () => {
    it('ORGANIZATION only: a PROGRAM recorder or reader is refused (403, audited); no attendance.manage → 403', async () => {
      const x = w('scope');
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      problem(await post(schoolManager, b), 403, 'FORBIDDEN');
      problem(await historyRes(schoolReader, x), 403, 'FORBIDDEN');
      problem(await post(reader, b), 403, 'FORBIDDEN');
      expect(await decisionRows(x)).toEqual([]);
      const audited = await prisma.auditEvent.findMany({
        where: {
          action: 'access.denied',
          actorUserId: schoolManager.user.id,
          details: { path: ['where'], equals: 'allocation_decision' },
        },
      });
      expect(audited.length).toBeGreaterThan(0);
    });

    it('a protected Person needs workforce.read_minors (404 exactly like an unknown Person); every access is audited minimally', async () => {
      const x = w('minor');
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      const hidden = problem(await post(allocator, b), 404, 'NOT_FOUND');
      const unknown = problem(
        await post(allocator, { ...b, personId: randomUUID() }),
        404,
        'NOT_FOUND',
      );
      expect(hidden.detail).toBe(unknown.detail);
      problem(await historyRes(allocator, x), 404, 'NOT_FOUND');
      expect(await decisionRows(x)).toEqual([]);

      await record(allocatorMinors, x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      expect(await history(allocatorMinors, x)).toHaveLength(1);
      const views = await prisma.auditEvent.findMany({
        where: {
          action: 'attendance.allocation_decision.protected_viewed',
          subjectId: x.id,
        },
        orderBy: { occurredAt: 'asc' },
      });
      expect(views.map((v) => (v.details as { operation: string }).operation).sort()).toEqual([
        'history',
        'record',
      ]);
      for (const v of views) {
        expect(Object.keys(v.details as object).sort()).toEqual(['items', 'operation', 'view']);
      }
      await drain();
    });

    it('C1: a current link → SELF_ENTRY before visibility; a former link → SELF_ENTRY; audited with the basis', async () => {
      const cur = w('selfCur');
      problem(
        await post(
          selfCurrent,
          await body(cur, [{ from: '08:00', to: '09:00', assignmentId: cur.a.school! }]),
        ),
        403,
        'SELF_ENTRY',
      );
      const hist = w('selfHist');
      problem(
        await post(
          selfHistory,
          await body(hist, [{ from: '08:00', to: '09:00', assignmentId: hist.a.school! }]),
        ),
        403,
        'SELF_ENTRY',
      );
      const bases = async (id: string) =>
        (await denials(id, 'self_allocation')).map((r) => (r.details as { basis: string }).basis);
      expect(await bases(cur.id)).toEqual(['current']);
      expect(await bases(hist.id)).toEqual(['history']);
      expect(await decisionRows(cur)).toEqual([]);
      expect(await decisionRows(hist)).toEqual([]);
    });

    it('C1: an account whose link history cannot be verified fails closed for every Person', async () => {
      const a = await actorWithPermissions(
        app,
        ['attendance.manage', 'attendance.read', 'workforce.read'],
        'Synthetic Unverifiable Allocator',
      );
      // Written outside the API: no audited link record exists.
      await prisma.$executeRaw`UPDATE users SET person_id = ${w('plainDay').id}::uuid WHERE id = ${a.user.id}::uuid`;
      const x = w('scope');
      const p = problem(
        await post(a, await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }])),
        403,
        'SELF_ENTRY',
      );
      expect(p.detail).toBe(LINK_HISTORY_UNVERIFIED);
      expect(await decisionRows(x)).toEqual([]);
    });

    it('an unverified session of an MFA-requiring account is refused (MFA_REQUIRED)', async () => {
      const user = await createTestUser(app, { displayName: 'Synthetic late admin' });
      await grantRole(app, user.id, 'EMPLOYEE');
      const s = await signIn(app, user);
      await grantRole(app, user.id, 'ADMIN');
      const x = w('scope');
      problem(
        await post(
          { user, session: s },
          await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]),
        ),
        403,
        'MFA_REQUIRED',
      );
    });
  });

  // =============================================================================================
  describe('approvals (C1 authorship and invalidation)', () => {
    it('the recorder is an author: approving needs an ORGANIZATION override with a reason; a revocation invalidates the approval', async () => {
      const x = w('appr');
      expect((await approve(orgApprover, x, 'school')).outcome).toBe('BLOCKING_EXCEPTIONS');
      await record(orgOverrider, x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      // Still blocked until the consumer re-derives the day (the exception is open until then).
      expect((await approve(orgApprover, x, 'school')).outcome).toBe('BLOCKING_EXCEPTIONS');
      await drain();
      const authored = await prisma.$queryRaw<{ a: boolean; b: boolean }[]>`
        SELECT attendance_approval_authored(${orgOverrider.user.id}::uuid, ${x.id}::uuid, ${x.date}::date) AS a,
               attendance_approval_authored(${orgApprover.user.id}::uuid, ${x.id}::uuid, ${x.date}::date) AS b`;
      expect(authored[0]).toEqual({ a: true, b: false });
      // Review M2: the day before counts too (a corrected clock-in can move the session that
      // holds the time to the previous owner date); two days before does not.
      const around = await prisma.$queryRaw<{ before: boolean; far: boolean }[]>`
        SELECT attendance_approval_authored(${orgOverrider.user.id}::uuid, ${x.id}::uuid, ${addDays(x.date, -1)}::date) AS before,
               attendance_approval_authored(${orgOverrider.user.id}::uuid, ${x.id}::uuid, ${addDays(x.date, -2)}::date) AS far`;
      expect(around[0]).toEqual({ before: true, far: false });
      expect((await approve(orgOverrider, x, 'school')).outcome).toBe('SEPARATION_OF_DUTIES');
      const r = await approve(orgOverrider, x, 'school', {
        separationOverride: { reason: 'Only reviewer on duty this week (synthetic)' },
      });
      expect(r.outcome).toBe('APPROVED');
      expect(r.separationOverride).toBe(true);

      const [dec] = await history(allocator, x);
      await record(allocator, x, [
        { from: '08:00', to: '09:00', assignmentId: null, supersedesDecisionId: dec!.id },
      ]);
      await drain();
      const row = (await approvalRow(x, 'school'))!;
      expect(row.status).toBe('PENDING');
      // The revoked hour is flagged again: a new blocking exception invalidates the decision.
      expect(row.lastCause).toBe('BLOCKING_EXCEPTION');
      expect(row.lastAction).toBe('INVALIDATED');
    });
  });

  // =============================================================================================
  describe('corrections, replacement and void', () => {
    it('a voided session leaves no attributed time; the decision stays auditable and can still be revoked', async () => {
      const x = w('void');
      const [dec] = await record(allocator, x, [
        { from: '08:00', to: '09:00', assignmentId: x.a.school! },
      ]);
      await drain();
      expect(await decided(x)).toHaveLength(1);
      const clockIn = await eventOf(x, 'CLOCK_IN');
      ok(
        await call(owner)(
          'post',
          `/attendance/events/${clockIn.id}/void`,
          { voidScope: 'EVENT', reason: 'Recorded in error (synthetic)' },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
      await drain();
      expect(await decided(x)).toEqual([]);
      const allocs = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM attendance_allocations
        WHERE person_id = ${x.id}::uuid AND owner_date = ${x.date}::date`;
      expect(allocs[0]!.n).toBe(0);
      expect((await history(allocator, x))[0]).toMatchObject({ id: dec!.id, current: true });
      // Nothing to allocate any more.
      problem(
        await post(
          allocator,
          await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]),
        ),
        409,
        'ALLOCATION_NOT_APPLICABLE',
      );
      await record(allocator, x, [
        { from: '08:00', to: '09:00', assignmentId: null, supersedesDecisionId: dec!.id },
      ]);
      await drain();
      expect((await history(allocator, x)).map((r) => r.current).sort()).toEqual([false, true]);
    });
  });

  // =============================================================================================
  describe('concurrency (both orders)', () => {
    async function race<A, B>(
      x: World,
      first: () => Promise<A>,
      second: () => Promise<B>,
    ): Promise<[A, B]> {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [x.id]);
      const a = first();
      await waitForLockWaiters(1);
      const b = second();
      await waitForLockWaiters(2);
      await holder.query('COMMIT');
      return Promise.all([a, b]);
    }

    it('two overlapping decisions: exactly one is recorded; never two current allocations', async () => {
      const x = w('raceDD');
      const one = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      const two = await body(x, [{ from: '08:30', to: '09:00', assignmentId: x.a.school! }]);
      const [a, b] = await race(
        x,
        () => post(allocator, one).then((r) => r),
        () => post(allocator2, two).then((r) => r),
      );
      expect(a.status).toBe(201);
      problem(b, 409, 'ATTENDANCE_RECOMPUTE_PENDING');
      expect(await decisionRows(x)).toHaveLength(1);
      await drain();
      expect(await decided(x)).toHaveLength(1);
    });

    it('a decision queued before a correction: both apply; the replacement keeps the decision', async () => {
      const x = w('raceDC1');
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      const out = await eventOf(x, 'CLOCK_OUT');
      const when = await at(x.date, '11:30');
      const [dec, cor] = await race(
        x,
        () => post(allocator, b).then((r) => r),
        () =>
          call(owner)(
            'post',
            `/attendance/events/${out.id}/correct`,
            correctBody(when),
            randomUUID(),
          ).then((r) => r),
      );
      expect([dec.status, cor.status]).toEqual([201, 201]);
      await drain();
      expect((await decided(x)).map((r) => [r.start, r.end])).toEqual([
        [await iso(x, '08:00'), await iso(x, '09:00')],
      ]);
    });

    it('a correction queued before a decision: the decision waits for the recomputation', async () => {
      const x = w('raceDC2');
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      const out = await eventOf(x, 'CLOCK_OUT');
      const when = await at(x.date, '11:30');
      const [cor, dec] = await race(
        x,
        () =>
          call(owner)(
            'post',
            `/attendance/events/${out.id}/correct`,
            correctBody(when),
            randomUUID(),
          ).then((r) => r),
        () => post(allocator, b).then((r) => r),
      );
      expect(cor.status).toBe(201);
      problem(dec, 409, 'ATTENDANCE_RECOMPUTE_PENDING');
      expect(await decisionRows(x)).toEqual([]);
      await drain();
      await record(allocator, x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      await drain();
      expect(await decided(x)).toHaveLength(1);
    });

    it('an approval queued before a decision is recorded, then invalidated by the recomputation', async () => {
      const x = w('raceDA1');
      await dismissUnscheduled(x);
      await drain();
      const appr = {
        items: [
          {
            personId: x.id,
            date: x.date,
            assignmentId: x.a.school!,
            derivationHash: (await assignmentDay(x, 'school')).hash!,
          },
        ],
      };
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      const [a, dec] = await race(
        x,
        () => call(orgApprover)('post', '/attendance/approvals', appr, randomUUID()).then((r) => r),
        () => post(allocator, b).then((r) => r),
      );
      expect(attendanceApprovalResultSchema.parse(a.body).results[0]!.outcome).toBe('APPROVED');
      expect(dec.status).toBe(201);
      await drain();
      expect((await approvalRow(x, 'school'))!.status).toBe('PENDING');
    });

    it('a decision queued before an approval makes the approval wait (ATTENDANCE_RECOMPUTE_PENDING)', async () => {
      const x = w('raceDA2');
      await dismissUnscheduled(x);
      await drain();
      const appr = {
        items: [
          {
            personId: x.id,
            date: x.date,
            assignmentId: x.a.school!,
            derivationHash: (await assignmentDay(x, 'school')).hash!,
          },
        ],
      };
      const b = await body(x, [{ from: '08:00', to: '09:00', assignmentId: x.a.school! }]);
      const [dec, a] = await race(
        x,
        () => post(allocator, b).then((r) => r),
        () => call(orgApprover)('post', '/attendance/approvals', appr, randomUUID()).then((r) => r),
      );
      expect(dec.status).toBe(201);
      expect(attendanceApprovalResultSchema.parse(a.body).results[0]!.outcome).toBe(
        'ATTENDANCE_RECOMPUTE_PENDING',
      );
      expect(await approvalRow(x, 'school')).toBeNull();
      await drain();
      expect((await approve(orgApprover, x, 'school')).outcome).toBe('APPROVED');
    });

    it('direct SQL, both orders: the second of two overlapping inserts waits on the Person and is refused', async () => {
      const x = w('dbrace');
      const sid = (
        await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM timed_sessions WHERE person_id = ${x.id}::uuid AND status = 'CLOSED'`
      )[0]!.id;
      const insert = async (c: pg.Client, from: string, to: string) => {
        await c.query(
          `INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'ALLOCATION_DECISION', now()) ON CONFLICT DO NOTHING`,
          [x.id, x.date],
        );
        return c
          .query(
            `INSERT INTO attendance_allocation_decisions (id, person_id, session_id, owner_date,
               start_at, end_at, assignment_id, reason, decided_by_id, decided_at, correlation_id)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'Synthetic direct', $7, now(),
               gen_random_uuid())`,
            [
              x.id,
              sid,
              x.date,
              await at(x.date, from),
              await at(x.date, to),
              x.a.school,
              owner.user.id,
            ],
          )
          .then(
            () => null,
            (e: Error) => e.message,
          );
      };
      for (const [first, second, a, b] of [
        [holder, holder2, ['08:00', '08:30'], ['08:15', '08:45']],
        [holder2, holder, ['08:45', '09:00'], ['08:50', '08:55']],
      ] as const) {
        await first.query('BEGIN');
        expect(await insert(first, a[0], a[1])).toBeNull();
        await second.query('BEGIN');
        const waiting = insert(second, b[0], b[1]);
        await waitForLockWaiters(1);
        await first.query('COMMIT');
        expect(await waiting).toMatch(/^ALLOCATION_DECISION_OVERLAP/);
        await second.query('ROLLBACK');
      }
      expect(await decisionRows(x)).toHaveLength(2);
      await drain();
      expect(await decided(x)).toHaveLength(2);
    });
  });

  // =============================================================================================
  describe('database guards (B13-5)', () => {
    let sid: string;
    let committed: AttendanceAllocationDecision;

    beforeAll(async () => {
      const x = w('sql');
      [committed] = (await record(allocator, x, [
        { from: '08:00', to: '08:30', assignmentId: x.a.school! },
      ])) as [AttendanceAllocationDecision];
      await drain();
      sid = committed.sessionId;
    });

    interface Row {
      person?: string;
      session?: string;
      ownerDate?: string;
      from?: string;
      to?: string;
      assignment?: string | null;
      decidedBy?: string;
      decidedAt?: string;
      supersedes?: string | null;
    }
    const values = async (r: Row) => {
      const x = w('sql');
      return [
        r.person ?? x.id,
        r.session ?? sid,
        r.ownerDate ?? x.date,
        await at(x.date, r.from ?? '08:30'),
        await at(x.date, r.to ?? '09:00'),
        r.assignment === undefined ? x.a.school : r.assignment,
        r.decidedBy ?? owner.user.id,
        r.decidedAt ?? new Date().toISOString(),
        r.supersedes ?? null,
      ];
    };
    const INSERT = `INSERT INTO attendance_allocation_decisions (id, person_id, session_id,
        owner_date, start_at, end_at, assignment_id, reason, decided_by_id, decided_at,
        supersedes_decision_id, correlation_id)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'Synthetic direct', $7, $8, $9,
        gen_random_uuid()) RETURNING id`;
    async function sql(
      rows: Row[],
      opts: { request?: boolean; isolation?: string } = {},
    ): Promise<string | null> {
      const x = w('sql');
      await holder.query('BEGIN');
      try {
        if (opts.isolation) await holder.query(`SET TRANSACTION ISOLATION LEVEL ${opts.isolation}`);
        if (opts.request !== false) {
          await holder.query(
            `INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
             VALUES (gen_random_uuid(), $1, $2, 'ALLOCATION_DECISION', now()) ON CONFLICT DO NOTHING`,
            [x.id, x.date],
          );
        }
        let prev: string | null = null;
        for (const r of rows) {
          const res: pg.QueryResult<{ id: string }> = await holder.query<{ id: string }>(
            INSERT,
            await values({ ...r, supersedes: r.supersedes === 'PREV' ? prev : r.supersedes }),
          );
          prev = res.rows[0]!.id;
        }
        return null;
      } catch (e) {
        return (e as Error).message;
      } finally {
        await holder.query('ROLLBACK');
      }
    }

    it('a direct INSERT re-checks every rule', async () => {
      const x = w('sql');
      expect(await sql([{}])).toBeNull();
      expect(await sql([{}], { request: false })).toMatch(/pending recompute request/);
      expect(await sql([{}], { isolation: 'REPEATABLE READ' })).toMatch(/READ COMMITTED/);
      expect(await sql([{ from: '07:00', to: '08:30' }])).toMatch(/inside a closed session/);
      expect(await sql([{ ownerDate: addDays(x.date, -1) }])).toMatch(/inside a closed session/);
      expect(await sql([{ assignment: x.volunteer }])).toMatch(/eligible assignment/);
      expect(await sql([{ assignment: w('at85').a.school! }])).toMatch(/eligible assignment/);
      expect(await sql([{ assignment: null }])).toMatch(/revocation_check/);
      expect(await sql([{ from: '08:15', to: '08:45' }])).toMatch(/^ALLOCATION_DECISION_OVERLAP/);
      const late = new Date(Date.parse(`${addDays(x.date, 64)}T17:00:00Z`)).toISOString();
      expect(await sql([{ decidedAt: late }])).toMatch(/^CORRECTION_OUT_OF_RANGE/);
      const early = new Date(Date.parse(`${addDays(x.date, -2)}T17:00:00Z`)).toISOString();
      expect(await sql([{ decidedAt: early }])).toMatch(/^CORRECTION_OUT_OF_RANGE/);
      // An account linked to another Person is not refused.
      expect(await sql([{ decidedBy: selfCurrent.user.id }])).toBeNull();
    });

    it('C1 directly: an account linked to the Person now or earlier is refused (SELF_ALLOCATION)', async () => {
      for (const [x, user] of [
        [w('selfCur'), selfCurrent.user.id],
        [w('selfHist'), selfHistory.user.id],
      ] as const) {
        const s = (
          await prisma.$queryRaw<{ id: string }[]>`
            SELECT id FROM timed_sessions WHERE person_id = ${x.id}::uuid AND status = 'CLOSED'`
        )[0]!.id;
        await holder.query('BEGIN');
        await holder.query(
          `INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'ALLOCATION_DECISION', now()) ON CONFLICT DO NOTHING`,
          [x.id, x.date],
        );
        const err = await holder
          .query(INSERT, [
            x.id,
            s,
            x.date,
            await at(x.date, '08:00'),
            await at(x.date, '09:00'),
            x.a.school,
            user,
            new Date().toISOString(),
            null,
          ])
          .then(
            () => null,
            (e: Error) => e.message,
          );
        await holder.query('ROLLBACK');
        expect(err).toMatch(/^SELF_ALLOCATION/);
      }
    });

    it('supersession: only the current decision, with the same interval', async () => {
      const c = committed;
      const x = w('sql');
      expect(
        await sql([
          { from: '08:00', to: '08:30', supersedes: c.id, assignment: null },
          { from: '08:00', to: '08:30', supersedes: c.id, assignment: x.a.school! },
        ]),
      ).toMatch(/^ALREADY_SUPERSEDED/);
      expect(await sql([{ from: '08:00', to: '08:45', supersedes: c.id }])).toMatch(/predecessor/);
      // A revocation keeps its predecessor's session.
      const other = randomUUID();
      expect(
        await sql([
          { from: '08:00', to: '08:30', supersedes: c.id, assignment: null, session: other },
        ]),
      ).toMatch(/predecessor|foreign key/);
    });

    it('append-only: no UPDATE, DELETE or TRUNCATE', async () => {
      for (const stmt of [
        `UPDATE attendance_allocation_decisions SET reason = 'Changed reason' WHERE id = '${committed.id}'`,
        `DELETE FROM attendance_allocation_decisions WHERE id = '${committed.id}'`,
        'TRUNCATE attendance_allocation_decisions CASCADE',
      ]) {
        await holder.query('BEGIN');
        const err = await holder.query(stmt).then(
          () => null,
          (e: Error) => e.message,
        );
        await holder.query('ROLLBACK');
        expect(err, stmt).toMatch(/append-only|never/);
      }
    });

    it('DECIDED allocations: only by the derivation, only for a current decision, never overlapping (checked at commit)', async () => {
      const x = w('sql');
      const cols = (
        await prisma.$queryRaw<{ c: string }[]>`
          SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS c
          FROM information_schema.columns
          WHERE table_name = 'attendance_allocations' AND column_name <> 'id'`
      )[0]!.c;
      const row = (
        await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM attendance_allocations WHERE person_id = ${x.id}::uuid
            AND owner_date = ${x.date}::date AND role = 'DECIDED'`
      )[0]!.id;
      const copy = `INSERT INTO attendance_allocations (id, ${cols})
        SELECT gen_random_uuid(), ${cols} FROM attendance_allocations WHERE id = '${row}'`;
      const attempt = async (flag: boolean, after?: string) => {
        await holder.query('BEGIN');
        try {
          if (flag)
            await holder.query(`SELECT set_config('iok.attendance_derivation', 'on', true)`);
          await holder.query(copy);
          if (after) await holder.query(after);
          await holder.query('COMMIT');
          return null;
        } catch (e) {
          await holder.query('ROLLBACK');
          return (e as Error).message;
        }
      };
      expect(await attempt(false)).toMatch(/only by the derivation/);
      expect(await attempt(true)).toMatch(/overlaps another allocation/);
      // A DECIDED row without its decision breaks the role check.
      await holder.query('BEGIN');
      await holder.query(`SELECT set_config('iok.attendance_derivation', 'on', true)`);
      const err = await holder
        .query(
          `INSERT INTO attendance_allocations (id, ${cols})
           SELECT gen_random_uuid(), ${cols
             .replace('"allocation_decision_id"', 'NULL')
             .replace(
               'allocation_decision_id',
               'NULL',
             )} FROM attendance_allocations WHERE id = '${row}'`,
        )
        .then(
          () => null,
          (e: Error) => e.message,
        );
      await holder.query('ROLLBACK');
      expect(err).toMatch(/role_check|current decision/);
    });
  });

  // =============================================================================================
  // Last: moves the application clock forward (C2 boundary).
  describe('C2 boundary', () => {
    it('62 days back is accepted; 63 days back is refused (CORRECTION_OUT_OF_RANGE)', async () => {
      const edge = w('edge62');
      const old = w('old63');
      const bEdge = await body(edge, [
        { from: '08:00', to: '09:00', assignmentId: edge.a.school! },
      ]);
      const bOld = await body(old, [{ from: '08:00', to: '09:00', assignmentId: old.a.school! }]);
      // Today becomes edge.date + 62.
      const target = await at(addDays(edge.date, 62), '12:00');
      clock.advance(target.getTime() - clock.now().getTime());
      allocator = { user: allocator.user, session: await signIn(app, allocator.user) };
      problem(await post(allocator, bOld), 409, 'CORRECTION_OUT_OF_RANGE');
      expect(await decisionRows(old)).toEqual([]);
      ok(await post(allocator, bEdge), 201, (v) => v);
      await drain();
      expect(await decided(edge)).toHaveLength(1);
    });
  });
});
