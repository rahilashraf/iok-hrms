import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
  personDetailSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { PinHasher } from '../src/kiosk/kiosk-crypto.js';
import { KioskIdentifyService } from '../src/kiosk/kiosk-identify.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig, TEST_KIOSK_PIN_PEPPER } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { legacyPerson } from './support/employee-ids.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.2: deterministic concurrency (CONCURRENCY-AND-INVARIANTS §3–§5; AT50 device
 * authentication portion, AT51). A raw connection holds the contested lock; the API request is
 * observed WAITING on it (pg_stat_activity) before the competing change commits, so each order is
 * forced, not hoped for. Capture-transaction races (clock-in, sessions) are Batch 4.3.
 */
describe('kiosk authentication concurrency (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let program: string;
  let position: string;
  let location: string;
  let holder: pg.Client;
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  const pepper = { version: 1, key: Buffer.from(TEST_KIOSK_PIN_PEPPER, 'base64') };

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

  const call = (actor: Actor) => w.call.bind(null, actor);

  async function waiting(n = 1): Promise<void> {
    for (let i = 0; i < 400; i++) {
      // pg_stat_activity is a per-transaction snapshot; the holder may be inside one.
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

  async function kiosk(): Promise<TestKiosk> {
    const created = createKioskDeviceResponseSchema.parse(
      (
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Race kiosk ${randomUUID().slice(0, 8)}`,
            workLocationId: location,
            permittedActions: ['CLOCK'],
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
      programId: program,
      startDate: d(-60),
    });
    const identity = attendanceIdentitySchema.parse(
      (await call(owner)('get', `/attendance/identities?personId=${id}`)).body,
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

  const wrong = (pin: string) => (pin === '135790' ? '246801' : '135790');
  const statusOf = (r: request.Response) => r.status;

  beforeAll(async () => {
    scratch = await createScratchDatabase('kioskrace');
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
    program = await w.program(owner, `Race program ${w.letters()}`);
    position = await w.position(owner, `Race role ${w.letters()}`);
    const policy = (
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Race policy ${w.letters()}`,
          reason: 'Synthetic',
          revision: { mode: 'TIMED', rules, effectiveFrom: d(1) },
        },
        randomUUID(),
      )
    ).body as { id: string };
    expect(
      (
        await call(owner)(
          'post',
          '/attendance/policy-bindings',
          { policyId: policy.id, level: 'ORGANIZATION', effectiveFrom: d(1), reason: 'Synthetic' },
          randomUUID(),
        )
      ).status,
    ).toBe(201);
    clock.advance(2 * 86_400_000);
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    holder = await connect(scratch.url);
  }, 300_000);

  afterAll(async () => {
    await holder?.end();
    await app?.close();
    await scratch?.drop();
  });

  it('device revocation committed while authentication waits: the request is refused (AT50 device portion)', async () => {
    const k = await kiosk();
    const p = await personWithPin();
    const nonce = await k.nonce();
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM kiosk_devices WHERE id = $1 FOR UPDATE`, [k.deviceId]);
    const pending = k.identify(p.number, p.pin, { nonce });
    await waiting();
    await holder.query(
      `UPDATE kiosk_devices SET status = 'REVOKED', revoked_at = now(), rotation_code_hash = NULL,
         rotation_expires_at = NULL, version = version + 1 WHERE id = $1`,
      [k.deviceId],
    );
    await holder.query(`DELETE FROM kiosk_nonces WHERE device_id = $1`, [k.deviceId]);
    await holder.query('COMMIT');
    expect(statusOf(await pending)).toBe(401);
    expect(await prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } })).toBe(0);
  });

  it('a request already holding the device share lock finishes; revocation waits for it, then refuses later ones', async () => {
    const k = await kiosk();
    const dv = (await call(owner)('get', `/attendance/kiosks/${k.deviceId}`)).body as {
      version: number;
    };
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM kiosk_devices WHERE id = $1 FOR SHARE`, [k.deviceId]);
    const revoke = call(owner)('post', `/attendance/kiosks/${k.deviceId}/revoke`, {
      version: dv.version,
      reason: 'Race',
    }).then((r) => r);
    await waiting();
    await holder.query('COMMIT');
    expect((await revoke).status).toBe(200);
    expect((await k.nonceResponse()).status).toBe(401);
  });

  it('rotation committed while an old-key request waits: the old key is refused', async () => {
    const k = await kiosk();
    const next = await newKioskKey();
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM kiosk_devices WHERE id = $1 FOR UPDATE`, [k.deviceId]);
    const pending = k.nonceResponse().then((r) => r);
    await waiting();
    await holder.query(
      `UPDATE kiosk_devices SET public_key = $2, credential_version = credential_version + 1,
         version = version + 1 WHERE id = $1`,
      [k.deviceId, next.spkiDer],
    );
    await holder.query('COMMIT');
    expect((await pending).status).toBe(401);
    k.key = next;
    k.credentialVersion = 2;
    expect((await k.nonceResponse()).status).toBe(200);
  });

  it('a PIN reset committed while identification waits on the identity row: the old PIN fails (AT51)', async () => {
    const k = await kiosk();
    const p = await personWithPin();
    const newPin = '582914';
    const hash = await new PinHasher().hash(pepper, p.id, newPin);
    const nonce = await k.nonce();
    await holder.query('BEGIN');
    await holder.query(
      `SELECT person_id FROM attendance_identities WHERE person_id = $1 FOR UPDATE`,
      [p.id],
    );
    const pending = k.identify(p.number, p.pin, { nonce });
    await waiting();
    await holder.query(
      `UPDATE attendance_identities SET pin_hash = $2, pin_version = pin_version + 1, pin_set_at = now()
       WHERE person_id = $1`,
      [p.id, hash],
    );
    await holder.query('COMMIT');
    expect((await pending).status).toBe(401);
    expect((await k.identify(p.number, newPin)).status).toBe(200);
  });

  it('a PIN suspension committed while identification waits: refused', async () => {
    const k = await kiosk();
    const p = await personWithPin();
    const nonce = await k.nonce();
    await holder.query('BEGIN');
    await holder.query(
      `SELECT person_id FROM attendance_identities WHERE person_id = $1 FOR UPDATE`,
      [p.id],
    );
    const pending = k.identify(p.number, p.pin, { nonce });
    await waiting();
    await holder.query(
      `UPDATE attendance_identities SET suspended_at = now(), suspended_by_id = $2 WHERE person_id = $1`,
      [p.id, owner.user.id],
    );
    await holder.query('COMMIT');
    expect((await pending).status).toBe(401);
    expect(
      (
        await prisma.kioskAuthAttempt.findFirstOrThrow({
          where: { personId: p.id },
          orderBy: { occurredAt: 'desc' },
        })
      ).outcome,
    ).toBe('SUSPENDED');
  });

  it('concurrent wrong PINs on one device for one Person: exactly five count, then the device lock holds', async () => {
    const k = await kiosk();
    const p = await personWithPin();
    const nonces = [];
    for (let i = 0; i < 8; i++) nonces.push(await k.nonce());
    const results = await Promise.all(
      nonces.map((nonce) => k.identify(p.number, wrong(p.pin), { nonce })),
    );
    expect(results.every((r) => r.status === 401)).toBe(true);
    const outcomes = await prisma.kioskAuthAttempt.groupBy({
      by: ['outcome'],
      where: { personId: p.id },
      _count: true,
    });
    expect(Object.fromEntries(outcomes.map((o) => [o.outcome, o._count]))).toEqual({
      WRONG_PIN: 5,
      LOCKED_DEVICE: 3,
    });
  });

  it('a right PIN queued behind a threshold-triggering wrong PIN: the lock wins, in arrival order', async () => {
    const k = await kiosk();
    const p = await personWithPin();
    for (let i = 0; i < 4; i++) await k.identify(p.number, wrong(p.pin));
    const [n1, n2] = [await k.nonce(), await k.nonce()];
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(7402, hashtext($1))`, [k.deviceId]);
    const fifth = k.identify(p.number, wrong(p.pin), { nonce: n1 });
    await waiting(1);
    const right = k.identify(p.number, p.pin, { nonce: n2 });
    await waiting(2);
    await holder.query('COMMIT');
    expect((await fifth).status).toBe(401);
    expect((await right).status).toBe(401);
    const last = await prisma.kioskAuthAttempt.findMany({
      where: { personId: p.id },
      orderBy: { occurredAt: 'desc' },
      take: 2,
    });
    expect(last.map((a) => a.outcome).sort()).toEqual(['LOCKED_DEVICE', 'WRONG_PIN']);
    // And the reverse order: a right PIN first resets the count.
    const k2 = await kiosk();
    const q = await personWithPin();
    for (let i = 0; i < 4; i++) await k2.identify(q.number, wrong(q.pin));
    const [m1, m2] = [await k2.nonce(), await k2.nonce()];
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(7402, hashtext($1))`, [k2.deviceId]);
    const ok = k2.identify(q.number, q.pin, { nonce: m1 });
    await waiting(1);
    const bad = k2.identify(q.number, wrong(q.pin), { nonce: m2 });
    await waiting(2);
    await holder.query('COMMIT');
    expect((await ok).status).toBe(200);
    expect((await bad).status).toBe(401);
    const lock = await prisma.kioskPersonDeviceLock.findUniqueOrThrow({
      where: { personId_deviceId: { personId: q.id, deviceId: k2.deviceId } },
    });
    expect(lock).toMatchObject({ consecutiveFailures: 1, lockedUntil: null });
  });

  it('PIN authority revoked while an issuance waits on the access lock: refused', async () => {
    const role = await customRole(
      app,
      'Race PIN manager',
      ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    const manager = await scopedActor(app, 'Race manager', role, 'PROGRAM', program);
    const p = await personWithPin();
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [
      String(ACCESS_CONTROL_LOCK_KEY),
    ]);
    const pending = call(manager)(
      'post',
      `/attendance/identities/${p.id}/pin`,
      { reason: 'Race' },
      randomUUID(),
    ).then((r) => r);
    await waiting();
    await holder.query(
      `UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1`,
      [manager.user.id],
    );
    await holder.query('COMMIT');
    expect((await pending).status).toBe(403);
  });

  it('two transactions consuming the last token action: exactly one succeeds', async () => {
    const k = await kiosk();
    const p = await personWithPin();
    const res = kioskIdentifyResponseSchema.parse((await k.identify(p.number, p.pin)).body);
    const svc = app.get(KioskIdentifyService);
    const ctx = {
      deviceId: k.deviceId,
      credentialVersion: 1,
      status: 'ACTIVE' as const,
      workLocationId: location,
      permittedActions: ['CLOCK' as const],
      sourceIp: null,
      networkUnexpected: false,
    };
    for (let i = 0; i < 2; i++) {
      await prisma.$transaction(async (tx) =>
        svc.consumeInteractionAction(
          tx,
          await svc.validateInteraction(tx, ctx, res.interactionToken),
        ),
      );
    }
    const attempt = () =>
      prisma
        .$transaction(async (tx) =>
          svc.consumeInteractionAction(
            tx,
            await svc.validateInteraction(tx, ctx, res.interactionToken),
          ),
        )
        .then(
          () => 'ok',
          () => 'refused',
        );
    expect((await Promise.all([attempt(), attempt()])).sort()).toEqual(['ok', 'refused']);
  });

  it('two Persons racing for one employee ID (or a zero-equivalent one): exactly one gets it', async () => {
    const [a, b, c, d] = [
      await legacyPerson(prisma),
      await legacyPerson(prisma),
      await legacyPerson(prisma),
      await legacyPerson(prisma),
    ];
    const assign = (person: string, employeeId: string) =>
      call(owner)('post', `/people/${person}/employee-id`, {
        employeeId,
        version: 1,
        reason: 'Race (synthetic)',
      }).then((r) => r);
    const same = await Promise.all([assign(a, '55555'), assign(b, '55555')]);
    expect(same.map((r) => r.status).sort()).toEqual([200, 409]);
    const zero = await Promise.all([assign(c, '0066666'), assign(d, '66666')]);
    expect(zero.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM attendance_number_reservations
                             WHERE ltrim(attendance_number, '0') IN ('55555', '66666')`,
    ).toEqual([{ n: 2 }]);
  });

  // Review B2: an Owner correction locks the Person, then the identity; identification locks the
  // identity, then inserts rows referencing the Person (KEY SHARE on persons). Both queue behind a
  // held identity row lock, in both orders: no deadlock, no 5xx, one consistent outcome.
  it('an Owner correction racing identification of the same Person: no deadlock, consistent outcome', async () => {
    // The version is read before the identity row is held, so only the correction itself queues.
    const correction = async (id: string, employeeId: string) => {
      const { version } = personDetailSchema.parse(
        (await call(owner)('get', `/people/${id}`)).body,
      );
      return () =>
        call(owner)('post', `/people/${id}/employee-id`, {
          employeeId,
          version,
          reason: 'Race: typing error (synthetic)',
        }).then((r) => r);
    };
    const hold = async (id: string) => {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT person_id FROM attendance_identities WHERE person_id = $1 FOR UPDATE',
        [id],
      );
    };

    // Identification queued first: it authenticates with the old ID, then the correction applies.
    const k = await kiosk();
    const p = await personWithPin();
    const correctP = await correction(p.id, '7770001');
    await hold(p.id);
    const identified = k.identify(p.number, p.pin, { nonce: await k.nonce() });
    await waiting(1);
    const corrected = correctP();
    await waiting(2);
    await holder.query('COMMIT');
    const [first, second] = await Promise.all([identified, corrected]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await k.identify(p.number, p.pin)).status).toBe(401); // the old ID is retired
    expect((await k.identify('7770001', p.pin)).status).toBe(200); // same PIN, new ID

    // Correction queued first: the waiting identification then finds no Person by the old ID.
    const q = await personWithPin();
    const correctQ = await correction(q.id, '7770002');
    await hold(q.id);
    const corrected2 = correctQ();
    await waiting(1);
    const identified2 = k.identify(q.number, q.pin, { nonce: await k.nonce() });
    await waiting(2);
    await holder.query('COMMIT');
    const [c2, i2] = await Promise.all([corrected2, identified2]);
    expect([c2.status, i2.status]).toEqual([200, 401]);
    expect((await k.identify('7770002', q.pin)).status).toBe(200);
    expect(
      await prisma.$queryRaw`SELECT attendance_number, retired_at IS NOT NULL AS retired
        FROM attendance_number_reservations WHERE person_id IN (${p.id}::uuid, ${q.id}::uuid)
        ORDER BY attendance_number`,
    ).toEqual(
      [
        { attendance_number: p.number, retired: true },
        { attendance_number: q.number, retired: true },
        { attendance_number: '7770001', retired: false },
        { attendance_number: '7770002', retired: false },
      ].sort((x, y) => x.attendance_number.localeCompare(y.attendance_number)),
    );
  });

  it('leaves the invariant view empty', async () => {
    expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
  });
});
