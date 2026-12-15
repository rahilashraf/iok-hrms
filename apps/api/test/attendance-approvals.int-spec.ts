import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendanceApprovalResultItem,
  attendanceApprovalListSchema,
  attendanceApprovalResultSchema,
  attendanceApprovalSchema,
  type AttendancePolicyRules,
  manualAttendanceEventResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { localDate } from '../src/common/local-date.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { signIn } from './support/identity.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connect } from './support/schedule-sql.js';
import { customRole, fixtureLink, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * Batch 4.6B PR-1: attendance-day approvals (API-CONTRACTS §9; ARCHITECTURE §10; OPEN-DECISIONS
 * P4-D17, P4-D18, P4-D28, P4-D32; Owner decisions D-3, D-4; BATCH-4.6B-NOTES.md). Real API, real
 * Phase 3 publication, the real recompute consumer, a scratch PostgreSQL database and synthetic
 * data only.
 *
 * Policies are prospective and corrections are stamped by the database clock, so the setup runs
 * 70 days back (policies, people, duties and publication for dates 44–14 days before today), then
 * the application clock moves to the real time and the evidence is recorded in the real past.
 */
describe('attendance approvals (PostgreSQL)', () => {
  const SETUP_LEAD_MS = 70 * 24 * 3_600_000;
  const clock = new ManualClock(Date.now() - SETUP_LEAD_MS);
  const TZ = 'America/Toronto';
  const TODAY = localDate(new Date(), TZ);
  const d = (n: number) => addDays(TODAY, n);
  const FIRST_DAY = -44;
  const LAST_DAY = -14;
  let nextOffset = FIRST_DAY;
  const nextDate = () => {
    if (nextOffset > LAST_DAY) throw new Error('out of scenario dates');
    return d(nextOffset++);
  };
  const ZERO_HASH = '0'.repeat(64);

  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let t: ReturnType<typeof timetableClient>;
  let holder: pg.Client;
  let position: string;
  const programs = { school: '', hifdh: '' };

  // Actors (synthetic). `clerk` records every manual entry, so no approver authors evidence unless
  // a scenario says so.
  let owner: Actor;
  let clerk: Actor;
  let orgApprover: Actor;
  let orgMinors: Actor;
  let orgOverrider: Actor;
  let schoolApprover: Actor;
  let schoolAuthor: Actor;
  let supervisor: Actor;
  let selfCurrent: Actor;
  let selfHistory: Actor;
  let reopenerLinked: Actor;
  let noApprove: Actor;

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
          name: `Approvals ${mode} ${t.letters()}`,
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
    readonly a: Partial<Record<keyof typeof programs, string>>;
  }
  const worlds = new Map<string, World>();
  const w = (name: string): World => {
    const found = worlds.get(name);
    if (!found) throw new Error(`no world ${name}`);
    return found;
  };

  /**
   * A Person with one assignment per program, a published duty per assignment on a fresh date
   * (school 09:00–12:00, hifdh 12:00–15:00). Runs during the setup (clock 70 days back).
   */
  async function world(
    name: string,
    list: (keyof typeof programs)[],
    opts: { age?: 'KNOWN_ADULT' | 'UNKNOWN'; kind?: 'EMPLOYMENT' | 'VOLUNTEER' } = {},
  ): Promise<World> {
    const id = await t.person(owner, opts.age ?? 'KNOWN_ADULT');
    const eng = await t.engagement(owner, id, {
      kind: opts.kind ?? 'EMPLOYMENT',
      startDate: d(-60),
    });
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
      await t.duty(owner, {
        assignmentId: a[p],
        localDate: date,
        localStartTime: p === 'school' ? '09:00' : '12:00',
        localEndTime: p === 'school' ? '12:00' : '15:00',
        label: 'Synthetic duty',
      });
    }
    const made = { id, date, a };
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
  /** One closed session recorded by the clerk; returns the event ids. */
  async function session(x: World, from: string, to: string) {
    const clockIn = await manual(x.id, 'CLOCK_IN', await at(x.date, from));
    const clockOut = await manual(x.id, 'CLOCK_OUT', await at(x.date, to));
    return { in: clockIn.eventId, out: clockOut.eventId };
  }
  const correct = async (actor: Actor, eventId: string, when: Date) =>
    ok(
      await call(actor)(
        'post',
        `/attendance/events/${eventId}/correct`,
        {
          correctedOccurredAt: when.toISOString(),
          reason: 'The kiosk clock was wrong (synthetic)',
        },
        randomUUID(),
      ),
      201,
      (v) => v,
    );
  const voidEvent = async (actor: Actor, eventId: string) =>
    ok(
      await call(actor)(
        'post',
        `/attendance/events/${eventId}/void`,
        { voidScope: 'EVENT', reason: 'Recorded in error (synthetic)' },
        randomUUID(),
      ),
      201,
      (v) => v,
    );
  async function drain(): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const r = await jobs.recompute.run();
      if ((r.details?.claimed ?? 0) === 0) return;
    }
    throw new Error('the recompute queue did not drain');
  }

  async function day(x: World, p: keyof typeof programs = 'school') {
    const rows = await prisma.$queryRaw<{ state: string; hash: string | null; version: number }[]>`
      SELECT derivation_state::text AS state, encode(derivation_hash, 'hex') AS hash,
             derivation_version AS version
      FROM attendance_day_assignments
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date
        AND assignment_id = ${x.a[p]!}::uuid`;
    const r = rows[0];
    if (!r) throw new Error('no assignment-day');
    return r;
  }
  async function approval(x: World, p: keyof typeof programs = 'school') {
    return prisma.attendanceApproval.findUnique({
      where: {
        personId_localDate_assignmentId: {
          personId: x.id,
          localDate: new Date(`${x.date}T00:00:00Z`),
          assignmentId: x.a[p]!,
        },
      },
    });
  }
  const item = async (
    x: World,
    p: keyof typeof programs = 'school',
    extra: Record<string, unknown> = {},
  ) => ({
    personId: x.id,
    date: x.date,
    assignmentId: x.a[p]!,
    derivationHash: (await day(x, p)).hash ?? ZERO_HASH,
    ...extra,
  });
  const decide = (
    actor: Actor,
    kind: 'approve' | 'reject',
    items: unknown[],
    opts: { key?: string | null; reason?: string } = {},
  ) =>
    call(actor)(
      'post',
      kind === 'approve' ? '/attendance/approvals' : '/attendance/approvals/reject',
      {
        items,
        ...(opts.reason !== undefined
          ? { reason: opts.reason }
          : kind === 'reject'
            ? { reason: 'Hours do not match the sign-in sheet (synthetic)' }
            : {}),
      },
      opts.key === null ? undefined : (opts.key ?? randomUUID()),
    );
  const results = (res: request.Response, status = 200): AttendanceApprovalResultItem[] =>
    ok(res, status, (v) => attendanceApprovalResultSchema.parse(v)).results;
  const one = async (
    actor: Actor,
    kind: 'approve' | 'reject',
    x: World,
    p: keyof typeof programs = 'school',
    extra: Record<string, unknown> = {},
  ) => {
    const r = results(await decide(actor, kind, [await item(x, p, extra)]));
    expect(r).toHaveLength(1);
    return r[0]!;
  };
  const reopen = (actor: Actor, id: string, version: number) =>
    call(actor)('post', `/attendance/approvals/${id}/reopen`, {
      version,
      reason: 'Decision needs another look (synthetic)',
    });
  const list = async (actor: Actor, query: string) =>
    ok(await call(actor)('get', `/attendance/approvals?${query}`), 200, (v) =>
      attendanceApprovalListSchema.parse(v),
    );
  const denials = (personId: string, where: string) =>
    prisma.auditEvent.findMany({
      where: {
        action: 'access.denied',
        subjectId: personId,
        details: { path: ['where'], equals: where },
      },
    });
  const revisions = (approvalId: string) =>
    prisma.attendanceApprovalRevision.findMany({
      where: { approvalId },
      orderBy: { approvalVersion: 'asc' },
    });

  /** Waits until `n` other sessions wait on a lock. */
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

  beforeAll(async () => {
    scratch = await createScratchDatabase('attappr');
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
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    const timed = await policy('TIMED', timedRules);
    await bind(timed, 'PROGRAM', programs.school);
    await bind(timed, 'PROGRAM', programs.hifdh);

    for (const name of [
      'life',
      'rej',
      'stale',
      'corr',
      'rejVoid',
      'block',
      'pend',
      'supLate',
      'supOn',
      'selfCur',
      'selfHist',
      'sodOrg',
      'sodProg',
      'raceA',
      'raceB',
      'conc',
      'sql',
      'sqlApproved',
      'open',
      'replay',
      'ended',
      'settle',
      'dismiss',
      'reqs',
    ]) {
      await world(name, ['school']);
    }
    await world('shared', ['school', 'hifdh']);
    await world('prog', ['hifdh']);
    await world('minor', ['school'], { age: 'UNKNOWN' });
    await world('vol', ['school'], { kind: 'VOLUNTEER' });

    // Supervision: one begun after the date, one in force on it (AT87).
    const supervisorPerson = await t.person(owner, 'KNOWN_ADULT');
    await t.engagement(owner, supervisorPerson, { kind: 'EMPLOYMENT', startDate: d(-80) });
    for (const [name, start] of [
      ['supLate', addDays(w('supLate').date, 1)],
      ['supOn', d(-60)],
    ] as const) {
      ok(
        await call(owner)(
          'post',
          `/assignments/${w(name).a.school!}/supervision`,
          { supervisorPersonId: supervisorPerson, kind: 'PRIMARY', startDate: start },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
    }

    for (const p of Object.values(programs)) {
      const body = await withPreviewToken(
        t,
        owner,
        ackAttendance({ programId: p, from: d(FIRST_DAY), to: d(LAST_DAY) }),
      );
      ok(await call(owner)('post', '/schedules/publications', body, randomUUID()), 201, (v) => v);
    }

    const approverRole = await customRole(
      app,
      'Attendance approver',
      ['attendance.approve', 'attendance.read', 'workforce.read'],
      ['PROGRAM', 'ASSIGNED_PEOPLE'],
    );
    const authorRole = await customRole(
      app,
      'Attendance approver and recorder',
      ['attendance.approve', 'attendance.manage', 'attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolApprover = await scopedActor(
      app,
      'Synthetic School Approver',
      approverRole,
      'PROGRAM',
      programs.school,
    );
    schoolAuthor = await scopedActor(
      app,
      'Synthetic School Recorder',
      authorRole,
      'PROGRAM',
      programs.school,
    );
    supervisor = await scopedActor(
      app,
      'Synthetic Supervisor',
      approverRole,
      'ASSIGNED_PEOPLE',
      supervisorPerson,
      supervisorPerson,
    );
    clerk = await actorWithPermissions(
      app,
      ['attendance.manage', 'attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Synthetic Clerk',
    );
    orgApprover = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.read', 'workforce.read'],
      'Synthetic Org Approver',
    );
    orgMinors = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Synthetic Org Minors Approver',
    );
    orgOverrider = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.manage', 'attendance.read', 'workforce.read'],
      'Synthetic Org Overrider',
    );
    selfCurrent = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.read', 'workforce.read'],
      'Synthetic Linked Approver',
    );
    selfHistory = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.read', 'workforce.read'],
      'Synthetic Formerly Linked Approver',
    );
    reopenerLinked = await actorWithPermissions(
      app,
      ['attendance.reopen', 'attendance.approve', 'attendance.read', 'workforce.read'],
      'Synthetic Formerly Linked Reopener',
    );
    noApprove = await actorWithPermissions(
      app,
      ['attendance.read', 'workforce.read'],
      'Synthetic Reader',
    );

    // Move to the real time; sign every actor in again (the setup sessions are 70 days old).
    clock.advance(Date.now() + 60_000 - clock.now().getTime());
    const refresh = async (a: Actor): Promise<Actor> => ({
      user: a.user,
      session: await signIn(app, a.user),
    });
    owner = await refresh(owner);
    clerk = await refresh(clerk);
    orgApprover = await refresh(orgApprover);
    orgMinors = await refresh(orgMinors);
    orgOverrider = await refresh(orgOverrider);
    schoolApprover = await refresh(schoolApprover);
    schoolAuthor = await refresh(schoolAuthor);
    supervisor = await refresh(supervisor);
    selfCurrent = await refresh(selfCurrent);
    selfHistory = await refresh(selfHistory);
    reopenerLinked = await refresh(reopenerLinked);
    noApprove = await refresh(noApprove);

    // Evidence: a session exactly covering each duty (no exceptions), except where noted.
    for (const [name, x] of worlds) {
      if (name === 'open') {
        await manual(x.id, 'CLOCK_IN', await at(x.date, '09:00'));
      } else if (name === 'block' || name === 'dismiss') {
        // 08:00–09:00 lies outside every duty: UNSCHEDULED_ATTENDANCE (BLOCKS_APPROVAL).
        await session(x, '08:00', '12:00');
      } else if (name === 'shared') {
        await session(x, '09:00', '15:00');
      } else if (name === 'prog') {
        await session(x, '12:00', '15:00');
      } else {
        await session(x, '09:00', '12:00');
      }
    }
    await drain();

    await fixtureLink(prisma, selfCurrent.user.id, w('selfCur').id);
    await fixtureLink(prisma, selfHistory.user.id, w('selfHist').id);
    await fixtureLink(prisma, selfHistory.user.id, w('selfHist').id, 'unlink');
    holder = await connect(scratch.url);
  }, 600_000);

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
  // Lifecycle
  // =============================================================================================
  describe('approve, reject, reopen (AT34–AT40)', () => {
    it('every scenario day is a complete (FULL) derivation, except the open session', async () => {
      for (const [name, x] of worlds) {
        for (const p of Object.keys(x.a) as (keyof typeof programs)[]) {
          expect({ name, p, state: (await day(x, p)).state }).toEqual({
            name,
            p,
            state: name === 'open' ? 'PROVISIONAL' : 'FULL',
          });
        }
      }
    });

    it('approve: APPROVED bound to the hash, one revision, an audit row; repeated → ALREADY_APPROVED', async () => {
      const x = w('life');
      const hash = (await day(x)).hash!;
      const r = await one(orgApprover, 'approve', x);
      expect(r).toMatchObject({ outcome: 'APPROVED', version: 1, separationOverride: false });
      const row = (await approval(x))!;
      expect(row).toMatchObject({
        id: r.approvalId,
        status: 'APPROVED',
        decidedById: orgApprover.user.id,
        lastAction: 'APPROVED',
        version: 1,
      });
      expect(Buffer.from(row.derivationHash!).toString('hex')).toBe(hash);
      const revs = await revisions(row.id);
      expect(revs.map((v) => [v.approvalVersion, v.action, v.fromStatus, v.toStatus])).toEqual([
        [1, 'APPROVED', null, 'APPROVED'],
      ]);
      const audit = await prisma.auditEvent.findMany({
        where: { action: 'attendance.approval.approved', subjectId: row.id },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]!.details).toMatchObject({
        localDate: x.date,
        assignmentId: x.a.school,
        version: 1,
        separationOverride: false,
      });

      const again = await one(orgApprover, 'approve', x);
      expect(again).toMatchObject({ outcome: 'ALREADY_APPROVED', approvalId: row.id, version: 1 });
      expect(await revisions(row.id)).toHaveLength(1);

      // The list shows the decision.
      const page = await list(orgApprover, `from=${x.date}&to=${x.date}`);
      const listed = page.items.find((i) => i.personId === x.id)!;
      expect(listed).toMatchObject({
        assignmentId: x.a.school,
        programId: programs.school,
        derivationState: 'FULL',
        derivationHash: hash,
        approvalStatus: 'APPROVED',
        approval: { id: row.id, status: 'APPROVED', version: 1 },
      });
    });

    it('reopen: ORGANIZATION attendance.reopen, version-checked, APPROVED → PENDING; then decided again', async () => {
      const x = w('life');
      const row = (await approval(x))!;
      problem(await reopen(orgApprover, row.id, row.version), 403, 'FORBIDDEN');
      problem(await reopen(owner, row.id, row.version + 5), 409, 'CONFLICT');
      problem(await reopen(owner, randomUUID(), 1), 404, 'NOT_FOUND');
      const reopened = ok(await reopen(owner, row.id, row.version), 200, (v) =>
        attendanceApprovalSchema.parse(v),
      );
      expect(reopened).toMatchObject({
        status: 'PENDING',
        lastAction: 'REOPENED',
        derivationHash: null,
        decidedByUserId: null,
        version: 2,
      });
      problem(await reopen(owner, row.id, 2), 409, 'APPROVAL_STATE');
      const audit = await prisma.auditEvent.findMany({
        where: { action: 'attendance.approval.reopened', subjectId: row.id },
      });
      expect(audit[0]!.details).toMatchObject({
        previousStatus: 'APPROVED',
        previousDecidedById: orgApprover.user.id,
        version: 2,
      });
      const again = await one(orgApprover, 'approve', x);
      expect(again).toMatchObject({ outcome: 'APPROVED', approvalId: row.id, version: 3 });
      expect((await revisions(row.id)).map((v) => v.action)).toEqual([
        'APPROVED',
        'REOPENED',
        'APPROVED',
      ]);
    });

    it('reject needs a reason; a rejected day cannot be approved until reopened (APPROVAL_STATE)', async () => {
      const x = w('rej');
      problem(
        await call(orgApprover)(
          'post',
          '/attendance/approvals/reject',
          { items: [await item(x)] },
          randomUUID(),
        ),
        400,
        'VALIDATION_FAILED',
      );
      const r = await one(orgApprover, 'reject', x);
      expect(r).toMatchObject({ outcome: 'REJECTED', version: 1 });
      expect((await one(orgApprover, 'reject', x)).outcome).toBe('ALREADY_REJECTED');
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVAL_STATE');
      const row = (await approval(x))!;
      expect(row.decisionReason).toBe('Hours do not match the sign-in sheet (synthetic)');
      ok(await reopen(owner, row.id, row.version), 200, (v) => v);
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
    });

    it('a stale hash → ATTENDANCE_CHANGED with the current hash; nothing written', async () => {
      const x = w('stale');
      const current = (await day(x)).hash!;
      const r = await one(orgApprover, 'approve', x, 'school', { derivationHash: 'ab'.repeat(32) });
      expect(r).toMatchObject({ outcome: 'ATTENDANCE_CHANGED', currentHash: current });
      expect(await approval(x)).toBeNull();
    });

    it('Idempotency-Key: required; a replay returns the stored result with the replay header; a different body → 409', async () => {
      const x = w('replay');
      problem(
        await decide(orgApprover, 'approve', [await item(x)], { key: null }),
        400,
        'VALIDATION_FAILED',
      );
      const key = randomUUID();
      const body = [await item(x)];
      const first = await decide(orgApprover, 'approve', body, { key });
      expect(results(first)[0]!.outcome).toBe('APPROVED');
      const replay = await decide(orgApprover, 'approve', body, { key });
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(results(replay)).toEqual(results(first));
      expect(await revisions(results(first)[0]!.approvalId!)).toHaveLength(1);
      const other = await decide(
        orgApprover,
        'approve',
        [{ ...body[0], derivationHash: ZERO_HASH }],
        {
          key,
        },
      );
      expect(other.status).toBe(409);
      // A replay needs the caller's current authority: the Person is now linked to the caller.
      await fixtureLink(prisma, orgApprover.user.id, x.id);
      try {
        problem(await decide(orgApprover, 'approve', body, { key }), 403, 'FORBIDDEN');
      } finally {
        await fixtureLink(prisma, orgApprover.user.id, x.id, 'unlink');
      }
    });

    it('a VOLUNTEER assignment (Phase 5) is NOT_FOUND exactly like a missing assignment-day, audited the same, and is not listed', async () => {
      const x = w('vol');
      const volunteer = await item(x);
      expect((await day(x)).state).toBe('FULL');
      const missing = { ...volunteer, personId: randomUUID(), assignmentId: randomUUID() };
      for (const kind of ['approve', 'reject'] as const) {
        const [v, m] = results(await decide(orgApprover, kind, [volunteer, missing]));
        const shape = ({ personId: _p, assignmentId: _a, ...rest }: AttendanceApprovalResultItem) =>
          rest;
        expect(v).toMatchObject({ outcome: 'NOT_FOUND' });
        expect(shape(v!)).toEqual(shape(m!));
      }
      expect(await approval(x)).toBeNull();
      expect(await denials(x.id, 'attendance_approval_scope')).toHaveLength(2);
      const page = await list(orgApprover, `from=${x.date}&to=${x.date}`);
      expect(page.items.some((i) => i.personId === x.id)).toBe(false);
    });

    it('a PROVISIONAL day (open session) is not approvable', async () => {
      const x = w('open');
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('ATTENDANCE_NOT_APPROVABLE');
    });
  });

  // =============================================================================================
  // Automatic invalidation (AI16)
  // =============================================================================================
  describe('automatic invalidation', () => {
    it('a correction: RECOMPUTE_PENDING before the consumer runs; afterwards the decision is PENDING (DERIVATION_CHANGED), audited', async () => {
      const x = w('pend');
      const before = await item(x);
      const ids = await prisma.attendanceEvent.findMany({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      await correct(owner, ids[0]!.id, await at(x.date, '11:30'));
      const r = results(await decide(orgApprover, 'approve', [before]))[0]!;
      expect(r.outcome).toBe('ATTENDANCE_RECOMPUTE_PENDING');
      await drain();
      const after = await item(x);
      expect(after.derivationHash).not.toBe(before.derivationHash);
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
    });

    it('an APPROVED day whose derivation changes returns to PENDING with a revision and a SYSTEM audit row', async () => {
      const x = w('corr');
      const r = await one(orgApprover, 'approve', x);
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      await correct(owner, ev.id, await at(x.date, '11:45'));
      // Not yet recomputed: still APPROVED (the decision is ordered before the consumer).
      expect((await approval(x))!.status).toBe('APPROVED');
      await drain();
      const row = (await approval(x))!;
      expect(row).toMatchObject({
        status: 'PENDING',
        lastAction: 'INVALIDATED',
        lastCause: 'DERIVATION_CHANGED',
        lastActorId: null,
        derivationHash: null,
        version: 2,
      });
      const revs = await revisions(r.approvalId!);
      expect(revs[1]).toMatchObject({
        action: 'INVALIDATED',
        fromStatus: 'APPROVED',
        toStatus: 'PENDING',
        cause: 'DERIVATION_CHANGED',
      });
      expect(Buffer.from(revs[1]!.currentHash!).toString('hex')).toBe((await day(x)).hash);
      const audit = await prisma.auditEvent.findMany({
        where: { action: 'attendance.approval.invalidated', subjectId: r.approvalId! },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', actorUserId: null });
      // Decided again against the new hash.
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
    });

    it('a REJECTED day is invalidated too (voiding the clock-in removes the session)', async () => {
      const x = w('rejVoid');
      expect((await one(orgApprover, 'reject', x)).outcome).toBe('REJECTED');
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_IN' },
      });
      await voidEvent(owner, ev.id);
      await drain();
      const row = (await approval(x))!;
      expect(row).toMatchObject({ status: 'PENDING', lastCause: 'DERIVATION_CHANGED' });
    });

    it('one session across two assignments: each decision is invalidated exactly when its own assignment-day changes', async () => {
      const x = w('shared');
      const r = results(
        await decide(orgApprover, 'approve', [await item(x, 'school'), await item(x, 'hifdh')]),
      );
      expect(r.map((i) => i.outcome)).toEqual(['APPROVED', 'APPROVED']);
      const before = { school: (await day(x, 'school')).hash, hifdh: (await day(x, 'hifdh')).hash };
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      await correct(owner, ev.id, await at(x.date, '14:00'));
      await drain();
      for (const p of ['school', 'hifdh'] as const) {
        const changed = (await day(x, p)).hash !== before[p];
        expect({ p, status: (await approval(x, p))!.status }).toEqual({
          p,
          status: changed ? 'PENDING' : 'APPROVED',
        });
      }
      expect((await approval(x, 'hifdh'))!.status).toBe('PENDING');
    });

    it('blocking exceptions: ORG sees the ids; a PROGRAM approver sees none (D-4); dismissed → approvable; reopened → invalidated', async () => {
      const x = w('block');
      const exc = await prisma.attendanceException.findMany({
        where: { personId: x.id, status: 'OPEN', severity: 'BLOCKS_APPROVAL' },
      });
      expect(exc.map((e) => e.type)).toEqual(['UNSCHEDULED_ATTENDANCE']);
      const org = await one(orgApprover, 'approve', x);
      expect(org).toMatchObject({ outcome: 'BLOCKING_EXCEPTIONS', exceptionIds: [exc[0]!.id] });
      const scoped = await one(schoolApprover, 'approve', x);
      // The Person-level UNSCHEDULED exception is hidden from a scoped caller: no id, no count.
      expect(scoped).toMatchObject({ outcome: 'BLOCKING_EXCEPTIONS', exceptionIds: [] });
      expect(await approval(x)).toBeNull();

      ok(
        await call(owner)('post', `/attendance/exceptions/${exc[0]!.id}/resolve`, {
          resolution: 'DISMISSED',
          reason: 'Early arrival was agreed (synthetic)',
          version: exc[0]!.version,
        }),
        200,
        (v) => v,
      );
      expect((await one(schoolApprover, 'approve', x)).outcome).toBe('APPROVED');

      const dismissed = await prisma.attendanceException.findUniqueOrThrow({
        where: { id: exc[0]!.id },
      });
      ok(
        await call(owner)('post', `/attendance/exceptions/${exc[0]!.id}/reopen`, {
          reason: 'Needs another look (synthetic)',
          version: dismissed.version,
        }),
        200,
        (v) => v,
      );
      expect(await approval(x)).toMatchObject({
        status: 'PENDING',
        lastAction: 'INVALIDATED',
        lastCause: 'BLOCKING_EXCEPTION',
      });
    });
  });

  // =============================================================================================
  // Owner final acceptance (PR #60): settled decisions (5) and D-3 authorship (2, 4)
  // =============================================================================================
  describe('settled decisions and D-3 authorship', () => {
    const listed = async (actor: Actor, x: World) => {
      const page = await list(actor, `from=${x.date}&to=${x.date}&limit=100`);
      const found = page.items.find((i) => i.personId === x.id && i.assignmentId === x.a.school);
      if (!found) throw new Error('not listed');
      return found;
    };
    const authored = async (actor: Actor, x: World) =>
      (
        await prisma.$queryRaw<{ a: boolean }[]>`
          SELECT attendance_approval_authored(${actor.user.id}::uuid, ${x.id}::uuid,
                                              ${x.date}::date) AS a`
      )[0]!.a;

    it('an APPROVED row awaiting recomputation is not settled: listed APPROVED but settled false; never ALREADY_APPROVED', async () => {
      const x = w('settle');
      expect(await listed(orgApprover, x)).toMatchObject({
        approvalStatus: 'PENDING',
        recomputePending: false,
        settled: false,
      });
      const before = await item(x);
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
      expect(await listed(orgApprover, x)).toMatchObject({
        approvalStatus: 'APPROVED',
        recomputePending: false,
        settled: true,
      });

      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      await correct(owner, ev.id, await at(x.date, '11:40'));
      // Before the consumer runs: the stored row still says APPROVED for the old hash.
      expect(await approval(x)).toMatchObject({ status: 'APPROVED' });
      const stale = await listed(orgApprover, x);
      expect(stale).toMatchObject({
        approvalStatus: 'APPROVED',
        approval: { status: 'APPROVED' },
        derivationHash: before.derivationHash,
        recomputePending: true,
        settled: false,
      });
      const again = results(await decide(orgApprover, 'approve', [before]))[0]!;
      expect(again).toMatchObject({ outcome: 'ATTENDANCE_RECOMPUTE_PENDING', approvalId: null });

      await drain();
      expect(await approval(x)).toMatchObject({
        status: 'PENDING',
        lastAction: 'INVALIDATED',
        lastCause: 'DERIVATION_CHANGED',
      });
      expect(await listed(orgApprover, x)).toMatchObject({
        approvalStatus: 'PENDING',
        recomputePending: false,
        settled: false,
      });
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
      expect((await listed(orgApprover, x)).settled).toBe(true);
    });

    it('dismissing a blocking exception does not make the dismisser an author; an offered override is not recorded', async () => {
      const x = w('dismiss');
      const exc = await prisma.attendanceException.findFirstOrThrow({
        where: { personId: x.id, status: 'OPEN', severity: 'BLOCKS_APPROVAL' },
      });
      expect((await one(orgOverrider, 'approve', x)).outcome).toBe('BLOCKING_EXCEPTIONS');
      const hash = (await day(x)).hash;
      ok(
        await call(orgOverrider)('post', `/attendance/exceptions/${exc.id}/resolve`, {
          resolution: 'DISMISSED',
          reason: 'Early arrival was agreed (synthetic)',
          version: exc.version,
        }),
        200,
        (v) => v,
      );
      // Status-only: no evidence, no derivation change, no recompute request.
      expect((await day(x)).hash).toBe(hash);
      expect(await authored(orgOverrider, x)).toBe(false);
      const r = await one(orgOverrider, 'approve', x, 'school', {
        separationOverride: { reason: 'Not needed (synthetic)' },
      });
      expect(r).toMatchObject({ outcome: 'APPROVED', separationOverride: false });
      const row = (await approval(x))!;
      expect(row.separationOverrideReason).toBeNull();
      expect(
        await prisma.auditEvent.count({
          where: { action: 'attendance.approval.separation_override', subjectId: row.id },
        }),
      ).toBe(0);
      expect((await listed(orgApprover, x)).settled).toBe(true);
    });

    it('rejecting a correction request changes nothing and creates no authorship; accepting one does, and invalidates', async () => {
      const x = w('reqs');
      const employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Requesting Employee');
      await fixtureLink(prisma, employee.user.id, x.id);
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
      const approved = (await approval(x))!;
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      const submit = async () =>
        ok(
          await call(employee)(
            'post',
            '/me/attendance/correction-requests',
            {
              kind: 'WRONG_TIME',
              localDate: x.date,
              reason: 'I left at 11:45 (synthetic)',
              proposed: {
                eventId: ev.id,
                correctedOccurredAt: (await at(x.date, '11:45')).toISOString(),
              },
            },
            randomUUID(),
          ),
          201,
          (v) => v as { id: string; version: number },
        );

      const first = await submit();
      ok(
        await call(orgOverrider)('post', `/attendance/correction-requests/${first.id}/reject`, {
          version: first.version,
          reason: 'The sign-out sheet shows 12:00 (synthetic)',
        }),
        200,
        (v) => v,
      );
      expect(await approval(x)).toMatchObject({
        id: approved.id,
        status: 'APPROVED',
        version: approved.version,
      });
      expect(await authored(orgOverrider, x)).toBe(false);
      expect(await listed(orgApprover, x)).toMatchObject({
        recomputePending: false,
        settled: true,
      });

      const second = await submit();
      const accepted = await call(orgOverrider)(
        'post',
        `/attendance/correction-requests/${second.id}/accept`,
        { version: second.version, reason: 'Confirmed with the supervisor (synthetic)' },
        randomUUID(),
      );
      expect([200, 201]).toContain(accepted.status);
      expect((await listed(orgApprover, x)).settled).toBe(false);
      await drain();
      expect(await approval(x)).toMatchObject({
        status: 'PENDING',
        lastCause: 'DERIVATION_CHANGED',
      });
      expect(await authored(orgOverrider, x)).toBe(true);
      expect((await one(orgOverrider, 'approve', x)).outcome).toBe('SEPARATION_OF_DUTIES');
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
    });
  });

  // =============================================================================================
  // Authorization (AT36, AT37, AT87; protected Persons)
  // =============================================================================================
  describe('authorization', () => {
    it('403 without attendance.approve anywhere, audited; the list needs attendance.read', async () => {
      const x = w('stale');
      problem(await decide(noApprove, 'approve', [await item(x)]), 403, 'FORBIDDEN');
      problem(await decide(clerk, 'approve', [await item(x)]), 403, 'FORBIDDEN');
      const workforceOnly = await actorWithPermissions(
        app,
        ['workforce.read'],
        'Synthetic HR Reader',
      );
      problem(
        await call(workforceOnly)('get', `/attendance/approvals?from=${x.date}&to=${x.date}`),
        403,
        'FORBIDDEN',
      );
    });

    it('PROGRAM scope: an assignment of an uncovered program is NOT_FOUND per item, audited, and never listed', async () => {
      const x = w('prog');
      const r = await one(schoolApprover, 'approve', x, 'hifdh');
      expect(r).toEqual({
        personId: x.id,
        date: x.date,
        assignmentId: x.a.hifdh,
        outcome: 'NOT_FOUND',
        approvalId: null,
        version: null,
        currentHash: null,
        exceptionIds: null,
        separationOverride: false,
      });
      expect(await denials(x.id, 'attendance_approval_scope')).toHaveLength(1);
      // An unknown assignment looks the same.
      const unknown = results(
        await decide(schoolApprover, 'approve', [
          { personId: x.id, date: x.date, assignmentId: randomUUID(), derivationHash: ZERO_HASH },
        ]),
      )[0]!;
      expect(unknown.outcome).toBe('NOT_FOUND');
      const page = await list(schoolApprover, `from=${x.date}&to=${x.date}`);
      expect(page.items.some((i) => i.personId === x.id)).toBe(false);
    });

    it('AT87: a PROGRAM approver can approve a day of an assignment that ended afterwards', async () => {
      const x = w('ended');
      const a = await prisma.assignment.findUniqueOrThrow({ where: { id: x.a.school! } });
      const endBody = {
        version: a.version,
        endDate: addDays(x.date, 1),
        endReasonCategory: 'COMPLETED',
        reason: 'Synthetic end',
      };
      const res = await call(owner)('post', `/assignments/${a.id}/end`, endBody);
      expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status: 200 });
      await drain();
      expect((await day(x)).state).toBe('FULL');
      expect((await one(schoolApprover, 'approve', x)).outcome).toBe('APPROVED');
    });

    it('AT87: supervision begun after the date does not cover it; supervision in force does', async () => {
      expect((await one(supervisor, 'approve', w('supLate'))).outcome).toBe('NOT_FOUND');
      expect((await one(supervisor, 'approve', w('supOn'))).outcome).toBe('APPROVED');
    });

    it('a protected Person needs workforce.read_minors (NOT_FOUND otherwise); each access is audited minimally', async () => {
      const x = w('minor');
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('NOT_FOUND');
      expect(
        (await list(orgApprover, `from=${x.date}&to=${x.date}`)).items.some(
          (i) => i.personId === x.id,
        ),
      ).toBe(false);
      expect((await one(orgMinors, 'approve', x)).outcome).toBe('APPROVED');
      const audits = await prisma.auditEvent.findMany({
        where: { action: 'attendance.approval.protected_viewed', subjectId: x.id },
      });
      expect(audits.map((a) => a.details)).toEqual([
        { view: 'attendance_approvals', operation: 'approve', items: 1 },
      ]);
      await list(orgMinors, `from=${x.date}&to=${x.date}`);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'attendance.approval.protected_viewed', subjectId: x.id },
        }),
      ).toBe(2);
    });
  });

  // =============================================================================================
  // Self-approval and separation of duties (D-3)
  // =============================================================================================
  describe('self-approval and separation of duties', () => {
    it('a current link → SELF_APPROVAL (audited); a former link → SELF_APPROVAL', async () => {
      expect((await one(selfCurrent, 'approve', w('selfCur'))).outcome).toBe('SELF_APPROVAL');
      expect(await denials(w('selfCur').id, 'self_approval')).toHaveLength(1);
      expect((await one(selfHistory, 'approve', w('selfHist'))).outcome).toBe('SELF_APPROVAL');
      expect((await one(selfHistory, 'reject', w('selfHist'))).outcome).toBe('SELF_APPROVAL');
      expect(await approval(w('selfHist'))).toBeNull();
    });

    it('reopen by a formerly linked account is refused', async () => {
      const x = w('selfHist');
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
      await fixtureLink(prisma, reopenerLinked.user.id, x.id);
      await fixtureLink(prisma, reopenerLinked.user.id, x.id, 'unlink');
      const row = (await approval(x))!;
      problem(await reopen(reopenerLinked, row.id, row.version), 403, 'SELF_APPROVAL');
      expect((await approval(x))!.status).toBe('APPROVED');
      problem(await reopen(owner, row.id, row.version + 1), 409, 'CONFLICT');
    });

    it('a correction author: ORG approver needs an override with a reason (audited); without one, SEPARATION_OF_DUTIES', async () => {
      const x = w('sodOrg');
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      await correct(orgOverrider, ev.id, await at(x.date, '11:50'));
      await drain();
      expect((await one(orgOverrider, 'approve', x)).outcome).toBe('SEPARATION_OF_DUTIES');
      expect(await denials(x.id, 'separation_of_duties')).toHaveLength(1);
      const r = await one(orgOverrider, 'approve', x, 'school', {
        separationOverride: { reason: 'Only approver on duty this week (synthetic)' },
      });
      expect(r).toMatchObject({ outcome: 'APPROVED', separationOverride: true });
      const row = (await approval(x))!;
      expect(row.separationOverrideReason).toBe('Only approver on duty this week (synthetic)');
      expect(
        await prisma.auditEvent.count({
          where: { action: 'attendance.approval.separation_override', subjectId: row.id },
        }),
      ).toBe(1);
    });

    it('the clerk who recorded the evidence is an author; a PROGRAM approver who corrected cannot override', async () => {
      const x = w('sodProg');
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      await correct(schoolAuthor, ev.id, await at(x.date, '11:40'));
      await drain();
      const r = await one(schoolAuthor, 'approve', x, 'school', {
        separationOverride: { reason: 'Only approver on duty this week (synthetic)' },
      });
      expect(r.outcome).toBe('SEPARATION_OF_DUTIES');
      const authored = await prisma.$queryRaw<{ a: boolean; b: boolean; c: boolean }[]>`
        SELECT attendance_approval_authored(${clerk.user.id}::uuid, ${x.id}::uuid, ${x.date}::date) AS a,
               attendance_approval_authored(${schoolAuthor.user.id}::uuid, ${x.id}::uuid, ${x.date}::date) AS b,
               attendance_approval_authored(${orgApprover.user.id}::uuid, ${x.id}::uuid, ${x.date}::date) AS c`;
      expect(authored[0]).toEqual({ a: true, b: true, c: false });
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
    });
  });

  // =============================================================================================
  // Database guards (direct SQL)
  // =============================================================================================
  describe('database guards', () => {
    async function sqlInsert(
      x: World,
      user: string,
      opts: { hash?: string; status?: 'APPROVED' | 'REJECTED'; override?: string | null } = {},
    ) {
      const dd = await day(x);
      await holder.query('BEGIN');
      try {
        await holder.query(
          `INSERT INTO attendance_approvals (id, person_id, local_date, assignment_id, status,
             derivation_hash, derivation_version, decided_by_id, decided_at, decision_reason,
             separation_override_reason, last_action, last_actor_id, last_changed_at, version)
           VALUES (gen_random_uuid(), $1, $2, $3, $4::attendance_approval_status, decode($5, 'hex'),
             $6, $7, now(), $8, $9, $4::text::attendance_approval_action, $7, now(), 1)`,
          [
            x.id,
            x.date,
            x.a.school,
            opts.status ?? 'APPROVED',
            opts.hash ?? dd.hash ?? ZERO_HASH,
            dd.version,
            user,
            opts.status === 'REJECTED' ? 'Synthetic reason' : null,
            opts.override ?? null,
          ],
        );
        return null;
      } catch (e) {
        return (e as Error).message;
      } finally {
        await holder.query('ROLLBACK');
      }
    }

    it('a direct INSERT re-checks every rule', async () => {
      expect(await sqlInsert(w('sql'), orgApprover.user.id, { hash: 'cd'.repeat(32) })).toMatch(
        /^ATTENDANCE_CHANGED/,
      );
      expect(await sqlInsert(w('open'), orgApprover.user.id)).toMatch(/^ATTENDANCE_NOT_APPROVABLE/);
      expect(await sqlInsert(w('vol'), orgApprover.user.id)).toMatch(/^ATTENDANCE_NOT_APPROVABLE/);
      expect(await sqlInsert(w('selfCur'), selfCurrent.user.id)).toMatch(/^SELF_APPROVAL/);
      expect(await sqlInsert(w('selfCur'), selfCurrent.user.id, { status: 'REJECTED' })).toMatch(
        /^SELF_APPROVAL/,
      );
      expect(await sqlInsert(w('sql'), clerk.user.id)).toMatch(/^SEPARATION_OF_DUTIES/);
      // A recorded override reason satisfies the database (the ORGANIZATION check is the API's).
      expect(
        await sqlInsert(w('sql'), clerk.user.id, { override: 'Synthetic override' }),
      ).toBeNull();
      expect(await sqlInsert(w('sql'), orgApprover.user.id)).toBeNull();
    });

    it('a blocked day and a pending recompute are refused by the database', async () => {
      // 'block' ends the invalidation suite with its exception reopened (OPEN, BLOCKS_APPROVAL).
      const blocked = w('block');
      const blockers = await prisma.$queryRaw<{ n: number }[]>`
        SELECT cardinality(attendance_approval_blocker_ids(${blocked.id}::uuid,
          ${blocked.date}::date, ${blocked.a.school!}::uuid))::int AS n`;
      expect(blockers[0]!.n).toBe(1);
      expect(await sqlInsert(blocked, orgApprover.user.id)).toMatch(/^BLOCKING_EXCEPTIONS/);

      const x = w('sql');
      await holder.query('BEGIN');
      try {
        await holder.query(
          `INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason)
           VALUES (gen_random_uuid(), $1, ($2::date + 1), 'EVENT')`,
          [x.id, x.date],
        );
        const dd = await day(x);
        await expect(
          holder.query(
            `INSERT INTO attendance_approvals (id, person_id, local_date, assignment_id, status,
               derivation_hash, derivation_version, decided_by_id, decided_at, last_action,
               last_actor_id, last_changed_at, version)
             VALUES (gen_random_uuid(), $1, $2, $3, 'APPROVED', decode($4, 'hex'), $5, $6, now(),
               'APPROVED', $6, now(), 1)`,
            [x.id, x.date, x.a.school, dd.hash, dd.version, orgApprover.user.id],
          ),
        ).rejects.toThrow(/^ATTENDANCE_RECOMPUTE_PENDING/);
      } finally {
        await holder.query('ROLLBACK');
      }
    });

    it('invalidation only by the database; never DELETE or TRUNCATE; only READ COMMITTED', async () => {
      const x = w('sqlApproved');
      const r = await one(orgApprover, 'approve', x);
      const attempt = async (sql: string, params: unknown[] = [], iso = 'READ COMMITTED') => {
        await holder.query(`BEGIN ISOLATION LEVEL ${iso}`);
        try {
          await holder.query(sql, params);
          return null;
        } catch (e) {
          return (e as Error).message;
        } finally {
          await holder.query('ROLLBACK');
        }
      };
      expect(
        await attempt(
          `UPDATE attendance_approvals SET status = 'PENDING', derivation_hash = NULL,
             derivation_version = NULL, decided_by_id = NULL, decided_at = NULL,
             decision_reason = NULL, separation_override_reason = NULL,
             last_action = 'INVALIDATED', last_actor_id = NULL, last_cause = 'DERIVATION_CHANGED',
             version = version + 1 WHERE id = $1`,
          [r.approvalId],
        ),
      ).toMatch(/invalidated only by the database/);
      expect(
        await attempt('DELETE FROM attendance_approvals WHERE id = $1', [r.approvalId]),
      ).toMatch(/never deleted/);
      expect(await attempt('TRUNCATE attendance_approvals CASCADE')).toMatch(
        /never deleted|append-only/,
      );
      expect(
        await attempt(
          `UPDATE attendance_approvals SET decision_reason = 'x y z', version = version + 1 WHERE id = $1`,
          [r.approvalId],
          'REPEATABLE READ',
        ),
      ).toMatch(/READ COMMITTED/);
      expect(
        await attempt(
          `UPDATE attendance_approvals SET person_id = $2, version = version + 1 WHERE id = $1`,
          [r.approvalId, w('sql').id],
        ),
      ).toMatch(/subject never changes/);
      expect(
        await attempt(`UPDATE attendance_approvals SET version = version + 2 WHERE id = $1`, [
          r.approvalId,
        ]),
      ).toMatch(/advances its version by one/);
      // Revisions are append-only and written only for the current version.
      expect(
        await attempt(
          `UPDATE attendance_approval_revisions SET reason = 'x' WHERE approval_id = $1`,
          [r.approvalId],
        ),
      ).toMatch(/append-only/);
      expect(
        await attempt(`DELETE FROM attendance_approval_revisions WHERE approval_id = $1`, [
          r.approvalId,
        ]),
      ).toMatch(/append-only/);
      expect(
        await attempt(
          `INSERT INTO attendance_approval_revisions (approval_id, approval_version, person_id,
             local_date, assignment_id, action, to_status)
           VALUES ($1, 7, $2, $3, $4, 'APPROVED', 'APPROVED')`,
          [r.approvalId, x.id, x.date, x.a.school],
        ),
      ).toMatch(/current version/);
      expect((await approval(x))!.status).toBe('APPROVED');
      // A session-level flag does not forge a database invalidation (bound to the transaction).
      expect(
        await attempt(
          `SELECT set_config('iok.attendance_approval_invalidation', 'on', true);
           UPDATE attendance_approvals SET status = 'PENDING', derivation_hash = NULL,
             derivation_version = NULL, decided_by_id = NULL, decided_at = NULL,
             decision_reason = NULL, separation_override_reason = NULL,
             last_action = 'INVALIDATED', last_actor_id = NULL, last_cause = 'DERIVATION_CHANGED',
             version = version + 1 WHERE id = '${r.approvalId}'`,
        ),
      ).toMatch(/invalidated only by the database/);

      // Review M1: a blocking exception raised for the same Person on another date (an
      // unscheduled session three days later) leaves the approval alone; the same-date case is
      // the reopened exception in the invalidation suite.
      const other = addDays(x.date, 3);
      await manual(x.id, 'CLOCK_IN', await at(other, '09:00'));
      await manual(x.id, 'CLOCK_OUT', await at(other, '10:00'));
      await drain();
      expect(
        await prisma.attendanceException.count({
          where: {
            personId: x.id,
            localDate: new Date(`${other}T00:00:00Z`),
            status: 'OPEN',
            severity: 'BLOCKS_APPROVAL',
          },
        }),
      ).toBeGreaterThan(0);
      expect((await approval(x))!.status).toBe('APPROVED');
    });
  });

  // =============================================================================================
  // Concurrency (AT39)
  // =============================================================================================
  describe('concurrency', () => {
    it('AT39: a decision queued before a correction is applied first, then invalidated', async () => {
      const x = w('raceA');
      const body = await item(x);
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      const when = await at(x.date, '11:30');
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [x.id]);
      const approving = decide(orgApprover, 'approve', [body]).then((r) => r);
      await waitForLockWaiters(1);
      const correcting = call(owner)(
        'post',
        `/attendance/events/${ev.id}/correct`,
        {
          correctedOccurredAt: when.toISOString(),
          reason: 'The kiosk clock was wrong (synthetic)',
        },
        randomUUID(),
      ).then((r) => r);
      await waitForLockWaiters(2);
      await holder.query('COMMIT');
      const [a, c] = await Promise.all([approving, correcting]);
      expect(c.status).toBe(201);
      expect(results(a)[0]!.outcome).toBe('APPROVED');
      await drain();
      expect((await approval(x))!.status).toBe('PENDING');
    });

    it('AT39: a correction queued before a decision makes the decision wait for the recomputation', async () => {
      const x = w('raceB');
      const body = await item(x);
      const ev = await prisma.attendanceEvent.findFirstOrThrow({
        where: { personId: x.id, type: 'CLOCK_OUT' },
      });
      const when = await at(x.date, '11:30');
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [x.id]);
      const correcting = call(owner)(
        'post',
        `/attendance/events/${ev.id}/correct`,
        {
          correctedOccurredAt: when.toISOString(),
          reason: 'The kiosk clock was wrong (synthetic)',
        },
        randomUUID(),
      ).then((r) => r);
      await waitForLockWaiters(1);
      const approving = decide(orgApprover, 'approve', [body]).then((r) => r);
      await waitForLockWaiters(2);
      await holder.query('COMMIT');
      const [c, a] = await Promise.all([correcting, approving]);
      expect(c.status).toBe(201);
      expect(results(a)[0]!.outcome).toBe('ATTENDANCE_RECOMPUTE_PENDING');
      expect(await approval(x)).toBeNull();
      await drain();
      expect((await one(orgApprover, 'approve', x)).outcome).toBe('APPROVED');
    });

    it('two concurrent approvals of one day: exactly one APPROVED, the other ALREADY_APPROVED', async () => {
      const x = w('conc');
      const body = await item(x);
      const [a, b] = await Promise.all([
        decide(orgApprover, 'approve', [body]).then((r) => r),
        decide(orgMinors, 'approve', [body]).then((r) => r),
      ]);
      const outcomes = [results(a)[0]!.outcome, results(b)[0]!.outcome].sort();
      expect(outcomes).toEqual(['ALREADY_APPROVED', 'APPROVED']);
      const row = (await approval(x))!;
      expect(await revisions(row.id)).toHaveLength(1);
    });
  });
});
