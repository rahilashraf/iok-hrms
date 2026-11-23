import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  KIOSK_ROUTES,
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
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Batch 4.3B performance evidence (TEST-AND-ACCEPTANCE §3; thresholds unchanged):
 * - detection job over 400 Persons: ≤ 5 s per run;
 * - recalculation (here: the physical layer): ≥ 50 Person-days per second, chunked;
 * - kiosk actions while the jobs run: within the action target (p50 ≤ 150 ms, p95 ≤ 400 ms);
 * - manual entry, cleanup batches and per-item lock hold: measured and reported.
 * Synthetic data, scratch database.
 */
describe('attendance jobs and administration performance (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 12, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let owner: Actor;
  let w: ReturnType<typeof workClient>;
  const kiosks: TestKiosk[] = [];
  const people: string[] = [];
  const kioskPeople: { number: string; pin: string }[] = [];
  const PERSONS = 400;
  const d = (n: number) => addDays('2027-06-01', n);
  const call = (actor: Actor) => w.call.bind(null, actor);
  const HOUR = 3_600_000;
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

  beforeAll(async () => {
    scratch = await createScratchDatabase('jobsperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        RATE_LIMIT_MAX: '100000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        TRUST_PROXY_HOPS: '1',
        ATTENDANCE_JOBS_BATCH_SIZE: '1000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    jobs = app.get(AttendanceJobsService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    const location = await w.location(owner);
    const program = await w.program(owner, `Perf ${w.letters()}`);
    const position = await w.position(owner, `Perf ${w.letters()}`);
    const base = {
      rounding: 'NONE' as const,
      approval: { required: true, blockingExceptionTypes: [] },
      corrections: { employeeRequestsEnabled: false },
    };
    const timedRules = {
      ...base,
      recordingMethods: ['KIOSK', 'MANUAL'],
      kioskActions: ['CLOCK'],
      timed: {
        graceLateMinutes: null,
        graceEarlyDepartureMinutes: null,
        earlyArrival: 'UNSCHEDULED',
        unscheduledTimed: 'FLAG',
      },
      breaks: { kioskBreaksEnabled: false, classification: 'UNPAID' },
      session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
    } satisfies AttendancePolicyRules;
    for (const [mode, rules, level] of [
      [
        'NONE',
        { ...base, recordingMethods: ['MANUAL'], kioskActions: [], session: timedRules.session },
        'ORGANIZATION',
      ],
      ['TIMED', timedRules, 'PROGRAM'],
    ] as const) {
      const p = (
        await call(owner)(
          'post',
          '/attendance/policies',
          {
            name: `Perf ${mode} ${w.letters()}`,
            reason: 'Synthetic',
            revision: { mode, rules, effectiveFrom: d(1) },
          },
          randomUUID(),
        )
      ).body as { id: string };
      await call(owner)(
        'post',
        '/attendance/policy-bindings',
        {
          policyId: p.id,
          level,
          ...(level === 'PROGRAM' ? { targetId: program } : {}),
          effectiveFrom: d(1),
          reason: 'Synthetic',
        },
        randomUUID(),
      );
    }
    clock.advance(2 * 86_400_000);
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    for (let i = 0; i < PERSONS + 30; i++) {
      const id = await w.person(owner);
      const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: program,
        startDate: d(-60),
      });
      if (i < PERSONS) {
        people.push(id);
        continue;
      }
      const number = attendanceIdentitySchema.parse(
        (await call(owner)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }))
          .body,
      ).attendanceNumber as string;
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
      kioskPeople.push({ number, pin });
    }
    for (let i = 0; i < 10; i++) {
      const created = createKioskDeviceResponseSchema.parse(
        (
          await call(owner)(
            'post',
            '/attendance/kiosks',
            {
              name: `Perf kiosk ${i} ${randomUUID().slice(0, 6)}`,
              workLocationId: location,
              permittedActions: ['CLOCK'],
            },
            randomUUID(),
          )
        ).body,
      );
      const key = await newKioskKey();
      expect(
        (
          await enrollRequest(app, created.enrollmentCode, key, {
            'x-forwarded-for': `198.51.100.${i + 1}`,
          })
        ).status,
      ).toBe(200);
      const k = new TestKiosk(app, created.device.id, key, 1);
      k.tick = () => clock.advance(1);
      kiosks.push(k);
    }
  }, 1_800_000);

  afterAll(async () => {
    process.stdout.write(`JOBS-PERF ${JSON.stringify(report)}\n`);
    await app?.close();
    await scratch?.drop();
  });

  it('manual entry latency; detection of 400 overdue sessions within 5 s; physical recompute ≥ 50 Person-days/s', async () => {
    const manualMs: number[] = [];
    const inAt = clock.now().getTime() - 2 * HOUR;
    for (const personId of people) {
      const [ms, res] = await timed(() =>
        call(owner)(
          'post',
          '/attendance/events',
          {
            personId,
            type: 'CLOCK_IN',
            occurredAt: new Date(inAt).toISOString(),
            reason: 'Synthetic entry',
          },
          randomUUID(),
        ),
      );
      expect(res.status).toBe(201);
      manualMs.push(ms);
    }
    record('POST /attendance/events CLOCK_IN', manualMs);

    // Physical recompute of the 400 Person-days the entries created.
    const [drainMs, drained] = await timed(() => jobs.recompute.run());
    expect(drained.processed).toBe(PERSONS);
    const perSecond = PERSONS / (drainMs / 1000);
    report['physical recompute'] = {
      personDays: PERSONS,
      ms: Math.round(drainMs),
      perSecond: Math.round(perSecond),
      msPerItem: Math.round((drainMs / PERSONS) * 10) / 10,
    };
    expect(perSecond).toBeGreaterThanOrEqual(50);

    // Every session is now past its 16-hour maximum.
    clock.advance(16 * HOUR);
    const [detectMs, detected] = await timed(() => jobs.detection.run());
    expect(detected.processed).toBe(PERSONS);
    report['detection run (400 overdue sessions)'] = {
      ms: Math.round(detectMs),
      msPerSession: Math.round((detectMs / PERSONS) * 10) / 10,
    };
    expect(detectMs).toBeLessThanOrEqual(5_000);
    // A second run finds nothing and is fast.
    const [againMs, again] = await timed(() => jobs.detection.run());
    expect(again.processed).toBe(0);
    report['detection run (nothing to do)'] = { ms: Math.round(againMs) };
  }, 1_800_000);

  it('kiosk actions meet their target while the jobs run; cleanup batches are bounded and fast', async () => {
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    // The jobs run in the background while the kiosks capture (a kiosk holds one interaction at
    // a time, so each capture is preceded by its own identification, not measured).
    const capture: number[] = [];
    const background = jobs.runAll();
    for (let i = 0; i < kioskPeople.length; i++) {
      const k = kiosks[i % kiosks.length]!;
      const res = await k.identify(kioskPeople[i]!.number, kioskPeople[i]!.pin);
      const token = kioskIdentifyResponseSchema.parse(res.body).interactionToken;
      const n = await k.nonce();
      const prepared = await k.prepareSigned(
        'post',
        KIOSK_ROUTES.actions,
        { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
        n,
        { interaction: token },
      );
      const [ms, r] = await timed(() => prepared.fire());
      expect(r.status, r.text.slice(0, 200)).toBe(201);
      capture.push(ms);
    }
    await background;
    record('POST /kiosk/actions CLOCK_IN while jobs run', capture);
    expect(pct(capture, 0.5)).toBeLessThanOrEqual(150);
    expect(pct(capture, 0.95)).toBeLessThanOrEqual(400);

    // 5,000 expired nonces: removed in bounded batches.
    await prisma.$executeRaw`
      INSERT INTO kiosk_nonces (device_id, nonce_hash, credential_version, issued_at, expires_at)
      SELECT ${kiosks[0]!.deviceId}::uuid, decode(md5(g::text) || md5((g + 1)::text), 'hex'), 1,
             ${new Date(clock.now().getTime() - 10 * 60_000)}::timestamptz,
             ${new Date(clock.now().getTime() - 6 * 60_000)}::timestamptz
      FROM generate_series(1, 5000) g`;
    const [cleanMs, cleaned] = await timed(() => jobs.cleanup.run());
    expect(cleaned.details!.nonces).toBeGreaterThanOrEqual(5000);
    report['cleanup run (5,000 expired nonces)'] = {
      ms: Math.round(cleanMs),
      details: cleaned.details,
    };
  }, 1_800_000);
});
