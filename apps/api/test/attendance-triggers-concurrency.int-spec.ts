import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { requestPublicationRederivation } from '../src/attendance/schedule-evidence.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { ATTENDANCE_EVIDENCE, UNDELIVERABLE } from './support/notifications.js';
import type { TestKiosk } from './support/kiosk.js';
import {
  edt,
  PRESENCE_RULES,
  presenceWorld,
  type PresenceMember,
} from './support/presence-world.js';
import { connect } from './support/schedule-sql.js';
import { assignmentVersion, movePreviewToken } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';

/** A manual clock that moves one millisecond on every read (see the 4.4 race suite). */
class TickingClock extends ManualClock {
  override now(): Date {
    const d = super.now();
    this.advance(1);
    return d;
  }
}

/**
 * Phase 4, Batch 4.5B-1: the lock-order gate (OPEN-DECISIONS §0j, Q1, Q2).
 *
 * Single-Person actors (kiosk capture, presence confirmation, the derivation consumer) hold one
 * Person and may then wait for a key-share lock on a duty or coverage row through their foreign
 * keys. A multi-Person writer must therefore never wait for a Person while it holds a duty or
 * coverage row (CONCURRENCY rule R1). These races reproduce the two late Person locks of
 * workforce-impact `apply` (the REASSIGN_COVERAGE target and the successor holders) with real
 * PostgreSQL lock queues: a raw connection holds the contested Person, the competing requests
 * are observed waiting in `pg_stat_activity`, and only then is the holder released, so the order
 * in which they acquire it is fixed.
 */
