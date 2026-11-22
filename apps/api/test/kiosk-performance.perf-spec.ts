import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  KIOSK_ROUTES,
  kioskIdentifyResponseSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PinHasher } from '../src/kiosk/kiosk-crypto.js';
import { KioskIdentifyService } from '../src/kiosk/kiosk-identify.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Batch 4.2 performance evidence (TEST-AND-ACCEPTANCE §3): `POST /kiosk/identify` with the
 * Argon2 verification included must meet p50 ≤ 250 ms and p95 ≤ 600 ms, including the peak burst
 * (10 identifications within seconds across several kiosks). The Argon2id parameters are the
 * existing ones (never weakened for speed). The other kiosk operations are measured and reported.
 */
describe('kiosk authentication performance (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let owner: Actor;
  let w: ReturnType<typeof workClient>;
  const kiosks: TestKiosk[] = [];
  const people: { number: string; pin: string }[] = [];
  const d = (n: number) => addDays('2027-06-01', n);
  const call = (actor: Actor) => w.call.bind(null, actor);
  const pct = (v: number[], p: number) =>
    [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] ?? 0;
  const report: Record<string, { p50: number; p95: number; n: number }> = {};
  const record = (name: string, v: number[]) => {
    report[name] = { p50: Math.round(pct(v, 0.5)), p95: Math.round(pct(v, 0.95)), n: v.length };
  };
  const timed = async <T>(f: () => Promise<T>): Promise<[number, T]> => {
    const t = performance.now();
    const r = await f();
    return [performance.now() - t, r];
  };

  beforeAll(async () => {
    scratch = await createScratchDatabase('kioskperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        RATE_LIMIT_MAX: '100000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock },
    );
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    const location = await w.location(owner);
    const program = await w.program(owner, `Perf ${w.letters()}`);
    const position = await w.position(owner, `Perf ${w.letters()}`);
    const rules = {
      rounding: 'NONE',
      approval: { required: true, blockingExceptionTypes: [] },
      corrections: { employeeRequestsEnabled: false },
      recordingMethods: ['KIOSK'],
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
    const policy = (
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Perf ${w.letters()}`,
          reason: 'Synthetic',
          revision: { mode: 'TIMED', rules, effectiveFrom: d(1) },
        },
        randomUUID(),
      )
    ).body as { id: string };
    await call(owner)(
      'post',
      '/attendance/policy-bindings',
      { policyId: policy.id, level: 'ORGANIZATION', effectiveFrom: d(1), reason: 'Synthetic' },
      randomUUID(),
    );
    clock.advance(2 * 86_400_000);
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    for (let i = 0; i < 5; i++) {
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
      kiosks.push(new TestKiosk(app, created.device.id, key, 1));
    }
    for (let i = 0; i < 30; i++) {
      const id = await w.person(owner);
      const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: program,
        startDate: d(-60),
      });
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
      people.push({ number, pin });
    }
  }, 600_000);

  afterAll(async () => {
    process.stdout.write(`KIOSK-PERF ${JSON.stringify(report)}\n`);
    await app?.close();
    await scratch?.drop();
  });

  it('measures PIN verification, nonce, signed heartbeat and token primitives', async () => {
    const hasher = new PinHasher();
    const pepper = { version: 1, key: randomBytes(32) };
    // One Person: the hash is made and verified with the same Person id (it is part of the input).
    const personId = randomUUID();
    const hash = await hasher.hash(pepper, personId, '482913');
    const argonOk: number[] = [];
    const argonWrong: number[] = [];
    for (let i = 0; i < 20; i++) {
      const [ok, accepted] = await timed(() => hasher.verify(hash, pepper, personId, '482913'));
      expect(accepted).toBe(true);
      argonOk.push(ok);
      const [wrong, refused] = await timed(() => hasher.verify(hash, pepper, personId, '482914'));
      expect(refused).toBe(false);
      argonWrong.push(wrong);
    }
    // The same PIN under another Person id is refused (the id is bound into the hash input).
    expect(await hasher.verify(hash, pepper, randomUUID(), '482913')).toBe(false);
    record('argon2id verify, correct PIN (in-process)', argonOk);
    record('argon2id verify, wrong PIN (in-process)', argonWrong);
    const k = kiosks[0]!;
    const nonce: number[] = [];
    const heartbeat: number[] = [];
    for (let i = 0; i < 30; i++) {
      // Each measured nonce is consumed (at most 10 may be outstanding per device).
      const [t, r] = await timed(() => k.nonceResponse());
      nonce.push(t);
      const n = (r.body as { nonce: string }).nonce;
      heartbeat.push(
        (
          await timed(() =>
            k.call(
              'post',
              '/kiosk/heartbeat',
              { appVersion: '1', clientTime: clock.now().toISOString() },
              { nonce: n },
            ),
          )
        )[0],
      );
    }
    record('GET /kiosk/nonce (signed bootstrap)', nonce);
    record('POST /kiosk/heartbeat (signature + nonce)', heartbeat);
    const svc = app.get(KioskIdentifyService);
    const prisma = app.get(PrismaService);
    const token: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = kioskIdentifyResponseSchema.parse(
        (await k.identify(people[i]!.number, people[i]!.pin)).body,
      );
      const ctx = {
        deviceId: k.deviceId,
        credentialVersion: 1,
        status: 'ACTIVE' as const,
        workLocationId: '',
        permittedActions: ['CLOCK' as const],
        sourceIp: null,
        networkUnexpected: false,
      };
      token.push(
        (
          await timed(() =>
            prisma.$transaction(async (tx) =>
              svc.consumeInteractionAction(
                tx,
                await svc.validateInteraction(tx, ctx, res.interactionToken),
              ),
            ),
          )
        )[0],
      );
    }
    record('token validate + consume (service)', token);
  });

  it('identify meets p50 ≤ 250 ms and p95 ≤ 600 ms, sequential and in the peak burst, each on its own', async () => {
    const sequential: number[] = [];
    for (let i = 0; i < 40; i++) {
      const p = people[i % people.length]!;
      const k = kiosks[i % kiosks.length]!;
      const n = await k.nonce();
      const [ms, res] = await timed(() => k.identify(p.number, p.pin, { nonce: n }));
      expect(res.status).toBe(200);
      sequential.push(ms);
    }
    record('POST /kiosk/identify (sequential, success)', sequential);

    // Peak: 10 identifications at once across 5 kiosks (two per kiosk, different Persons). Every
    // nonce is obtained and every request signed BEFORE the measured round; then all ten are
    // released together at one barrier and timed individually.
    const burst: number[] = [];
    for (let round = 0; round < 3; round++) {
      const prepared: { fire: () => Promise<request.Response> }[] = [];
      for (let i = 0; i < 10; i++) {
        const k = kiosks[i % kiosks.length]!;
        const p = people[(round * 10 + i) % people.length]!;
        const n = await k.nonce();
        prepared.push(
          await k.prepareSigned(
            'post',
            KIOSK_ROUTES.identify,
            { attendanceNumber: p.number, pin: p.pin },
            n,
          ),
        );
      }
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const jobs = prepared.map(async (r) => {
        await barrier;
        return timed(() => r.fire());
      });
      release();
      for (const [ms, res] of await Promise.all(jobs)) {
        expect(res.status).toBe(200);
        burst.push(ms);
      }
    }
    record('POST /kiosk/identify (burst of 10 across 5 kiosks)', burst);

    // Each workload must meet the target on its own (not only the combined distribution).
    for (const [name, v] of [
      ['sequential', sequential],
      ['burst', burst],
    ] as const) {
      expect(pct(v, 0.5), `${name} p50`).toBeLessThanOrEqual(250);
      expect(pct(v, 0.95), `${name} p95`).toBeLessThanOrEqual(600);
    }
  }, 300_000);
});
