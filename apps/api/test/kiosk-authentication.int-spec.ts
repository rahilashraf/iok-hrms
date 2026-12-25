import { createHash, randomBytes, randomUUID, webcrypto } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import {
  API_BASE_PATH,
  attendanceIdentitySchema,
  type AttendancePolicyRules,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  KIOSK_HEADERS,
  KIOSK_ROUTES,
  kioskSigningInput,
  kioskDeviceListResponseSchema,
  kioskDeviceSchema,
  kioskIdentifyResponseSchema,
  personDetailSchema,
  problemDetailsSchema,
  reEnrollKioskResponseSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { KioskIdentifyService } from '../src/kiosk/kiosk-identify.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import {
  createTestUser,
  nextCode,
  signIn,
  TEST_PASSWORD,
  WRONG_PASSWORD,
} from './support/identity.js';
import {
  enrollRequest,
  interactionDigest,
  newKioskKey,
  TestKiosk,
  webSign,
} from './support/kiosk.js';
import { legacyPerson, nextEmployeeId } from './support/employee-ids.js';
import { linkClient } from './support/link.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, fixtureLink, scopedActor } from './support/scoped-world.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.2: registered kiosks and PIN authentication against the real API and
 * PostgreSQL 17, in a scratch database (security counters are organization-wide). Synthetic data
 * only: synthetic people, policies, devices, keys (Node's standard WebCrypto, non-extractable
 * P-256 private keys) and PINs.
 *
 * The clock starts at 2027-06-01 12:00 Toronto; policies are created to take effect the next day
 * (P4-D34) and the clock then moves two days forward.
 */