describe('attendance trigger lock-order races (PostgreSQL)', () => {
  const clock = new TickingClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  const START = '2027-06-01';
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let world: Awaited<ReturnType<typeof presenceWorld>>;
  let holder: pg.Client;
  let k1: TestKiosk;
  let day = 8;
  const nextDay = () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(
      clock.now(),
    );
    while (addDays(START, day) <= today) day++;
    return addDays(START, day++);
  };
  const moveTo = (instant: number) => {
    const delta = instant - clock.now().getTime();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  };
  const statusOf = (r: request.Response) => r.status;
  const send = (t: PromiseLike<request.Response>): Promise<request.Response> =>
    new Promise((resolve, reject) => {
      t.then(resolve, reject);
    });
  let debugPending: Promise<request.Response | unknown>[] = [];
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
    await holder.query('COMMIT').catch(() => undefined);
    const done = await Promise.allSettled(debugPending);
    throw new Error(
      `expected ${n} waiting request(s): ${JSON.stringify(
        done.map((d) =>
          d.status === 'fulfilled'
            ? [
                (d.value as request.Response)?.status,
                JSON.stringify((d.value as request.Response)?.body ?? d.value).slice(0, 300),
              ]
            : String(d.reason).slice(0, 300),
        ),
      )}`,
    );
  }
  const lockPersons = async (...ids: string[]) => {
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM persons WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [
      ids,
    ]);
  };
  const release = () => holder.query('COMMIT');
  const confirm = (k: TestKiosk, token: string, occurrenceId: string | null) =>
    send(k.capture(token, 'PRESENCE_CONFIRM', { occurrenceId }));

  /** End an assignment the day before `date`, resolving its schedule impact with `resolution`. */
  async function endBody(
    assignmentId: string,
    endDate: string,
    resolution: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const owner = await world.owner();
    const base = {
      endReasonCategory: 'COMPLETED',
      reason: 'Synthetic end',
      endDate,
      version: await assignmentVersion(app, assignmentId),
    };
    const res = await world.call(owner)('post', `/assignments/${assignmentId}/end`, base);
    expect(res.status).toBe(409);
    const token = (res.body as { scheduleImpact?: { impactToken?: string } }).scheduleImpact
      ?.impactToken;
    expect(typeof token).toBe('string');
    return {
      ...base,
      scheduleResolution: {
        acknowledgeWarnings: [UNDELIVERABLE],
        impactToken: token,
        ...resolution,
      },
    };
  }
  const sendEnd = async (assignmentId: string, body: Record<string, unknown>) =>
    send(
      world.call(await world.owner())(
        'post',
        `/assignments/${assignmentId}/end`,
        body,
        randomUUID(),
      ),
    );

  beforeAll(async () => {
    scratch = await createScratchDatabase('triggerrace');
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
    world = await presenceWorld(app, clock, START);
    clock.advance(2 * 86_400_000);
    await prisma.$executeRaw`
      UPDATE attendance_job_watermarks SET watermark = ${clock.now()}::timestamptz
      WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
    k1 = await world.kiosk();
    holder = await connect(scratch.url);
  }, 300_000);

  afterEach(async () => {
    await holder.query('ROLLBACK');
  });

  afterAll(async () => {
    if (prisma) {
      expect(
        await prisma.$queryRaw<unknown[]>`SELECT * FROM attendance_invariant_violations`,
      ).toEqual([]);
    }
    await holder?.end();
    await app?.close();
    await scratch?.drop();
  });

  /**
   * A subject S whose duty `dS` (on `date`) is fully covered by T's confirmed, published
   * coverage. Optionally S also provides confirmed coverage of another holder's duty `dH`.
   */
  async function coveredSubject(opts: { provides?: boolean } = {}) {
    const date = nextDay();
    const s = await world.member({ supply: true });
    const t = await world.member({ supply: true, office: true });
    const dS = await world.duty(s.masjid, date, '13:15', '13:45', 'Subject duty');
    let dH: { id: string } | null = null;
    let h: PresenceMember | null = null;
    if (opts.provides) {
      h = await world.member();
      dH = await world.duty(h.masjid, date, '15:00', '15:30', 'Other holder duty');
    }
    await world.publish(world.masjid, date);
    await world.releaseAndCover(dS.id, t.masjid, { from: '13:15', to: '13:45' });
    if (dH) await world.releaseAndCover(dH.id, s.masjid, { from: '15:00', to: '15:30' });
    await world.publish(world.masjid, date);
    return { date, s, t, h, dS: dS.id, dH: dH?.id ?? null };
  }

  it('G1 (Q2): the ATTRIBUTE_TO_SUBSTITUTE successor holder confirming during the end — no lock cycle', async () => {
    const { date, s, t, dS } = await coveredSubject();
    const body = await endBody(s.masjid, addDays(date, -1), {
      fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' },
    });
    moveTo(edt(date, '12:50'));
    const tok = await world.token(k1, t.cred);
    // T's confirmation takes T first and then needs a key-share lock on dS. The end queues
    // behind it. Before the fix, the end locked dS and only then T (successorPublication).
    await lockPersons(t.id);
    const capture = confirm(k1, tok, dS);
    await waiting(1);
    const end = sendEnd(s.masjid, body);
    await waiting(2);
    await release();
    const [rc, re] = await Promise.all([capture, end]);
    expect([statusOf(rc), statusOf(re)]).toEqual([201, 200]);
    await jobs.recompute.run();
  });

  it('G2 (Q2): the REASSIGN_COVERAGE target confirming a duty the end cancels — no lock cycle', async () => {
    const { date, s, t, dS } = await coveredSubject({ provides: true });
    const body = await endBody(s.masjid, addDays(date, -1), {
      fullyCovered: { action: 'CANCEL' },
      providedCoverage: { action: 'REASSIGN_COVERAGE', toAssignmentId: t.masjid },
    });
    moveTo(edt(date, '12:50'));
    const tok = await world.token(k1, t.cred);
    await lockPersons(t.id);
    const capture = confirm(k1, tok, dS);
    await waiting(1);
    const end = sendEnd(s.masjid, body);
    await waiting(2);
    await release();
    const [rc, re] = await Promise.all([capture, end]);
    // The end proceeds whichever way the confirmation's outcome is decided; neither deadlocks.
    expect(statusOf(re)).toBe(200);
    expect([201, 409]).toContain(statusOf(rc));
    await jobs.recompute.run();
  });

  it('G3 (Q2): the REASSIGN_COVERAGE target clocking in during the end, both orders — serialized, no deadlock', async () => {
    for (const first of ['capture', 'end'] as const) {
      const { date, s, t } = await coveredSubject({ provides: true });
      const body = await endBody(s.masjid, addDays(date, -1), {
        fullyCovered: { action: 'CANCEL' },
        providedCoverage: { action: 'REASSIGN_COVERAGE', toAssignmentId: t.masjid },
      });
      moveTo(edt(date, '09:00'));
      const tok = await world.token(k1, t.cred);
      await lockPersons(t.id);
      const a =
        first === 'capture' ? send(k1.capture(tok, 'CLOCK_IN', {})) : sendEnd(s.masjid, body);
      await waiting(1);
      const b =
        first === 'capture' ? sendEnd(s.masjid, body) : send(k1.capture(tok, 'CLOCK_IN', {}));
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      const [rc, re] = first === 'capture' ? [ra, rb] : [rb, ra];
      expect(statusOf(re)).toBe(200);
      expect(statusOf(rc)).toBe(201);
      await jobs.recompute.run();
    }
  });

  it('G4 (Q2): Move Future Duties versus the holder confirming a moved duty, both orders', async () => {
    for (const first of ['capture', 'move'] as const) {
      const date = nextDay();
      const m = await world.member();
      const owner = await world.owner();
      const second = (
        await world.t.assignment(
          owner,
          (await prisma.assignment.findUniqueOrThrow({ where: { id: m.masjid } })).engagementId,
          {
            positionId: world.adminPosition,
            programId: world.masjid,
            startDate: addDays(START, -60),
          },
        )
      ).id;
      const occ = await world.duty(m.masjid, date, '13:15', '13:45', 'To move');
      await world.publish(world.masjid, date);
      const previewToken = await movePreviewToken(app, owner, m.masjid, second, date);
      const moveBody = {
        version: await assignmentVersion(app, m.masjid),
        toAssignmentId: second,
        fromDate: date,
        reason: 'Synthetic move',
        previewToken,
        acknowledgeWarnings: [UNDELIVERABLE],
      };
      moveTo(edt(date, '12:50'));
      const tok = await world.token(k1, m.cred);
      const mover = await world.owner();
      const move = () =>
        send(
          world.call(mover)(
            'post',
            `/schedules/assignments/${m.masjid}/move-future-duties`,
            moveBody,
            randomUUID(),
          ),
        );
      await lockPersons(m.id);
      const a = first === 'capture' ? confirm(k1, tok, occ.id) : move();
      await waiting(1);
      const b = first === 'capture' ? move() : confirm(k1, tok, occ.id);
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      const [rc, rm] = first === 'capture' ? [ra, rb] : [rb, ra];
      // Serialized on the Person: never a deadlock. Each request decides on committed state:
      // a confirmation first leaves the move's preview stale (it lists the duty as movable).
      expect([200, 409]).toContain(statusOf(rm));
      expect([201, 409]).toContain(statusOf(rc));
      expect(statusOf(rm) === 200 || statusOf(rc) === 201).toBe(true);
      await jobs.recompute.run();
    }
  });
  // -------------------------------------------------------------------------------------------
  // Publication, Phase 2, overlap and policy producers against capture and the consumer.
  // -------------------------------------------------------------------------------------------
  const pendingOf = (personId: string) =>
    prisma.attendanceRecomputeRequest.findMany({
      where: { personId, processedAt: null },
      orderBy: [{ localDate: 'asc' }],
    });
  const dateOf = (r: { localDate: Date }) => r.localDate.toISOString().slice(0, 10);
  const codeOf = (r: request.Response) => (r.body as { code?: string }).code;
  async function officeDuty(m: PresenceMember, date: string, from: string, to: string) {
    const occ = await world.duty(m.office!, date, from, to, 'Office duty');
    await world.publish(world.office, date);
    return occ;
  }
  /** The publication request for `date`, previewed now (before any racing evidence). */
  async function previewedBody(programId: string, date: string) {
    const body = await world.publicationBody(programId, date);
    return { ...body, acknowledgeWarnings: [UNDELIVERABLE, ATTENDANCE_EVIDENCE] };
  }

  it('C1: a re-timing publication versus a clock-in on the duty, both orders — no deadlock; evidence after the preview is never published unacknowledged', async () => {
    for (const first of ['capture', 'publication'] as const) {
      const date = nextDay();
      const m = await world.member({ office: true });
      const occ = await officeDuty(m, date, '09:00', '12:00');
      await world.moveDuty(occ.id, '09:30', '12:00');
      const body = await previewedBody(world.office, date);
      moveTo(edt(date, '08:50'));
      const tok = await world.token(k1, m.cred);
      const publisher = await world.owner();
      await lockPersons(m.id);
      const pub = () =>
        send(world.call(publisher)('post', '/schedules/publications', body, randomUUID()));
      const cap = () => send(k1.capture(tok, 'CLOCK_IN', {}));
      const a = first === 'capture' ? cap() : pub();
      await waiting(1);
      const b = first === 'capture' ? pub() : cap();
      debugPending = [a, b];
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      const [rc, rp] = first === 'capture' ? [ra, rb] : [rb, ra];
      expect(statusOf(rc)).toBe(201);
      if (first === 'capture') {
        // The preview did not show the evidence: refused (W2), then published once reviewed.
        expect([statusOf(rp), codeOf(rp)]).toEqual([409, 'WARNINGS_UNACKNOWLEDGED']);
        expect((await pendingOf(m.id)).map((r) => r.reason)).toEqual(['EVENT']);
        await world.publish(world.office, date);
      } else {
        expect(statusOf(rp)).toBe(201);
      }
      expect((await pendingOf(m.id)).length).toBe(1);
      await jobs.recompute.run();
      expect(await pendingOf(m.id)).toEqual([]);
    }
  });

  it('C2: an assignment end versus a clock-in, both orders — serialized on the Person; the day is requested either way', async () => {
    for (const first of ['capture', 'end'] as const) {
      const date = nextDay();
      const m = await world.member({ office: true });
      moveTo(edt(date, '09:00'));
      const tok = await world.token(k1, m.cred);
      const owner = await world.owner();
      const version = await assignmentVersion(app, m.office!);
      const end = () =>
        send(
          world.call(owner)('post', `/assignments/${m.office!}/end`, {
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic end',
            endDate: addDays(date, -1),
            version,
          }),
        );
      await lockPersons(m.id);
      const cap = () => send(k1.capture(tok, 'CLOCK_IN', {}));
      const a = first === 'capture' ? cap() : end();
      await waiting(1);
      const b = first === 'capture' ? end() : cap();
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      const [rc, re] = first === 'capture' ? [ra, rb] : [rb, ra];
      expect(statusOf(re)).toBe(200);
      if (first === 'capture') {
        // Captured while in effect; the end then requests the evidence day (ASSIGNMENT_CHANGED
        // joins the capture's pending request: one request per Person-day).
        expect(statusOf(rc)).toBe(201);
        expect((await pendingOf(m.id)).map((r) => r.physicalGeneration)).toEqual([2]);
      } else {
        // Ended first: the office assignment is no longer in effect for the clock-in (the
        // masjid one is PRESENCE only), refused (the 4.3A eligibility refusal) with nothing
        // recorded.
        expect(statusOf(rc)).toBe(403);
        expect(await pendingOf(m.id)).toEqual([]);
      }
      await jobs.recompute.run();
    }
  });

  it('C3: an overlap authorization versus the derivation of the same Person, both orders — serialized, never retroactive', async () => {
    for (const first of ['approve', 'consumer'] as const) {
      const date = nextDay();
      const m = await world.member({ office: true });
      moveTo(edt(date, '09:00'));
      const tok = await world.token(k1, m.cred);
      expect(statusOf(await send(k1.capture(tok, 'CLOCK_IN', {})))).toBe(201);
      const [item] = await pendingOf(m.id);
      const owner = await world.owner();
      const approve = async () =>
        send(
          world.call(owner)('post', '/schedules/overlap-authorizations', {
            personId: m.id,
            assignmentAId: m.masjid,
            assignmentBId: m.office,
            kind: 'STANDING',
            compatibilityStatement: 'Synthetic: compatible duties.',
            reason: 'Synthetic overlap approval',
          }),
        );
      const consumer = () =>
        jobs.recompute.processOne({
          id: item!.id,
          person_id: m.id,
          local_date: item!.localDate,
        });
      await lockPersons(m.id);
      const a = first === 'approve' ? approve() : consumer();
      await waiting(1);
      const b = first === 'approve' ? consumer() : approve();
      debugPending = [a, b];
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      const approved = (first === 'approve' ? ra : rb) as request.Response;
      expect(statusOf(approved)).toBe(201);
      const row = await prisma.overlapAuthorization.findUniqueOrThrow({
        where: { id: (approved.body as { id: string }).id },
      });
      // The approval instant is the application clock read after the Person lock.
      expect(row.approvedAt.getTime()).toBeGreaterThanOrEqual(edt(date, '09:00'));
      // The approval's own request: joined to, or created after, the consumer's.
      const pending = await pendingOf(m.id);
      expect(pending.length).toBeLessThanOrEqual(1);
      await jobs.recompute.run();
      expect(await pendingOf(m.id)).toEqual([]);
    }
  });

  it('C4 (Q3, P1; review M1, M2): a policy change committed while the consumer derives the day — never hidden by the acknowledgement (presence-only day, no session)', async () => {
    const date = nextDay();
    const m = await world.member();
    // A presence-only day: an early confirmation of a 23:30 responsibility, no timed session,
    // no day row yet; only the pending request.
    const occ = await world.duty(m.masjid, date, '23:30', '23:55', 'Late responsibility');
    await world.publish(world.masjid, date);
    moveTo(edt(date, '23:10'));
    expect(statusOf(await confirm(k1, await world.token(k1, m.cred), occ.id))).toBe(201);
    const [item] = await pendingOf(m.id);
    expect(item).toBeDefined();
    const owner = await world.owner();
    const tomorrow = addDays(date, 1);
    const pid = world.must(
      await world.call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Prospective ${randomUUID().slice(0, 6)}`,
          reason: 'Synthetic test policy',
          revision: { mode: 'PRESENCE', rules: PRESENCE_RULES, effectiveFrom: tomorrow },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    ).id;
    let binding: Promise<request.Response> | null = null;
    // The consumer has read its inputs (both watermark reads) and holds the request row; the
    // binding commits its policy change now. Its producer finds the pending request, waits for
    // the consumer's row lock, and inserts a NEW pending request after the acknowledgement.
    await jobs.recompute.processOne(
      { id: item!.id, person_id: m.id, local_date: item!.localDate },
      {
        beforeAcknowledge: async () => {
          binding = send(
            world.call(owner)(
              'post',
              '/attendance/policy-bindings',
              {
                policyId: pid,
                level: 'ASSIGNMENT',
                targetId: m.masjid,
                effectiveFrom: tomorrow,
                reason: 'Synthetic',
              },
              randomUUID(),
            ),
          );
          await waiting(1);
        },
      },
    );
    expect(statusOf(await binding!)).toBe(201);
    const after = await pendingOf(m.id);
    expect(after.map((r) => r.reason)).toEqual(['POLICY_CHANGED']);
    expect(dateOf(after[0]!)).toBe(date);
    await jobs.recompute.run();
    expect(await pendingOf(m.id)).toEqual([]);
  });

  it('C5 (Q1): the publication hook refuses (409, nothing written) a busy Person no caller pre-locked; a retry succeeds', async () => {
    const date = nextDay();
    const m = await world.member({ office: true });
    const occ = await officeDuty(m, date, '09:00', '12:00');
    moveTo(edt(date, '08:50'));
    const tok = await world.token(k1, m.cred);
    expect(statusOf(await send(k1.capture(tok, 'CLOCK_IN', {})))).toBe(201);
    await jobs.recompute.run();
    const before = {
      keys: new Map([[occ.id, 'before']]),
      spans: new Map([
        [
          occ.id,
          [
            {
              occurrenceId: occ.id,
              personId: m.id,
              start: new Date(edt(date, '09:00')),
              end: new Date(edt(date, '12:00')),
            },
          ],
        ],
      ]),
    };
    const after = { keys: new Map([[occ.id, 'after']]), spans: new Map() };
    const run = () =>
      prisma.$transaction((tx) =>
        requestPublicationRederivation(tx, {
          before,
          after,
          touched: [occ.id],
          presence: false,
          publicationId: randomUUID(),
          at: clock.now(),
        }),
      );
    await lockPersons(m.id);
    await expect(run()).rejects.toMatchObject({ code: 'CONFLICT' });
    await release();
    expect(await pendingOf(m.id)).toEqual([]);
    expect(await run()).toBe(1);
    expect((await pendingOf(m.id)).map((r) => r.reason)).toEqual(['PUBLICATION']);
    await jobs.recompute.run();
  });
  it('C6 (PB1): the policy producer never holds a request row while it waits for a Person — no cycle with a FOR UPDATE writer upserting that request', async () => {
    const date = nextDay();
    const x = await world.member({ office: true });
    const y = await world.member({ office: true });
    const [a, b] = [x, y].sort((p, q) => (p.id < q.id ? -1 : 1)) as [
      PresenceMember,
      PresenceMember,
    ];
    moveTo(edt(date, '20:00'));
    for (const m of [a, b]) {
      expect(statusOf(await send(k1.capture(await world.token(k1, m.cred), 'CLOCK_IN', {})))).toBe(
        201,
      );
    }
    await jobs.recompute.run();
    // A pending request for the lower Person only (a break started).
    expect(statusOf(await send(k1.capture(await world.token(k1, a.cred), 'BREAK_START', {})))).toBe(
      201,
    );
    expect((await pendingOf(a.id)).length).toBe(1);
    expect(await pendingOf(b.id)).toEqual([]);
    // One policy bound to both Persons' assignments; a revision then affects both.
    const owner = await world.owner();
    const tomorrow = addDays(date, 1);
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
      breaks: { kioskBreaksEnabled: true, classification: 'PAID' },
      session: { maxSessionMinutes: 600, longSessionMinutes: null, requiredBreaks: [] },
    };
    const pid = world.must(
      await world.call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `PB1 ${randomUUID().slice(0, 6)}`,
          reason: 'Synthetic test policy',
          revision: { mode: 'TIMED', rules, effectiveFrom: tomorrow },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    ).id;
    for (const m of [a, b]) {
      world.must(
        await world.call(owner)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: pid,
            level: 'ASSIGNMENT',
            targetId: m.office,
            effectiveFrom: tomorrow,
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        201,
        (v) => v,
      );
    }
    await jobs.recompute.run();
    expect(statusOf(await send(k1.capture(await world.token(k1, a.cred), 'BREAK_END', {})))).toBe(
      201,
    );
    expect((await pendingOf(a.id)).length).toBe(1);
    expect(await pendingOf(b.id)).toEqual([]);
    const policyRow = await prisma.attendancePolicy.findUniqueOrThrow({ where: { id: pid } });
    // A FOR UPDATE writer (as a publication) holds both Persons, ascending.
    await lockPersons(a.id, b.id);
    const revise = send(
      world.call(owner)(
        'post',
        `/attendance/policies/${pid}/revisions`,
        {
          version: policyRow.version,
          mode: 'TIMED',
          rules,
          effectiveFrom: addDays(date, 2),
          reason: 'Synthetic revision',
        },
        randomUUID(),
      ),
    );
    await waiting(1);
    // The writer now upserts the lower Person's pending request (as the publication hook
    // does). Before the fix the policy transaction already held that row (updated without a
    // Person lock) and waited for the higher Person's KEY SHARE: a deadlock. Now it holds no
    // request row while it waits, so the upsert proceeds at once.
    await holder.query(
      `INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
       VALUES (gen_random_uuid(), $1, $2::date, 'PUBLICATION', $3)
       ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO UPDATE
         SET physical_generation = attendance_recompute_requests.physical_generation + 1,
             physical_next_attempt_at = NULL`,
      [a.id, date, clock.now()],
    );
    await release();
    expect(statusOf(await revise)).toBe(201);
    // Both Persons' days are requested (the higher one's by the policy).
    expect((await pendingOf(b.id)).map((r) => r.reason)).toEqual(['POLICY_CHANGED']);
    await jobs.recompute.run();
  });

  it('C7 (Q1): a substitute of unchanged published coverage is locked before the duties, so a re-timing publication waits for their capture instead of refusing', async () => {
    const date = nextDay();
    const holderM = await world.member();
    const sub = await world.member({ supply: true });
    const occ = await world.duty(holderM.masjid, date, '13:00', '14:00', 'Covered');
    await world.publish(world.masjid, date);
    await world.releaseAndCover(occ.id, sub.masjid, { from: '13:30', to: '14:00' });
    await world.publish(world.masjid, date);
    // A pending re-time of the duty (the coverage is unchanged and published).
    await world.moveDuty(occ.id, '12:50', '14:00');
    const body = await world.publicationBody(world.masjid, date);
    const publisher = await world.owner();
    // The substitute is held as a capture holds them (FOR NO KEY UPDATE).
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [sub.id]);
    const pub = send(world.call(publisher)('post', '/schedules/publications', body, randomUUID()));
    // With the superset lock the publication waits for the substitute before any duty lock
    // (without it, the hook's NOWAIT backstop would refuse it with 409).
    await waiting(1);
    await release();
    expect(statusOf(await pub)).toBe(201);
    await jobs.recompute.run();
  });
  it('C8 (re-review N1): while a policy change reads its candidates and commits, no consumer derives a window — the fence', async () => {
    const date = nextDay();
    const p = await world.member({ office: true });
    const q = await world.member({ office: true });
    moveTo(edt(date, '21:00'));
    expect(statusOf(await send(k1.capture(await world.token(k1, p.cred), 'CLOCK_IN', {})))).toBe(
      201,
    );
    await jobs.recompute.run();
    expect(statusOf(await send(k1.capture(await world.token(k1, q.cred), 'CLOCK_IN', {})))).toBe(
      201,
    );
    const [item] = await pendingOf(q.id);
    const owner = await world.owner();
    const tomorrow = addDays(date, 1);
    const pid = world.must(
      await world.call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Fence ${randomUUID().slice(0, 6)}`,
          reason: 'Synthetic test policy',
          revision: { mode: 'PRESENCE', rules: PRESENCE_RULES, effectiveFrom: tomorrow },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    ).id;
    // A FOR UPDATE holder of P makes the policy transaction wait (KEY SHARE) while it holds the
    // fence; the consumer of Q's day must then wait for the fence too.
    await lockPersons(p.id);
    const binding = send(
      world.call(owner)(
        'post',
        '/attendance/policy-bindings',
        {
          policyId: pid,
          level: 'ASSIGNMENT',
          targetId: p.office,
          effectiveFrom: tomorrow,
          reason: 'Synthetic',
        },
        randomUUID(),
      ),
    );
    await waiting(1);
    const consumer = jobs.recompute.processOne({
      id: item!.id,
      person_id: q.id,
      local_date: item!.localDate,
    });
    await waiting(2);
    await release();
    expect(statusOf(await binding)).toBe(201);
    expect(await consumer).toBe(true);
    expect((await pendingOf(p.id)).map((r) => r.reason)).toEqual(['POLICY_CHANGED']);
    await jobs.recompute.run();
  });
});
