import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { ackUndeliverable } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * Batch 4.5A performance evidence (TEST-AND-ACCEPTANCE §3; thresholds unchanged):
 * - recalculation (the full derivation): ≥ 50 Person-days per second, chunked;
 * - kiosk actions while the consumer derives: within the action target (p50 ≤ 150, p95 ≤ 400 ms);
 * - per-Person-day derivation time (the consumer's Person-lock hold) and backlog recovery after
 *   an expired lease: measured and reported.
 * The workload is the canonical shape at volume: every Person has School 08:30–15:30 and Hifdh
 * 11:00–13:00 (authorized overlap), one session with an unpaid break. Synthetic data only.
 */
describe('attendance derivation performance (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let owner: Actor;
  let t: ReturnType<typeof timetableClient>;
  const PERSONS = 200;
  const KIOSK_PERSONS = 30;
  const START = '2027-06-01';
  const DATE = addDays(START, 5);
  const d = (n: number) => addDays(START, n);
  const at = (hhmm: string) => Date.parse(`${DATE}T${hhmm}:00.000-04:00`);
  const H = 3_600_000;
  const people: string[] = [];
  const kioskPeople: { number: string; pin: string }[] = [];
  let k: TestKiosk;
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
  const call = (actor: Actor) => t.call.bind(null, actor);
  let signedInAt = 0;
  async function fresh(): Promise<Actor> {
    if (clock.now().getTime() - signedInAt >= 10 * 60_000) {
      owner = { user: owner.user, session: await signIn(app, owner.user) };
      signedInAt = clock.now().getTime();
    }
    return owner;
  }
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
      graceLateMinutes: 5,
      graceEarlyDepartureMinutes: 5,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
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

  async function policy(mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Perf ${mode} ${t.letters()}`,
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
  async function manual(personId: string, type: string, instant: number) {
    const res = await call(await fresh())(
      'post',
      '/attendance/events',
      { personId, type, occurredAt: new Date(instant).toISOString(), reason: 'Synthetic' },
      randomUUID(),
    );
    if (res.status !== 201)
      throw new Error(`manual ${type}: ${res.status} ${res.text.slice(0, 300)}`);
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('derivperf');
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
    signedInAt = clock.now().getTime();
    const location = await t.location(owner);
    const school = await t.program(owner, `Synthetic School ${t.letters()}`);
    const hifdh = await t.program(owner, `Synthetic Hifdh ${t.letters()}`);
    const position = await t.position(owner, `Synthetic Teacher ${t.letters()}`);
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    await bind(await policy('TIMED', timedRules), 'PROGRAM', school);
    await bind(await policy('TIMED', timedRules), 'PROGRAM', hifdh);
    clock.advance(86_400_000);
    for (let i = 0; i < PERSONS + KIOSK_PERSONS; i++) {
      const o = await fresh();
      const id = await t.person(o, 'KNOWN_ADULT');
      const eng = await t.engagement(o, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
      const a = (
        await t.assignment(o, eng.id, {
          positionId: position,
          programId: school,
          startDate: d(-60),
        })
      ).id;
      if (i >= PERSONS) {
        const identity = attendanceIdentitySchema.parse(
          (await call(o)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }))
            .body,
        );
        const pin = issuePinResponseSchema.parse(
          (
            await call(o)(
              'post',
              `/attendance/identities/${id}/pin`,
              { reason: 'Synthetic' },
              randomUUID(),
            )
          ).body,
        ).pin;
        kioskPeople.push({ number: identity.attendanceNumber as string, pin });
        continue;
      }
      const b = (
        await t.assignment(o, eng.id, { positionId: position, programId: hifdh, startDate: d(-60) })
      ).id;
      const auth = await call(o)('post', '/schedules/overlap-authorizations', {
        personId: id,
        assignmentAId: a,
        assignmentBId: b,
        kind: 'STANDING',
        compatibilityStatement: 'Synthetic: one classroom.',
        reason: 'Synthetic',
      });
      expect(auth.status).toBe(201);
      await t.duty(o, {
        assignmentId: a,
        localDate: DATE,
        localStartTime: '08:30',
        localEndTime: '15:30',
        label: 'School',
      });
      await t.duty(o, {
        assignmentId: b,
        localDate: DATE,
        localStartTime: '11:00',
        localEndTime: '13:00',
        label: 'Hifdh',
      });
      people.push(id);
    }
    for (const programId of [school, hifdh]) {
      const body = await withPreviewToken(
        t,
        await fresh(),
        ackUndeliverable({ programId, from: DATE, to: DATE }),
      );
      const res = await call(owner)('post', '/schedules/publications', body, randomUUID());
      expect(res.status).toBe(201);
    }
    // The evidence of the whole day, recorded after it.
    clock.advance(at('16:00') - clock.now().getTime());
    for (const id of people) {
      await manual(id, 'CLOCK_IN', at('08:30'));
      await manual(id, 'BREAK_START', at('12:00'));
      await manual(id, 'BREAK_END', at('12:30'));
      await manual(id, 'CLOCK_OUT', at('15:30'));
    }
    const created = createKioskDeviceResponseSchema.parse(
      (
        await call(await fresh())(
          'post',
          '/attendance/kiosks',
          {
            name: `Perf kiosk ${t.letters()}`,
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
    k.tick = () => clock.advance(1);
  }, 3_600_000);

  afterAll(async () => {
    process.stdout.write(`DERIVATION-PERF ${JSON.stringify(report)}\n`);
    await app?.close();
    await scratch?.drop();
  });

  it('full derivation ≥ 50 Person-days/s; per-Person-day derivation measured; correct results', async () => {
    const perItem: number[] = [];
    const started = performance.now();
    let derived = 0;
    for (;;) {
      const claimed = await jobs.recompute.claim(50);
      if (claimed.length === 0) break;
      for (const item of claimed) {
        const s = performance.now();
        if (await jobs.recompute.processOne(item)) {
          perItem.push(performance.now() - s);
          derived++;
        }
      }
    }
    const elapsed = performance.now() - started;
    record('per-Person-day derivation (consumer transaction, Person lock held)', perItem);
    report['full derivation'] = {
      personDays: derived,
      ms: Math.round(elapsed),
      perSecond: Math.round((derived / elapsed) * 1000),
    };
    expect(derived).toBe(PERSONS);
    expect((derived / elapsed) * 1000).toBeGreaterThanOrEqual(50);
    // Correct at volume: unique 6.5 h, attributed 6.5 h + 1.5 h for every Person.
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_days
      WHERE person_id = ANY(${people}::uuid[]) AND derivation_state = 'FULL'
        AND net_unique_ms = ${6.5 * H} AND physical_ms = ${7 * H}`;
    expect(rows[0]!.n).toBe(PERSONS);
    const attributed = await prisma.$queryRaw<{ total: bigint }[]>`
      SELECT sum(attributed_ms)::bigint AS total FROM attendance_day_assignments
      WHERE person_id = ANY(${people}::uuid[])`;
    expect(Number(attributed[0]!.total)).toBe(PERSONS * 8 * H);
    expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
  }, 1_800_000);

  it('backlog recovery after an expired lease ≥ 50 Person-days/s; kiosk actions within target while the consumer derives', async () => {
    // Re-request every Person-day (synthetic requests, as a mass trigger would write them).
    await prisma.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
      SELECT gen_random_uuid(), p, ${DATE}::date, 'RECALCULATION', ${clock.now()}::timestamptz
      FROM unnest(${people}::uuid[]) AS p`;
    const stalled = await jobs.recompute.claim(1000);
    expect(stalled.length).toBeGreaterThanOrEqual(PERSONS);
    clock.advance(5 * 60_000 + 1);
    const s = performance.now();
    let processed = 0;
    for (;;) {
      const r = await jobs.recompute.run();
      processed += r.processed;
      if ((r.details?.claimed ?? 0) === 0) break;
    }
    const ms = performance.now() - s;
    report['backlog recovery after an expired lease'] = {
      personDays: processed,
      ms: Math.round(ms),
      perSecond: Math.round((processed / ms) * 1000),
    };
    expect(processed).toBe(PERSONS);
    expect((processed / ms) * 1000).toBeGreaterThanOrEqual(50);

    // Kiosk captures while the consumer re-derives the whole backlog again.
    await prisma.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
      SELECT gen_random_uuid(), p, ${DATE}::date, 'RECALCULATION', ${clock.now()}::timestamptz
      FROM unnest(${people}::uuid[]) AS p`;
    let consuming = true;
    const consumer = (async () => {
      while (consuming) {
        const r = await jobs.recompute.run();
        if ((r.details?.claimed ?? 0) === 0) break;
      }
    })();
    const capture: number[] = [];
    for (const p of kioskPeople) {
      const id = await k.identify(p.number, p.pin);
      const tok = kioskIdentifyResponseSchema.parse(id.body).interactionToken;
      const started = performance.now();
      const res = await k.capture(tok, 'CLOCK_IN');
      capture.push(performance.now() - started);
      expect(res.status).toBe(201);
    }
    consuming = false;
    await consumer;
    record('POST /kiosk/actions CLOCK_IN while the consumer derives', capture);
    expect(pct(capture, 0.5)).toBeLessThanOrEqual(150);
    expect(pct(capture, 0.95)).toBeLessThanOrEqual(400);
  }, 1_800_000);
});
