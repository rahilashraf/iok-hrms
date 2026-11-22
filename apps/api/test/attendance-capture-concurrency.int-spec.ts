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
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.3A: deterministic capture concurrency (CONCURRENCY-AND-INVARIANTS §3–§5;
 * AT12, AT12b, AT50, AT51; P4-D30). A raw connection holds the contested lock (the Person row, the
 * idempotency key or the access-control lock); each competing request is observed WAITING on it
 * (pg_stat_activity) before the next is sent or the lock is released, so every order is forced.
 * PostgreSQL grants a contested row lock to its waiters in arrival order.
 */
describe('attendance capture concurrency (PostgreSQL)', () => {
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
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let school: string;
  let office: string;
  let position: string;
  let location: string;
  let holder: pg.Client;
  let k1: TestKiosk;
  let k2: TestKiosk;
  let orgPolicyId: string;
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };
  const timedRules = {
    ...base,
    recordingMethods: ['KIOSK'],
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
  const manualOnly = {
    ...base,
    recordingMethods: ['MANUAL' as const],
    kioskActions: [] as never[],
  };
  const orgRules = {
    ...manualOnly,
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

  async function waiting(n = 1): Promise<void> {
    for (let i = 0; i < 400; i++) {
      // The holder is inside its transaction: drop the cached activity snapshot on every poll.
      await holder.query('SELECT pg_stat_clear_snapshot()');
      const r = await holder.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if (Number(r.rows[0]?.n) >= n) return;
      await new Promise((r2) => setTimeout(r2, 25));
    }
    throw new Error(`expected ${n} waiting request(s)`);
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
  async function kiosk(): Promise<TestKiosk> {
    const created = createKioskDeviceResponseSchema.parse(
      (
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Race kiosk ${randomUUID().slice(0, 8)}`,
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
    const k = new TestKiosk(app, created.device.id, key, 1);
    k.tick = () => clock.advance(1);
    return k;
  }
  async function personWithPin(): Promise<{ id: string; number: string; pin: string }> {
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
  async function token(k: TestKiosk, p: { number: string; pin: string }): Promise<string> {
    const res = await k.identify(p.number, p.pin);
    expect(res.status).toBe(200);
    return kioskIdentifyResponseSchema.parse(res.body).interactionToken;
  }
  const lockPerson = async (personId: string) => {
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM persons WHERE id = $1 FOR UPDATE`, [personId]);
  };
  const lockKey = async (deviceId: string, key: string) => {
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(7411, hashtext($1))`, [
      `device:${deviceId}:${key}`,
    ]);
  };
  const events = (personId: string) => prisma.attendanceEvent.count({ where: { personId } });

  beforeAll(async () => {
    scratch = await createScratchDatabase('capturerace');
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
    location = await w.location(owner);
    school = await w.program(owner, `Race school ${w.letters()}`);
    office = await w.program(owner, `Race office ${w.letters()}`);
    position = await w.position(owner, `Race role ${w.letters()}`);
    orgPolicyId = await policy('NONE', orgRules);
    await bind(orgPolicyId, 'ORGANIZATION');
    await bind(await policy('TIMED', timedRules), 'PROGRAM', school);
    await bind(await policy('NONE', manualOnly), 'PROGRAM', office);
    clock.advance(2 * 86_400_000);
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    k1 = await kiosk();
    k2 = await kiosk();
    holder = await connect(scratch.url);
  }, 300_000);

  // A failed assertion must not leave the holder's locks to the next test.
  afterEach(async () => {
    await holder.query('ROLLBACK');
  });

  afterAll(async () => {
    await holder?.end();
    await app?.close();
    await scratch?.drop();
  });

  it('AT12: two kiosks clock the same Person in at once — one session, one event, one 409', async () => {
    const p = await personWithPin();
    const t1 = await token(k1, p);
    const t2 = await token(k2, p);
    await lockPerson(p.id);
    const a = k1.capture(t1, 'CLOCK_IN');
    await waiting(1);
    const b = k2.capture(t2, 'CLOCK_IN');
    await waiting(2);
    await holder.query('COMMIT');
    const [ra, rb] = await Promise.all([a, b]);
    expect([statusOf(ra), statusOf(rb)]).toEqual([201, 409]);
    expect(codeOf(rb)).toBe('ALREADY_CLOCKED_IN');
    expect(await events(p.id)).toBe(1);
    expect(await prisma.timedSession.count({ where: { personId: p.id } })).toBe(1);
  });

  it('AT12b: the same key sent twice at once records once; the second replays without using an action', async () => {
    const p = await personWithPin();
    const t = await token(k1, p);
    const key = randomUUID();
    await lockPerson(p.id);
    const a = k1.capture(t, 'CLOCK_IN', { idempotencyKey: key });
    await waiting(1);
    const b = k1.capture(t, 'CLOCK_IN', { idempotencyKey: key });
    await waiting(2); // the second waits on the key, behind the first
    await holder.query('COMMIT');
    const [ra, rb] = await Promise.all([a, b]);
    expect([statusOf(ra), statusOf(rb)]).toEqual([201, 201]);
    expect(rb.headers['idempotency-replayed']).toBe('true');
    expect(rb.body).toEqual(ra.body);
    expect(await events(p.id)).toBe(1);
    expect(
      (await prisma.kioskInteractionToken.findFirstOrThrow({ where: { deviceId: k1.deviceId } }))
        .actionsRemaining,
    ).toBe(2);
  });

  it('clock-out racing break-start, both orders (CONCURRENCY race 4.2)', async () => {
    for (const first of ['CLOCK_OUT', 'BREAK_START'] as const) {
      const p = await personWithPin();
      captured201(await k1.capture(await token(k1, p), 'CLOCK_IN'));
      clock.advance(60_000);
      const t1 = await token(k1, p);
      const t2 = await token(k2, p);
      await lockPerson(p.id);
      const a = k1.capture(t1, first);
      await waiting(1);
      const b = k2.capture(t2, first === 'CLOCK_OUT' ? 'BREAK_START' : 'CLOCK_OUT');
      await waiting(2);
      await holder.query('COMMIT');
      const [ra, rb] = await Promise.all([a, b]);
      expect(statusOf(ra)).toBe(201);
      const s = await prisma.timedSession.findFirstOrThrow({ where: { personId: p.id } });
      expect(s.status).toBe('CLOSED');
      if (first === 'CLOCK_OUT') {
        expect([statusOf(rb), codeOf(rb)]).toEqual([409, 'NOT_CLOCKED_IN']);
        expect(await prisma.sessionBreak.count({ where: { personId: p.id } })).toBe(0);
      } else {
        // The break started first; the clock-out closes it, flagged (never double-deducted).
        expect(statusOf(rb)).toBe(201);
        expect(
          await prisma.attendanceException.findMany({ where: { personId: p.id } }),
        ).toMatchObject([{ type: 'BREAK_END_MISSING' }]);
      }
    }
  });

  it('AT50: a capture already holding the device stands; a revocation committed before its transaction refuses it', async () => {
    // Order 1: the capture holds the device FOR SHARE (waiting on the Person); revocation waits.
    const p = await personWithPin();
    const k = await kiosk();
    const t = await token(k, p);
    await lockPerson(p.id);
    const capture = k.capture(t, 'CLOCK_IN');
    await waiting(1);
    const device = await prisma.kioskDevice.findUniqueOrThrow({ where: { id: k.deviceId } });
    const revoke = send(
      call(owner)(
        'post',
        `/attendance/kiosks/${k.deviceId}/revoke`,
        { version: device.version, reason: 'Synthetic' },
        randomUUID(),
      ),
    );
    await waiting(2);
    await holder.query('COMMIT');
    expect(statusOf(await capture)).toBe(201);
    expect(statusOf(await revoke)).toBe(200);
    expect(await events(p.id)).toBe(1);

    // Order 2: the revocation commits while the capture waits on its idempotency key, after its
    // signature was verified: the capture transaction refuses it and records nothing.
    const p2 = await personWithPin();
    const k3 = await kiosk();
    const t3 = await token(k3, p2);
    const key = randomUUID();
    await lockKey(k3.deviceId, key);
    const late = k3.capture(t3, 'CLOCK_IN', { idempotencyKey: key });
    await waiting(1);
    const d3 = await prisma.kioskDevice.findUniqueOrThrow({ where: { id: k3.deviceId } });
    expect(
      statusOf(
        await call(owner)(
          'post',
          `/attendance/kiosks/${k3.deviceId}/revoke`,
          { version: d3.version, reason: 'Synthetic' },
          randomUUID(),
        ),
      ),
    ).toBe(200);
    await holder.query('COMMIT');
    const refused = await late;
    expect([statusOf(refused), codeOf(refused)]).toEqual([401, 'DEVICE_NOT_REGISTERED']);
    expect(await events(p2.id)).toBe(0);
  });

  it('AT51: a PIN reset before the capture transaction refuses the old token; after it, the capture stands', async () => {
    // Reset first (the capture waits on its key): the token's PIN version is stale.
    const p = await personWithPin();
    const t = await token(k1, p);
    const key = randomUUID();
    await lockKey(k1.deviceId, key);
    const capture = k1.capture(t, 'CLOCK_IN', { idempotencyKey: key });
    await waiting(1);
    expect(
      statusOf(
        await call(owner)(
          'post',
          `/attendance/identities/${p.id}/pin`,
          { reason: 'Reset' },
          randomUUID(),
        ),
      ),
    ).toBe(200);
    await holder.query('COMMIT');
    const refused = await capture;
    expect([statusOf(refused), codeOf(refused)]).toEqual([401, 'INTERACTION_EXPIRED']);
    expect(await events(p.id)).toBe(0);

    // Capture first (both wait on the Person row, capture ahead): the capture commits.
    const q = await personWithPin();
    const tq = await token(k1, q);
    await lockPerson(q.id);
    const first = k1.capture(tq, 'CLOCK_IN');
    await waiting(1);
    const reset = send(
      call(owner)('post', `/attendance/identities/${q.id}/pin`, { reason: 'Reset' }, randomUUID()),
    );
    await waiting(2);
    await holder.query('COMMIT');
    expect(statusOf(await first)).toBe(201);
    expect(statusOf(await reset)).toBe(200);
    expect(await events(q.id)).toBe(1);
    // The old token is now useless.
    const after = await k1.capture(tq, 'CLOCK_OUT');
    expect([statusOf(after), codeOf(after)]).toEqual([401, 'INTERACTION_EXPIRED']);
  });

  it('P4-D30: an assignment transfer and a clock-in serialize on the Person row, both orders', async () => {
    const transfer = async (personId: string) => {
      const a = await prisma.assignment.findFirstOrThrow({ where: { personId } });
      return call(owner)('patch', `/assignments/${a.id}`, {
        version: a.version,
        programId: office,
        reason: 'Synthetic transfer',
      });
    };
    // Transfer first: at the capture instant the assignment is under the NONE policy.
    const p = await personWithPin();
    const t = await token(k1, p);
    await lockPerson(p.id);
    const moved = transfer(p.id);
    await waiting(1);
    const capture = k1.capture(t, 'CLOCK_IN');
    await waiting(2);
    await holder.query('COMMIT');
    expect(statusOf(await moved)).toBe(200);
    const refused = await capture;
    expect([statusOf(refused), codeOf(refused)]).toEqual([403, 'ACTION_NOT_PERMITTED']);
    expect(await events(p.id)).toBe(0);

    // Clock-in first: the evidence stands; the transfer follows.
    const q = await personWithPin();
    const tq = await token(k1, q);
    await lockPerson(q.id);
    const first = k1.capture(tq, 'CLOCK_IN');
    await waiting(1);
    const later = transfer(q.id);
    await waiting(2);
    await holder.query('COMMIT');
    expect(statusOf(await first)).toBe(201);
    expect(statusOf(await later)).toBe(200);
    expect(await events(q.id)).toBe(1);
  });

  it('independent Persons never wait for each other, and capture never takes the access-control lock', async () => {
    const a = await personWithPin();
    const b = await personWithPin();
    const ta = await token(k1, a);
    const tb = await token(k2, b);
    await lockPerson(a.id);
    // The organization-wide access-control lock, exclusively (as a C7 publication change holds it).
    await holder.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [
      String(ACCESS_CONTROL_LOCK_KEY),
    ]);
    const blocked = k1.capture(ta, 'CLOCK_IN');
    await waiting(1);
    // Person B is captured while A waits and the access lock is held.
    expect(statusOf(await k2.capture(tb, 'CLOCK_IN'))).toBe(201);
    await holder.query('COMMIT');
    expect(statusOf(await blocked)).toBe(201);
  });

  it('Q7: two kiosks start a new session after the same stale one — one abandons it, the other is refused', async () => {
    const p = await personWithPin();
    const opened = await k1.capture(await token(k1, p), 'CLOCK_IN');
    captured201(opened);
    const old = await prisma.timedSession.findFirstOrThrow({ where: { personId: p.id } });
    clock.advance(17 * 3_600_000); // past the 960-minute maximum: the session is stale
    const t1 = await token(k1, p);
    const t2 = await token(k2, p);
    await lockPerson(p.id);
    const a = k1.capture(t1, 'START_NEW_AFTER_STALE');
    await waiting(1);
    const b = k2.capture(t2, 'START_NEW_AFTER_STALE');
    await waiting(2);
    await holder.query('COMMIT');
    const [ra, rb] = await Promise.all([a, b]);
    expect(statusOf(ra)).toBe(201);
    expect([statusOf(rb), codeOf(rb)]).toEqual([409, 'NO_STALE_SESSION']);
    const sessions = await prisma.timedSession.findMany({
      where: { personId: p.id },
      orderBy: { startAt: 'asc' },
    });
    expect(sessions.map((x) => x.status)).toEqual(['UNRESOLVED', 'OPEN']);
    // The abandoned horizon is the old maximum (the new clock-in came after it), never later.
    expect(sessions[0]?.horizonAt.getTime()).toBe(old.startAt.getTime() + 960 * 60_000);
    expect(
      await prisma.attendanceException.count({
        where: { personId: p.id, type: 'MISSING_CLOCK_OUT' },
      }),
    ).toBe(1);
    // Owner session after the clock jump, for later tests.
    owner = { user: owner.user, session: await signIn(app, owner.user) };
  });

  it('review M1: a capture that waited takes its instant after the wait, never before evidence committed meanwhile', async () => {
    const p = await personWithPin();
    captured201(await k1.capture(await token(k1, p), 'CLOCK_IN'));
    clock.advance(10_000);
    const tA = await token(k1, p);
    const tB = await token(k2, p);
    const key = randomUUID();
    // The clock-out waits on its key (before the Person lock); a break starts and commits later.
    await lockKey(k1.deviceId, key);
    const a = k1.capture(tA, 'CLOCK_OUT', { idempotencyKey: key });
    await waiting(1);
    clock.advance(10_000);
    captured201(await k2.capture(tB, 'BREAK_START'));
    clock.advance(10_000);
    await holder.query('COMMIT');
    captured201(await a);
    const s1 = await prisma.timedSession.findFirstOrThrow({ where: { personId: p.id } });
    const b = await prisma.sessionBreak.findFirstOrThrow({ where: { personId: p.id } });
    expect(s1.status).toBe('CLOSED');
    expect(b.endAt!.getTime()).toBe(s1.endAt!.getTime());
    expect(b.endAt!.getTime()).toBeGreaterThan(b.startAt.getTime());
    const evs = await prisma.attendanceEvent.findMany({
      where: { personId: p.id },
      orderBy: { occurredAt: 'asc' },
    });
    expect(evs.map((e) => e.type)).toEqual(['CLOCK_IN', 'BREAK_START', 'CLOCK_OUT']);
  });

  it('review M2: identifying a Person is never blocked by that Person’s capture in flight (no FK deadlock)', async () => {
    const p = await personWithPin();
    const t = await token(k1, p);
    // Park the capture after it has taken the Person lock: hold its token row.
    await holder.query('BEGIN');
    await holder.query(
      `SELECT 1 FROM kiosk_interaction_tokens WHERE device_id = $1 AND person_id = $2 FOR UPDATE`,
      [k1.deviceId, p.id],
    );
    const capture = k1.capture(t, 'CLOCK_IN');
    await waiting(1);
    // A new token row for the same Person (foreign key share lock on the Person) is not blocked.
    const ident = await Promise.race([
      k2.identify(p.number, p.pin),
      new Promise<null>((r) => setTimeout(() => r(null), 5_000)),
    ]);
    expect(ident?.status).toBe(200);
    await holder.query('COMMIT');
    captured201(await capture);
  });

  it('re-review: a PIN reset holding the Person never blocks an identification’s Person-referencing inserts (no deadlock)', async () => {
    const p = await personWithPin();
    // The holder plays an identification midway: identity row locked, about to insert rows
    // referencing the Person (lockout row, token, attempt).
    await holder.query('BEGIN');
    await holder.query(`SET LOCAL lock_timeout = '3s'`);
    await holder.query(`SELECT 1 FROM attendance_identities WHERE person_id = $1 FOR UPDATE`, [
      p.id,
    ]);
    const reset = send(
      call(owner)('post', `/attendance/identities/${p.id}/pin`, { reason: 'Reset' }, randomUUID()),
    );
    await waiting(1); // the reset holds the Person row and waits for the identity row
    await holder.query(
      `INSERT INTO kiosk_person_device_locks (person_id, device_id) VALUES ($1, $2)`,
      [p.id, k1.deviceId],
    );
    await holder.query('ROLLBACK');
    expect(statusOf(await reset)).toBe(200);
  });

  it('a clock-in that waits across midnight uses the new date’s session rules, never the prefetched ones', async () => {
    // From 2028-01-02 the organization default has no session rules (4.3-Q3: fail closed).
    clock.advance(Date.UTC(2027, 11, 20, 17, 0, 0) - clock.now().getTime());
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    const org = await prisma.attendancePolicy.findUniqueOrThrow({ where: { id: orgPolicyId } });
    const rev = await call(owner)(
      'post',
      `/attendance/policies/${orgPolicyId}/revisions`,
      {
        version: org.version,
        mode: 'NONE',
        rules: manualOnly,
        effectiveFrom: '2028-01-02',
        reason: 'Synthetic: session rules withdrawn',
      },
      randomUUID(),
    );
    expect(rev.status).toBe(201);
    const p = await personWithPin();
    // 2028-01-01 23:59:59 in Toronto (EST) = 2028-01-02 04:59:59Z.
    clock.advance(Date.UTC(2028, 0, 2, 4, 59, 59) - clock.now().getTime());
    const t = await token(k1, p);
    await lockPerson(p.id);
    const capture = k1.capture(t, 'CLOCK_IN'); // rules prefetched for 2028-01-01
    await waiting(1);
    clock.advance(2_000); // past local midnight while the capture waits on the Person
    await holder.query('COMMIT');
    const refused = await capture;
    expect([statusOf(refused), codeOf(refused)]).toEqual([409, 'SESSION_RULES_UNAVAILABLE']);
    expect(await events(p.id)).toBe(0);
  });

  it('leaves the invariant view empty', async () => {
    expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
  });

  function captured201(res: request.Response): void {
    expect({ status: res.status, body: res.text.slice(0, 300) }).toMatchObject({ status: 201 });
  }
});
