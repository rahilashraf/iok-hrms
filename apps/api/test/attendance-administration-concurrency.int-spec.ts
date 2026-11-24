import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { PhysicalRecomputeJob } from '../src/attendance-jobs/physical-recompute.job.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { connect } from './support/schedule-sql.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.3B: deterministic barrier tests (CONCURRENCY §3–§4). A raw connection holds
 * the contested lock (a Person row, a request row, a token row); every competing operation is
 * observed WAITING on it (pg_stat_activity) before the next is started or the lock released, so
 * each order is forced. PostgreSQL grants a contested row lock to its waiters in arrival order.
 */
describe('attendance administration and jobs concurrency (PostgreSQL)', () => {
  /** A manual clock that also moves 1 ms per read, as a real clock does between two requests. */
  class SteppingClock extends ManualClock {
    override now(): Date {
      const at = super.now();
      this.advance(1);
      return at;
    }
  }
  const clock = new SteppingClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let schoolManager: Actor;
  let school: string;
  let none: string;
  let position: string;
  let location: string;
  let holder: pg.Client;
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
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const noneRules = {
    ...base,
    recordingMethods: ['MANUAL' as const],
    kioskActions: [] as never[],
  };
  const orgRules = {
    ...noneRules,
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => w.call.bind(null, actor);
  const statusOf = (r: request.Response) => r.status;
  const codeOf = (r: request.Response) => (r.body as { code?: string }).code;
  /** A supertest request is sent only when awaited: start it now so it can queue on a lock. */
  const send = (t: PromiseLike<request.Response>): Promise<request.Response> =>
    new Promise((resolve, reject) => {
      t.then(resolve, reject);
    });
  const manual = (actor: Actor, body: Record<string, unknown>) =>
    send(
      call(actor)(
        'post',
        '/attendance/events',
        { reason: 'Synthetic reason', ...body },
        randomUUID(),
      ),
    );
  const isoAt = (ms: number) => new Date(ms).toISOString();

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
    throw new Error(`expected ${n} waiting operation(s)`);
  }
  async function policy(mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Race ${mode} ${w.letters()}`,
        reason: 'Synthetic',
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
  let signedInAt = -Infinity;
  /** Fresh sessions after the clock jumped (idle expiry); never twice within one TOTP window. */
  async function signInAgain(): Promise<void> {
    if (clock.now().getTime() - signedInAt < 10 * MIN) return;
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    schoolManager = { user: schoolManager.user, session: await signIn(app, schoolManager.user) };
    signedInAt = clock.now().getTime();
  }
  async function personWithPin(): Promise<{ id: string; number: string; pin: string }> {
    await signInAgain();
    const id = await w.person(owner);
    const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
    await w.assignment(owner, eng.id, {
      positionId: position,
      programId: school,
      startDate: d(-60),
    });
    const identity = attendanceIdentitySchema.parse(
      (await call(owner)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }))
        .body,
    );
    const pin = issuePinResponseSchema.parse(
      (
        await call(owner)(
          'post',
          `/attendance/identities/${id}/pin`,
          { reason: 'Synthetic' },
          randomUUID(),
        )
      ).body,
    ).pin;
    return { id, number: identity.attendanceNumber as string, pin };
  }
  async function token(p: { number: string; pin: string }): Promise<string> {
    const res = await k.identify(p.number, p.pin);
    expect(res.status).toBe(200);
    return kioskIdentifyResponseSchema.parse(res.body).interactionToken;
  }
  const lockPerson = async (personId: string) => {
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM persons WHERE id = $1 FOR UPDATE`, [personId]);
  };
  const sessions = (personId: string) =>
    prisma.timedSession.findMany({ where: { personId }, orderBy: { startAt: 'asc' } });
  const events = (personId: string) =>
    prisma.attendanceEvent.findMany({ where: { personId }, orderBy: { occurredAt: 'asc' } });
  const exceptions = (personId: string) =>
    prisma.attendanceException.findMany({ where: { personId }, orderBy: { createdAt: 'asc' } });
  const request = (personId: string) =>
    prisma.attendanceRecomputeRequest.findFirstOrThrow({ where: { personId, processedAt: null } });
  /** An overdue OPEN kiosk session (clock moved past its 16 h horizon). */
  async function overdue(): Promise<{
    id: string;
    cred: { number: string; pin: string };
    session: { id: string; startAt: Date; horizonAt: Date };
  }> {
    const p = await personWithPin();
    expect((await k.capture(await token(p), 'CLOCK_IN')).status).toBe(201);
    const [s] = await sessions(p.id);
    clock.advance(17 * HOUR);
    await signInAgain();
    return { id: p.id, cred: p, session: s! };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('admrace');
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
    location = await w.location(owner);
    school = await w.program(owner, `Race school ${w.letters()}`);
    none = await w.program(owner, `Race none ${w.letters()}`);
    position = await w.position(owner, `Race role ${w.letters()}`);
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    await bind(await policy('TIMED', timedRules), 'PROGRAM', school);
    await bind(await policy('NONE', noneRules), 'PROGRAM', none);
    const role = await customRole(
      app,
      'Race manager',
      ['attendance.read', 'attendance.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolManager = await scopedActor(app, 'Race manager', role, 'PROGRAM', school);
    clock.advance(2 * 86_400_000);
    await signInAgain();
    const created = createKioskDeviceResponseSchema.parse(
      (
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Race kiosk ${w.letters()}`,
            workLocationId: location,
            permittedActions: ['CLOCK', 'BREAK'],
          },
          randomUUID(),
        )
      ).body,
    );
    const key = await newKioskKey();
    expect(
      (await enrollRequest(app, created.enrollmentCode, key, { 'x-forwarded-for': '198.51.100.9' }))
        .status,
    ).toBe(200);
    k = new TestKiosk(app, created.device.id, key, 1);
    holder = await connect(scratch.url);
  }, 300_000);

  afterEach(async () => {
    await holder.query('ROLLBACK');
  });

  afterAll(async () => {
    await holder?.end();
    await app?.close();
    await scratch?.drop();
  });

  it('1. two administrators record a clock-in for one Person at once: one session, one refusal', async () => {
    const p = await personWithPin();
    const t = clock.now().getTime() - 2 * HOUR;
    await lockPerson(p.id);
    const a = manual(owner, { personId: p.id, type: 'CLOCK_IN', occurredAt: isoAt(t) });
    await waiting(1);
    const b = manual(schoolManager, {
      personId: p.id,
      type: 'CLOCK_IN',
      occurredAt: isoAt(t + MIN),
    });
    await waiting(2);
    await holder.query('COMMIT');
    const [ra, rb] = await Promise.all([a, b]);
    expect([statusOf(ra), statusOf(rb), codeOf(rb)]).toEqual([201, 409, 'ALREADY_CLOCKED_IN']);
    expect(await sessions(p.id)).toHaveLength(1);
  });

  it('2. manual entry races kiosk capture, both orders: never two sessions, never out of order', async () => {
    for (const first of ['MANUAL', 'KIOSK'] as const) {
      const p = await personWithPin();
      const t = await token(p);
      await lockPerson(p.id);
      const past = clock.now().getTime() - HOUR;
      const m = () => manual(owner, { personId: p.id, type: 'CLOCK_IN', occurredAt: isoAt(past) });
      const kio = () => k.capture(t, 'CLOCK_IN');
      const x = first === 'MANUAL' ? m() : kio();
      await waiting(1);
      const y = first === 'MANUAL' ? kio() : m();
      await waiting(2);
      await holder.query('COMMIT');
      const [rx, ry] = await Promise.all([x, y]);
      expect(statusOf(rx)).toBe(201);
      expect(statusOf(ry)).toBe(409);
      // A kiosk clock-in after the manual one sees the session; a manual one after the kiosk's
      // would precede later evidence.
      expect(codeOf(ry)).toBe(first === 'MANUAL' ? 'ALREADY_CLOCKED_IN' : 'ATTENDANCE_CHRONOLOGY');
      expect(await sessions(p.id)).toHaveLength(1);
    }
  });

  it('3. detection races a kiosk clock-out past the maximum, both orders', async () => {
    for (const first of ['DETECTION', 'CLOCK_OUT'] as const) {
      const o = await overdue();
      const t = await token(o.cred);
      await lockPerson(o.id);
      const det = () => jobs.detection.resolveOne(o.session.id, o.id);
      const out = () => k.capture(t, 'CLOCK_OUT');
      const x = first === 'DETECTION' ? det() : out();
      await waiting(1);
      const y = first === 'DETECTION' ? out() : det();
      await waiting(2);
      await holder.query('COMMIT');
      const [rx, ry] = await Promise.all([x, y]);
      if (first === 'DETECTION') {
        expect(rx).toBe(true);
        expect([statusOf(ry as request.Response), codeOf(ry as request.Response)]).toEqual([
          409,
          'NOT_CLOCKED_IN',
        ]);
      } else {
        expect([statusOf(rx as request.Response), codeOf(rx as request.Response)]).toEqual([
          409,
          'SESSION_MAX_EXCEEDED',
        ]);
        expect(ry).toBe(true);
      }
      const [s] = await sessions(o.id);
      expect(s).toMatchObject({ status: 'UNRESOLVED', endAt: null });
      expect((await events(o.id)).filter((e) => e.type === 'CLOCK_OUT')).toHaveLength(0);
    }
  });

  it('3b. a clock-out within the maximum committed first: detection then finds nothing to resolve', async () => {
    const p = await personWithPin();
    expect((await k.capture(await token(p), 'CLOCK_IN')).status).toBe(201);
    const [s0] = await sessions(p.id);
    clock.advance(16 * HOUR - 2 * MIN); // within the maximum
    expect((await k.capture(await token(p), 'CLOCK_OUT')).status).toBe(201);
    clock.advance(10 * MIN); // past the horizon
    expect(await jobs.detection.resolveOne(s0!.id, p.id)).toBe(false);
    await jobs.detection.run(); // other Persons' overdue sessions may be resolved; never this one
    expect((await events(p.id)).map((e) => e.type)).toEqual(['CLOCK_IN', 'CLOCK_OUT']);
    expect(await exceptions(p.id)).toHaveLength(0);
  });

  it('4. detection races START_NEW_AFTER_STALE, both orders: one UNRESOLVED session and one MISSING_CLOCK_OUT', async () => {
    for (const first of ['DETECTION', 'START_NEW'] as const) {
      const p = await personWithPin();
      expect((await k.capture(await token(p), 'CLOCK_IN')).status).toBe(201);
      const [old] = await sessions(p.id);
      clock.advance(17 * HOUR);
      await signInAgain();
      const t = await token(p);
      await lockPerson(p.id);
      const det = () => jobs.detection.resolveOne(old!.id, p.id);
      const sn = () => k.capture(t, 'START_NEW_AFTER_STALE');
      const x = first === 'DETECTION' ? det() : sn();
      await waiting(1);
      const y = first === 'DETECTION' ? sn() : det();
      await waiting(2);
      await holder.query('COMMIT');
      const [rx, ry] = await Promise.all([x, y]);
      if (first === 'DETECTION') {
        expect(rx).toBe(true);
        expect(codeOf(ry as request.Response)).toBe('NO_STALE_SESSION');
        // The Person clocks in normally afterwards (4.3B-D3).
        expect((await k.capture(t, 'CLOCK_IN')).status).toBe(201);
      } else {
        expect((rx as request.Response).status).toBe(201);
        expect(ry).toBe(false);
      }
      const ss = await sessions(p.id);
      expect(ss.map((s) => s.status)).toEqual(['UNRESOLVED', 'OPEN']);
      expect((await exceptions(p.id)).filter((x) => x.type === 'MISSING_CLOCK_OUT')).toHaveLength(
        1,
      );
    }
  });

  it('5. manual recovery races detection, both orders (4.3B-D1)', async () => {
    for (const first of ['DETECTION', 'MANUAL'] as const) {
      const o = await overdue();
      const end = o.session.startAt.getTime() + 8 * HOUR;
      await lockPerson(o.id);
      const det = () => jobs.detection.resolveOne(o.session.id, o.id);
      const man = () =>
        manual(owner, { personId: o.id, type: 'CLOCK_OUT', occurredAt: isoAt(end) });
      const x = first === 'DETECTION' ? det() : man();
      await waiting(1);
      const y = first === 'DETECTION' ? man() : det();
      await waiting(2);
      await holder.query('COMMIT');
      const [rx, ry] = await Promise.all([x, y]);
      const [s] = await sessions(o.id);
      expect(s).toMatchObject({ status: 'CLOSED', endAt: new Date(end) });
      if (first === 'DETECTION') {
        expect(rx).toBe(true);
        expect((ry as request.Response).status).toBe(201);
        expect((await exceptions(o.id)).map((x) => [x.type, x.status])).toEqual([
          ['MISSING_CLOCK_OUT', 'OPEN'],
        ]);
      } else {
        expect((rx as request.Response).status).toBe(201);
        expect(ry).toBe(false);
        expect(await exceptions(o.id)).toHaveLength(0);
        expect((await events(o.id)).some((e) => e.type === 'SESSION_UNRESOLVED')).toBe(false);
      }
    }
  });

  it('6/8. the consumer races a capture, both orders: a newer generation is never lost', async () => {
    for (const first of ['CAPTURE', 'CONSUMER'] as const) {
      const p = await personWithPin();
      expect((await k.capture(await token(p), 'CLOCK_IN')).status).toBe(201);
      clock.advance(HOUR);
      const req0 = await request(p.id);
      const item = { id: req0.id, person_id: p.id, local_date: req0.localDate };
      const t = await token(p);
      await lockPerson(p.id);
      const cap = () => k.capture(t, 'CLOCK_OUT');
      const con = () => jobs.recompute.processOne(item);
      const x = first === 'CAPTURE' ? cap() : con();
      await waiting(1);
      const y = first === 'CAPTURE' ? con() : cap();
      await waiting(2);
      await holder.query('COMMIT');
      await Promise.all([x, y]);
      const reqs = await prisma.attendanceRecomputeRequest.findMany({
        where: { personId: p.id },
        orderBy: { createdAt: 'asc' },
      });
      const dayRow = await prisma.attendanceDay.findFirstOrThrow({ where: { personId: p.id } });
      if (first === 'CAPTURE') {
        // The consumer ran after the clock-out: it derived and acknowledged the newest generation
        // (Batch 4.5A: the full acknowledgement only with the newest physical generation).
        expect(reqs).toHaveLength(1);
        expect(reqs[0]!.physicalProcessedGeneration).toBe(reqs[0]!.physicalGeneration);
        expect(reqs[0]!.processedAt).not.toBeNull();
        expect(dayRow).toMatchObject({
          closedSessionCount: 1,
          openSession: false,
          derivationState: 'FULL',
        });
      } else {
        // The clock-out arrived during processing: the consumer acknowledged only what it saw
        // (the OPEN session: PROVISIONAL); the clock-out opened a NEW pending request, which is
        // never hidden behind the acknowledged one.
        expect(reqs).toHaveLength(2);
        expect(reqs[0]!.processedAt).not.toBeNull();
        expect(reqs[1]!).toMatchObject({ processedAt: null, physicalProcessedGeneration: 0 });
        expect(dayRow).toMatchObject({
          closedSessionCount: 0,
          openSession: true,
          derivationState: 'PROVISIONAL',
        });
        const next = { id: reqs[1]!.id, person_id: p.id, local_date: reqs[1]!.localDate };
        expect(await jobs.recompute.processOne(next)).toBe(true);
        expect(
          await prisma.attendanceDay.findFirstOrThrow({ where: { personId: p.id } }),
        ).toMatchObject({
          closedSessionCount: 1,
          openSession: false,
          derivationState: 'FULL',
        });
      }
    }
  });

  it('7. two workers never process one Person-day twice, and skip a request another holds', async () => {
    const p = await personWithPin();
    expect((await k.capture(await token(p), 'CLOCK_IN')).status).toBe(201);
    const req = await request(p.id);
    const workerA = new PhysicalRecomputeJob(prisma, clock, 1000);
    const workerB = new PhysicalRecomputeJob(prisma, clock, 1000);
    // A request row locked by another worker is skipped, not waited for.
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM attendance_recompute_requests WHERE id = $1 FOR UPDATE', [
      req.id,
    ]);
    const skipped = await workerA.claim();
    expect(skipped.some((c) => c.id === req.id)).toBe(false);
    await holder.query('COMMIT');
    // Claimed by A (leased): B does not get it.
    const a = await workerA.claim();
    expect(a.some((c) => c.id === req.id)).toBe(true);
    expect((await workerB.claim()).some((c) => c.id === req.id)).toBe(false);
    // Both process it at once anyway (a lease expiry overlap): serialized; acknowledged once.
    const item = { id: req.id, person_id: p.id, local_date: req.localDate };
    await lockPerson(p.id);
    const x = workerA.processOne(item);
    await waiting(1);
    const y = workerB.processOne(item);
    await waiting(2);
    await holder.query('COMMIT');
    expect([await x, await y]).toEqual([true, false]);
    const after = await prisma.attendanceRecomputeRequest.findUniqueOrThrow({
      where: { id: req.id },
    });
    expect(after.physicalProcessedGeneration).toBe(after.physicalGeneration);
    expect(after.processedAt).not.toBeNull();
  });

  it('10. cleanup never waits for, nor deletes, a token in use or unexpired', async () => {
    const p = await personWithPin();
    const live = await token(p);
    expect(live).toBeTruthy();
    // An expired token being validated by another transaction: skipped, kept for a later run.
    const expired = randomUUID().replace(/-/g, '');
    await prisma.$executeRaw`
      INSERT INTO kiosk_interaction_tokens (token_hash, device_id, person_id, pin_version,
        credential_version, expires_at, actions_remaining, issued_at)
      SELECT decode(md5(${expired}) || md5(${expired}), 'hex'), device_id, person_id, pin_version,
             credential_version, ${new Date(clock.now().getTime() - MIN)}::timestamptz, 3,
             ${new Date(clock.now().getTime() - 2 * MIN)}::timestamptz
      FROM kiosk_interaction_tokens WHERE person_id = ${p.id}::uuid LIMIT 1`;
    await holder.query('BEGIN');
    await holder.query(
      `SELECT 1 FROM kiosk_interaction_tokens WHERE token_hash = decode(md5($1) || md5($1), 'hex') FOR UPDATE`,
      [expired],
    );
    const r = await jobs.cleanup.run();
    expect(r.details!.tokens).toBe(0);
    await holder.query('COMMIT');
    expect(await prisma.kioskInteractionToken.count({ where: { personId: p.id } })).toBe(2);
    expect((await k.capture(live, 'CLOCK_IN')).status).toBe(201);
    const r2 = await jobs.cleanup.run();
    expect(r2.details!.tokens).toBeGreaterThanOrEqual(1);
  });

  it('11. cleanup never removes a stored response within its replay period', async () => {
    const p = await personWithPin();
    const key = randomUUID();
    const t = await token(p);
    const first = await k.capture(t, 'CLOCK_IN', { idempotencyKey: key });
    expect(first.status).toBe(201);
    await jobs.cleanup.run();
    const replay = await k.capture(t, 'CLOCK_IN', { idempotencyKey: key });
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
  });

  it('12. an assignment transfer races manual entry, both orders (scope at the historical date)', async () => {
    const transfer = async (personId: string) => {
      const a = await prisma.assignment.findFirstOrThrow({ where: { personId } });
      return send(
        call(owner)('patch', `/assignments/${a.id}`, {
          version: a.version,
          programId: none,
          reason: 'Synthetic transfer',
        }),
      );
    };
    for (const first of ['TRANSFER', 'MANUAL'] as const) {
      const p = await personWithPin();
      const t = clock.now().getTime() - HOUR;
      await lockPerson(p.id);
      const tr = () => transfer(p.id);
      const man = () =>
        manual(schoolManager, { personId: p.id, type: 'CLOCK_IN', occurredAt: isoAt(t) });
      const x = first === 'TRANSFER' ? tr() : man();
      await waiting(1);
      const y = first === 'TRANSFER' ? man() : tr();
      await waiting(2);
      await holder.query('COMMIT');
      const [rx, ry] = await Promise.all([x, y]);
      if (first === 'TRANSFER') {
        expect(statusOf(rx)).toBe(200);
        // Today now touches two programs: a PROGRAM manager no longer covers it (fail closed).
        expect([statusOf(ry), codeOf(ry)]).toEqual([404, 'NOT_FOUND']);
        expect(await events(p.id)).toHaveLength(0);
      } else {
        expect(statusOf(rx)).toBe(201);
        expect(statusOf(ry)).toBe(200);
        expect(await events(p.id)).toHaveLength(1);
      }
    }
  });

  it('leaves the invariant view empty', async () => {
    expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
  });
});
