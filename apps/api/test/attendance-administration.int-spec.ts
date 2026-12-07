import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  attendanceJobsStatusSchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskCaptureResponseSchema,
  kioskIdentifyResponseSchema,
  manualAttendanceEventResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { JobLeader } from '../src/attendance-jobs/job-leader.js';
import { MissingClockOutJob } from '../src/attendance-jobs/missing-clock-out.job.js';
import { PHYSICAL_CLAIM_LEASE_MS } from '../src/attendance-jobs/physical-recompute.job.js';
import { AuditService } from '../src/audit/audit.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { uuid7 } from '../src/scheduling/uuid7.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { linkClient } from './support/link.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.3B: administrative manual entry, missing clock-out detection, the physical
 * recompute consumer, short-lived-data cleanup and job status (OPEN-DECISIONS §0g; 4.3-Q5, Q6,
 * Q8, Q9; P4-D22, P4-D24). Real API and PostgreSQL scratch database, synthetic data only. The
 * scheduler is disabled (NODE_ENV=test); the jobs are driven directly.
 */
describe('attendance administration and jobs (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let schoolManager: Actor;
  let locationId: string;
  const programs = { school: '', office: '', none: '' };
  let position: string;
  let k: TestKiosk;
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  const MIN = 60_000;
  const HOUR = 60 * MIN;

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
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
    // An assignment policy's session block is never used for sessions (P4-D29).
    session: { maxSessionMinutes: 120, longSessionMinutes: 60, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const noneRules = { ...base, recordingMethods: ['MANUAL' as const], kioskActions: [] as never[] };
  const orgRules = {
    ...noneRules,
    session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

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
  const manual = (actor: Actor, body: Record<string, unknown>, key: string | null = randomUUID()) =>
    call(actor)('post', '/attendance/events', body, key ?? undefined);
  const recorded = (res: request.Response) =>
    ok(res, 201, (v) => manualAttendanceEventResponseSchema.parse(v));
  const isoAt = (ms: number) => new Date(ms).toISOString();

  async function policy(mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Admin ${mode} ${w.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode, rules, effectiveFrom: d(1) },
      },
      randomUUID(),
    );
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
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
  let ownerSignedInAt = 0;
  async function freshOwner(): Promise<void> {
    if (clock.now().getTime() - ownerSignedInAt < 10 * MIN) return;
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    schoolManager = { user: schoolManager.user, session: await signIn(app, schoolManager.user) };
    ownerSignedInAt = clock.now().getTime();
  }
  async function person(
    programIds: string[],
    opts: { age?: 'KNOWN_ADULT' | 'KNOWN_MINOR' } = {},
  ): Promise<string> {
    await freshOwner();
    const id = await w.person(owner, opts.age ?? 'KNOWN_ADULT');
    const eng = await w.engagement(owner, id, {
      kind: opts.age === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-60),
    });
    for (const programId of programIds) {
      await w.assignment(owner, eng.id, { positionId: position, programId, startDate: d(-60) });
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
  async function token(cred: { number: string; pin: string }): Promise<string> {
    return ok(await k.identify(cred.number, cred.pin), 200, (v) =>
      kioskIdentifyResponseSchema.parse(v),
    ).interactionToken;
  }
  const captured = (res: request.Response) =>
    ok(res, 201, (v) => kioskCaptureResponseSchema.parse(v));
  const sessions = (personId: string) =>
    prisma.timedSession.findMany({ where: { personId }, orderBy: { startAt: 'asc' } });
  const events = (personId: string) =>
    prisma.attendanceEvent.findMany({ where: { personId }, orderBy: { occurredAt: 'asc' } });
  const exceptions = (personId: string) =>
    prisma.attendanceException.findMany({ where: { personId }, orderBy: { createdAt: 'asc' } });
  const day = (personId: string, date: string) =>
    prisma.attendanceDay.findUnique({
      where: { personId_localDate: { personId, localDate: new Date(`${date}T00:00:00Z`) } },
    });
  /** Drain the physical queue completely (lease and backoff permitting). */
  async function drain(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const r = await jobs.recompute.run();
      if (r.processed === 0 && r.failed === 0) return;
    }
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('attadmin');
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
    locationId = await w.location(owner);
    programs.school = await w.program(owner, `School ${w.letters()}`);
    programs.office = await w.program(owner, `Office ${w.letters()}`);
    programs.none = await w.program(owner, `No attendance ${w.letters()}`);
    position = await w.position(owner, `Synthetic role ${w.letters()}`);
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    const timedPolicy = await policy('TIMED', timedRules);
    await bind(timedPolicy, 'PROGRAM', programs.school);
    await bind(timedPolicy, 'PROGRAM', programs.office);
    await bind(await policy('NONE', noneRules), 'PROGRAM', programs.none);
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
    clock.advance(2 * 86_400_000); // 2027-06-03 12:00 Toronto
    ownerSignedInAt = 0;
    await freshOwner();
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Admin kiosk ${w.letters()}`,
          workLocationId: locationId,
          permittedActions: ['CLOCK', 'BREAK'],
        },
        randomUUID(),
      ),
      201,
      (v) => createKioskDeviceResponseSchema.parse(v),
    );
    const key = await newKioskKey();
    expect(
      (await enrollRequest(app, created.enrollmentCode, key, { 'x-forwarded-for': '198.51.100.7' }))
        .status,
    ).toBe(200);
    k = new TestKiosk(app, created.device.id, key, 1);
    k.tick = () => clock.advance(1);
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('manual entry (POST /attendance/events; 4.3-Q6, 4.3B-D4, D6)', () => {
    it('records a historical clock-in and clock-out as MANUAL evidence with the actor, reason and audit', async () => {
      const id = await person([programs.school]);
      const inAt = clock.now().getTime() - 4 * HOUR; // 08:00 Toronto
      const outAt = inAt + 3 * HOUR;
      const opened = recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(inAt),
          reason: 'Kiosk was offline this morning',
        }),
      );
      expect(opened).toMatchObject({ type: 'CLOCK_IN', sessionStatus: 'OPEN', localDate: d(2) });
      const closed = recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          // The same instant written with a Toronto offset (explicit offsets are accepted).
          occurredAt: new Date(outAt).toISOString().replace('Z', '+00:00'),
          reason: 'Kiosk was offline this morning',
        }),
      );
      expect(closed).toMatchObject({ sessionStatus: 'CLOSED', sessionId: opened.sessionId });
      const evs = await events(id);
      expect(evs).toHaveLength(2);
      for (const e of evs) {
        expect(e).toMatchObject({
          source: 'MANUAL',
          actorUserId: owner.user.id,
          reason: 'Kiosk was offline this morning',
          deviceId: null,
        });
        expect(e.receivedAt.getTime()).toBe(clock.now().getTime());
      }
      expect(evs.map((e) => e.occurredAt.getTime())).toEqual([inAt, outAt]);
      const [s] = await sessions(id);
      expect(s).toMatchObject({
        status: 'CLOSED',
        startAt: new Date(inAt),
        endAt: new Date(outAt),
      });
      expect(s!.horizonAt.getTime()).toBe(inAt + 960 * MIN);
      const audits = await prisma.auditEvent.findMany({
        where: {
          action: 'attendance.event.recorded',
          actorUserId: owner.user.id,
          subjectId: { in: evs.map((e) => e.id) },
        },
      });
      expect(audits).toHaveLength(2);
      expect(audits[0]!.reason).toBe('Kiosk was offline this morning');
      const reqs = await prisma.attendanceRecomputeRequest.findMany({ where: { personId: id } });
      expect(reqs).toHaveLength(1);
      expect(reqs[0]).toMatchObject({ physicalGeneration: 2, processedAt: null });
    });

    it('requires an explicit offset, a past instant, a substantive reason and a known type', async () => {
      const id = await person([programs.school]);
      const past = clock.now().getTime() - HOUR;
      for (const occurredAt of ['2027-06-03T09:00:00', '2027-06-03 09:00', 'yesterday']) {
        problem(
          await manual(owner, {
            personId: id,
            type: 'CLOCK_IN',
            occurredAt,
            reason: 'Synthetic reason',
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
      problem(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(past),
          reason: 'no',
        }),
        400,
        'VALIDATION_FAILED',
      );
      for (const type of ['PRESENCE_CONFIRM', 'CORRECTION', 'VOID', 'SESSION_UNRESOLVED']) {
        problem(
          await manual(owner, {
            personId: id,
            type,
            occurredAt: isoAt(past),
            reason: 'Synthetic reason',
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
      problem(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(clock.now().getTime() + MIN),
          reason: 'Synthetic reason',
        }),
        400,
        'ATTENDANCE_TIME_INVALID',
      );
      expect(await events(id)).toHaveLength(0);
    });

    it('never inserts before later physical evidence, and never overlaps an earlier session', async () => {
      const id = await person([programs.school]);
      const t0 = clock.now().getTime() - 6 * HOUR;
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t0),
          reason: 'Synthetic reason',
        }),
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 2 * HOUR),
          reason: 'Synthetic reason',
        }),
      );
      // Before the latest physical event, or exactly at it: refused.
      for (const at of [t0 + HOUR, t0 + 2 * HOUR]) {
        problem(
          await manual(owner, {
            personId: id,
            type: 'CLOCK_IN',
            occurredAt: isoAt(at),
            reason: 'Synthetic reason',
          }),
          409,
          'ATTENDANCE_CHRONOLOGY',
        );
      }
      // Clock-out with nothing to close.
      problem(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 3 * HOUR),
          reason: 'Synthetic reason',
        }),
        409,
        'NOT_CLOCKED_IN',
      );
      expect(await events(id)).toHaveLength(2);
    });

    it('records breaks inside a session and keeps the state machine', async () => {
      const id = await person([programs.school]);
      const t0 = clock.now().getTime() - 5 * HOUR;
      problem(
        await manual(owner, {
          personId: id,
          type: 'BREAK_START',
          occurredAt: isoAt(t0),
          reason: 'Synthetic reason',
        }),
        409,
        'NOT_CLOCKED_IN',
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t0),
          reason: 'Synthetic reason',
        }),
      );
      problem(
        await manual(owner, {
          personId: id,
          type: 'BREAK_END',
          occurredAt: isoAt(t0 + HOUR),
          reason: 'Synthetic reason',
        }),
        409,
        'NO_OPEN_BREAK',
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'BREAK_START',
          occurredAt: isoAt(t0 + HOUR),
          reason: 'Synthetic reason',
        }),
      );
      problem(
        await manual(owner, {
          personId: id,
          type: 'BREAK_START',
          occurredAt: isoAt(t0 + 90 * MIN),
          reason: 'Synthetic reason',
        }),
        409,
        'BREAK_ALREADY_OPEN',
      );
      // A clock-out during the break closes it at the same instant and flags it (no deduction).
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 2 * HOUR),
          reason: 'Synthetic reason',
        }),
      );
      const b = await prisma.sessionBreak.findFirstOrThrow({ where: { personId: id } });
      expect(b).toMatchObject({ autoClosed: true, endAt: new Date(t0 + 2 * HOUR) });
      expect((await exceptions(id)).map((x) => x.type)).toEqual(['BREAK_END_MISSING']);
    });

    it('PR #56 §0s: an exception id that is not a random UUIDv4 is refused by PostgreSQL; the client gets a generic error and nothing is written', async () => {
      // Simulates an older build that still generated time-ordered (UUIDv7) exception ids
      // against a migrated database: a temporary trigger replaces the id before the CHECK runs.
      const old = uuid7(clock.now().getTime() - HOUR);
      const id = await person([programs.school]);
      const t0 = clock.now().getTime() - 4 * HOUR;
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t0),
          reason: 'Synthetic reason',
        }),
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'BREAK_START',
          occurredAt: isoAt(t0 + HOUR),
          reason: 'Synthetic reason',
        }),
      );
      const before = await events(id);
      try {
        await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION test_old_exception_id() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.id := '${old}'::uuid; RETURN NEW; END $$`);
        await prisma.$executeRawUnsafe(`
        CREATE TRIGGER aaa_test_old_exception_id BEFORE INSERT ON attendance_exceptions
        FOR EACH ROW EXECUTE FUNCTION test_old_exception_id()`);
        // The clock-out closes the open break and raises BREAK_END_MISSING: refused.
        const res = await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 2 * HOUR),
          reason: 'Synthetic reason',
        });
        const p = problem(res, 500, 'INTERNAL_ERROR');
        expect(p.detail ?? '').not.toMatch(/attendance_exceptions|constraint|row/i);
        for (const secret of [old, id, 'Failing row', '23514', 'attendance_exceptions_id_check'])
          expect(res.text).not.toContain(secret);
      } finally {
        await prisma.$executeRawUnsafe(
          'DROP TRIGGER IF EXISTS aaa_test_old_exception_id ON attendance_exceptions',
        );
        await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_old_exception_id()');
      }
      // The whole clock-out rolled back: no event, the break and the session are still open.
      expect(await events(id)).toEqual(before);
      expect(await exceptions(id)).toEqual([]);
      expect(await prisma.sessionBreak.findFirstOrThrow({ where: { personId: id } })).toMatchObject(
        {
          endAt: null,
        },
      );
      // With the build's own (v4) ids the same clock-out succeeds.
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 2 * HOUR),
          reason: 'Synthetic reason',
        }),
      );
      expect((await exceptions(id)).map((x) => x.type)).toEqual(['BREAK_END_MISSING']);
    });

    it('authorizes against every affected assignment at the historical date, and age protection', async () => {
      const t = clock.now().getTime() - 3 * HOUR;
      const body = (personId: string) => ({
        personId,
        type: 'CLOCK_IN',
        occurredAt: isoAt(t),
        reason: 'Synthetic reason',
      });
      // School only: the school manager may record.
      const schoolOnly = await person([programs.school]);
      recorded(await manual(schoolManager, body(schoolOnly)));
      // School and office: partly outside the manager's authority.
      const both = await person([programs.school, programs.office]);
      problem(await manual(schoolManager, body(both)), 403, 'FORBIDDEN');
      // Office only, a Person unknown to the caller, a minor: nothing is revealed.
      const officeOnly = await person([programs.office]);
      problem(await manual(schoolManager, body(officeOnly)), 404, 'NOT_FOUND');
      problem(await manual(schoolManager, body(randomUUID())), 404, 'NOT_FOUND');
      const minor = await person([programs.school], { age: 'KNOWN_MINOR' });
      problem(await manual(schoolManager, body(minor)), 404, 'NOT_FOUND');
      // The owner (ORGANIZATION, minors) may record for all of them.
      recorded(await manual(owner, body(both)));
      recorded(await manual(owner, body(minor)));
      for (const pid of [officeOnly, both, minor]) {
        if (pid === officeOnly) expect(await events(pid)).toHaveLength(0);
      }
    });

    it('needs authority over every affected date: a date with no assignment is ORGANIZATION-only, and another program’s session is never revealed (review M1, L1)', async () => {
      const midnight = async () =>
        (
          await prisma.$queryRaw<{ mid: Date }[]>`
            SELECT (date_trunc('day', ${clock.now()}::timestamptz AT TIME ZONE 'America/Toronto')
                    AT TIME ZONE 'America/Toronto') AS mid`
        )[0]!.mid.getTime();
      if (clock.now().getTime() - (await midnight()) < 2 * HOUR) clock.advance(3 * HOUR);
      await freshOwner();
      const mid = await midnight();
      const today = (
        await prisma.$queryRaw<{ d: string }[]>`
          SELECT to_char(attendance_local_date(${new Date(mid + HOUR)}::timestamptz), 'YYYY-MM-DD') AS d`
      )[0]!.d;
      const yesterday = addDays(today, -1);
      const entry = (personId: string, type: string, ms: number) => ({
        personId,
        type,
        occurredAt: isoAt(ms),
        reason: 'Synthetic reason',
      });

      // M1: the session starts on a date where no assignment is in effect any more.
      const p1 = await person([programs.school]);
      recorded(await manual(schoolManager, entry(p1, 'CLOCK_IN', mid - HOUR)));
      await prisma.$executeRaw`
        UPDATE assignments SET start_date = ${today}::date WHERE person_id = ${p1}::uuid`;
      problem(
        await manual(schoolManager, entry(p1, 'CLOCK_OUT', mid + 30 * MIN)),
        403,
        'FORBIDDEN',
      );
      expect((await sessions(p1))[0]).toMatchObject({ status: 'OPEN' });
      recorded(await manual(owner, entry(p1, 'CLOCK_OUT', mid + 30 * MIN)));

      // L1: an open session on another program's date is not revealed as ALREADY_CLOCKED_IN.
      const p2 = await person([programs.school, programs.office]);
      const officeProgram = programs.office;
      await prisma.$executeRaw`
        UPDATE assignments SET end_date = ${yesterday}::date
        WHERE person_id = ${p2}::uuid AND program_id = ${officeProgram}::uuid`;
      await prisma.$executeRaw`
        UPDATE assignments SET start_date = ${today}::date
        WHERE person_id = ${p2}::uuid AND program_id = ${programs.school}::uuid`;
      recorded(await manual(owner, entry(p2, 'CLOCK_IN', mid - HOUR)));
      const refused = await manual(schoolManager, entry(p2, 'CLOCK_IN', mid + 30 * MIN));
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).not.toMatch(/clocked in|session/i);
      problem(
        await manual(owner, entry(p2, 'CLOCK_IN', mid + 30 * MIN)),
        409,
        'ALREADY_CLOCKED_IN',
      );
    });

    it('waits for a Person lock held longer than the default transaction limit (review M3)', async () => {
      const id = await person([programs.school]);
      const holder = new pg.Client({ connectionString: scratch.url });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [id]);
        const pending = manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(clock.now().getTime() - HOUR),
          reason: 'Synthetic reason',
        }).then((r) => r);
        await new Promise((resolve) => setTimeout(resolve, 6_500));
        await holder.query('COMMIT');
        recorded(await pending);
      } finally {
        await holder.end();
      }
    }, 30_000);

    it('refuses one’s own attendance, and a Person with no manual TIMED policy', async () => {
      const t = clock.now().getTime() - 2 * HOUR;
      const self = await person([programs.school]);
      const role = await customRole(
        app,
        'Self manager',
        ['attendance.read', 'attendance.manage', 'workforce.read'],
        ['PROGRAM'],
      );
      const linked = await scopedActor(
        app,
        'Linked manager',
        role,
        'PROGRAM',
        programs.school,
        self,
      );
      problem(
        await manual(linked, {
          personId: self,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t),
          reason: 'Synthetic reason',
        }),
        403,
        'SELF_ENTRY',
      );
      const noTimed = await person([programs.none]);
      problem(
        await manual(owner, {
          personId: noTimed,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t),
          reason: 'Synthetic reason',
        }),
        403,
        'ACTION_NOT_PERMITTED',
      );
      expect(await events(self)).toHaveLength(0);
      expect(await events(noTimed)).toHaveLength(0);
    });

    it('is idempotent per user and key: a replay returns the stored response; a different body conflicts', async () => {
      const id = await person([programs.school]);
      const key = randomUUID();
      const body = {
        personId: id,
        type: 'CLOCK_IN',
        occurredAt: isoAt(clock.now().getTime() - HOUR),
        reason: 'Synthetic reason',
      };
      const first = recorded(await manual(owner, body, key));
      const again = await manual(owner, body, key);
      expect(again.status).toBe(201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(again.body).toEqual(first);
      problem(await manual(owner, { ...body, reason: 'A different reason' }, key), 409, 'CONFLICT');
      expect(await events(id)).toHaveLength(1);
    });
  });

  /**
   * Owner decision on PR #56, item 2: the D3 link-history rule (`self-links.ts`) also governs
   * manual entry. Links and unlinks go through the real API (which records them in the audit
   * trail); "unverifiable" histories are written around it, as a direct database change would.
   */
  describe('manual entry and account link history (PR #56, item 2)', () => {
    let lc: ReturnType<typeof linkClient>;
    let role: string;
    const clockIn = (a: Actor, personId: string) =>
      manual(a, {
        personId,
        type: 'CLOCK_IN',
        occurredAt: isoAt(clock.now().getTime() - HOUR),
        reason: 'Synthetic reason',
      });
    /** A School attendance manager, never linked. */
    const manager = (name: string) => scopedActor(app, name, role, 'PROGRAM', programs.school);
    /** Linking ends the account's sessions (B13-8): sign in again. */
    const linkApi = async (a: Actor, personId: string): Promise<Actor> => {
      await freshOwner();
      await lc.link(owner, a.user.id, personId);
      return lc.signInAgain(a);
    };
    const unlinkApi = async (a: Actor, personId: string) => {
      await freshOwner();
      expect((await lc.unlinkCall(owner, personId, a.user.id)).status).toBe(200);
    };
    const bases = async (personId: string) =>
      (
        await prisma.auditEvent.findMany({
          where: { action: 'access.denied', subjectType: 'person', subjectId: personId },
          orderBy: { occurredAt: 'asc' },
        })
      ).map((r) => (r.details as { basis?: string } | null)?.basis);

    beforeAll(async () => {
      lc = linkClient(app, w);
      role = await customRole(
        app,
        'History manager',
        ['attendance.read', 'attendance.manage', 'workforce.read'],
        ['PROGRAM'],
      );
    });

    it('currently linked: refused before anything else, as before', async () => {
      const p = await person([programs.school]);
      let a = await manager('Linked recorder');
      a = await linkApi(a, p);
      const res = problem(await clockIn(a, p), 403, 'SELF_ENTRY');
      expect(res.detail).toMatch(/your own attendance/);
      expect(await events(p)).toHaveLength(0);
    });

    it('formerly linked: unlinking does not open a way around SELF_ENTRY', async () => {
      const p = await person([programs.school]);
      const r = await person([programs.school]);
      let a = await manager('Formerly linked recorder');
      a = await linkApi(a, p);
      await unlinkApi(a, p);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).personId).toBe(
        null,
      );
      const res = problem(await clockIn(a, p), 403, 'SELF_ENTRY');
      expect(res.detail).toMatch(/your own attendance/);
      expect(await bases(p)).toEqual(['history']);
      expect(await events(p)).toHaveLength(0);
      // The same account records for an unrelated Person.
      recorded(await clockIn(a, r));
      expect(await bases(r)).toEqual([]);
    });

    it('relinked to another Person: both Persons are refused, an unrelated Person is not', async () => {
      const p = await person([programs.school]);
      const q = await person([programs.school]);
      const r = await person([programs.school]);
      let a = await manager('Relinked recorder');
      a = await linkApi(a, p);
      await unlinkApi(a, p);
      a = await linkApi(a, q);
      problem(await clockIn(a, p), 403, 'SELF_ENTRY');
      problem(await clockIn(a, q), 403, 'SELF_ENTRY');
      expect(await bases(p)).toEqual(['history']);
      recorded(await clockIn(a, r));
      // Linked to the first Person again: still refused for both.
      await unlinkApi(a, q);
      a = await linkApi(a, p);
      problem(await clockIn(a, q), 403, 'SELF_ENTRY');
      problem(await clockIn(a, p), 403, 'SELF_ENTRY');
      expect(await bases(q)).toEqual(['history']);
      expect([(await events(p)).length, (await events(q)).length]).toEqual([0, 0]);
    });

    it('unverifiable history (a link or unlink written outside the API): refused for every Person', async () => {
      const p = await person([programs.school]);
      const unrelated = await person([programs.school]);
      const a = await manager('Unverifiable recorder');
      await prisma.$executeRaw`UPDATE users SET person_id = ${p}::uuid WHERE id = ${a.user.id}::uuid`;
      const res = problem(await clockIn(a, unrelated), 403, 'SELF_ENTRY');
      expect(res.detail).toMatch(/link history cannot be verified/);
      expect(await bases(unrelated)).toEqual(['unverified']);

      let c = await manager('Silently unlinked recorder');
      c = await linkApi(c, await person([programs.school]));
      await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${c.user.id}::uuid`;
      problem(await clockIn(c, unrelated), 403, 'SELF_ENTRY');
      expect(await bases(unrelated)).toEqual(['unverified', 'unverified']);
      expect(await events(unrelated)).toHaveLength(0);
    });

    it('an unattributable link record makes that Person unrecordable for everyone, only that Person', async () => {
      const p = await person([programs.school]);
      const other = await person([programs.school]);
      // A record whose account cannot be read (as redaction stored one before review F1).
      await prisma.$executeRaw`
        INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source,
          subject_type, subject_id, details)
        VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'workforce.account.linked', 'SUCCESS',
          'SEED', 'person', ${p}, ${JSON.stringify({ userId: '[REDACTED]', personId: p })}::jsonb)`;
      const a = await manager('Unrelated recorder');
      const res = problem(await clockIn(a, p), 403, 'SELF_ENTRY');
      expect(res.detail).toMatch(/link history cannot be verified/);
      expect(await bases(p)).toEqual(['unverified']);
      expect(await events(p)).toHaveLength(0);
      recorded(await clockIn(a, other));
    });

    it('a history or unverified refusal never reveals a Person the caller cannot reach', async () => {
      const a = await manager('Unverified recorder');
      await prisma.$executeRaw`UPDATE users SET person_id = ${await person([programs.school])}::uuid
        WHERE id = ${a.user.id}::uuid`;
      // Only in another program: indistinguishable from a Person that does not exist.
      const elsewhere = await person([programs.office]);
      const shape = (res: request.Response) => {
        const b = problemDetailsSchema.parse(JSON.parse(res.text));
        return { status: res.status, code: b.code, detail: b.detail };
      };
      expect(shape(await clockIn(a, elsewhere))).toEqual(shape(await clockIn(a, randomUUID())));
      expect(await bases(elsewhere)).toEqual([]);
    });

    it('an entry racing an unlink is refused whichever commits first; nothing is recorded', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person([programs.school]);
        let a = await manager(`Racing recorder ${i}`);
        a = await linkApi(a, p);
        await freshOwner();
        const [unlinked, entry] = await Promise.all([
          lc.unlinkCall(owner, p, a.user.id),
          clockIn(a, p),
        ]);
        expect(unlinked.status).toBe(200);
        problem(entry, 403, 'SELF_ENTRY');
        problem(await clockIn(a, p), 403, 'SELF_ENTRY');
        expect(await events(p)).toHaveLength(0);
      }
    });

    it('an entry racing a relink elsewhere never records for the former Person', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person([programs.school]);
        const q = await person([programs.school]);
        let a = await manager(`Relinking recorder ${i}`);
        a = await linkApi(a, p);
        await unlinkApi(a, p);
        await freshOwner();
        // Linking ends the account's sessions: the entry runs first (refused on history) or
        // finds its session gone (401). Either way nothing is recorded.
        const before = (await bases(p)).length;
        const [, entry] = await Promise.all([lc.link(owner, a.user.id, q), clockIn(a, p)]);
        expect([401, 403]).toContain(entry.status);
        if (entry.status === 403) {
          expect(problemDetailsSchema.parse(JSON.parse(entry.text)).code).toBe('SELF_ENTRY');
          expect((await bases(p)).slice(before)).toEqual(['history']);
        }
        // Whichever committed first, the relinked account (signed in again) is refused for
        // its former Person on the history basis (review F10: never only the 401 path).
        a = await lc.signInAgain(a);
        problem(await clockIn(a, p), 403, 'SELF_ENTRY');
        expect((await bases(p)).at(-1)).toBe('history');
        expect(await events(p)).toHaveLength(0);
      }
    });
  });

  // =============================================================================================
  describe('missing clock-out detection (P4-D22, AT13; 4.3B-D1..D3)', () => {
    it('marks an overdue session UNRESOLVED once, with SYSTEM evidence, exceptions and audit; never an end', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      captured(await k.capture(await token(cred), 'CLOCK_IN'));
      clock.advance(10_000);
      captured(await k.capture(await token(cred), 'BREAK_START'));
      const [opened] = await sessions(id);
      clock.advance(17 * HOUR);
      const r1 = await jobs.detection.run();
      expect(r1.processed).toBeGreaterThanOrEqual(1);
      const [s] = await sessions(id);
      expect(s).toMatchObject({
        status: 'UNRESOLVED',
        endAt: null,
        endEventId: null,
        horizonAt: opened!.horizonAt,
      });
      const evs = await events(id);
      expect(evs.map((e) => [e.type, e.source])).toEqual([
        ['CLOCK_IN', 'KIOSK'],
        ['BREAK_START', 'KIOSK'],
        ['SESSION_UNRESOLVED', 'SYSTEM'],
      ]);
      expect(evs.some((e) => e.type === 'CLOCK_OUT')).toBe(false);
      expect((await exceptions(id)).map((x) => [x.type, x.severity, x.status])).toEqual([
        ['MISSING_CLOCK_OUT', 'BLOCKS_APPROVAL', 'OPEN'],
        ['BREAK_END_MISSING', 'REVIEW', 'OPEN'],
      ]);
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.session.unresolved', subjectId: s!.id },
      });
      expect(audit).toMatchObject({ actorType: 'SYSTEM', actorLabel: 'attendance-jobs' });
      // A repeated run finds nothing: no second marker, no second exception.
      await jobs.detection.run();
      expect(await events(id)).toHaveLength(3);
      expect(await exceptions(id)).toHaveLength(2);

      // 4.3B-D3: the Person clocks in normally afterwards; start-new has nothing to replace.
      const t = await token(cred);
      const st = ok(await k.capture(t, 'START_NEW_AFTER_STALE'), 409, (v) => v);
      expect(st).toBeDefined();
      captured(await k.capture(t, 'CLOCK_IN'));
      expect((await sessions(id)).map((x) => x.status)).toEqual(['UNRESOLVED', 'OPEN']);
    });

    it('re-checks the horizon under the lock: a session within its maximum is never resolved', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      captured(await k.capture(await token(cred), 'CLOCK_IN'));
      const [s0] = await sessions(id);
      clock.advance(15 * HOUR); // still within the 16-hour maximum
      expect(await jobs.detection.resolveOne(s0!.id, id)).toBe(false);
      expect((await sessions(id))[0]).toMatchObject({ status: 'OPEN' });
      expect(await events(id)).toHaveLength(1);
    });

    it('never writes its marker before the Person’s later evidence (another instance’s clock ahead): it waits', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      captured(await k.capture(await token(cred), 'CLOCK_IN'));
      const [s0] = await sessions(id);
      clock.advance(17 * HOUR);
      // Evidence stamped one minute ahead of this instance's clock (synthetic skew).
      const ahead = new Date(clock.now().getTime() + 60_000);
      await prisma.$executeRaw`
        INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
          local_date, actor_user_id, reason)
        VALUES (${randomUUID()}::uuid, ${id}::uuid, 'BREAK_START', 'MANUAL', ${ahead}::timestamptz,
                ${ahead}::timestamptz, attendance_local_date(${ahead}::timestamptz),
                ${owner.user.id}::uuid, 'Synthetic clock skew')`;
      expect(await jobs.detection.resolveOne(s0!.id, id)).toBe(false);
      expect((await sessions(id))[0]).toMatchObject({ status: 'OPEN' });
      clock.advance(2 * 60_000);
      expect(await jobs.detection.resolveOne(s0!.id, id)).toBe(true);
      const evs = await events(id);
      expect(evs[evs.length - 1]!.type).toBe('SESSION_UNRESOLVED');
    });

    it('a session waiting for later evidence never blocks the overdue sessions behind it (review L4)', async () => {
      await jobs.detection.run(); // nothing else overdue at the start
      const blocked = await person([programs.school]);
      const behind = await person([programs.school]);
      captured(await k.capture(await token(await credential(blocked)), 'CLOCK_IN'));
      clock.advance(MIN);
      captured(await k.capture(await token(await credential(behind)), 'CLOCK_IN'));
      // Evidence of `blocked` stamped ahead of the detection instant (synthetic clock skew).
      const ahead = new Date(clock.now().getTime() + 17 * HOUR + MIN);
      await prisma.$executeRaw`
        INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
          local_date, actor_user_id, reason)
        VALUES (${randomUUID()}::uuid, ${blocked}::uuid, 'BREAK_START', 'MANUAL', ${ahead}::timestamptz,
                ${ahead}::timestamptz, attendance_local_date(${ahead}::timestamptz),
                ${owner.user.id}::uuid, 'Synthetic clock skew')`;
      clock.advance(17 * HOUR);
      // One candidate per batch: the blocked session (earliest horizon) comes first.
      const oneAtATime = new MissingClockOutJob(prisma, clock, app.get(AuditService), 1);
      await oneAtATime.run();
      expect((await sessions(blocked))[0]).toMatchObject({ status: 'OPEN' });
      expect((await sessions(behind))[0]).toMatchObject({ status: 'UNRESOLVED' });
    });

    it('4.3B-D1/D2: an administrator closes the detected session within its horizon; the exception stays OPEN', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      captured(await k.capture(await token(cred), 'CLOCK_IN'));
      const [opened] = await sessions(id);
      clock.advance(17 * HOUR);
      await jobs.detection.run();
      await freshOwner();
      // Past the horizon: refused; at or before it, after the clock-in: accepted.
      problem(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(opened!.horizonAt.getTime() + MIN),
          reason: 'Supervisor confirmed the end',
        }),
        409,
        'SESSION_MAX_EXCEEDED',
      );
      const end = opened!.startAt.getTime() + 8 * HOUR;
      const res = recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(end),
          reason: 'Supervisor confirmed the end',
        }),
      );
      expect(res).toMatchObject({ sessionId: opened!.id, sessionStatus: 'CLOSED' });
      const [s] = await sessions(id);
      expect(s).toMatchObject({ status: 'CLOSED', endAt: new Date(end) });
      expect(s!.unresolvedEventId).not.toBeNull();
      const ex = await exceptions(id);
      expect(ex.map((x) => [x.type, x.status])).toEqual([['MISSING_CLOCK_OUT', 'OPEN']]);
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { subjectId: res.eventId } });
      expect(audit.details).toMatchObject({
        closedUnresolved: true,
        timedSpanId: opened!.id,
        openExceptionIds: [ex[0]!.id],
      });
      expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
    });

    it('4.3B-D1: an abandoned session followed by a later clock-in is never closed manually', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      captured(await k.capture(await token(cred), 'CLOCK_IN'));
      const [old] = await sessions(id);
      clock.advance(17 * HOUR);
      const t = await token(cred);
      captured(await k.capture(t, 'START_NEW_AFTER_STALE'));
      clock.advance(10_000);
      captured(await k.capture(t, 'CLOCK_OUT'));
      clock.advance(MIN);
      await freshOwner();
      // Within the old horizon, but before the later physical clock-in: refused.
      problem(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(old!.startAt.getTime() + HOUR),
          reason: 'Synthetic reason',
        }),
        409,
        'ATTENDANCE_CHRONOLOGY',
      );
      // After everything: the latest session is CLOSED, so there is nothing to close.
      problem(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(clock.now().getTime() - 1),
          reason: 'Synthetic reason',
        }),
        409,
        'NOT_CLOCKED_IN',
      );
      expect((await sessions(id)).map((x) => x.status)).toEqual(['UNRESOLVED', 'CLOSED']);
    });
  });

  // =============================================================================================
  describe('physical recompute consumer (4.3-Q5, 4.3B-D7)', () => {
    it('projects a physical-only day from the evidence, repeatably, never marking full derivation', async () => {
      // The next 23:00 UTC (an evening in Toronto): ten hours earlier is the same local date.
      const now0 = clock.now().getTime();
      const evening = Math.ceil((now0 - 23 * HOUR) / (24 * HOUR)) * 24 * HOUR + 23 * HOUR;
      clock.advance(Math.max(0, evening - now0));
      const id = await person([programs.school]);
      const t0 = clock.now().getTime() - 10 * HOUR;
      const date = recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t0),
          reason: 'Synthetic reason',
        }),
      ).localDate;
      recorded(
        await manual(owner, {
          personId: id,
          type: 'BREAK_START',
          occurredAt: isoAt(t0 + HOUR),
          reason: 'Synthetic reason',
        }),
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'BREAK_END',
          occurredAt: isoAt(t0 + 90 * MIN),
          reason: 'Synthetic reason',
        }),
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 3 * HOUR + 30_000),
          reason: 'Synthetic reason',
        }),
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(t0 + 4 * HOUR),
          reason: 'Synthetic reason',
        }),
      );
      await drain();
      const first = await day(id, date);
      expect(first).toMatchObject({
        physicalVersion: 1,
        // Batch 4.5A: an OPEN session prevents finality (Q11).
        derivationState: 'PROVISIONAL',
        sessionCount: 2,
        closedSessionCount: 1,
        physicalMinutes: 180, // 3 h 0.5 min elapsed, breaks not subtracted, floored
        breakCount: 1,
        breakMinutes: 30,
        openSession: true,
        unresolvedSession: false,
        openBreak: false,
      });
      const req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { personId: id },
      });
      // Batch 4.5A: fully derived, together with the newest physical generation.
      expect(req.processedAt).not.toBeNull();
      expect(req.physicalProcessedGeneration).toBe(req.physicalGeneration);
      // New evidence opens a new pending request; the next run recomputes; the result is
      // identical when recomputed again from the same evidence.
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(t0 + 5 * HOUR),
          reason: 'Synthetic reason',
        }),
      );
      const bumped = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { personId: id, processedAt: null },
      });
      expect(bumped.physicalGeneration).toBeGreaterThan(bumped.physicalProcessedGeneration);
      await drain();
      const second = await day(id, date);
      expect(second).toMatchObject({
        sessionCount: 2,
        closedSessionCount: 2,
        physicalMinutes: 240,
        openSession: false,
      });
      // Recomputed again from the same evidence (rolled back: outside the consumer the physical
      // writer alone would withdraw the day's full derivation, Batch 4.5A).
      let again: unknown;
      await prisma
        .$transaction(async (tx) => {
          const { recomputePhysicalDay } = await import('../src/attendance-jobs/physical-day.js');
          again = await recomputePhysicalDay(tx, id, date, clock.now());
          throw new Error('rollback');
        })
        .catch((e: Error) => {
          if (e.message !== 'rollback') throw e;
        });
      expect(again).toMatchObject({ physicalMinutes: 240, breakMinutes: 30, sessionCount: 2 });
    });

    it('attributes an overnight daylight-saving session to its start date with its real duration', async () => {
      const id = await person([programs.school]);
      // 2027-11-06 22:00 EDT → 2027-11-07 06:00 EST: 9 hours.
      const start = Date.UTC(2027, 10, 7, 2, 0, 0);
      const end = Date.UTC(2027, 10, 7, 11, 0, 0);
      const toNow = Date.UTC(2027, 10, 7, 12, 0, 0) - clock.now().getTime();
      if (toNow > 0) clock.advance(toNow);
      await freshOwner();
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(start),
          reason: 'Synthetic reason',
        }),
      );
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_OUT',
          occurredAt: isoAt(end),
          reason: 'Synthetic reason',
        }),
      );
      await drain();
      expect(await day(id, '2027-11-06')).toMatchObject({ sessionCount: 1, physicalMinutes: 540 });
      expect(await day(id, '2027-11-07')).toMatchObject({ sessionCount: 0, physicalMinutes: 0 });
    });

    it('retries a failed item with backoff without acknowledging it, and reclaims an expired lease', async () => {
      const id = await person([programs.school]);
      recorded(
        await manual(owner, {
          personId: id,
          type: 'CLOCK_IN',
          occurredAt: isoAt(clock.now().getTime() - HOUR),
          reason: 'Synthetic reason',
        }),
      );
      const spy = vi
        .spyOn(jobs.recompute, 'processOne')
        .mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'P2034' }));
      await jobs.recompute.run();
      spy.mockRestore();
      let req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { personId: id },
      });
      // Batch 4.5A: the physical-only fallback acknowledged the physical generation; the full
      // derivation was not acknowledged and is retried after the backoff.
      expect(req).toMatchObject({
        physicalProcessedGeneration: 1,
        processedAt: null,
        physicalAttempts: 1,
        physicalLastError: 'E_P2034',
        physicalClaimedUntil: null,
      });
      expect(req.physicalNextAttemptAt!.getTime()).toBeGreaterThan(clock.now().getTime());
      await jobs.recompute.run(); // not due yet
      req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({ where: { personId: id } });
      expect(req.processedAt).toBeNull();
      clock.advance(2 * MIN);
      // A worker that claimed it and stopped: the lease blocks others until it expires.
      const claimed = await jobs.recompute.claim(1000);
      expect(claimed.some((c) => c.id === req.id)).toBe(true);
      expect((await jobs.recompute.claim(1000)).some((c) => c.id === req.id)).toBe(false);
      clock.advance(PHYSICAL_CLAIM_LEASE_MS + 1);
      await drain();
      req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({ where: { personId: id } });
      expect(req).toMatchObject({
        physicalProcessedGeneration: 1,
        physicalAttempts: 1, // only an advancing physical generation resets the counter
        physicalLastError: null,
      });
      expect(req.processedAt).not.toBeNull();
    });

    it('guards the request row: no decrease, no rewrite of the subject, processed_at untouched', async () => {
      // Batch 4.5A: a fully derived request is final; the generation rules apply to a pending
      // one (this one is given a physical acknowledgement without a full one).
      const done = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { processedAt: { not: null } },
      });
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_attempts = physical_attempts + 1 WHERE id = ${done.id}::uuid`,
      ).rejects.toThrow(/processed recompute request never changes/);
      const pid = await person([programs.school]);
      recorded(
        await manual(owner, {
          personId: pid,
          type: 'CLOCK_IN',
          occurredAt: isoAt(clock.now().getTime() - HOUR),
          reason: 'Synthetic reason',
        }),
      );
      const pendingReq = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
        where: { personId: pid, processedAt: null },
      });
      await prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_processed_generation = physical_generation, physical_processed_at = ${clock.now()}::timestamptz WHERE id = ${pendingReq.id}::uuid`;
      // processed_at only with the newest physical generation.
      await prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = physical_generation + 1 WHERE id = ${pendingReq.id}::uuid`;
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET processed_at = ${clock.now()}::timestamptz WHERE id = ${pendingReq.id}::uuid`,
      ).rejects.toThrow(/newest physical generation/);
      const req = await prisma.attendanceRecomputeRequest.findUniqueOrThrow({
        where: { id: pendingReq.id },
      });
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = 0 WHERE id = ${req.id}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_processed_generation = 0, physical_processed_at = NULL WHERE id = ${req.id}::uuid`,
      ).rejects.toThrow(/never decreases/);
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET local_date = local_date + 1 WHERE id = ${req.id}::uuid`,
      ).rejects.toThrow(/never changes/);
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = physical_generation + 2 WHERE id = ${req.id}::uuid`,
      ).rejects.toThrow(/one request at a time/);
      await expect(
        prisma.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = physical_generation + 1, physical_processed_generation = physical_generation + 1, physical_processed_at = created_at - interval '1 second' WHERE id = ${req.id}::uuid`,
      ).rejects.toThrow(/cannot precede/);
      await expect(prisma.$executeRaw`DELETE FROM attendance_days`).rejects.toThrow();
    });
  });

  // =============================================================================================
  describe('short-lived data cleanup (4.3-Q8, P4-D24, AT83) and key reuse', () => {
    it('removes only expired nonces, tokens, request keys and 90-day-old attempts; never evidence or security events', async () => {
      const now = clock.now();
      const deviceId = k.deviceId;
      const fresh = await k.nonce();
      await prisma.$executeRaw`
        INSERT INTO kiosk_nonces (device_id, nonce_hash, credential_version, issued_at, expires_at)
        VALUES (${deviceId}::uuid, decode(md5(random()::text) || md5(random()::text), 'hex'), 1,
                ${new Date(now.getTime() - 10 * MIN)}::timestamptz, ${new Date(now.getTime() - 5 * MIN)}::timestamptz)`;
      // An expired request key (database time) and an old authentication attempt (synthetic).
      const expiredKey = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO attendance_request_keys (scope, key, device_id, request_hash, response_status,
          response_body, created_at, expires_at)
        VALUES (${`device:${deviceId}`}, ${expiredKey}::uuid, ${deviceId}::uuid,
                decode(md5('a') || md5('b'), 'hex'), 201, '{}'::jsonb,
                now() - interval '25 hours', now() - interval '1 hour')`;
      await prisma.$executeRaw`
        INSERT INTO kiosk_auth_attempts (id, device_id, outcome, occurred_at)
        VALUES (${randomUUID()}::uuid, ${deviceId}::uuid, 'WRONG_PIN', now() - interval '91 days'),
               (${randomUUID()}::uuid, ${deviceId}::uuid, 'WRONG_PIN', now() - interval '89 days')`;
      // A kiosk security event older than any proposed retention: never deleted by cleanup.
      const anyone = await prisma.person.findFirstOrThrow({ select: { id: true } });
      await prisma.$executeRaw`
        INSERT INTO kiosk_security_events (id, type, person_id, details, occurred_at)
        VALUES (${randomUUID()}::uuid, 'PERSON_LOCKED', ${anyone.id}::uuid, '{}', now() - interval '400 days')`;
      const before = {
        events: await prisma.attendanceEvent.count(),
        security: await prisma.kioskSecurityEvent.count(),
        audit: await prisma.auditEvent.count(),
      };
      const r = await jobs.cleanup.run();
      expect(r.details).toMatchObject({ requestKeys: 1, authAttempts: 1 });
      expect(r.details!.nonces).toBeGreaterThanOrEqual(1);
      expect(await prisma.attendanceRequestKey.count({ where: { key: expiredKey } })).toBe(0);
      // The unexpired nonce still works; evidence, security events and audit are untouched.
      expect((await k.heartbeat()).status).toBe(200);
      expect(await prisma.attendanceEvent.count()).toBe(before.events);
      expect(await prisma.kioskSecurityEvent.count()).toBe(before.security);
      expect(await prisma.auditEvent.count()).toBe(before.audit);
      expect(fresh).toBeTruthy();
    });

    it('refuses an idempotency key whose stored response was removed while its evidence remains', async () => {
      const id = await person([programs.school]);
      const cred = await credential(id);
      const key = randomUUID();
      captured(await k.capture(await token(cred), 'CLOCK_IN', { idempotencyKey: key }));
      // Simulate the cleanup of this key after its replay period (the test clock is ahead of the
      // database clock, so the row is removed with the guard disabled inside one transaction).
      const admin = new pg.Client({ connectionString: scratch.url });
      await admin.connect();
      try {
        await admin.query('BEGIN');
        await admin.query(
          'ALTER TABLE attendance_request_keys DISABLE TRIGGER attendance_request_keys_guard',
        );
        await admin.query(`DELETE FROM attendance_request_keys WHERE key = $1`, [key]);
        await admin.query(
          'ALTER TABLE attendance_request_keys ENABLE TRIGGER attendance_request_keys_guard',
        );
        await admin.query('COMMIT');
      } finally {
        await admin.end();
      }
      clock.advance(25 * HOUR);
      const p = problem(
        await k.capture(await token(cred), 'CLOCK_IN', { idempotencyKey: key }),
        409,
        'CONFLICT',
      );
      expect(p.detail).toMatch(/expired/);
      const p2 = problem(
        await k.capture(await token(cred), 'CLOCK_OUT', { idempotencyKey: key }),
        409,
        'CONFLICT',
      );
      expect(p2.detail).toMatch(/expired/);
      expect((await events(id)).map((e) => e.type)).toEqual(['CLOCK_IN']);
    });
  });

  // =============================================================================================
  describe('job status and leadership (4.3B-D5, P4-D22)', () => {
    it('reports aggregate status to ORGANIZATION policy managers only, with no Person data', async () => {
      await freshOwner();
      await jobs.runAll();
      const status = ok(await call(owner)('get', '/attendance/jobs/status'), 200, (v) =>
        attendanceJobsStatusSchema.parse(v),
      );
      expect(status.jobs.map((j) => j.job)).toEqual([
        'MISSING_CLOCK_OUT_DETECTION',
        'PHYSICAL_RECOMPUTE',
        'SHORT_LIVED_CLEANUP',
        'PRESENCE_NOT_CONFIRMED_DETECTION',
      ]);
      expect(status.jobs.every((j) => j.lastSucceededAt !== null)).toBe(true);
      const people = await prisma.person.findMany({ select: { id: true } });
      const text = JSON.stringify(status);
      for (const p of people) expect(text).not.toContain(p.id);
      problem(await call(schoolManager)('get', '/attendance/jobs/status'), 403, 'FORBIDDEN');
    });

    it('elects one leader; a released or dropped leader lets another take over', async () => {
      const a = new JobLeader(scratch.url);
      const b = new JobLeader(scratch.url);
      try {
        expect(await a.acquire()).toBe(true);
        // Bounded waits and keepalives on the lock session (review M2).
        const session = (a as unknown as { client: pg.Client }).client;
        expect((await session.query('SHOW statement_timeout')).rows[0]).toEqual({
          statement_timeout: '10s',
        });
        expect((await session.query('SHOW tcp_keepalives_idle')).rows[0]).toEqual({
          tcp_keepalives_idle: '30',
        });
        expect(await b.acquire()).toBe(false);
        expect(await a.acquire()).toBe(true); // still the leader
        await a.release();
        expect(await b.acquire()).toBe(true);
        // The leader's connection dies (crash): PostgreSQL releases the lock.
        const pids = await prisma.$queryRaw<{ pid: number }[]>`
          SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 7420 AND objid = 1 AND granted`;
        expect(pids).toHaveLength(1);
        await prisma.$queryRaw`SELECT pg_terminate_backend(${pids[0]!.pid}::int)`;
        await new Promise((r) => setTimeout(r, 200));
        // The lock is free again: another instance takes it; the dropped one no longer leads.
        expect(await a.acquire()).toBe(true);
        expect(await b.acquire()).toBe(false);
      } finally {
        await a.release();
        await b.release();
      }
    });

    it('a scheduler tick never overlaps itself and runs only as the leader', async () => {
      const other = new JobLeader(scratch.url);
      try {
        expect(await other.acquire()).toBe(true);
        const before = await prisma.attendanceJobRun.findUniqueOrThrow({
          where: { job: 'SHORT_LIVED_CLEANUP' },
        });
        expect(await jobs.tick()).toBe(false); // another instance leads: nothing runs
        const after = await prisma.attendanceJobRun.findUniqueOrThrow({
          where: { job: 'SHORT_LIVED_CLEANUP' },
        });
        expect(after.lastStartedAt).toEqual(before.lastStartedAt);
        await other.release();
        const [x, y] = await Promise.all([jobs.tick(), jobs.tick()]);
        expect([x, y].filter(Boolean)).toHaveLength(1);
        expect(jobs.isLeader()).toBe(true);
      } finally {
        await other.release();
      }
    });
  });

  it('leaves the invariant view empty', async () => {
    expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
  });
});
