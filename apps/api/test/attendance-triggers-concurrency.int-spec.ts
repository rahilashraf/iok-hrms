import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { UNDELIVERABLE } from './support/notifications.js';
import type { TestKiosk } from './support/kiosk.js';
import { edt, presenceWorld, type PresenceMember } from './support/presence-world.js';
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
    throw new Error(`expected ${n} waiting request(s)`);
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
});
