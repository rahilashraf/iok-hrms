import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadWindow } from '../src/attendance-derivation/derivation-inputs.js';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { presenceResponsibilities } from '../src/attendance-presence/presence-responsibilities.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import type { TestKiosk } from './support/kiosk.js';
import { edt, presenceWorld, type PresenceMember } from './support/presence-world.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';

/**
 * A manual clock that moves one millisecond on every read, as real time does between two
 * transactions: evidence of one Person is strictly ordered (4.3A), and two requests released
 * from one barrier are never stamped with the same instant.
 */
class TickingClock extends ManualClock {
  override now(): Date {
    const d = super.now();
    this.advance(1);
    return d;
  }
}

/**
 * Phase 4, Batch 4.4: deterministic races for responsibility check-ins (CONCURRENCY §3–§4;
 * AT52). A raw connection holds the contested lock (the Person row `FOR UPDATE`, as Phase 3
 * publication and Phase 2 assignment changes take it); the competing requests are started and
 * observed waiting in `pg_stat_activity` before the holder commits, so the order in which they
 * acquire the lock is fixed. Both orders are exercised wherever the outcome depends on them.
 */
describe('responsibility check-in races (PostgreSQL)', () => {
  const clock = new TickingClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  const START = '2027-06-01';
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let world: Awaited<ReturnType<typeof presenceWorld>>;
  let holder: pg.Client;
  let k1: TestKiosk;
  let k2: TestKiosk;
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
  const codeOf = (r: request.Response) => (r.body as { code?: string }).code;
  /** A supertest request is sent only when awaited: start it now so it can queue on a lock. */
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
  const confirm = (k: TestKiosk, token: string, occurrenceId: string | null, key?: string) =>
    send(
      k.capture(token, 'PRESENCE_CONFIRM', {
        occurrenceId,
        ...(key ? { idempotencyKey: key } : {}),
      }),
    );
  const confirmations = (personId: string) =>
    prisma.attendancePresenceConfirmation.findMany({
      where: { personId },
      orderBy: { createdAt: 'asc' },
    });
  const exceptions = (personId: string, type: string) =>
    prisma.attendanceException.findMany({ where: { personId, type: type as never } });
  const events = (personId: string) => prisma.attendanceEvent.count({ where: { personId } });

  /**
   * Batch 4.5B-1 (AT60, OPEN-DECISIONS §0j Q6/Q8, approved change): a confirmation recorded
   * after the publisher's preview is new attendance evidence the preview did not show, so the
   * publication is refused with 409 WARNINGS_UNACKNOWLEDGED naming the duty, nothing published;
   * the publisher reviews again and publishes. (Before 4.5B-1 the publication went through.)
   */
  function refusedForNewEvidence(r: request.Response, occId: string): void {
    expect([statusOf(r), codeOf(r)]).toEqual([409, 'WARNINGS_UNACKNOWLEDGED']);
    expect((r.body as { publicationWarnings?: unknown }).publicationWarnings).toEqual([
      { code: 'ATTENDANCE_EVIDENCE_AFFECTED', subjectIds: [occId] },
    ]);
  }

  /** A published responsibility of a fresh member, the clock inside its window. */
  async function scheduled(
    from = '13:15',
    to = '13:45',
  ): Promise<{ m: PresenceMember; occId: string; date: string }> {
    const date = nextDay();
    const m = await world.member();
    const occ = await world.duty(m.masjid, date, from, to);
    await world.publish(world.masjid, date);
    moveTo(edt(date, from) - 10 * 60_000);
    return { m, occId: occ.id, date };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('presencerace');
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
    k2 = await world.kiosk();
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

  it('R1: two kiosks confirm one occurrence at once — one event, one confirmation, one 409 ALREADY_CONFIRMED', async () => {
    const { m, occId } = await scheduled();
    const t1 = await world.token(k1, m.cred);
    const t2 = await world.token(k2, m.cred);
    await lockPersons(m.id);
    const a = confirm(k1, t1, occId);
    await waiting(1);
    const b = confirm(k2, t2, occId);
    await waiting(2);
    await release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([statusOf(ra), statusOf(rb), codeOf(rb)]).toEqual([201, 409, 'ALREADY_CONFIRMED']);
    expect(await events(m.id)).toBe(1);
    expect(await confirmations(m.id)).toHaveLength(1);
  });

  it('R2: the same signed request sent twice at once records once; the second replays and uses no action', async () => {
    const { m, occId } = await scheduled();
    const t = await world.token(k1, m.cred);
    const key = randomUUID();
    await lockPersons(m.id);
    const a = confirm(k1, t, occId, key);
    await waiting(1);
    const b = confirm(k1, t, occId, key);
    await waiting(2);
    await release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([statusOf(ra), statusOf(rb)]).toEqual([201, 201]);
    expect(rb.headers['idempotency-replayed']).toBe('true');
    expect(rb.body).toEqual(ra.body);
    expect(await events(m.id)).toBe(1);
    expect(
      (await prisma.kioskInteractionToken.findFirstOrThrow({ where: { deviceId: k1.deviceId } }))
        .actionsRemaining,
    ).toBe(2);
  });

  it('R3 (AT52): confirmation versus a re-timing publication, both orders, deterministic outcome', async () => {
    for (const first of ['confirmation', 'publication'] as const) {
      const { m, occId, date } = await scheduled();
      await world.moveDuty(occId, '13:20', '13:50');
      const body = await world.publicationBody(world.masjid, date);
      const t = await world.token(k1, m.cred);
      await lockPersons(m.id);
      const firstReq =
        first === 'confirmation' ? confirm(k1, t, occId) : send(world.sendPublication(body));
      await waiting(1);
      const second =
        first === 'confirmation' ? send(world.sendPublication(body)) : confirm(k1, t, occId);
      await waiting(2);
      await release();
      const [r1, r2] = await Promise.all([firstReq, second]);
      if (first === 'confirmation') {
        expect(statusOf(r1)).toBe(201);
        refusedForNewEvidence(r2, occId);
        await world.publish(world.masjid, date);
      } else {
        expect([statusOf(r1), statusOf(r2)]).toEqual([201, 201]);
      }
      const [c] = await confirmations(m.id);
      const occ = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occId } });
      await jobs.recompute.run();
      const changed = await exceptions(m.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE');
      if (first === 'confirmation') {
        // Captured against the old published revision; the publication's request raises it.
        expect(c?.occurrenceRevision).toBeLessThan(occ.publishedRevision as number);
        expect(c?.segmentStartAt?.getTime()).toBe(edt(date, '13:15'));
        expect(changed).toHaveLength(1);
      } else {
        // Captured against the new revision: nothing changed after capture.
        expect(c?.occurrenceRevision).toBe(occ.publishedRevision);
        expect(c?.segmentStartAt?.getTime()).toBe(edt(date, '13:20'));
        expect(changed).toEqual([]);
      }
    }
  });

  it('R4 (AT26): confirmation versus a published cancellation, both orders', async () => {
    for (const first of ['confirmation', 'publication'] as const) {
      const { m, occId, date } = await scheduled('15:00', '15:30');
      await world.cancelDuty(occId);
      const body = await world.publicationBody(world.masjid, date);
      const t = await world.token(k1, m.cred);
      await lockPersons(m.id);
      const a =
        first === 'confirmation' ? confirm(k1, t, occId) : send(world.sendPublication(body));
      await waiting(1);
      const b =
        first === 'confirmation' ? send(world.sendPublication(body)) : confirm(k1, t, occId);
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      if (first === 'confirmation') {
        expect(statusOf(ra)).toBe(201);
        refusedForNewEvidence(rb, occId);
        await world.publish(world.masjid, date);
      }
      await jobs.recompute.run();
      if (first === 'confirmation') {
        expect(await confirmations(m.id)).toHaveLength(1);
        expect(await exceptions(m.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).toHaveLength(1);
      } else {
        expect([statusOf(ra), statusOf(rb), codeOf(rb)]).toEqual([
          201,
          409,
          'OCCURRENCE_NOT_ELIGIBLE',
        ]);
        expect(await events(m.id)).toBe(0);
      }
    }
  });

  it('R5: holder confirmation versus publication of substitute coverage, both orders; the substitute meanwhile', async () => {
    for (const first of ['confirmation', 'publication'] as const) {
      const { m, occId, date } = await scheduled('16:00', '16:30');
      const sub = await world.member({ supply: true });
      await world.releaseAndCover(occId, sub.masjid, { from: '16:00', to: '16:30' });
      const body = await world.publicationBody(world.masjid, date);
      const t = await world.token(k1, m.cred);
      const ts = await world.token(k2, sub.cred);
      await lockPersons(m.id, sub.id);
      const a =
        first === 'confirmation' ? confirm(k1, t, occId) : send(world.sendPublication(body));
      await waiting(1);
      const b =
        first === 'confirmation' ? send(world.sendPublication(body)) : confirm(k1, t, occId);
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      if (first === 'confirmation') {
        expect(statusOf(ra)).toBe(201);
        refusedForNewEvidence(rb, occId);
        await world.publish(world.masjid, date);
      }
      await jobs.recompute.run();
      if (first === 'confirmation') {
        expect((await confirmations(m.id))[0]?.segmentRole).toBe('ORIGINAL');
        expect(await exceptions(m.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).toHaveLength(1);
      } else {
        expect([statusOf(rb), codeOf(rb)]).toEqual([409, 'OCCURRENCE_NOT_ELIGIBLE']);
        expect(await confirmations(m.id)).toEqual([]);
      }
      // After the publication the responsibility is the substitute's.
      expect(statusOf(await confirm(k2, ts, occId))).toBe(201);
      expect((await confirmations(sub.id))[0]).toMatchObject({
        segmentRole: 'COVERAGE',
        assignmentId: sub.masjid,
      });
    }
  });

  it('R6: JOINT co-holders confirming at the same moment each record their own, independently', async () => {
    const date = nextDay();
    const [a, b] = [await world.member(), await world.member()];
    await world.t.save(await world.owner(), {
      programId: world.masjid,
      from: date,
      to: date,
      cells: [
        {
          localDate: date,
          seriesKey: 'salah:taraweeh',
          localStartTime: '20:00',
          localEndTime: '21:00',
          holderMode: 'JOINT',
          holders: [{ assignmentId: a.masjid }, { assignmentId: b.masjid }],
        },
      ],
    });
    await world.publish(world.masjid, date);
    moveTo(edt(date, '19:50'));
    const ca = await world.identify(k1, a.cred);
    const cb = await world.identify(k2, b.cred);
    await lockPersons(a.id, b.id);
    const ra = confirm(k1, ca.interactionToken, ca.presenceChoices[0]!.occurrenceId);
    const rb = confirm(k2, cb.interactionToken, cb.presenceChoices[0]!.occurrenceId);
    await waiting(2);
    await release();
    expect([statusOf(await ra), statusOf(await rb)]).toEqual([201, 201]);
    const [xa] = await confirmations(a.id);
    const [xb] = await confirmations(b.id);
    expect(xa?.occurrenceId).not.toBe(xb?.occurrenceId);
  });

  it('R7, R8: confirmation racing a clock-out, and an open break ending — timed rows change only by timed actions', async () => {
    const date = nextDay();
    const m = await world.member({ office: true });
    const occ = await world.duty(m.masjid, date, '13:15', '13:45');
    const occ2 = await world.duty(m.masjid, date, '14:15', '14:45');
    await world.publish(world.masjid, date);
    moveTo(edt(date, '09:00'));
    expect(statusOf(await k1.capture(await world.token(k1, m.cred), 'CLOCK_IN'))).toBe(201);
    // R8: a break open, presence and BREAK_END together.
    moveTo(edt(date, '13:05'));
    expect(statusOf(await k1.capture(await world.token(k1, m.cred), 'BREAK_START'))).toBe(201);
    const tb = await world.token(k1, m.cred);
    const tp = await world.token(k2, m.cred);
    await lockPersons(m.id);
    const p1 = confirm(k2, tp, occ.id);
    await waiting(1);
    const e1 = send(k1.capture(tb, 'BREAK_END'));
    await waiting(2);
    await release();
    expect([statusOf(await p1), statusOf(await e1)]).toEqual([201, 201]);
    const [br] = await prisma.sessionBreak.findMany({ where: { personId: m.id } });
    expect(br?.autoClosed).toBe(false);
    expect(br?.endAt).not.toBeNull();
    // R7: presence and CLOCK_OUT together, presence second.
    moveTo(edt(date, '14:05'));
    const to = await world.token(k1, m.cred);
    const tq = await world.token(k2, m.cred);
    await lockPersons(m.id);
    const out = send(k1.capture(to, 'CLOCK_OUT'));
    await waiting(1);
    const p2 = confirm(k2, tq, occ2.id);
    await waiting(2);
    await release();
    expect([statusOf(await out), statusOf(await p2)]).toEqual([201, 201]);
    const sessions = await prisma.timedSession.findMany({ where: { personId: m.id } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.status).toBe('CLOSED');
    expect(Math.abs((sessions[0]?.startAt.getTime() ?? 0) - edt(date, '09:00'))).toBeLessThan(
      1_000,
    );
    expect(await confirmations(m.id)).toHaveLength(2);
  });

  it('R9: confirmation versus a PIN reset, both orders', async () => {
    for (const first of ['reset', 'confirmation'] as const) {
      const { m, occId } = await scheduled();
      const t = await world.token(k1, m.cred);
      const owner = await world.owner();
      await lockPersons(m.id);
      const reset = () =>
        send(
          world.call(owner)(
            'post',
            `/attendance/identities/${m.id}/pin`,
            { reason: 'Reset' },
            randomUUID(),
          ),
        );
      const a = first === 'reset' ? reset() : confirm(k1, t, occId);
      await waiting(1);
      const b = first === 'reset' ? confirm(k1, t, occId) : reset();
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      if (first === 'reset') {
        expect(statusOf(ra)).toBe(200);
        expect([statusOf(rb), codeOf(rb)]).toEqual([401, 'INTERACTION_EXPIRED']);
        expect(await events(m.id)).toBe(0);
      } else {
        expect([statusOf(ra), statusOf(rb)]).toEqual([201, 200]);
        expect(await events(m.id)).toBe(1);
      }
    }
  });

  it('R10: confirmation versus device revocation — a capture holding the device stands; a prior revocation refuses', async () => {
    const { m, occId } = await scheduled();
    const k = await world.kiosk();
    const t = await world.token(k, m.cred);
    await lockPersons(m.id);
    const capture = confirm(k, t, occId);
    await waiting(1);
    const owner = await world.owner();
    const device = await prisma.kioskDevice.findUniqueOrThrow({ where: { id: k.deviceId } });
    const revoke = send(
      world.call(owner)(
        'post',
        `/attendance/kiosks/${k.deviceId}/revoke`,
        { version: device.version, reason: 'Synthetic' },
        randomUUID(),
      ),
    );
    await waiting(2);
    await release();
    expect([statusOf(await capture), statusOf(await revoke)]).toEqual([201, 200]);
    // Revocation first: the next capture from that device is refused, nothing written.
    const second = await scheduled();
    const k3 = await world.kiosk();
    const t3 = await world.token(k3, second.m.cred);
    const d3 = await prisma.kioskDevice.findUniqueOrThrow({ where: { id: k3.deviceId } });
    expect(
      statusOf(
        await world.call(await world.owner())(
          'post',
          `/attendance/kiosks/${k3.deviceId}/revoke`,
          { version: d3.version, reason: 'Synthetic' },
          randomUUID(),
        ),
      ),
    ).toBe(200);
    // The revoked device cannot even obtain a nonce: nothing reaches capture.
    await expect(confirm(k3, t3, second.occId)).rejects.toThrow(/DEVICE_NOT_REGISTERED/);
    expect(await events(second.m.id)).toBe(0);
  });

  it('R11: confirmation versus an assignment transfer, both orders — eligibility is decided under the Person lock', async () => {
    // (A transfer of an assignment with started published duties cannot be exercised here: the
    // Phase 3 transition cut is the database clock, which this suite's 2027 test clock is ahead
    // of. The race is the same Person-row serialization; the policy change decides the outcome.)
    for (const first of ['transfer', 'confirmation'] as const) {
      moveTo(clock.now().getTime() + 60_000);
      const m = await world.member();
      const t = await world.token(k1, m.cred);
      const a0 = await prisma.assignment.findUniqueOrThrow({ where: { id: m.masjid } });
      const owner = await world.owner();
      const transfer = () =>
        send(
          world.call(owner)('patch', `/assignments/${m.masjid}`, {
            version: a0.version,
            programId: world.office,
            reason: 'Synthetic transfer',
          }),
        );
      await lockPersons(m.id);
      const a = first === 'transfer' ? transfer() : confirm(k1, t, null);
      await waiting(1);
      const b = first === 'transfer' ? confirm(k1, t, null) : transfer();
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      if (first === 'transfer') {
        // After the transfer the only assignment is under the TIMED policy: no PRESENCE.
        expect([statusOf(ra), statusOf(rb), codeOf(rb)]).toEqual([
          200,
          403,
          'ACTION_NOT_PERMITTED',
        ]);
        expect(await events(m.id)).toBe(0);
      } else {
        expect([statusOf(ra), statusOf(rb)]).toEqual([201, 200]);
        expect((await confirmations(m.id))[0]?.flagReason).toBe('UNSCHEDULED');
      }
    }
  });

  it('R12: confirmation versus not-confirmed detection, both orders', async () => {
    for (const first of ['detection', 'confirmation'] as const) {
      const { m, occId, date } = await scheduled('09:00', '09:20');
      moveTo(edt(date, '10:01')); // the window (start + 60 min) closed at 10:00
      const t = await world.token(k1, m.cred);
      const detect = () =>
        jobs.presenceDetection.detectOne(
          m.id,
          date,
          new Date(0),
          new Date(edt(date, '09:30')),
          new Date(edt(date, '10:30')),
        );
      await lockPersons(m.id);
      const a = first === 'detection' ? detect() : confirm(k1, t, occId);
      await waiting(1);
      const b = first === 'detection' ? confirm(k1, t, occId) : detect();
      await waiting(2);
      await release();
      await Promise.all([a, b]);
      const prompts = await exceptions(m.id, 'PRESENCE_NOT_CONFIRMED');
      const late = await exceptions(m.id, 'PRESENCE_OUTSIDE_WINDOW');
      expect((await confirmations(m.id)).map((c) => c.status)).toEqual(['FLAGGED']);
      if (first === 'detection') {
        expect(prompts).toHaveLength(1);
        expect(late[0]?.details).toEqual({
          timing: 'LATE',
          notConfirmedExceptionId: prompts[0]?.id,
        });
      } else {
        expect(prompts).toEqual([]);
        expect(late[0]?.details).toEqual({ timing: 'LATE' });
      }
    }
  });

  it('R13: two instances running detection at once raise one prompt and advance the watermark once', async () => {
    const { m, date } = await scheduled('06:00', '06:20');
    moveTo(edt(date, '08:00'));
    // Catch up to just before, then race the final runs.
    await prisma.$executeRaw`
      UPDATE attendance_job_watermarks SET watermark = ${new Date(edt(date, '05:00'))}::timestamptz
      WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION' AND watermark < ${new Date(edt(date, '05:00'))}::timestamptz`;
    await lockPersons(m.id);
    const a = jobs.presenceDetection.run();
    await waiting(1);
    const b = jobs.presenceDetection.run();
    await waiting(2);
    await release();
    const [oa, ob] = await Promise.all([a, b]);
    expect(oa.failed + ob.failed).toBe(0);
    expect(await exceptions(m.id, 'PRESENCE_NOT_CONFIRMED')).toHaveLength(1);
    const [w] = await prisma.$queryRaw<{ watermark: Date }[]>`
      SELECT watermark FROM attendance_job_watermarks WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
    expect(w?.watermark.getTime()).toBeLessThanOrEqual(clock.now().getTime());
    expect(w?.watermark.getTime()).toBeGreaterThan(edt(date, '07:00'));
  });

  it('R14: a confirmation during physical processing of the same Person-day never loses its generation', async () => {
    const { m, occId, date } = await scheduled();
    // A pending request for the day (an earlier confirmation of another duty of the same day).
    const other = await world.duty(m.masjid, date, '13:50', '14:10');
    await world.publish(world.masjid, date);
    expect(statusOf(await confirm(k1, await world.token(k1, m.cred), other.id))).toBe(201);
    const [claimed] = await jobs.recompute
      .claim(50)
      .then((rows) => rows.filter((r) => r.person_id === m.id));
    expect(claimed).toBeDefined();
    const t = await world.token(k1, m.cred);
    await lockPersons(m.id);
    const processing = jobs.recompute.processOne(claimed!);
    await waiting(1);
    const capture = confirm(k1, t, occId);
    await waiting(2);
    await release();
    expect(await processing).toBe(true);
    expect(statusOf(await capture)).toBe(201);
    const req = await prisma.attendanceRecomputeRequest.findFirstOrThrow({
      where: { personId: m.id, localDate: new Date(`${date}T00:00:00Z`), processedAt: null },
    });
    // Batch 4.5A: the processed request was acknowledged (fully derived) with what it saw; the
    // confirmation that waited for the Person opened a NEW pending request: never lost.
    expect(req.physicalGeneration).toBeGreaterThan(req.physicalProcessedGeneration);
    expect(req.id).not.toBe(claimed!.id);
    await jobs.recompute.run();
    const after = await prisma.attendanceRecomputeRequest.findUniqueOrThrow({
      where: { id: req.id },
    });
    expect(after.physicalProcessedGeneration).toBe(after.physicalGeneration);
    expect(after.processedAt).not.toBeNull();
  });

  it('4.5P C1 equivalence: the window’s responsibilities of each owner date equal a fresh read (release, coverage, cancellation, neighbouring dates)', async () => {
    const date = nextDay();
    const before = addDays(date, -1);
    const after = addDays(date, 1);
    const holderM = await world.member();
    const sub = await world.member({ supply: true });
    const a = await world.duty(holderM.masjid, date, '10:00', '12:00');
    await world.duty(holderM.masjid, date, '14:00', '15:00');
    await world.duty(holderM.masjid, before, '20:00', '20:30');
    await world.duty(holderM.masjid, after, '06:00', '06:30');
    const cancelled = await world.duty(holderM.masjid, date, '16:00', '16:30');
    for (const d of [before, date, after]) await world.publish(world.masjid, d);
    await world.releaseAndCover(a.id, sub.masjid, { from: '10:00', to: '11:00' });
    await world.cancelDuty(cancelled.id);
    await world.publish(world.masjid, date);
    for (const personId of [holderM.id, sub.id]) {
      for (const center of [before, date, after]) {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
          const loaded = await loadWindow(tx, personId, center);
          for (const d of loaded.owners) {
            const fresh = await presenceResponsibilities(tx, personId, d, d);
            expect(loaded.presence.filter((r) => r.localDate === d)).toEqual(fresh);
          }
        });
      }
    }
    // The scenario is not vacuous: both Persons have responsibilities on the date.
    const count = async (personId: string) =>
      (await presenceResponsibilities(prisma, personId, date, date)).length;
    expect(await count(holderM.id)).toBe(2);
    expect(await count(sub.id)).toBe(1);
  });

  it('4.5P C1 race: consumer reconciliation versus a published cancellation of the confirmed duty, both orders — same final state', async () => {
    for (const first of ['consumer', 'publication'] as const) {
      const { m, occId, date } = await scheduled('15:00', '15:30');
      expect(statusOf(await confirm(k1, await world.token(k1, m.cred), occId))).toBe(201);
      await world.cancelDuty(occId);
      const body = await world.publicationBody(world.masjid, date);
      const [claimed] = (await jobs.recompute.claim(50)).filter((r) => r.person_id === m.id);
      expect(claimed).toBeDefined();
      await lockPersons(m.id);
      let running: Promise<boolean> | undefined;
      let publishing: Promise<request.Response> | undefined;
      const run = () => {
        running = jobs.recompute.processOne(claimed!);
      };
      const pub = () => {
        publishing = send(world.sendPublication(body));
      };
      if (first === 'consumer') run();
      else pub();
      await waiting(1);
      if (first === 'consumer') pub();
      else run();
      await waiting(2);
      await release();
      const processed = await running!;
      const published = await publishing!;
      expect(processed).toBe(true);
      expect(statusOf(published)).toBe(201);
      // Reconciliation inside the consumer sees exactly the state the derivation saw: before the
      // cancellation (consumer first) or after it (publication first).
      expect(await exceptions(m.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).toHaveLength(
        first === 'consumer' ? 0 : 1,
      );
      for (let i = 0; i < 5; i++) {
        const r = await jobs.recompute.run();
        if ((r.details?.claimed ?? 0) === 0) break;
      }
      // Same final state in both orders: the evidence is preserved, one exception, nothing lost.
      expect((await confirmations(m.id)).map((c) => c.status)).toEqual(['CONFIRMED']);
      expect(await exceptions(m.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).toHaveLength(1);
      expect(
        await prisma.attendanceRecomputeRequest.count({
          where: { personId: m.id, processedAt: null },
        }),
      ).toBe(0);
    }
  });

  it('R15: two late confirmations of one occurrence after the prompt — one FLAGGED record, one 409', async () => {
    const { m, occId, date } = await scheduled('09:00', '09:20');
    moveTo(edt(date, '10:30'));
    await jobs.presenceDetection.detectOne(
      m.id,
      date,
      new Date(0),
      new Date(edt(date, '09:30')),
      new Date(edt(date, '10:25')),
    );
    const t1 = await world.token(k1, m.cred);
    const t2 = await world.token(k2, m.cred);
    await lockPersons(m.id);
    const a = confirm(k1, t1, occId);
    await waiting(1);
    const b = confirm(k2, t2, occId);
    await waiting(2);
    await release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([statusOf(ra), statusOf(rb), codeOf(rb)]).toEqual([201, 409, 'ALREADY_CONFIRMED']);
    expect(await exceptions(m.id, 'PRESENCE_OUTSIDE_WINDOW')).toHaveLength(1);
    expect((await exceptions(m.id, 'PRESENCE_NOT_CONFIRMED'))[0]?.status).toBe('OPEN');
  });

  it('R17 (review F1): a substitute confirming while a publication relabels their covered duties — no lock cycle', async () => {
    const date = nextDay();
    const holderM = await world.member();
    const sub = await world.member({ supply: true });
    const o1 = await world.duty(holderM.masjid, date, '13:00', '13:30', 'One');
    const o2 = await world.duty(holderM.masjid, date, '13:40', '14:10', 'Two');
    await world.publish(world.masjid, date);
    await world.releaseAndCover(o1.id, sub.masjid, { from: '13:00', to: '13:30' });
    await world.releaseAndCover(o2.id, sub.masjid, { from: '13:40', to: '14:10' });
    await world.publish(world.masjid, date);
    moveTo(edt(date, '12:50'));
    expect(statusOf(await confirm(k1, await world.token(k1, sub.cred), o1.id))).toBe(201);
    // Pending label-only edits of both duties (the substitute's coverage is unchanged).
    const owner = await world.owner();
    for (const [o, label] of [
      [o1.id, 'One (edited)'],
      [o2.id, 'Two (edited)'],
    ] as const) {
      const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o } });
      expect(
        statusOf(
          await world.call(owner)('patch', `/schedules/occurrences/${o}`, {
            version: row.version,
            label,
            reason: 'Synthetic relabel',
          }),
        ),
      ).toBe(200);
    }
    const body = await world.publicationBody(world.masjid, date);
    const t = await world.token(k2, sub.cred);
    // The capture holds the substitute first; the publication queues behind it. Before the fix
    // the publication locked the duties first and the capture's foreign key then waited on them.
    await lockPersons(sub.id);
    const capture = confirm(k2, t, o2.id);
    await waiting(1);
    const pub = send(world.sendPublication(body));
    await waiting(2);
    await release();
    const [rc, rp] = await Promise.all([capture, pub]);
    expect([statusOf(rc), statusOf(rp)]).toEqual([201, 201]);
    await jobs.recompute.run();
    // A label edit changes nothing the substitute must do.
    expect(await exceptions(sub.id, 'SCHEDULE_CHANGED_AFTER_CAPTURE')).toEqual([]);
  });

  it('R16: concurrent unscheduled confirmations are separate audited evidence; a repeated key is one', async () => {
    const { m } = await scheduled();
    const t1 = await world.token(k1, m.cred);
    const t2 = await world.token(k2, m.cred);
    await lockPersons(m.id);
    const a = confirm(k1, t1, null);
    await waiting(1);
    const b = confirm(k2, t2, null);
    await waiting(2);
    await release();
    expect([statusOf(await a), statusOf(await b)]).toEqual([201, 201]);
    const flagged = await confirmations(m.id);
    expect(flagged.map((c) => [c.status, c.flagReason, c.occurrenceId])).toEqual([
      ['FLAGGED', 'UNSCHEDULED', null],
      ['FLAGGED', 'UNSCHEDULED', null],
    ]);
    expect(await exceptions(m.id, 'UNSCHEDULED_PRESENCE')).toHaveLength(2);
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'attendance.event.captured',
          actorDeviceId: { in: [k1.deviceId, k2.deviceId] },
          subjectId: {
            in: (await prisma.attendanceEvent.findMany({ where: { personId: m.id } })).map(
              (e) => e.id,
            ),
          },
        },
      }),
    ).toBe(2);
    // The interaction limit bounds one identification to three actions (KIOSK-SECURITY).
    const t3 = await world.token(k1, m.cred);
    for (let i = 0; i < 3; i++) expect(statusOf(await confirm(k1, t3, null))).toBe(201);
    expect(statusOf(await confirm(k1, t3, null))).toBe(401);
  });
});
