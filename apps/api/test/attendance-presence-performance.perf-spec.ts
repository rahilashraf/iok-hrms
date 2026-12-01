import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { KIOSK_ROUTES } from '@iok/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import type { TestKiosk } from './support/kiosk.js';
import { edt, type PresenceMember, presenceWorld } from './support/presence-world.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';

/**
 * Batch 4.4 performance evidence (TEST-AND-ACCEPTANCE §3; thresholds unchanged):
 * - identification with presence choices: the identify target (p50 ≤ 250 ms, p95 ≤ 600 ms),
 *   also for a Person with several eligible occurrences;
 * - PRESENCE_CONFIRM capture and committed replay: the kiosk action target (p50 ≤ 150 ms,
 *   p95 ≤ 400 ms);
 * - the capture holds the Person lock for 15 ms or less at p95 (CONCURRENCY §6);
 * - missing-confirmation detection over 400 responsibilities: ≤ 5 s;
 * - the physical consumer (with presence reconciliation) over the confirmed days: ≥ 50 Person-days/s;
 * - kiosk actions while the jobs run: the action target;
 * - a capture waiting behind a publication that re-times 400 Persons' duties: measured (AT80).
 * Synthetic data, scratch database.
 */
describe('responsibility check-in performance (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  const START = '2027-06-01';
  const DATE = addDays(START, 10);
  const PERSONS = 400;
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let world: Awaited<ReturnType<typeof presenceWorld>>;
  let holder: pg.Client;
  const kiosks: TestKiosk[] = [];
  const members: PresenceMember[] = [];
  const duties = new Map<string, string>();
  const pct = (v: number[], p: number) =>
    [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] ?? 0;
  const report: Record<string, unknown> = {};
  const record = (name: string, v: number[]) => {
    report[name] = {
      p50: Math.round(pct(v, 0.5) * 10) / 10,
      p95: Math.round(pct(v, 0.95) * 10) / 10,
      max: Math.round(Math.max(...v) * 10) / 10,
      n: v.length,
    };
  };
  const timed = async <T>(f: () => Promise<T>): Promise<[number, T]> => {
    const t = performance.now();
    const r = await f();
    return [performance.now() - t, r];
  };
  async function waiting(n = 1): Promise<void> {
    for (let i = 0; i < 400; i++) {
      await holder.query('SELECT pg_stat_clear_snapshot()');
      const r = await holder.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if (Number(r.rows[0]?.n) >= n) return;
      await new Promise((r2) => setTimeout(r2, 10));
    }
    throw new Error(`expected ${n} waiting request(s)`);
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('presenceperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        RATE_LIMIT_MAX: '100000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        TRUST_PROXY_HOPS: '1',
        ATTENDANCE_JOBS_BATCH_SIZE: '1000',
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
    for (let i = 0; i < 5; i++) kiosks.push(await world.kiosk());
    for (let i = 0; i < PERSONS; i++) {
      const m = await world.member();
      members.push(m);
      duties.set(m.id, (await world.duty(m.masjid, DATE, '13:15', '13:45')).id);
    }
    // One Person with six eligible occurrences (several choices).
    const many = members[PERSONS - 1]!;
    for (const [from, to] of [
      ['12:50', '13:00'],
      ['13:00', '13:10'],
      ['13:50', '14:00'],
      ['14:00', '14:10'],
      ['14:10', '14:20'],
    ] as const) {
      await world.duty(many.masjid, DATE, from, to);
    }
    await world.publish(world.masjid, DATE);
    clock.advance(edt(DATE, '13:05') - clock.now().getTime());
    holder = await connect(scratch.url);
  }, 1_800_000);

  afterAll(async () => {
    process.stdout.write(`PRESENCE-PERF ${JSON.stringify(report)}\n`);
    await holder?.end();
    await app?.close();
    await scratch?.drop();
  });

  it('identification with presence choices meets the identify target', async () => {
    const one: number[] = [];
    for (let i = 0; i < 100; i++) {
      const k = kiosks[i % kiosks.length]!;
      const m = members[i]!;
      const [ms, res] = await timed(() => k.identify(m.cred.number, m.cred.pin));
      expect(res.status).toBe(200);
      expect((res.body as { presenceChoices: unknown[] }).presenceChoices).toHaveLength(1);
      one.push(ms);
    }
    record('identify with one presence choice', one);
    expect(pct(one, 0.5)).toBeLessThanOrEqual(250);
    expect(pct(one, 0.95)).toBeLessThanOrEqual(600);
    const many: number[] = [];
    const m = members[PERSONS - 1]!;
    for (let i = 0; i < 30; i++) {
      const [ms, res] = await timed(() =>
        kiosks[i % kiosks.length]!.identify(m.cred.number, m.cred.pin),
      );
      // Six eligible occurrences; at 13:05 the windows of three have opened (listed).
      expect((res.body as { presenceChoices: unknown[] }).presenceChoices).toHaveLength(3);
      many.push(ms);
    }
    record('identify, Person with six eligible occurrences (three listed)', many);
    expect(pct(many, 0.5)).toBeLessThanOrEqual(250);
    expect(pct(many, 0.95)).toBeLessThanOrEqual(600);
  }, 600_000);

  it('PRESENCE_CONFIRM and its committed replay meet the kiosk action target', async () => {
    const capture: number[] = [];
    const replay: number[] = [];
    for (let i = 0; i < 200; i++) {
      const k = kiosks[i % kiosks.length]!;
      const m = members[i]!;
      const token = await world.token(k, m.cred);
      const key = randomUUID();
      const body = {
        idempotencyKey: key,
        action: 'PRESENCE_CONFIRM',
        occurrenceId: duties.get(m.id),
      };
      const [ms, res] = await timed(() =>
        k.call('post', KIOSK_ROUTES.actions, body, { interaction: token }),
      );
      expect(res.status, res.text.slice(0, 200)).toBe(201);
      capture.push(ms);
      if (i < 50) {
        const [rms, again] = await timed(() =>
          k.call('post', KIOSK_ROUTES.actions, body, { interaction: token }),
        );
        expect(again.headers['idempotency-replayed']).toBe('true');
        replay.push(rms);
      }
      clock.advance(1);
    }
    record('PRESENCE_CONFIRM capture', capture);
    record('PRESENCE_CONFIRM committed replay', replay);
    expect(pct(capture, 0.5)).toBeLessThanOrEqual(150);
    expect(pct(capture, 0.95)).toBeLessThanOrEqual(400);
    expect(pct(replay, 0.95)).toBeLessThanOrEqual(400);
  }, 600_000);

  it('the presence capture holds the Person lock for 15 ms or less at p95', async () => {
    const hold: number[] = [];
    for (let i = 200; i < 230; i++) {
      const m = members[i]!;
      const k = kiosks[i % kiosks.length]!;
      const token = await world.token(k, m.cred);
      const n = await k.nonce();
      const prepared = await k.prepareSigned(
        'post',
        KIOSK_ROUTES.actions,
        {
          idempotencyKey: randomUUID(),
          action: 'PRESENCE_CONFIRM',
          occurrenceId: duties.get(m.id),
        },
        n,
        { interaction: token },
      );
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [m.id]);
      const fired = prepared.fire();
      await waiting(1);
      await holder.query('COMMIT');
      await holder.query('BEGIN');
      const t0 = performance.now();
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [m.id]);
      hold.push(performance.now() - t0);
      await holder.query('COMMIT');
      expect((await fired).status).toBe(201);
      clock.advance(1);
    }
    record('Person lock hold (PRESENCE_CONFIRM, lock to commit)', hold);
    expect(pct(hold, 0.95)).toBeLessThanOrEqual(15);
  }, 600_000);

  it('the consumer (with reconciliation) and detection meet their throughput targets', async () => {
    const [drainMs, drained] = await timed(() => jobs.recompute.run());
    const perSecond = drained.processed / (drainMs / 1000);
    report['physical consumer with presence reconciliation'] = {
      personDays: drained.processed,
      ms: Math.round(drainMs),
      perSecond: Math.round(perSecond),
    };
    expect(drained.processed).toBeGreaterThanOrEqual(230);
    expect(perSecond).toBeGreaterThanOrEqual(50);
    // 170 single-duty Persons and the six-occurrence Person remain unconfirmed.
    clock.advance(edt(DATE, '15:30') - clock.now().getTime());
    let raised = 0;
    let detectMs = 0;
    for (let i = 0; i < 10; i++) {
      const [ms, out] = await timed(() => jobs.presenceDetection.run());
      detectMs += ms;
      raised += out.processed;
      const [w] = await prisma.$queryRaw<{ watermark: Date }[]>`
        SELECT watermark FROM attendance_job_watermarks`;
      if (w && w.watermark.getTime() >= clock.now().getTime()) break;
    }
    report['missing-confirmation detection'] = { raised, ms: Math.round(detectMs) };
    expect(raised).toBe(PERSONS - 230 + 5);
    expect(detectMs).toBeLessThanOrEqual(5_000);
    const [againMs, again] = await timed(() => jobs.presenceDetection.run());
    expect(again.processed).toBe(0);
    report['detection, nothing to do'] = { ms: Math.round(againMs) };
  }, 600_000);

  it('kiosk confirmations while the jobs run, and behind a 400-Person publication, stay within target', async () => {
    // New duties tomorrow for the first 50 Persons, confirmed while every job runs.
    const next = addDays(DATE, 1);
    const ids: string[] = [];
    for (let i = 0; i < 50; i++)
      ids.push((await world.duty(members[i]!.masjid, next, '09:00', '09:30')).id);
    await world.publish(world.masjid, next);
    clock.advance(edt(next, '08:50') - clock.now().getTime());
    const background = jobs.runAll();
    const during: number[] = [];
    for (let i = 0; i < 50; i++) {
      const k = kiosks[i % kiosks.length]!;
      const token = await world.token(k, members[i]!.cred);
      const [ms, r] = await timed(() =>
        k.capture(token, 'PRESENCE_CONFIRM', { occurrenceId: ids[i] }),
      );
      expect(r.status, r.text.slice(0, 200)).toBe(201);
      during.push(ms);
    }
    await background;
    record('PRESENCE_CONFIRM while the jobs run', during);
    expect(pct(during, 0.5)).toBeLessThanOrEqual(150);
    expect(pct(during, 0.95)).toBeLessThanOrEqual(400);

    // A publication re-timing 400 Persons' duties of the next day but one, with a capture queued
    // behind it on one of those Persons (AT80: measured, the wait is the publication's).
    const later = addDays(DATE, 2);
    const laterIds: string[] = [];
    for (const m of members)
      laterIds.push((await world.duty(m.masjid, later, '10:00', '10:30')).id);
    await world.publish(world.masjid, later);
    for (const id of laterIds) await world.moveDuty(id, '10:05', '10:35');
    clock.advance(edt(later, '09:40') - clock.now().getTime());
    const body = await world.publicationBody(world.masjid, later);
    const m = members[10]!;
    const k = kiosks[0]!;
    const token = await world.token(k, m.cred);
    // Deterministic publication-first order (Owner decision, kiosk performance remediation): a
    // test barrier holds the Person row; the publication is sent and observed waiting for it,
    // then the capture is sent and observed queued behind it, then the barrier is released.
    // PostgreSQL grants the row lock in arrival order, so the publication always commits first
    // and the capture waits for it (AT80). Before, both were sent at once and the order was
    // assumed; a capture that won the race correctly refused the publication with the
    // evidence warning (see the capture-first test below), failing this test
    // nondeterministically. Timing still starts when the publication is sent, so the barrier's
    // short hold is included in (never excluded from) the publication time.
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [m.id]);
    const t0 = performance.now();
    const pub = world.sendPublication(body).then((r) => [performance.now() - t0, r] as const);
    await waiting(1);
    const cap = k
      .capture(token, 'PRESENCE_CONFIRM', { occurrenceId: laterIds[10] })
      .then((r) => [performance.now() - t0, r] as const);
    await waiting(2);
    await holder.query('COMMIT');
    const [[pubMs, pubRes], [capMs, capRes]] = await Promise.all([pub, cap]);
    expect(pubRes.status).toBe(201);
    expect(capRes.status).toBe(201);
    report['publication of 400 re-timed duties'] = { ms: Math.round(pubMs) };
    report['PRESENCE_CONFIRM racing that publication (end to end)'] = { ms: Math.round(capMs) };
    expect(pubMs).toBeLessThanOrEqual(5_000);
  }, 1_800_000);

  it('a capture that commits before a publication re-timing its duty refuses that publication with the evidence warning', async () => {
    // The legitimate capture-first outcome (Batch 4.5B-1, AT60): the same barrier, the opposite
    // order. The capture records evidence first; the publication, which re-times that duty, is
    // then refused with 409 WARNINGS_UNACKNOWLEDGED naming the duty, and nothing is published.
    const date = addDays(DATE, 3);
    const m = members[20]!;
    const occ = await world.duty(m.masjid, date, '10:00', '10:30');
    await world.publish(world.masjid, date);
    await world.moveDuty(occ.id, '10:05', '10:35');
    clock.advance(edt(date, '09:40') - clock.now().getTime());
    const body = await world.publicationBody(world.masjid, date);
    const k = kiosks[1]!;
    const token = await world.token(k, m.cred);
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [m.id]);
    const cap = k.capture(token, 'PRESENCE_CONFIRM', { occurrenceId: occ.id }).then((r) => r);
    await waiting(1);
    const pub = world.sendPublication(body).then((r) => r);
    await waiting(2);
    await holder.query('COMMIT');
    const [capRes, pubRes] = await Promise.all([cap, pub]);
    expect(capRes.status, capRes.text.slice(0, 200)).toBe(201);
    expect([pubRes.status, (pubRes.body as { code?: string }).code]).toEqual([
      409,
      'WARNINGS_UNACKNOWLEDGED',
    ]);
    expect((pubRes.body as { publicationWarnings?: unknown }).publicationWarnings).toEqual([
      { code: 'ATTENDANCE_EVIDENCE_AFFECTED', subjectIds: [occ.id] },
    ]);
    // Nothing was published: the duty keeps its earlier published revision.
    const after = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occ.id } });
    expect(after.publishedStartAt?.getTime()).toBe(edt(date, '10:00'));
  }, 600_000);
});