describe('registered kiosks and PIN authentication (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let pinManager: Actor; // attendance.manage_pins at PROGRAM school only
  let reader: Actor; // no kiosk or PIN permission
  let locationId: string;
  let otherLocationId: string;
  const programs = { school: '', hifdh: '', office: '' };
  let position: string;
  /** Persons by role in the scenarios. */
  const P = {
    timed: '',
    presence: '',
    multi: '',
    minor: '',
    none: '',
    expired: '',
    future: '',
    unassigned: '',
    hifdhOnly: '',
    self: '',
  };
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);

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
  const presenceRules = {
    ...base,
    recordingMethods: ['KIOSK'],
    kioskActions: ['PRESENCE'],
    presence: {
      windowBeforeMinutes: 30,
      windowAfterMinutes: 60,
      outsideWindow: 'FLAG',
      unscheduled: 'FLAG',
      notConfirmedException: true,
    },
  } satisfies AttendancePolicyRules;
  const noneRules = {
    ...base,
    recordingMethods: ['MANUAL'],
    kioskActions: [],
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => w.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };

  async function policy(mode: 'TIMED' | 'PRESENCE' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Synthetic ${mode} ${w.letters()}`,
        reason: 'Synthetic test policy',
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
  async function person(
    programIds: string[],
    opts: {
      age?: 'KNOWN_ADULT' | 'KNOWN_MINOR';
      start?: string;
      end?: string;
      /** A profile from before employee IDs (no ID yet; EMPLOYEE-ID.md remediation). */
      legacy?: boolean;
    } = {},
  ): Promise<string> {
    const id = opts.legacy
      ? await legacyPerson(prisma, opts.age ?? 'KNOWN_ADULT')
      : await w.person(owner, opts.age ?? 'KNOWN_ADULT');
    if (programIds.length === 0) return id;
    const eng = await w.engagement(owner, id, {
      kind: opts.age === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-60),
    });
    for (const programId of programIds) {
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId,
        startDate: opts.start ?? d(-60),
        ...(opts.end ? { endDate: opts.end } : {}),
      });
    }
    return id;
  }

  async function freshOwner(): Promise<void> {
    owner = { user: owner.user, session: await signIn(app, owner.user) };
  }

  /** Create and enroll a device; returns the tablet. */
  async function enrolledKiosk(
    actions: string[] = ['CLOCK', 'BREAK', 'PRESENCE'],
    location = locationId,
  ): Promise<TestKiosk> {
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Synthetic kiosk ${w.letters()}${randomUUID().slice(0, 4)}`,
          workLocationId: location,
          permittedActions: actions,
        },
        randomUUID(),
      ),
      201,
      (v) => createKioskDeviceResponseSchema.parse(v),
    );
    const key = await newKioskKey();
    const res = await enrollRequest(app, created.enrollmentCode, key, {
      'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
    });
    expect(res.status).toBe(200);
    const kiosk = new TestKiosk(app, created.device.id, key, 1);
    kiosk.tick = () => clock.advance(1);
    return kiosk;
  }

  /** Number + random PIN for a Person (owner, organization-wide). */
  async function credential(personId: string): Promise<{ number: string; pin: string }> {
    const identity = ok(
      await call(owner)('get', `/attendance/identities?personId=${personId}`),
      200,
      (v) => attendanceIdentitySchema.parse(v),
    );
    const issued = ok(
      await call(owner)(
        'post',
        `/attendance/identities/${personId}/pin`,
        { reason: 'Synthetic' },
        randomUUID(),
      ),
      200,
      (v) => issuePinResponseSchema.parse(v),
    );
    return { number: identity.attendanceNumber as string, pin: issued.pin };
  }

  const wrongPin = (pin: string) => (pin === '135790' ? '246801' : '135790');

  beforeAll(async () => {
    scratch = await createScratchDatabase('kiosk');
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
    reader = await actorWith(app, ['EMPLOYEE'], 'Synthetic Reader');
    locationId = await w.location(owner);
    otherLocationId = await w.location(owner);
    programs.school = await w.program(owner, `School ${w.letters()}`);
    programs.hifdh = await w.program(owner, `Hifdh ${w.letters()}`);
    programs.office = await w.program(owner, `Office ${w.letters()}`);
    position = await w.position(owner, `Synthetic role ${w.letters()}`);
    await bind(await policy('TIMED', timedRules), 'PROGRAM', programs.school);
    await bind(await policy('PRESENCE', presenceRules), 'PROGRAM', programs.hifdh);
    await bind(await policy('NONE', noneRules), 'ORGANIZATION');
    P.timed = await person([programs.school]);
    P.presence = await person([programs.hifdh]);
    P.multi = await person([programs.school, programs.hifdh]);
    P.minor = await person([programs.school], { age: 'KNOWN_MINOR' });
    P.none = await person([programs.office]);
    P.expired = await person([programs.school], { end: d(1) });
    P.future = await person([programs.school], { start: d(6) });
    P.unassigned = await person([]);
    P.hifdhOnly = await person([programs.hifdh]);
    P.self = await person([programs.school], { legacy: true });
    // Owner's account is linked to a Person so notices can be delivered (notifications are
    // addressed to Persons).
    const ownerPerson = await person([]);
    await fixtureLink(prisma, owner.user.id, ownerPerson);
    const pinRole = await customRole(
      app,
      'School PIN manager',
      ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    pinManager = await scopedActor(
      app,
      'Synthetic PIN manager',
      pinRole,
      'PROGRAM',
      programs.school,
    );
    // Two days later: the policies are in force (today = d(2)); P.expired ended yesterday.
    clock.advance(2 * 86_400_000);
    await freshOwner();
    pinManager = { user: pinManager.user, session: await signIn(app, pinManager.user) };
    reader = { user: reader.user, session: await signIn(app, reader.user) };
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('enrollment (AT1, review F14, 4.2-Q1)', () => {
    it('creates a device with a one-time code; the code is stored hashed and a replay is refused', async () => {
      const key = randomUUID();
      const body = {
        name: `Entrance ${randomUUID().slice(0, 6)}`,
        workLocationId: locationId,
        permittedActions: ['CLOCK'],
      };
      const created = ok(await call(owner)('post', '/attendance/kiosks', body, key), 201, (v) =>
        createKioskDeviceResponseSchema.parse(v),
      );
      expect(created.enrollmentCode).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{10}$/);
      expect(created.device.status).toBe('PENDING_ENROLLMENT');
      expect(created.device.enrollmentPending).toBe(true);
      const row = await prisma.$queryRaw<{ h: Buffer }[]>`
        SELECT enrollment_code_hash AS h FROM kiosk_devices WHERE id = ${created.device.id}::uuid`;
      expect(row[0]!.h.length).toBe(32);
      expect(row[0]!.h.toString('utf8')).not.toContain(created.enrollmentCode);
      // Replay: refused, never repeated or disclosed.
      problem(
        await call(owner)('post', '/attendance/kiosks', body, key),
        409,
        'REPLAY_NOT_ALLOWED',
      );
      const n = await prisma.kioskDevice.count({ where: { name: body.name } });
      expect(n).toBe(1);
      // Nothing secret in the audit trail.
      const audit = await prisma.auditEvent.findMany({ where: { subjectId: created.device.id } });
      expect(JSON.stringify(audit)).not.toContain(created.enrollmentCode);
      // REFUSE mode needs Owner authorization (P4-D7).
      problem(
        await call(owner)(
          'post',
          '/attendance/kiosks',
          { ...body, name: `${body.name}x`, networkMode: 'REFUSE' },
          randomUUID(),
        ),
        400,
        'NETWORK_MODE_NOT_AUTHORIZED',
      );
      // Only kiosks.manage.
      problem(await call(reader)('get', '/attendance/kiosks'), 403, 'FORBIDDEN');
      problem(
        await call(pinManager)('post', '/attendance/kiosks', body, randomUUID()),
        403,
        'FORBIDDEN',
      );
    });

    it('enrolls once; a used, wrong or expired code fails generically and never cancels the device', async () => {
      const created = ok(
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Hall ${randomUUID().slice(0, 6)}`,
            workLocationId: locationId,
            permittedActions: ['PRESENCE'],
          },
          randomUUID(),
        ),
        201,
        (v) => createKioskDeviceResponseSchema.parse(v),
      );
      const ip = { 'x-forwarded-for': '203.0.113.10' };
      // Wrong codes: generic, and the pending device survives (F14).
      for (let i = 0; i < 3; i++) {
        problem(
          await enrollRequest(app, 'ZZZZZZZZZZ', await newKioskKey(), ip),
          401,
          'ENROLLMENT_INVALID',
        );
      }
      expect(
        (await prisma.kioskDevice.findUniqueOrThrow({ where: { id: created.device.id } })).status,
      ).toBe('PENDING_ENROLLMENT');
      // Invalid key: refused without consuming the code.
      const rsa = Buffer.from(
        await webcrypto.subtle.exportKey(
          'spki',
          (
            await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, [
              'sign',
              'verify',
            ])
          ).publicKey,
        ),
      ).toString('base64');
      const bad = await request(httpServer(app))
        .post(`${API_BASE_PATH}${KIOSK_ROUTES.enroll}`)
        .set('x-forwarded-for', '203.0.113.11')
        .send({ code: created.enrollmentCode, publicKey: rsa });
      problem(bad, 401, 'ENROLLMENT_INVALID'); // a P-384 key is refused; the code is not consumed
      const key = await newKioskKey();
      const okRes = await enrollRequest(app, created.enrollmentCode, key, {
        'x-forwarded-for': '203.0.113.12',
      });
      expect(okRes.status).toBe(200);
      expect(okRes.body).toMatchObject({ deviceId: created.device.id, credentialVersion: 1 });
      problem(
        await enrollRequest(app, created.enrollmentCode, await newKioskKey(), {
          'x-forwarded-for': '203.0.113.13',
        }),
        401,
        'ENROLLMENT_INVALID',
      );
      // AT40: enrollment attributed to the DEVICE actor.
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.kiosk.enrolled', subjectId: created.device.id },
      });
      expect(event).toMatchObject({
        actorType: 'DEVICE',
        actorDeviceId: created.device.id,
        actorUserId: null,
      });
    });

    it('expires a code after 15 minutes; the device stays pending until reissued or revoked', async () => {
      const created = ok(
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Late ${randomUUID().slice(0, 6)}`,
            workLocationId: locationId,
            permittedActions: ['CLOCK'],
          },
          randomUUID(),
        ),
        201,
        (v) => createKioskDeviceResponseSchema.parse(v),
      );
      clock.advance(15 * 60_000 + 1);
      problem(
        await enrollRequest(app, created.enrollmentCode, await newKioskKey(), {
          'x-forwarded-for': '203.0.113.20',
        }),
        401,
        'ENROLLMENT_INVALID',
      );
      await freshOwner();
      const re = ok(
        await call(owner)(
          'post',
          `/attendance/kiosks/${created.device.id}/re-enroll`,
          { version: created.device.version, reason: 'Expired' },
          randomUUID(),
        ),
        200,
        (v) => reEnrollKioskResponseSchema.parse(v),
      );
      expect(re.purpose).toBe('ENROLLMENT');
      expect(
        (
          await enrollRequest(app, re.enrollmentCode, await newKioskKey(), {
            'x-forwarded-for': '203.0.113.21',
          })
        ).status,
      ).toBe(200);
    });

    it('two tablets racing one code: exactly one enrolls', async () => {
      const created = ok(
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Race ${randomUUID().slice(0, 6)}`,
            workLocationId: locationId,
            permittedActions: ['CLOCK'],
          },
          randomUUID(),
        ),
        201,
        (v) => createKioskDeviceResponseSchema.parse(v),
      );
      const [a, b] = await Promise.all([
        enrollRequest(app, created.enrollmentCode, await newKioskKey(), {
          'x-forwarded-for': '203.0.113.30',
        }),
        enrollRequest(app, created.enrollmentCode, await newKioskKey(), {
          'x-forwarded-for': '203.0.113.31',
        }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 401]);
    });

    it('limits failed enrollments per source IP (5 / 15 min), with a security notice; other IPs unaffected', async () => {
      const ip = { 'x-forwarded-for': '192.0.2.77' };
      for (let i = 0; i < 5; i++) {
        problem(
          await enrollRequest(app, 'YYYYYYYYYY', await newKioskKey(), ip),
          401,
          'ENROLLMENT_INVALID',
        );
      }
      problem(
        await enrollRequest(app, 'YYYYYYYYYY', await newKioskKey(), ip),
        429,
        'KIOSK_THROTTLED',
      );
      problem(
        await enrollRequest(app, 'YYYYYYYYYY', await newKioskKey(), {
          'x-forwarded-for': '192.0.2.78',
        }),
        401,
        'ENROLLMENT_INVALID',
      );
      const events = await prisma.kioskSecurityEvent.findMany({
        where: { type: 'ENROLLMENT_IP_LIMIT', sourceIp: '192.0.2.77' },
      });
      expect(events.length).toBe(1);
      expect(events[0]!.notified).toBe(true);
      // Delivered to the kiosks.manage holder's Person, rendered with current authority.
      const list = ok(
        await call(owner)('get', '/me/notifications?unread=true'),
        200,
        (v) => v as { items: { kind: string; security: { eventType: string } | null }[] },
      );
      expect(
        list.items.some(
          (n) =>
            n.kind === 'KIOSK_SECURITY_NOTICE' && n.security?.eventType === 'ENROLLMENT_IP_LIMIT',
        ),
      ).toBe(true);
      // Spoofed forwarding: only the nearest proxy's entry counts (left entries are ignored).
      problem(
        await enrollRequest(app, 'YYYYYYYYYY', await newKioskKey(), {
          'x-forwarded-for': '10.9.9.9, 192.0.2.77',
        }),
        429,
        'KIOSK_THROTTLED',
      );
    });
  });

  // =============================================================================================
  describe('signed requests and nonces (AT2, AT3b)', () => {
    let k: TestKiosk;
    beforeAll(async () => {
      k = await enrolledKiosk();
    });

    it('issues single-use nonces to a valid signed bootstrap; health records last seen', async () => {
      const res = await k.nonceResponse();
      expect(res.status).toBe(200);
      const issued = (res.body as { nonce: string }).nonce;
      expect(issued).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const stored = await prisma.kioskNonce.findMany({ where: { deviceId: k.deviceId } });
      expect(stored.every((n) => n.nonceHash.length === 32)).toBe(true);
      expect(stored.some((n) => Buffer.from(n.nonceHash).toString('base64url') === issued)).toBe(
        false,
      );
      const health = await prisma.kioskDeviceHealth.findUniqueOrThrow({
        where: { deviceId: k.deviceId },
      });
      expect(health.lastSeenAt).not.toBeNull();
    });

    it('refuses unregistered devices, missing headers, other keys and stale versions (generic 401)', async () => {
      const stranger = new TestKiosk(app, randomUUID(), await newKioskKey(), 1);
      problem(await stranger.nonceResponse(), 401, 'DEVICE_NOT_REGISTERED');
      problem(
        await request(httpServer(app)).get(`${API_BASE_PATH}${KIOSK_ROUTES.nonce}`),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      // Signed with another key for this device id (a clone without the private key).
      problem(
        await k.nonceResponse({ signAs: { key: await newKioskKey() } }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      const clone = new TestKiosk(app, k.deviceId, k.key, 2);
      problem(await clone.nonceResponse(), 401, 'DEVICE_NOT_REGISTERED');
      const refused = await prisma.kioskAuthAttempt.count({
        where: { deviceId: k.deviceId, outcome: 'DEVICE_REFUSED' },
      });
      expect(refused).toBeGreaterThanOrEqual(2);
    });

    it('binds method, path, body, nonce and device; any change is refused', async () => {
      const body = { appVersion: '1.0.0', clientTime: clock.now().toISOString() };
      problem(
        await k.call('post', KIOSK_ROUTES.heartbeat, body, {
          signedBody: JSON.stringify({ ...body, appVersion: '9.9.9' }),
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call('post', KIOSK_ROUTES.heartbeat, body, { signedMethod: 'GET' }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call('post', KIOSK_ROUTES.heartbeat, body, {
          signedPath: `${API_BASE_PATH}${KIOSK_ROUTES.identify}`,
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call('post', KIOSK_ROUTES.heartbeat, body, { signAs: { deviceId: randomUUID() } }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      // Unsigned query parameters are refused outright.
      problem(
        await k.call('post', KIOSK_ROUTES.heartbeat, body, {
          sentPath: `${API_BASE_PATH}${KIOSK_ROUTES.heartbeat}?x=1`,
        }),
        400,
        'BAD_REQUEST',
      );
      expect((await k.call('post', KIOSK_ROUTES.heartbeat, body)).status).toBe(200);
    });

    it('refuses a replayed, expired or foreign nonce before any PIN check (AT3b)', async () => {
      const nonce = await k.nonce();
      const first = await k.identify('99999', '135790', { nonce });
      problem(first, 401, 'KIOSK_IDENTIFICATION_FAILED');
      const before = await prisma.kioskAuthAttempt.count({
        where: { deviceId: k.deviceId, outcome: 'UNKNOWN_NUMBER' },
      });
      problem(await k.identify('99999', '135790', { nonce }), 401, 'DEVICE_NOT_REGISTERED');
      expect(
        await prisma.kioskAuthAttempt.count({
          where: { deviceId: k.deviceId, outcome: 'UNKNOWN_NUMBER' },
        }),
      ).toBe(before);
      // Expired.
      const old = await k.nonce();
      clock.advance(5 * 60_000 + 1);
      problem(
        await k.call(
          'post',
          KIOSK_ROUTES.heartbeat,
          { appVersion: '1', clientTime: clock.now().toISOString() },
          { nonce: old },
        ),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      // Another device's nonce.
      const other = await enrolledKiosk();
      const foreign = await other.nonce();
      problem(
        await k.call(
          'post',
          KIOSK_ROUTES.heartbeat,
          { appVersion: '1', clientTime: clock.now().toISOString() },
          { nonce: foreign },
        ),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      await freshOwner();
    });

    it('two requests racing one nonce: exactly one is accepted', async () => {
      const nonce = await k.nonce();
      const body = { appVersion: '1.0.0', clientTime: clock.now().toISOString() };
      const [a, b] = await Promise.all([
        k.call('post', KIOSK_ROUTES.heartbeat, body, { nonce }),
        k.call('post', KIOSK_ROUTES.heartbeat, body, { nonce }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 401]);
    });

    it('bounds outstanding nonces per device (refuses, never evicts a legitimate one)', async () => {
      const fresh = await enrolledKiosk();
      const nonces: string[] = [];
      for (let i = 0; i < 10; i++) nonces.push(await fresh.nonce());
      problem(await fresh.nonceResponse(), 429, 'KIOSK_THROTTLED');
      // A replayed bootstrap can't consume or evict: the first nonce still works.
      expect(
        (
          await fresh.call(
            'post',
            KIOSK_ROUTES.heartbeat,
            { appVersion: '1', clientTime: clock.now().toISOString() },
            { nonce: nonces[0] },
          )
        ).status,
      ).toBe(200);
    });
  });

  // =============================================================================================
  describe('identification (AT4, AT5, AT49, AT41, AT42; P4-D9, P4-D10)', () => {
    let k: TestKiosk;
    let clockOnly: TestKiosk;
    const creds: Record<string, { number: string; pin: string }> = {};
    beforeAll(async () => {
      k = await enrolledKiosk(['CLOCK', 'BREAK', 'PRESENCE']);
      clockOnly = await enrolledKiosk(['CLOCK']);
      for (const key of [
        'timed',
        'presence',
        'multi',
        'minor',
        'none',
        'expired',
        'future',
        'unassigned',
      ] as const) {
        creds[key] = await credential(P[key]);
      }
    }, 120_000);

    it('a TIMED-eligible Person gets a token, a minimal display name and only permitted actions', async () => {
      const res = ok(await k.identify(creds.timed!.number, creds.timed!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect(Object.keys(res).sort()).toEqual([
        'actions',
        'displayName',
        'expiresAt',
        'interactionToken',
        'presenceChoices',
        'state',
      ]);
      expect(res.actions).toEqual(['CLOCK', 'BREAK']);
      // Batch 4.4: a TIMED-only Person has no presence choices.
      expect(res.presenceChoices).toEqual([]);
      // Batch 4.3A: the Person's own state (no session yet).
      expect(res.state).toEqual({
        session: 'NONE',
        sessionStartedAt: null,
        stale: false,
        clockOutAllowed: false,
        break: 'NONE',
        breakStartedAt: null,
      });
      expect(res.displayName).toMatch(/^Amina W\.$/);
      expect(res.interactionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Date.parse(res.expiresAt) - clock.now().getTime()).toBe(60_000);
      const stored = await prisma.kioskInteractionToken.findMany({ where: { personId: P.timed } });
      expect(stored).toHaveLength(1);
      expect(stored[0]!.tokenHash.length).toBe(32);
      expect(stored[0]!.actionsRemaining).toBe(3);
    });

    it('PRESENCE gets PRESENCE; a device without the action identifies with an empty set', async () => {
      const p = ok(await k.identify(creds.presence!.number, creds.presence!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect(p.actions).toEqual(['PRESENCE']);
      const empty = ok(
        await clockOnly.identify(creds.presence!.number, creds.presence!.pin),
        200,
        (v) => kioskIdentifyResponseSchema.parse(v),
      );
      expect(empty.actions).toEqual([]);
      const multi = ok(await k.identify(creds.multi!.number, creds.multi!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect(multi.actions).toEqual(['CLOCK', 'BREAK', 'PRESENCE']);
    });

    it('an age-protected Person is shown by first name only', async () => {
      const res = ok(await k.identify(creds.minor!.number, creds.minor!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect(res.displayName).toBe('Amina');
    });

    it('unknown, wrong, ineligible (NONE, expired, future, unassigned), suspended and locked all fail identically', async () => {
      const bodies: unknown[] = [];
      const strip = (r: request.Response) => {
        const { correlationId: _c, ...rest } = JSON.parse(r.text) as Record<string, unknown>;
        return { status: r.status, rest };
      };
      bodies.push(strip(await k.identify('00009', '135790')));
      bodies.push(strip(await k.identify(creds.timed!.number, wrongPin(creds.timed!.pin))));
      for (const key of ['none', 'expired', 'future', 'unassigned'] as const) {
        bodies.push(strip(await k.identify(creds[key]!.number, creds[key]!.pin)));
      }
      for (const b of bodies) expect(b).toEqual(bodies[0]);
      expect(bodies[0]).toMatchObject({
        status: 401,
        rest: { code: 'KIOSK_IDENTIFICATION_FAILED', detail: 'Number or PIN not recognised' },
      });
      // An all-zero ID is not a valid ID at all (Owner decision 2026-12-25): refused as malformed,
      // like a 4-digit entry, before any lookup.
      for (const zero of ['00000', '0000000000']) {
        expect((await k.identify(zero, '135790')).status).toBe(400);
      }
      const outcomes = await prisma.kioskAuthAttempt.findMany({
        where: { deviceId: k.deviceId },
        select: { outcome: true, numberHmac: true },
      });
      expect(new Set(outcomes.map((o) => o.outcome))).toEqual(
        new Set(['SUCCESS', 'UNKNOWN_NUMBER', 'WRONG_PIN', 'INELIGIBLE']),
      );
      // The security log holds an HMAC, never the number or the PIN.
      const raw = JSON.stringify(
        outcomes.map((o) => (o.numberHmac ? Buffer.from(o.numberHmac).toString('hex') : null)),
      );
      expect(raw).not.toContain(creds.timed!.number);
    });

    it('takes comparable time for unknown numbers and wrong PINs (timing parity, Phase 1 method)', async () => {
      const kt = await enrolledKiosk();
      const time = async (number: string, pin: string) => {
        const nonce = await kt.nonce();
        const started = performance.now();
        await kt.identify(number, pin, { nonce });
        return performance.now() - started;
      };
      const median = (v: number[]) => v.sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
      const unknown: number[] = [];
      const wrong: number[] = [];
      const fresh = await credential(await person([programs.school]));
      for (let i = 0; i < 4; i++) {
        unknown.push(await time(`8${String(i).padStart(4, '0')}`, '135790'));
        wrong.push(await time(fresh.number, wrongPin(fresh.pin)));
      }
      const ratio = median(unknown) / median(wrong);
      expect(ratio).toBeGreaterThan(0.33);
      expect(ratio).toBeLessThan(3);
    });

    it('the interaction token is not a web credential (AT41)', async () => {
      const res = ok(await k.identify(creds.timed!.number, creds.timed!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      for (const path of [
        '/me/notifications',
        '/people',
        '/attendance/policies',
        '/attendance/kiosks',
      ]) {
        const r = await request(httpServer(app))
          .get(`${API_BASE_PATH}${path}`)
          .set('x-kiosk-interaction', res.interactionToken);
        expect(r.status).toBe(401);
      }
      // A kiosk route never accepts a session cookie instead of a signature.
      const r = await request(httpServer(app))
        .get(`${API_BASE_PATH}${KIOSK_ROUTES.nonce}`)
        .set('cookie', owner.session.cookie);
      expect(r.status).toBe(401);
    });

    it('end-interaction revokes the token; a new identification replaces the device’s previous token', async () => {
      const a = ok(await k.identify(creds.timed!.number, creds.timed!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      ok(await k.identify(creds.presence!.number, creds.presence!.pin), 200, (v) => v);
      expect(await prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } })).toBe(1);
      const b = ok(await k.identify(creds.timed!.number, creds.timed!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect(a.interactionToken).not.toBe(b.interactionToken);
      expect(
        (
          await k.call('post', KIOSK_ROUTES.endInteraction, undefined, {
            interaction: b.interactionToken,
          })
        ).status,
      ).toBe(204);
      expect(await prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } })).toBe(0);
    });

    it('binds the interaction token to the signature: a substituted or unsigned token is refused (closeout)', async () => {
      const live = ok(await k.identify(creds.timed!.number, creds.timed!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      const tokens = () => prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } });
      expect(await tokens()).toBe(1);
      // Another well-formed token value (never issued).
      const other = randomBytes(32).toString('base64url');
      const route = KIOSK_ROUTES.endInteraction;

      // A legitimate request is captured; the token header is swapped after signing. Refused,
      // and the live interaction is untouched.
      const n1 = await k.nonce();
      problem(
        await k.call('post', route, undefined, {
          nonce: n1,
          interaction: live.interactionToken,
          signedInteraction: other,
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call('post', route, undefined, {
          nonce: n1,
          interaction: other,
          signedInteraction: live.interactionToken,
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      // A token sent but not signed, or signed but not sent: refused.
      problem(
        await k.call('post', route, undefined, {
          nonce: n1,
          interaction: live.interactionToken,
          signedInteraction: null,
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call('post', route, undefined, {
          nonce: n1,
          signedInteraction: live.interactionToken,
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      // Ambiguous representations: a repeated header, a malformed value, a body alongside.
      problem(
        await k.call('post', route, undefined, {
          nonce: n1,
          signedInteraction: live.interactionToken,
          headers: { [KIOSK_HEADERS.interaction]: `${live.interactionToken}, ${other}` },
        }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      problem(
        await k.call('post', route, undefined, { nonce: n1, interaction: `${other}=` }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      expect(await tokens()).toBe(1);
      // None of the refused attempts consumed the nonce: the original request still works once.
      expect((await k.endInteraction(live.interactionToken, { nonce: n1 })).status).toBe(204);
      expect(await tokens()).toBe(0);
      problem(
        await k.endInteraction(live.interactionToken, { nonce: n1 }),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      // Idempotent: ending an already-ended interaction is still 204 and removes nothing else.
      const next = ok(await k.identify(creds.presence!.number, creds.presence!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      expect((await k.endInteraction(live.interactionToken)).status).toBe(204);
      expect(await tokens()).toBe(1);
      // A body with the token (a second representation) is refused even though signed.
      problem(
        await k.call(
          'post',
          route,
          { interactionToken: next.interactionToken },
          { interaction: next.interactionToken },
        ),
        400,
        'BAD_REQUEST',
      );
      expect(await tokens()).toBe(1);
      // Routes that take no token refuse the header, signed or not (an otherwise valid request
      // that merely carries the header is still refused: no silently ignored representation).
      for (const signedInteraction of [undefined, null]) {
        problem(
          await k.call(
            'post',
            KIOSK_ROUTES.heartbeat,
            { appVersion: '1', clientTime: clock.now().toISOString() },
            { interaction: next.interactionToken, signedInteraction },
          ),
          401,
          'DEVICE_NOT_REGISTERED',
        );
      }
      // Device binding: another device cannot end this device's interaction with a valid
      // signature of its own.
      const other2 = await enrolledKiosk();
      expect((await other2.endInteraction(next.interactionToken)).status).toBe(204);
      expect(await tokens()).toBe(1);
      expect((await k.endInteraction(next.interactionToken)).status).toBe(204);
      expect(await tokens()).toBe(0);
    });
    it('signs every body byte: an unsigned body or a duplicated token header is refused before the nonce (closeout review M1, L2)', async () => {
      const kk = await enrolledKiosk();
      const live = ok(await kk.identify(creds.timed!.number, creds.timed!.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      const server = httpServer(app).listen(0);
      try {
        const port = (server.address() as AddressInfo).port;
        // A raw request: signed over an EMPTY body (what an unsigned body would hash to), with
        // full control over the headers and transfer coding.
        const raw = async (opts: {
          method: 'GET' | 'POST';
          route: string;
          nonce: string;
          token?: string;
          tokenHeader?: string | string[];
          contentType?: string;
          body?: string;
          chunked?: boolean;
          contentEncoding?: string;
        }): Promise<{ status: number; detail: string }> => {
          const signature = await webSign(
            kk.key,
            kioskSigningInput({
              method: opts.method,
              path: `${API_BASE_PATH}${opts.route}`,
              bodySha256Hex: createHash('sha256').update('').digest('hex'),
              nonce: opts.nonce,
              interactionSha256Hex: interactionDigest(opts.token),
              deviceId: kk.deviceId,
              credentialVersion: kk.credentialVersion,
            }),
          );
          return new Promise((resolve, reject) => {
            const req = http.request(
              { port, method: opts.method, path: `${API_BASE_PATH}${opts.route}` },
              (res) => {
                let text = '';
                res.setEncoding('utf8');
                res.on('data', (c: string) => (text += c));
                res.on('end', () => {
                  const parseDetail = (): string => {
                    try {
                      const value = (JSON.parse(text) as { detail?: unknown }).detail;
                      return typeof value === 'string' ? value : '';
                    } catch {
                      return '';
                    }
                  };
                  resolve({ status: res.statusCode ?? 0, detail: parseDetail() });
                });
              },
            );
            req.on('error', reject);
            req.setHeader(KIOSK_HEADERS.device, kk.deviceId);
            req.setHeader(KIOSK_HEADERS.credentialVersion, String(kk.credentialVersion));
            req.setHeader(KIOSK_HEADERS.signature, signature);
            if (opts.nonce) req.setHeader(KIOSK_HEADERS.nonce, opts.nonce);
            const header = opts.tokenHeader ?? opts.token;
            if (header !== undefined) req.setHeader(KIOSK_HEADERS.interaction, header);
            if (opts.contentType) req.setHeader('content-type', opts.contentType);
            if (opts.contentEncoding) req.setHeader('content-encoding', opts.contentEncoding);
            if (opts.body !== undefined) {
              if (!opts.chunked) req.setHeader('content-length', Buffer.byteLength(opts.body));
              req.write(opts.body);
            }
            req.end();
          });
        };
        const n = await kk.nonce();
        const heartbeat = KIOSK_ROUTES.heartbeat;
        const end = KIOSK_ROUTES.endInteraction;
        // A non-JSON body is never captured or hashed, so it would be unsigned: refused.
        expect(
          await raw({
            method: 'POST',
            route: heartbeat,
            nonce: n,
            contentType: 'text/plain',
            body: 'appVersion=9',
          }),
        ).toEqual({ status: 400, detail: 'Kiosk request bodies must be JSON (application/json).' });
        expect(
          await raw({
            method: 'POST',
            route: heartbeat,
            nonce: n,
            contentType: 'text/plain',
            body: 'appVersion=9',
            chunked: true,
          }),
        ).toEqual({ status: 400, detail: 'Kiosk request bodies must be JSON (application/json).' });
        // Routes that take no body refuse any, of any type or coding, with a valid token.
        for (const [contentType, chunked] of [
          ['text/plain', false],
          ['text/plain', true],
          ['application/json', true],
          ['application/json', false],
        ] as const) {
          expect(
            await raw({
              method: 'POST',
              route: end,
              nonce: n,
              token: live.interactionToken,
              contentType,
              body: contentType === 'text/plain' ? live.interactionToken : '{}',
              chunked,
            }),
          ).toEqual({ status: 400, detail: 'This request takes no body.' });
        }
        expect(
          await raw({
            method: 'GET',
            route: KIOSK_ROUTES.nonce,
            nonce: '',
            contentType: 'text/plain',
            body: 'x',
          }),
        ).toEqual({ status: 400, detail: 'This request takes no body.' });
        // A compressed body is never inflated for signing (the signed bytes are the bytes
        // received): refused by the parser before authentication.
        const gz = await raw({
          method: 'POST',
          route: heartbeat,
          nonce: n,
          contentType: 'application/json',
          body: 'x',
          contentEncoding: 'gzip',
        });
        expect(gz.status).toBeGreaterThanOrEqual(400);
        expect(gz.status).toBeLessThan(500);
        // Two real header lines (joined by Node) are refused, even when the first is signed.
        expect(
          await raw({
            method: 'POST',
            route: end,
            nonce: n,
            token: live.interactionToken,
            tokenHeader: [live.interactionToken, live.interactionToken],
          }),
        ).toMatchObject({ status: 401 });
        expect(await prisma.kioskInteractionToken.count({ where: { deviceId: kk.deviceId } })).toBe(
          1,
        );
        // None of the refusals consumed the nonce: the genuine signed request still succeeds.
        expect(
          await raw({ method: 'POST', route: end, nonce: n, token: live.interactionToken }),
        ).toMatchObject({ status: 204 });
        expect(await prisma.kioskInteractionToken.count({ where: { deviceId: kk.deviceId } })).toBe(
          0,
        );
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  // =============================================================================================
  describe('interaction tokens (AT48, AT51)', () => {
    let k: TestKiosk;
    let other: TestKiosk;
    let cred: { number: string; pin: string };
    let personId: string;
    beforeAll(async () => {
      k = await enrolledKiosk();
      other = await enrolledKiosk();
      personId = await person([programs.school]);
      cred = await credential(personId);
    });

    const ctxOf = (kiosk: TestKiosk) => ({
      deviceId: kiosk.deviceId,
      credentialVersion: kiosk.credentialVersion,
      status: 'ACTIVE' as const,
      workLocationId: locationId,
      permittedActions: ['CLOCK'] as const,
      sourceIp: null,
      networkUnexpected: false,
    });

    it('allows at most 3 consumed actions, only on its device, only before expiry', async () => {
      const svc = app.get(KioskIdentifyService);
      const res = ok(await k.identify(cred.number, cred.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      // Device binding.
      const otherCtx = ctxOf(other);
      await expect(
        prisma.$transaction((tx) => svc.validateInteraction(tx, otherCtx, res.interactionToken)),
      ).rejects.toThrow(/interaction/i);
      const remaining: number[] = [];
      for (let i = 0; i < 3; i++) {
        remaining.push(
          await prisma.$transaction(async (tx) => {
            const v = await svc.validateInteraction(tx, ctxOf(k), res.interactionToken);
            expect(v.personId).toBe(personId);
            return svc.consumeInteractionAction(tx, v);
          }),
        );
      }
      expect(remaining).toEqual([2, 1, 0]);
      await expect(
        prisma.$transaction(async (tx) =>
          svc.validateInteraction(tx, ctxOf(k), res.interactionToken),
        ),
      ).rejects.toThrow(/interaction/i);
      // Expiry.
      const res2 = ok(await k.identify(cred.number, cred.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      clock.advance(60_000);
      await expect(
        prisma.$transaction(async (tx) =>
          svc.validateInteraction(tx, ctxOf(k), res2.interactionToken),
        ),
      ).rejects.toThrow(/interaction/i);
      await freshOwner();
    });

    it('a PIN reset, a PIN suspension or a number change invalidates outstanding tokens (AT51)', async () => {
      const svc = app.get(KioskIdentifyService);
      for (const op of ['reset', 'suspend', 'number'] as const) {
        const res = ok(await k.identify(cred.number, cred.pin), 200, (v) =>
          kioskIdentifyResponseSchema.parse(v),
        );
        if (op === 'reset') {
          cred.pin = ok(
            await call(owner)(
              'post',
              `/attendance/identities/${personId}/pin`,
              { reason: 'Reset' },
              randomUUID(),
            ),
            200,
            (v) => issuePinResponseSchema.parse(v),
          ).pin;
        } else if (op === 'suspend') {
          ok(
            await call(owner)('post', `/attendance/identities/${personId}/suspend`, {
              reason: 'Test',
            }),
            200,
            (v) => v,
          );
        } else {
          // ID-2: an Owner corrects the employee ID (the PIN is kept, open interactions end).
          const profile = ok(await call(owner)('get', `/people/${personId}`), 200, (v) =>
            personDetailSchema.parse(v),
          );
          const next = nextEmployeeId();
          cred.number = ok(
            await call(owner)('post', `/people/${personId}/employee-id`, {
              employeeId: next,
              version: profile.version,
              reason: 'Correction (synthetic)',
            }),
            200,
            (v) => personDetailSchema.parse(v),
          ).employeeId as string;
          expect(cred.number).toBe(next);
        }
        await expect(
          prisma.$transaction(async (tx) =>
            svc.validateInteraction(tx, ctxOf(k), res.interactionToken),
          ),
        ).rejects.toThrow(/interaction/i);
        if (op === 'suspend') {
          ok(
            await call(owner)('post', `/attendance/identities/${personId}/restore`, {
              reason: 'Test',
            }),
            200,
            (v) => v,
          );
        }
      }
    });
  });

  // =============================================================================================
  describe('device lifecycle: suspension, revocation, rotation, replacement (AT3, 4.2-Q1)', () => {
    let cred: { number: string; pin: string };
    beforeAll(async () => {
      cred = await credential(await person([programs.school]));
    });
    const device = async (id: string) =>
      ok(await call(owner)('get', `/attendance/kiosks/${id}`), 200, (v) =>
        kioskDeviceSchema.parse(v),
      );

    it('suspension refuses identification and ends interactions; heartbeats continue; resume restores', async () => {
      const k = await enrolledKiosk();
      const token = ok(await k.identify(cred.number, cred.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      let dv = await device(k.deviceId);
      dv = ok(
        await call(owner)('post', `/attendance/kiosks/${k.deviceId}/suspend`, {
          version: dv.version,
          reason: 'Building works',
        }),
        200,
        (v) => kioskDeviceSchema.parse(v),
      );
      expect(dv.status).toBe('SUSPENDED');
      expect(token.interactionToken).toBeTruthy();
      expect(await prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } })).toBe(0);
      problem(await k.identify(cred.number, cred.pin), 403, 'DEVICE_SUSPENDED');
      const hb = await k.heartbeat('1.0.0', clock.now().toISOString());
      expect(hb.status).toBe(200);
      expect((hb.body as { status: string }).status).toBe('SUSPENDED');
      dv = ok(
        await call(owner)('post', `/attendance/kiosks/${k.deviceId}/resume`, {
          version: dv.version,
          reason: 'Done',
        }),
        200,
        (v) => kioskDeviceSchema.parse(v),
      );
      expect(dv.status).toBe('ACTIVE');
      expect((await k.identify(cred.number, cred.pin)).status).toBe(200);
    });

    it('revocation refuses every later request and outstanding tokens; the device row is kept, terminal', async () => {
      const k = await enrolledKiosk();
      ok(await k.identify(cred.number, cred.pin), 200, (v) => v);
      const dv = await device(k.deviceId);
      ok(
        await call(owner)('post', `/attendance/kiosks/${k.deviceId}/revoke`, {
          version: dv.version,
          reason: 'Lost',
        }),
        200,
        (v) => v,
      );
      problem(await k.nonceResponse(), 401, 'DEVICE_NOT_REGISTERED');
      expect(await prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } })).toBe(0);
      expect(await prisma.kioskNonce.count({ where: { deviceId: k.deviceId } })).toBe(0);
      const after = await device(k.deviceId);
      expect(after.status).toBe('REVOKED');
      problem(
        await call(owner)(
          'post',
          `/attendance/kiosks/${k.deviceId}/re-enroll`,
          { version: after.version, reason: 'x' },
          randomUUID(),
        ),
        409,
        'CONFLICT',
      );
      // Database: REVOKED is terminal and devices are never deleted.
      await expect(
        prisma.$executeRaw`UPDATE kiosk_devices SET status = 'ACTIVE' WHERE id = ${k.deviceId}::uuid`,
      ).rejects.toThrow(/revoked/);
      await expect(
        prisma.$executeRaw`DELETE FROM kiosk_devices WHERE id = ${k.deviceId}::uuid`,
      ).rejects.toThrow(/never deleted/);
    });

    it('rotation proves possession of the old and new keys; the old key and tokens stop; identity kept', async () => {
      const k = await enrolledKiosk();
      const oldKey = k.key;
      const token = ok(await k.identify(cred.number, cred.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
      let dv = await device(k.deviceId);
      const re = ok(
        await call(owner)(
          'post',
          `/attendance/kiosks/${k.deviceId}/re-enroll`,
          { version: dv.version, reason: 'Rotate' },
          randomUUID(),
        ),
        200,
        (v) => reEnrollKioskResponseSchema.parse(v),
      );
      expect(re.purpose).toBe('ROTATION');
      // A rotation code is not an enrollment code (no code-only replacement).
      problem(
        await enrollRequest(app, re.enrollmentCode, await newKioskKey(), {
          'x-forwarded-for': '203.0.113.90',
        }),
        401,
        'ENROLLMENT_INVALID',
      );
      // A proof signed by a key other than the new one is refused; the old key stays valid.
      const next = await newKioskKey();
      problem(
        await k.rotate(re.enrollmentCode, next, await newKioskKey()),
        401,
        'ROTATION_INVALID',
      );
      expect(k.credentialVersion).toBe(1);
      // A wrong code is refused too.
      problem(await k.rotate('ABCDEFGHJK'), 401, 'ROTATION_INVALID');
      const res = await k.rotate(re.enrollmentCode, next);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ deviceId: k.deviceId, credentialVersion: 2 });
      dv = await device(k.deviceId);
      expect(dv).toMatchObject({ id: k.deviceId, status: 'ACTIVE', credentialVersion: 2 });
      // The old key (and version) is refused immediately; its tokens are gone.
      const old = new TestKiosk(app, k.deviceId, oldKey, 1);
      problem(await old.nonceResponse(), 401, 'DEVICE_NOT_REGISTERED');
      problem(
        await new TestKiosk(app, k.deviceId, oldKey, 2).nonceResponse(),
        401,
        'DEVICE_NOT_REGISTERED',
      );
      await expect(
        prisma.$transaction((tx) =>
          app.get(KioskIdentifyService).validateInteraction(
            tx,
            {
              deviceId: k.deviceId,
              credentialVersion: 2,
              status: 'ACTIVE',
              workLocationId: locationId,
              permittedActions: [],
              sourceIp: null,
              networkUnexpected: false,
            },
            token.interactionToken,
          ),
        ),
      ).rejects.toThrow(/interaction/i);
      expect((await k.identify(cred.number, cred.pin)).status).toBe(200);
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.kiosk.rotated', subjectId: k.deviceId },
      });
      expect(audit.actorType).toBe('DEVICE');
    });

    it('a rotation or revocation committed after authentication refuses the operation transaction', async () => {
      // The window between the signature check and the operation's own transaction: the context
      // was authenticated at credential version 1, then the device changed (CONCURRENCY §3 (3)).
      const svc = app.get(KioskIdentifyService);
      const ctxOf = (kiosk: TestKiosk, version: number) => ({
        deviceId: kiosk.deviceId,
        credentialVersion: version,
        status: 'ACTIVE' as const,
        workLocationId: locationId,
        permittedActions: ['CLOCK' as const],
        sourceIp: null,
        networkUnexpected: false,
      });
      const k = await enrolledKiosk();
      const stale = ctxOf(k, 1);
      let dv = await device(k.deviceId);
      const re = reEnrollKioskResponseSchema.parse(
        (
          await call(owner)(
            'post',
            `/attendance/kiosks/${k.deviceId}/re-enroll`,
            { version: dv.version, reason: 'Rotate' },
            randomUUID(),
          )
        ).body,
      );
      expect((await k.rotate(re.enrollmentCode, await newKioskKey())).status).toBe(200);
      const attemptsBefore = await prisma.kioskAuthAttempt.count({
        where: { deviceId: k.deviceId },
      });
      await expect(
        svc.identify(stale, { attendanceNumber: cred.number, pin: cred.pin }),
      ).rejects.toMatchObject({ code: 'DEVICE_NOT_REGISTERED' });
      // Refused before any PIN work: no attempt recorded, no token issued.
      expect(await prisma.kioskAuthAttempt.count({ where: { deviceId: k.deviceId } })).toBe(
        attemptsBefore,
      );
      expect(await prisma.kioskInteractionToken.count({ where: { deviceId: k.deviceId } })).toBe(0);
      // The current version still works through the service.
      await expect(
        svc.identify(ctxOf(k, 2), { attendanceNumber: cred.number, pin: cred.pin }),
      ).resolves.toHaveProperty('interactionToken');

      const r = await enrolledKiosk();
      dv = await device(r.deviceId);
      ok(
        await call(owner)(
          'post',
          `/attendance/kiosks/${r.deviceId}/revoke`,
          { version: dv.version, reason: 'Synthetic revocation' },
          randomUUID(),
        ),
        200,
        (v) => v,
      );
      await expect(
        svc.identify(ctxOf(r, 1), { attendanceNumber: cred.number, pin: cred.pin }),
      ).rejects.toMatchObject({ code: 'DEVICE_NOT_REGISTERED' });
    });

    it('lost key: the old device is revoked and the tablet registered as a new device; history kept', async () => {
      const lost = await enrolledKiosk();
      ok(await lost.identify(cred.number, cred.pin), 200, (v) => v);
      const dv = await device(lost.deviceId);
      ok(
        await call(owner)('post', `/attendance/kiosks/${lost.deviceId}/revoke`, {
          version: dv.version,
          reason: 'Storage cleared',
        }),
        200,
        (v) => v,
      );
      const replacement = await enrolledKiosk();
      expect(replacement.deviceId).not.toBe(lost.deviceId);
      expect((await replacement.identify(cred.number, cred.pin)).status).toBe(200);
      expect(
        await prisma.kioskAuthAttempt.count({
          where: { deviceId: lost.deviceId, outcome: 'SUCCESS' },
        }),
      ).toBe(1);
      // A revoked device's key can never be enrolled again.
      const created = ok(
        await call(owner)(
          'post',
          '/attendance/kiosks',
          {
            name: `Reuse ${randomUUID().slice(0, 6)}`,
            workLocationId: locationId,
            permittedActions: ['CLOCK'],
          },
          randomUUID(),
        ),
        201,
        (v) => createKioskDeviceResponseSchema.parse(v),
      );
      problem(
        await enrollRequest(app, created.enrollmentCode, lost.key, {
          'x-forwarded-for': '203.0.113.91',
        }),
        401,
        'ENROLLMENT_INVALID',
      );
    });
  });

  // =============================================================================================
  describe('identities and PINs (P4-D3, P4-D4, 4.2-Q3, 4.2-Q4)', () => {
    // Owner decision 2026-12-25: every profile needs an ID (volunteers and minors too), and an ID,
    // with or without a PIN, grants no kiosk or attendance eligibility and no permission.
    it('an employee ID (with or without a PIN) grants no eligibility and no permission, for any category', async () => {
      const k = await enrolledKiosk();
      for (const age of ['KNOWN_ADULT', 'KNOWN_MINOR'] as const) {
        const id = await person([], { age });
        await w.engagement(owner, id, { kind: 'VOLUNTEER', startDate: d(-60) });
        const profile = ok(await call(owner)('get', `/people/${id}`), 200, (v) =>
          personDetailSchema.parse(v),
        );
        expect(profile.employeeId).toMatch(/^[0-9]{5,10}$/);
        const before = ok(
          await call(owner)('get', `/attendance/identities?personId=${id}`),
          200,
          (v) => attendanceIdentitySchema.parse(v),
        );
        expect(before).toMatchObject({ pinSet: false, eligibility: 'NOT_ELIGIBLE' });
        const cred = await credential(id);
        problem(await k.identify(cred.number, cred.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
        const after = ok(
          await call(owner)('get', `/attendance/identities?personId=${id}`),
          200,
          (v) => attendanceIdentitySchema.parse(v),
        );
        expect(after).toMatchObject({ pinSet: true, eligibility: 'NOT_ELIGIBLE' });
        // A linked account with no role gains nothing from the Person's ID and PIN.
        const user = await createTestUser(app, { displayName: `Synthetic Linked ${age}` });
        await fixtureLink(prisma, user.id, id);
        const linked: Actor = { user, session: await signIn(app, user) };
        for (const path of [
          '/people',
          `/people/${id}/history`,
          `/attendance/identities?personId=${id}`,
        ]) {
          expect((await call(linked)('get', path)).status, path).toBe(403);
        }
      }
    });

    it('the employee ID is the attendance number: chosen at creation, never changed by PIN operations (ID-1)', async () => {
      const a = await person([programs.school]);
      const before = ok(
        await call(owner)('get', `/attendance/identities?personId=${a}`),
        200,
        (v) => attendanceIdentitySchema.parse(v),
      );
      const profile = ok(await call(owner)('get', `/people/${a}`), 200, (v) =>
        personDetailSchema.parse(v),
      );
      expect(before.attendanceNumber).toMatch(/^[0-9]{5,10}$/);
      expect(profile.employeeId).toBe(before.attendanceNumber);
      // A new identity has no PIN (never kiosk-usable by itself).
      expect(before).toMatchObject({ pinSet: false, pinSetAt: null });
      // The kiosk number route is gone: the ID is managed on the profile only.
      expect(
        (await call(owner)('post', `/attendance/identities/${a}/number`, { reason: 'x' })).status,
      ).toBe(404);
      // Issue, reset, suspend, restore and unlock: the ID never changes.
      for (const step of ['pin', 'pin', 'suspend', 'restore', 'unlock'] as const) {
        ok(
          await call(owner)(
            'post',
            `/attendance/identities/${a}/${step}`,
            { reason: 'Synthetic' },
            step === 'pin' ? randomUUID() : undefined,
          ),
          200,
          (v) => v,
        );
        const now = ok(await call(owner)('get', `/attendance/identities?personId=${a}`), 200, (v) =>
          attendanceIdentitySchema.parse(v),
        );
        expect(now.attendanceNumber).toBe(before.attendanceNumber);
      }
      // Database: reservations are permanent.
      const number = before.attendanceNumber as string;
      await expect(
        prisma.$executeRaw`DELETE FROM attendance_number_reservations WHERE attendance_number = ${number}`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`UPDATE attendance_number_reservations SET attendance_number = '99999' WHERE attendance_number = ${number}`,
      ).rejects.toThrow(/permanent/);
    });

    it('issues a random PIN once (never stored or replayed) and stores a peppered Argon2id hash', async () => {
      const a = await person([programs.school]);
      ok(await call(owner)('get', `/attendance/identities?personId=${a}`), 200, (v) => v);
      const key = randomUUID();
      const issued = ok(
        await call(owner)(
          'post',
          `/attendance/identities/${a}/pin`,
          { reason: 'New starter' },
          key,
        ),
        200,
        (v) => issuePinResponseSchema.parse(v),
      );
      expect(issued.pin).toMatch(/^[0-9]{6}$/);
      problem(
        await call(owner)(
          'post',
          `/attendance/identities/${a}/pin`,
          { reason: 'New starter' },
          key,
        ),
        409,
        'REPLAY_NOT_ALLOWED',
      );
      const row = await prisma.attendanceIdentity.findUniqueOrThrow({ where: { personId: a } });
      expect(row.pinHash).toMatch(/^\$argon2id\$/);
      expect(row.pinHash).not.toContain(issued.pin);
      expect(row.pinPepperVersion).toBe(1);
      expect(row.pinVersion).toBe(1);
      const stored = await prisma.idempotencyKey.findMany({ where: { key } });
      expect(JSON.stringify(stored.map((s) => s.responseBody))).not.toContain(issued.pin);
      const audit = await prisma.auditEvent.findMany({ where: { subjectId: a } });
      expect(JSON.stringify(audit)).not.toContain(issued.pin);
    });

    it('a program PIN manager covers single-program Persons only; multi-program and others need more', async () => {
      const school = await person([programs.school]);
      ok(await call(pinManager)('get', `/attendance/identities?personId=${school}`), 200, (v) => v);
      ok(
        await call(pinManager)(
          'post',
          `/attendance/identities/${school}/pin`,
          { reason: 'x' },
          randomUUID(),
        ),
        200,
        (v) => v,
      );
      problem(
        await call(pinManager)('post', `/attendance/identities/${P.multi}/suspend`, {
          reason: 'x',
        }),
        403,
        'FORBIDDEN',
      );
      problem(
        await call(pinManager)(
          'post',
          `/attendance/identities/${P.multi}/pin`,
          { reason: 'x' },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
      problem(
        await call(pinManager)('get', `/attendance/identities?personId=${P.hifdhOnly}`),
        404,
        'NOT_FOUND',
      );
      problem(
        await call(pinManager)('get', `/attendance/identities?personId=${P.unassigned}`),
        404,
        'NOT_FOUND',
      );
      // Age protection: no workforce.read_minors.
      problem(
        await call(pinManager)('get', `/attendance/identities?personId=${P.minor}`),
        404,
        'NOT_FOUND',
      );
      // Read of a multi-program Person (one assignment covered) is allowed.
      ok(
        await call(pinManager)('get', `/attendance/identities?personId=${P.multi}`),
        200,
        (v) => v,
      );
      problem(
        await call(reader)('get', `/attendance/identities?personId=${P.timed}`),
        403,
        'FORBIDDEN',
      );
    });

    it('keeps reset, unlock, suspension, restoration and eligibility distinct (P4-O1, 4.2-Q3)', async () => {
      const k1 = await enrolledKiosk();
      const id = await person([programs.school]);
      const cred = await credential(id);
      ok(
        await call(owner)('post', `/attendance/identities/${id}/suspend`, {
          reason: 'Investigation',
        }),
        200,
        (v) => v,
      );
      problem(await k1.identify(cred.number, cred.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
      // Reset does not lift the suspension.
      const reset = ok(
        await call(owner)(
          'post',
          `/attendance/identities/${id}/pin`,
          { reason: 'Reset' },
          randomUUID(),
        ),
        200,
        (v) => issuePinResponseSchema.parse(v),
      );
      expect(reset.identity.suspended).toBe(true);
      problem(await k1.identify(cred.number, reset.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
      // Unlock does not lift it either.
      const unlocked = ok(
        await call(owner)('post', `/attendance/identities/${id}/unlock`, { reason: 'Unlock' }),
        200,
        (v) => attendanceIdentitySchema.parse(v),
      );
      expect(unlocked.suspended).toBe(true);
      problem(
        await call(owner)('post', `/attendance/identities/${id}/suspend`, { reason: 'Again' }),
        409,
        'CONFLICT',
      );
      const restored = ok(
        await call(owner)('post', `/attendance/identities/${id}/restore`, { reason: 'Cleared' }),
        200,
        (v) => attendanceIdentitySchema.parse(v),
      );
      expect(restored.suspended).toBe(false);
      expect((await k1.identify(cred.number, reset.pin)).status).toBe(200);
      // Restoration never bypasses eligibility: an ineligible Person stays refused.
      const none = await person([programs.office]);
      const nc = await credential(none);
      ok(
        await call(owner)('post', `/attendance/identities/${none}/suspend`, { reason: 'x' }),
        200,
        (v) => v,
      );
      ok(
        await call(owner)('post', `/attendance/identities/${none}/restore`, { reason: 'x' }),
        200,
        (v) => v,
      );
      problem(await k1.identify(nc.number, nc.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
      const view = ok(
        await call(owner)('get', `/attendance/identities?personId=${none}`),
        200,
        (v) => attendanceIdentitySchema.parse(v),
      );
      expect(view.eligibility).toBe('NOT_ELIGIBLE');
    });

    it('employees set their own PIN only with password + fresh TOTP; trivial PINs are refused', async () => {
      // A linked account with MFA (ADMIN requires it, so sign-in enrolled an authenticator).
      const user = await createTestUser(app, { displayName: 'Synthetic Self' });
      await fixtureLink(prisma, user.id, P.self);
      const { grantRole } = await import('./support/access.js');
      await grantRole(app, user.id, 'ADMIN');
      const self: Actor = { user, session: await signIn(app, user) };
      clock.advance(31_000);
      problem(
        await call(self)('post', '/me/attendance/pin', {
          currentPassword: TEST_PASSWORD,
          totpCode: nextCode(app, user.email)!,
          newPin: '582914',
        }),
        409,
        'ATTENDANCE_NUMBER_REQUIRED',
      );
      // Remediation (EMPLOYEE-ID.md): someone who manages profiles assigns the missing ID.
      const selfProfile = ok(await call(owner)('get', `/people/${P.self}`), 200, (v) =>
        personDetailSchema.parse(v),
      );
      expect(selfProfile.employeeId).toBeNull();
      ok(
        await call(owner)('post', `/people/${P.self}/employee-id`, {
          employeeId: '12345',
          version: selfProfile.version,
          reason: 'Remediation (synthetic)',
        }),
        200,
        (v) => v,
      );
      clock.advance(31_000);
      problem(
        await call(self)('post', '/me/attendance/pin', {
          currentPassword: WRONG_PASSWORD,
          totpCode: nextCode(app, user.email) ?? '000000',
          newPin: '582914',
        }),
        400,
        'VALIDATION_FAILED',
      );
      clock.advance(31_000);
      problem(
        await call(self)('post', '/me/attendance/pin', {
          currentPassword: TEST_PASSWORD,
          totpCode: '000000',
          newPin: '582914',
        }),
        401,
        'MFA_CODE_INVALID',
      );
      // Generic trivial patterns are refused before step-up (no attempt is spent).
      for (const trivial of ['111111', '123456', '987654']) {
        problem(
          await call(self)('post', '/me/attendance/pin', {
            currentPassword: TEST_PASSWORD,
            totpCode: '000000',
            newPin: trivial,
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
      // Containing the attendance number: refused after step-up (the number is looked up).
      clock.advance(31_000);
      problem(
        await call(self)('post', '/me/attendance/pin', {
          currentPassword: TEST_PASSWORD,
          totpCode: nextCode(app, user.email)!,
          newPin: '912345',
        }),
        400,
        'VALIDATION_FAILED',
      );
      clock.advance(31_000);
      const res = await call(self)('post', '/me/attendance/pin', {
        currentPassword: TEST_PASSWORD,
        totpCode: nextCode(app, user.email)!,
        newPin: '582914',
      });
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('582914');
      // Duplicate PIN values across Persons are allowed.
      const other = await person([programs.school]);
      ok(await call(owner)('get', `/attendance/identities?personId=${other}`), 200, (v) => v);
      const k = await enrolledKiosk();
      expect((await k.identify('12345', '582914')).status).toBe(200);
      // No MFA enrolled: refused (a session alone is not enough).
      const plain = await createTestUser(app, { displayName: 'Synthetic NoMfa' });
      await fixtureLink(prisma, plain.id, other);
      await grantRole(app, plain.id, 'EMPLOYEE');
      const plainActor: Actor = { user: plain, session: await signIn(app, plain) };
      problem(
        await call(plainActor)('post', '/me/attendance/pin', {
          currentPassword: TEST_PASSWORD,
          totpCode: '123456',
          newPin: '582914',
        }),
        403,
        'MFA_REQUIRED',
      );
      await freshOwner();
    });
  });

  // =============================================================================================
  /**
   * PR #56 final closure, review F2 (PERMISSIONS-AND-SCOPES §4: "PIN issuance to oneself —
   * refused"): number, PIN, unlock, suspend and restore are never performed on a Person the
   * account is or was linked to, nor by an account whose link history cannot be verified. Links
   * go through the real API; "unverifiable" histories are written around it.
   */
  describe('self-administration and account link history (PR #56 F2)', () => {
    let lc: ReturnType<typeof linkClient>;
    let orgPins: string;
    // The employee ID is managed on the profile (EMPLOYEE-ID.md), not by the PIN routes.
    const OPS = ['pin', 'unlock', 'suspend', 'restore'] as const;
    type Op = (typeof OPS)[number];
    const act = (a: Actor, personId: string, op: Op, key: string = randomUUID()) =>
      call(a)(
        'post',
        `/attendance/identities/${personId}/${op}`,
        { reason: 'Synthetic reason' },
        op === 'pin' ? key : undefined,
      );
    /** An ORGANIZATION PIN administrator (sensitive grant: MFA at sign-in), never linked. */
    async function pinAdmin(name: string): Promise<Actor> {
      const user = await createTestUser(app, { displayName: name });
      await grantRole(app, user.id, { id: orgPins }, 'ORGANIZATION');
      return { user, session: await signIn(app, user) };
    }
    /** Linking ends the account's sessions (B13-8); a new TOTP step before signing in again. */
    const linkApi = async (a: Actor, personId: string): Promise<Actor> => {
      await lc.link(owner, a.user.id, personId);
      clock.advance(31_000);
      return lc.signInAgain(a);
    };
    const unlinkApi = async (a: Actor, personId: string) =>
      expect((await lc.unlinkCall(owner, personId, a.user.id)).status).toBe(200);
    const bases = async (personId: string) =>
      (
        await prisma.auditEvent.findMany({
          where: { action: 'access.denied', subjectId: personId },
          orderBy: { occurredAt: 'asc' },
        })
      )
        .map((r) => r.details as { where?: string; basis?: string } | null)
        .filter((x) => x?.where === 'self_pin_administration')
        .map((x) => x?.basis);
    const identityRow = (personId: string) =>
      prisma.attendanceIdentity.findUnique({ where: { personId } });
    /** Every administrative operation is refused, and nothing about the identity changes. */
    async function refusedAll(a: Actor, personId: string, detail: RegExp) {
      const before = await identityRow(personId);
      const key = randomUUID();
      for (const op of OPS) {
        const p = problem(await act(a, personId, op, key), 403, 'SELF_ENTRY');
        expect(p.detail).toMatch(detail);
      }
      expect(await identityRow(personId)).toEqual(before);
      // A refused issuance leaves no idempotency record (nothing to replay or to block a retry).
      expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(0);
    }
    /** A Person with a number and a PIN, suspended (so restore is meaningful). */
    async function suspended(): Promise<string> {
      const p = await person([programs.school]);
      await credential(p);
      ok(await act(owner, p, 'suspend'), 200, (v) => v);
      return p;
    }

    beforeAll(async () => {
      lc = linkClient(app, w);
      orgPins = await customRole(
        app,
        'Organization PIN administrator',
        ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
        ['ORGANIZATION'],
      );
      await freshOwner();
    });

    it('currently linked: every administrative operation on one’s own Person is refused; reading and self-service still work', async () => {
      const p = await suspended();
      let a = await pinAdmin('Linked PIN admin');
      a = await linkApi(a, p);
      await refusedAll(a, p, /your own kiosk PIN/);
      expect(await bases(p)).toEqual(['current', 'current', 'current', 'current']);
      // Reading one's own identity is not an administrative change.
      ok(await call(a)('get', `/attendance/identities?personId=${p}`), 200, (v) => v);
      // Recovery stays available: another administrator acts; the Person sets their own PIN.
      ok(await act(owner, p, 'restore'), 200, (v) => v);
      clock.advance(31_000);
      const res = await call(a)('post', '/me/attendance/pin', {
        currentPassword: TEST_PASSWORD,
        totpCode: nextCode(app, a.user.email)!,
        newPin: '582914',
      });
      expect(res.status).toBe(200);
      expect((await identityRow(p))!.pinSetMethod).toBe('SELF_SET');
    });

    it('formerly linked: unlinking does not open a way around the rule; an unrelated Person is managed normally', async () => {
      const p = await suspended();
      const r = await suspended();
      let a = await pinAdmin('Formerly linked PIN admin');
      a = await linkApi(a, p);
      await unlinkApi(a, p);
      await refusedAll(a, p, /your own kiosk PIN/);
      expect(await bases(p)).toEqual(['history', 'history', 'history', 'history']);
      for (const op of ['restore', 'unlock', 'pin'] as const) {
        expect((await act(a, r, op)).status).toBe(200);
      }
      expect(await bases(r)).toEqual([]);
    });

    it('relinked to another Person: both Persons are refused, an unrelated Person is not', async () => {
      const p = await suspended();
      const q = await suspended();
      const r = await suspended();
      let a = await pinAdmin('Relinked PIN admin');
      a = await linkApi(a, p);
      await unlinkApi(a, p);
      a = await linkApi(a, q);
      problem(await act(a, p, 'restore'), 403, 'SELF_ENTRY');
      problem(await act(a, q, 'restore'), 403, 'SELF_ENTRY');
      expect([await bases(p), await bases(q)]).toEqual([['history'], ['current']]);
      ok(await act(a, r, 'restore'), 200, (v) => v);
    });

    it('unverifiable history (a link or unlink outside the API): refused for every Person', async () => {
      const p = await suspended();
      const unrelated = await suspended();
      const a = await pinAdmin('Unverifiable PIN admin');
      await prisma.$executeRaw`UPDATE users SET person_id = ${p}::uuid WHERE id = ${a.user.id}::uuid`;
      await refusedAll(a, unrelated, /link history cannot be verified/);
      expect(new Set(await bases(unrelated))).toEqual(new Set(['unverified']));

      let c = await pinAdmin('Silently unlinked PIN admin');
      c = await linkApi(c, await person([]));
      await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${c.user.id}::uuid`;
      problem(await act(c, unrelated, 'pin'), 403, 'SELF_ENTRY');
    });

    it('an unattributable link record makes that Person’s identity unmanageable for everyone, only that Person', async () => {
      const p = await suspended();
      const other = await suspended();
      await prisma.$executeRaw`
        INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source,
          subject_type, subject_id, details)
        VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'workforce.account.linked', 'SUCCESS',
          'SEED', 'person', ${p}, ${JSON.stringify({ userId: '[REDACTED]', personId: p })}::jsonb)`;
      await refusedAll(owner, p, /link history cannot be verified/);
      ok(await act(owner, other, 'restore'), 200, (v) => v);
    });

    it('a refusal never reveals a Person the caller cannot reach; partial coverage keeps its own answer', async () => {
      // A PROGRAM (School) PIN manager whose account history is unverifiable.
      const role = await customRole(
        app,
        'School PIN manager (F2)',
        ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
        ['PROGRAM'],
      );
      const m = await scopedActor(
        app,
        'Unverified School PIN manager',
        role,
        'PROGRAM',
        programs.school,
      );
      await prisma.$executeRaw`UPDATE users SET person_id = ${await person([])}::uuid WHERE id = ${m.user.id}::uuid`;
      const shape = (res: request.Response) => {
        const b = problemDetailsSchema.parse(JSON.parse(res.text));
        return { status: res.status, code: b.code, detail: b.detail };
      };
      const elsewhere = await person([programs.hifdh]);
      expect(shape(await act(m, elsewhere, 'unlock'))).toEqual(
        shape(await act(m, randomUUID(), 'unlock')),
      );
      expect(await bases(elsewhere)).toEqual([]);
      // Both programs: the existing all-assignments refusal (403 FORBIDDEN) comes first.
      const both = await person([programs.school, programs.hifdh]);
      problem(await act(m, both, 'unlock'), 403, 'FORBIDDEN');
      expect(await bases(both)).toEqual([]);
    });

    it('a PIN issue racing an unlink is refused whichever commits first; no PIN is stored', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person([programs.school]);
        // The Person already has an employee ID (chosen at creation).
        let a = await pinAdmin(`Racing PIN admin ${i}`);
        a = await linkApi(a, p);
        const [unlinked, issued] = await Promise.all([
          lc.unlinkCall(owner, p, a.user.id),
          act(a, p, 'pin'),
        ]);
        expect(unlinked.status).toBe(200);
        problem(issued, 403, 'SELF_ENTRY');
        problem(await act(a, p, 'pin'), 403, 'SELF_ENTRY');
        expect((await identityRow(p))!.pinHash).toBeNull();
      }
    });

    it('the history is read under the access lock: a link committed while an issuance waits is seen', async () => {
      const p = await person([programs.school]);
      // The Person already has an employee ID (chosen at creation).
      const a = await pinAdmin('Lock-waiting PIN admin');
      const holder = await connect(scratch.url);
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
          ACCESS_CONTROL_LOCK_KEY.toString(),
        ]);
        const pending = act(a, p, 'pin').then((x) => x);
        let waiting = false;
        for (let i = 0; i < 400 && !waiting; i++) {
          const n = await prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          waiting = Number(n[0]?.n ?? 0) > 0;
          if (!waiting) await new Promise((r) => setTimeout(r, 10));
        }
        expect(waiting).toBe(true);
        // A recorded link (as the API writes it) commits while the issuance waits.
        await holder.query('UPDATE users SET person_id = $1::uuid WHERE id = $2::uuid', [
          p,
          a.user.id,
        ]);
        await holder.query(
          `INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source,
             subject_type, subject_id, details)
           VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'workforce.account.linked',
             'SUCCESS', 'SEED', 'person', $1, $2::jsonb)`,
          [p, JSON.stringify({ operation: 'link', userId: a.user.id, personId: p })],
        );
        await holder.query('COMMIT');
        problem(await pending, 403, 'SELF_ENTRY');
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
      expect((await identityRow(p))!.pinHash).toBeNull();
    });
  });

  // =============================================================================================
  describe('brute force and targeted lockout (AT6, AT81; P4-D5 review F15)', () => {
    it('5 failures lock a Person on that device only; the Person still identifies elsewhere', async () => {
      const [a, b] = [await enrolledKiosk(), await enrolledKiosk()];
      const id = await person([programs.school]);
      const cred = await credential(id);
      for (let i = 0; i < 5; i++)
        problem(
          await a.identify(cred.number, wrongPin(cred.pin)),
          401,
          'KIOSK_IDENTIFICATION_FAILED',
        );
      const lock = await prisma.kioskPersonDeviceLock.findUniqueOrThrow({
        where: { personId_deviceId: { personId: id, deviceId: a.deviceId } },
      });
      expect(lock.lockedUntil!.getTime() - clock.now().getTime()).toBeGreaterThan(15 * 60_000 - 50);
      problem(await a.identify(cred.number, cred.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
      // Attempts while locked do not extend the lock or accumulate.
      for (let i = 0; i < 3; i++) await a.identify(cred.number, wrongPin(cred.pin));
      const after = await prisma.kioskPersonDeviceLock.findUniqueOrThrow({
        where: { personId_deviceId: { personId: id, deviceId: a.deviceId } },
      });
      expect(after.lockedUntil!.getTime()).toBe(lock.lockedUntil!.getTime());
      expect(
        await prisma.kioskAuthAttempt.count({ where: { personId: id, outcome: 'WRONG_PIN' } }),
      ).toBe(5);
      expect((await b.identify(cred.number, cred.pin)).status).toBe(200);
      const identity = await prisma.attendanceIdentity.findUniqueOrThrow({
        where: { personId: id },
      });
      expect(identity.lockedUntil).toBeNull();
    });

    it('one tablet cannot impose a Person-wide lock; 10 failures across 3 devices can, escalating, with a notice', async () => {
      const devices: TestKiosk[] = [];
      for (let i = 0; i < 7; i++) devices.push(await enrolledKiosk());
      const id = await person([programs.school]);
      const cred = await credential(id);
      // 4 + 4 + 2 wrong (each below the per-device lock) on three devices = 10.
      for (const [dev, n] of [
        [devices[0]!, 4],
        [devices[1]!, 4],
        [devices[2]!, 2],
      ] as const) {
        for (let i = 0; i < n; i++) await dev.identify(cred.number, wrongPin(cred.pin));
      }
      const locked = await prisma.attendanceIdentity.findUniqueOrThrow({ where: { personId: id } });
      expect(locked.lockedUntil!.getTime() - clock.now().getTime()).toBeGreaterThan(
        15 * 60_000 - 50,
      );
      expect(locked.lockedUntil!.getTime() - clock.now().getTime()).toBeLessThanOrEqual(
        15 * 60_000,
      );
      problem(
        await devices[3]!.identify(cred.number, cred.pin),
        401,
        'KIOSK_IDENTIFICATION_FAILED',
      );
      const event = await prisma.kioskSecurityEvent.findFirstOrThrow({
        where: { type: 'PERSON_LOCKED', personId: id },
      });
      expect(event.notified).toBe(true);
      const notice = await prisma.notification.findFirstOrThrow({ where: { subjectId: event.id } });
      expect(notice.kind).toBe('KIOSK_PIN_LOCKOUT_NOTICE');
      // The program PIN manager receives nothing (organization-wide holders only).
      const pmPerson = (await prisma.user.findUniqueOrThrow({ where: { id: pinManager.user.id } }))
        .personId;
      expect(
        pmPerson === null ||
          (await prisma.notification.count({
            where: { subjectId: event.id, recipientPersonId: pmPerson },
          })) === 0,
      ).toBe(true);
      // Escalation: after expiry, another 10 across 3 devices lock for 30 minutes.
      clock.advance(15 * 60_000 + 1);
      // Fresh devices (the first three still hold 4, 4 and 2 consecutive failures).
      for (const [dev, n] of [
        [devices[4]!, 4],
        [devices[5]!, 4],
        [devices[6]!, 2],
      ] as const) {
        for (let i = 0; i < n; i++) await dev.identify(cred.number, wrongPin(cred.pin));
      }
      const again = await prisma.attendanceIdentity.findUniqueOrThrow({ where: { personId: id } });
      // Doubled (the test clock moves 1 ms per attempt).
      expect(again.lockedUntil!.getTime() - clock.now().getTime()).toBeGreaterThan(
        30 * 60_000 - 50,
      );
      expect(again.lockedUntil!.getTime() - clock.now().getTime()).toBeLessThanOrEqual(30 * 60_000);
      // Manual unlock (with a reason) clears it.
      await freshOwner();
      ok(
        await call(owner)('post', `/attendance/identities/${id}/unlock`, {
          reason: 'Verified identity',
        }),
        200,
        (v) => v,
      );
      expect((await devices[2]!.identify(cred.number, cred.pin)).status).toBe(200);
    });

    it('20 failures in 10 minutes throttle a device to one attempt per 10 seconds, with a notice', async () => {
      const k = await enrolledKiosk();
      for (let i = 0; i < 20; i++) await k.identify(`7${String(i).padStart(4, '0')}`, '135790');
      problem(await k.identify('70000', '135790'), 429, 'KIOSK_THROTTLED');
      clock.advance(10_001);
      problem(await k.identify('70000', '135790'), 401, 'KIOSK_IDENTIFICATION_FAILED');
      problem(await k.identify('70000', '135790'), 429, 'KIOSK_THROTTLED');
      expect(
        await prisma.kioskSecurityEvent.count({
          where: { type: 'DEVICE_THROTTLED', deviceId: k.deviceId },
        }),
      ).toBe(1);
      await freshOwner();
    });

    it('a second device lock of a Person in a day raises a repeated-lock notice', async () => {
      const [a, b] = [await enrolledKiosk(), await enrolledKiosk()];
      const id = await person([programs.school]);
      const cred = await credential(id);
      for (const dev of [a, b])
        for (let i = 0; i < 5; i++) await dev.identify(cred.number, wrongPin(cred.pin));
      const events = await prisma.kioskSecurityEvent.findMany({
        where: { personId: id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(events.map((e) => e.type)).toEqual([
        'PERSON_DEVICE_LOCKED',
        'PERSON_DEVICE_LOCKED',
        'PERSON_REPEATED_DEVICE_LOCKS',
      ]);
      expect(events[2]!.notified).toBe(true);
    });

    it('the lock state survives an application restart (database-backed)', async () => {
      const k = await enrolledKiosk();
      const id = await person([programs.school]);
      const cred = await credential(id);
      for (let i = 0; i < 5; i++) await k.identify(cred.number, wrongPin(cred.pin));
      const second = await startApp(
        testConfig({ DATABASE_URL: scratch.url, RATE_LIMIT_MAX: '100000', TRUST_PROXY_HOPS: '1' }),
        { clock },
      );
      try {
        const k2 = new TestKiosk(second, k.deviceId, k.key, k.credentialVersion);
        problem(await k2.identify(cred.number, cred.pin), 401, 'KIOSK_IDENTIFICATION_FAILED');
        // The attempt after the restart is refused by the stored lock, without verification.
        // (Counted, not ordered: it can share the last wrong attempt's millisecond.)
        expect(
          await prisma.kioskAuthAttempt.count({
            where: { personId: id, outcome: 'LOCKED_DEVICE' },
          }),
        ).toBe(1);
        expect(
          await prisma.kioskAuthAttempt.count({ where: { personId: id, outcome: 'WRONG_PIN' } }),
        ).toBe(5);
      } finally {
        await second.close();
      }
    });
  });

  // =============================================================================================
  describe('network flagging and device health (AT46, AT47 flag portion)', () => {
    it('flags requests from outside the location allowlist (never refuses), with a notice', async () => {
      const k = await enrolledKiosk(['CLOCK'], otherLocationId);
      ok(
        await call(owner)('put', `/attendance/kiosk-networks/${otherLocationId}`, {
          cidrs: ['192.0.2.0/24'],
        }),
        200,
        (v) => v,
      );
      // Everything above came from 198.51.100.x (outside): flagged, accepted.
      const nonce = await k.nonce();
      const res = await k.call(
        'post',
        KIOSK_ROUTES.heartbeat,
        { appVersion: '1', clientTime: clock.now().toISOString() },
        { nonce, headers: { 'x-forwarded-for': '198.51.100.5' } },
      );
      expect(res.status).toBe(200);
      const events = await prisma.kioskSecurityEvent.findMany({
        where: { type: 'NETWORK_UNEXPECTED', deviceId: k.deviceId },
      });
      expect(events.length).toBe(1); // deduplicated per device per hour
      // From inside the allowlist: no new event. A spoofed left entry is ignored (nearest proxy only).
      const nonce2 = await k.nonce();
      await k.call(
        'post',
        KIOSK_ROUTES.heartbeat,
        { appVersion: '1', clientTime: clock.now().toISOString() },
        { nonce: nonce2, headers: { 'x-forwarded-for': '198.51.100.5, 192.0.2.10' } },
      );
      expect(
        await prisma.kioskSecurityEvent.count({
          where: { type: 'NETWORK_UNEXPECTED', deviceId: k.deviceId },
        }),
      ).toBe(1);
      // A security event never writes attendance evidence (Batch 4.3A: heartbeats capture nothing).
      expect(await prisma.attendanceEvent.count({ where: { deviceId: k.deviceId } })).toBe(0);
    });

    it('heartbeats record app version and skew (diagnostic only); the list shows health', async () => {
      const k = await enrolledKiosk();
      const res = await k.heartbeat(
        '2.3.4',
        new Date(clock.now().getTime() + 90_000).toISOString(),
      );
      expect(res.status).toBe(200);
      const list = ok(await call(owner)('get', `/attendance/kiosks`), 200, (v) =>
        kioskDeviceListResponseSchema.parse(v),
      );
      const mine = list.items.find((i) => i.id === k.deviceId)!;
      expect(mine).toMatchObject({ appVersion: '2.3.4', clockSkewMs: 90_000, health: 'ONLINE' });
      expect(list.offlineAfterMinutes).toBe(30);
      clock.advance(31 * 60_000);
      await freshOwner();
      const later = ok(await call(owner)('get', `/attendance/kiosks/${k.deviceId}`), 200, (v) =>
        kioskDeviceSchema.parse(v),
      );
      expect(later.health).toBe('STALE');
      expect(JSON.stringify(later)).not.toMatch(/publicKey|public_key|codeHash/);
    });
  });

  // =============================================================================================
  describe('database integrity (DEVICE audit actor, append-only logs, invariants)', () => {
    it('enforces DEVICE actor references and keeps the existing actor shapes', async () => {
      const k = await enrolledKiosk();
      await expect(
        prisma.$executeRaw`INSERT INTO audit_events (id, occurred_at, actor_type, actor_device_id, action, outcome, source)
          VALUES (${randomUUID()}::uuid, now(), 'DEVICE', ${randomUUID()}::uuid, 'x.y', 'SUCCESS', 'API')`,
      ).rejects.toThrow(/foreign key/);
      await expect(
        prisma.$executeRaw`INSERT INTO audit_events (id, occurred_at, actor_type, actor_device_id, actor_user_id, action, outcome, source)
          VALUES (${randomUUID()}::uuid, now(), 'DEVICE', ${k.deviceId}::uuid, ${owner.user.id}::uuid, 'x.y', 'SUCCESS', 'API')`,
      ).rejects.toThrow(/actor_check/);
      await prisma.$executeRaw`INSERT INTO audit_events (id, occurred_at, actor_type, actor_device_id, action, outcome, source)
        VALUES (${randomUUID()}::uuid, now(), 'DEVICE', ${k.deviceId}::uuid, 'test.device', 'SUCCESS', 'API')`;
      await expect(
        prisma.$executeRaw`INSERT INTO audit_events (id, occurred_at, actor_type, actor_user_id, actor_device_id, action, outcome, source)
          VALUES (${randomUUID()}::uuid, now(), 'USER', ${owner.user.id}::uuid, ${k.deviceId}::uuid, 'x.y', 'SUCCESS', 'API')`,
      ).rejects.toThrow(/actor_check/);
      await expect(
        prisma.$executeRaw`UPDATE audit_events SET action = 'x.z' WHERE action = 'test.device'`,
      ).rejects.toThrow();
    });

    it('builds kiosk notices with the reader’s current authority and age protection (4.2-Q2, AT42)', async () => {
      // An ORGANIZATION-wide PIN manager without `kiosks.manage` or `workforce.read_minors`.
      const orgPinRole = await customRole(
        app,
        'Organization PIN manager',
        ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
        ['ORGANIZATION'],
      );
      const pinUser = await createTestUser(app, { displayName: 'Synthetic org PIN manager' });
      const pinPerson = await person([]);
      await fixtureLink(prisma, pinUser.id, pinPerson);
      await grantRole(app, pinUser.id, 'EMPLOYEE');
      const grantId = await grantRole(app, pinUser.id, { id: orgPinRole }, 'ORGANIZATION');
      const orgPins: Actor = { user: pinUser, session: await signIn(app, pinUser) };
      const ownerPerson = (await prisma.user.findUniqueOrThrow({ where: { id: owner.user.id } }))
        .personId as string;
      const k = await enrolledKiosk();
      const deviceName = (await prisma.kioskDevice.findUniqueOrThrow({ where: { id: k.deviceId } }))
        .name;
      const at = clock.now();
      const event = async (type: string, personId: string | null, deviceId: string | null) => {
        const id = randomUUID();
        await prisma.$executeRaw`INSERT INTO kiosk_security_events (id, occurred_at, type, device_id, person_id, details)
          VALUES (${id}::uuid, ${at}::timestamptz, ${type}::kiosk_security_event_type,
                  ${deviceId}::uuid, ${personId}::uuid, '{}')`;
        return id;
      };
      const notify = async (eventId: string, kind: string, recipient: string) => {
        await prisma.$executeRaw`INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type, subject_id, created_at)
          VALUES (${randomUUID()}::uuid, ${recipient}::uuid, 'DELIVERABLE', ${kind}::notification_kind,
                  'KIOSK_SECURITY_EVENT', ${eventId}::uuid, ${at}::timestamptz)`;
      };
      const minorLock = await event('PERSON_DEVICE_LOCKED', P.minor, k.deviceId);
      const adultLock = await event('PERSON_LOCKED', P.timed, null);
      const deviceEvent = await event('DEVICE_THROTTLED', null, k.deviceId);
      for (const recipient of [ownerPerson, pinPerson]) {
        await notify(minorLock, 'KIOSK_PIN_LOCKOUT_NOTICE', recipient);
        await notify(adultLock, 'KIOSK_PIN_LOCKOUT_NOTICE', recipient);
        await notify(deviceEvent, 'KIOSK_SECURITY_NOTICE', recipient);
      }
      type Item = {
        kind: string;
        detailsWithheld: boolean;
        security: {
          eventType: string;
          deviceName: string | null;
          personName: string | null;
        } | null;
      };
      const notices = async (actor: Actor) => {
        const items = ok(
          await call(actor)('get', '/me/notifications?unread=true'),
          200,
          (v) => (v as { items: Item[] }).items,
        );
        const pick = (eventType: string, kind: string) =>
          items.filter((n) => n.kind === kind && (n.security?.eventType ?? null) === eventType);
        return { items, pick };
      };
      const minorName = await prisma.person.findUniqueOrThrow({ where: { id: P.minor } });

      // The Owner (all authority, including minors): everything, with names.
      const o = await notices(owner);
      const oMinor = o.pick('PERSON_DEVICE_LOCKED', 'KIOSK_PIN_LOCKOUT_NOTICE');
      expect(oMinor.length).toBeGreaterThan(0);
      expect(oMinor[0]!.security!.personName).toContain(minorName.legalFamilyName);
      expect(oMinor[0]!.security!.deviceName).toBe(deviceName);
      expect(o.pick('DEVICE_THROTTLED', 'KIOSK_SECURITY_NOTICE')[0]!.security!.deviceName).toBe(
        deviceName,
      );

      // The organization PIN manager: lockout notices, but no minor's name and no device name;
      // device notices are withheld (no `kiosks.manage`).
      const p = await notices(orgPins);
      const pMinor = p.pick('PERSON_DEVICE_LOCKED', 'KIOSK_PIN_LOCKOUT_NOTICE');
      expect(pMinor).toHaveLength(1);
      expect(pMinor[0]!.detailsWithheld).toBe(false);
      expect(pMinor[0]!.security).toMatchObject({ personName: null, deviceName: null });
      const pAdult = p.pick('PERSON_LOCKED', 'KIOSK_PIN_LOCKOUT_NOTICE');
      expect(pAdult).toHaveLength(1);
      expect(pAdult[0]!.security!.personName).not.toBeNull();
      const withheld = p.items.filter((n) => n.kind === 'KIOSK_SECURITY_NOTICE');
      expect(withheld).toHaveLength(1);
      expect(withheld[0]).toMatchObject({ detailsWithheld: true, security: null });
      expect(JSON.stringify(p.items)).not.toContain(deviceName);
      expect(JSON.stringify(p.items)).not.toContain(minorName.legalFamilyName);

      // Authority is applied at read time: after the grant is revoked, every notice is withheld.
      await prisma.userRoleGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      const after = await notices(orgPins);
      const kioskItems = after.items.filter((n) => n.kind.startsWith('KIOSK_'));
      expect(kioskItems).toHaveLength(3);
      for (const n of kioskItems)
        expect(n).toMatchObject({ detailsWithheld: true, security: null });
    });

    it('caps refused-request logging per device and records the spike once (review M1)', async () => {
      const k = await enrolledKiosk();
      const forged = new TestKiosk(app, k.deviceId, await newKioskKey(), 1);
      for (let i = 0; i < 25; i++) {
        problem(await forged.nonceResponse(), 401, 'DEVICE_NOT_REGISTERED');
      }
      expect(
        await prisma.kioskAuthAttempt.count({
          where: { deviceId: k.deviceId, outcome: 'DEVICE_REFUSED' },
        }),
      ).toBe(10);
      expect(
        await prisma.kioskSecurityEvent.count({
          where: { deviceId: k.deviceId, type: 'DEVICE_REFUSAL_SPIKE' },
        }),
      ).toBe(1);
      // A separate type: the genuine PIN-failure throttle alert is never masked by a flood.
      expect(
        await prisma.kioskSecurityEvent.count({
          where: { deviceId: k.deviceId, type: 'DEVICE_THROTTLED' },
        }),
      ).toBe(0);
      // The genuine device is unaffected.
      expect((await k.nonceResponse()).status).toBe(200);
    });

    it('keeps the security log append-only (90-day deletion only) and security events immutable', async () => {
      expect(await prisma.kioskSecurityEvent.count()).toBeGreaterThan(0);
      expect(await prisma.kioskAuthAttempt.count()).toBeGreaterThan(0);
      await expect(
        prisma.$executeRaw`UPDATE kiosk_auth_attempts SET outcome = 'SUCCESS'`,
      ).rejects.toThrow(/append-only/);
      await expect(prisma.$executeRaw`DELETE FROM kiosk_auth_attempts`).rejects.toThrow(/90 days/);
      await expect(
        prisma.$executeRaw`UPDATE kiosk_security_events SET notified = false`,
      ).rejects.toThrow(/append-only/);
      await expect(prisma.$executeRaw`DELETE FROM kiosk_security_events`).rejects.toThrow(
        /append-only/,
      );
      await expect(
        prisma.$executeRaw`UPDATE attendance_identities SET pin_version = 0`,
      ).rejects.toThrow(/never decreases/);
      await expect(
        prisma.$executeRaw`UPDATE kiosk_interaction_tokens SET actions_remaining = 3`,
      ).rejects.toThrow(/consumed/);
      await expect(
        prisma.$executeRaw`UPDATE kiosk_devices SET network_mode = 'REFUSE'`,
      ).rejects.toThrow();
    });

    it('leaves the invariant view empty', async () => {
      const rows = await prisma.$queryRaw<unknown[]>`SELECT * FROM attendance_invariant_violations`;
      expect(rows).toEqual([]);
    });
  });
});
