import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  attendanceIdentitySchema,
  type AttendancePolicyRules,
  createKioskDeviceResponseSchema,
  issueCustomPinResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
  problemDetailsSchema,
  trivialPinReason,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { canonicalJson } from '../src/common/idempotency/idempotency.js';
import { deviceLockMs, LOCKOUT } from '../src/kiosk/kiosk-identify.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, fixtureLink, scopedActor } from './support/scoped-world.js';
import { addDays, workClient } from './support/work.js';

/**
 * Owner-managed custom kiosk PINs (Owner decision 2026-12-30): 4- to 6-digit PINs chosen by an
 * Owner, alongside the unchanged random six-digit PINs; escalating device locks for short PINs
 * (KIOSK-SECURITY §4.4a). Synthetic people, devices and PINs only, in a scratch database.
 */
describe('custom kiosk PINs (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  const logs = new LogCapture();
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let orgPinAdmin: Actor; // attendance.manage_pins organization-wide, not an Owner
  let programPinManager: Actor; // attendance.manage_pins for one program
  let reader: Actor; // no PIN permission
  let locationId: string;
  let programId: string;
  let position: string;
  let ownerPerson: string;
  const START = '2027-06-01';
  const d = (n: number) => addDays(START, n);
  /** Every PIN this suite sets, to prove none reaches logs, audit or idempotency records. */
  const used = new Set<string>();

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

  const timedRules = {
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
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  async function freshSessions(): Promise<void> {
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    orgPinAdmin = { user: orgPinAdmin.user, session: await signIn(app, orgPinAdmin.user) };
    programPinManager = {
      user: programPinManager.user,
      session: await signIn(app, programPinManager.user),
    };
  }

  async function person(): Promise<{ id: string; number: string }> {
    const id = await w.person(owner, 'KNOWN_ADULT');
    const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
    await w.assignment(owner, eng.id, { positionId: position, programId, startDate: d(-60) });
    const identity = ok(
      await call(owner)('get', `/attendance/identities?personId=${id}`),
      200,
      (v) => attendanceIdentitySchema.parse(v),
    );
    return { id, number: identity.attendanceNumber as string };
  }

  /** A non-trivial synthetic PIN of `digits` length for this employee ID, leading zero first. */
  function pinFor(number: string, digits: 4 | 5 | 6, leadingZero = true): string {
    for (let n = 0; ; n++) {
      const candidate = (
        (leadingZero ? '0' : '9') + String(4_829_137 + n * 7_919).slice(0, digits - 1)
      ).slice(0, digits);
      if (!trivialPinReason(candidate, number) && !used.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
  }

  function issueCustom(
    actor: Actor,
    personId: string,
    pin: string,
    opts: { confirmation?: string; reason?: string; key?: string } = {},
  ) {
    return call(actor)(
      'post',
      `/attendance/identities/${personId}/pin`,
      {
        reason: opts.reason ?? 'Synthetic custom PIN',
        customPin: pin,
        customPinConfirmation: opts.confirmation ?? pin,
      },
      opts.key ?? randomUUID(),
    );
  }

  async function issueGenerated(actor: Actor, personId: string): Promise<string> {
    const issued = ok(
      await call(actor)(
        'post',
        `/attendance/identities/${personId}/pin`,
        { reason: 'Synthetic' },
        randomUUID(),
      ),
      200,
      (v) => issuePinResponseSchema.parse(v),
    );
    used.add(issued.pin);
    return issued.pin;
  }

  async function enrolledKiosk(): Promise<TestKiosk> {
    const created = ok(
      await call(owner)(
        'post',
        '/attendance/kiosks',
        {
          name: `Synthetic kiosk ${w.letters()}${randomUUID().slice(0, 4)}`,
          workLocationId: locationId,
          permittedActions: ['CLOCK', 'BREAK'],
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

  const identified = (res: request.Response) =>
    ok(res, 200, (v) => kioskIdentifyResponseSchema.parse(v));
  const refused = (res: request.Response) => problem(res, 401, 'KIOSK_IDENTIFICATION_FAILED');
  const wrongFor = (pin: string) => (pin === '135790' ? '246801' : '135790');

  async function identity(personId: string) {
    return prisma.attendanceIdentity.findUniqueOrThrow({ where: { personId } });
  }

  async function deviceLock(personId: string, deviceId: string) {
    return prisma.kioskPersonDeviceLock.findUniqueOrThrow({
      where: { personId_deviceId: { personId, deviceId } },
    });
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('kiosk_custom_pin');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOG_LEVEL: 'debug',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock, logDestination: logs },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    reader = await actorWith(app, ['EMPLOYEE'], 'Synthetic Reader');
    orgPinAdmin = await actorWithPermissions(
      app,
      ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
      'Synthetic organization PIN administrator',
    );
    locationId = await w.location(owner);
    programId = await w.program(owner, `School ${w.letters()}`);
    position = await w.position(owner, `Synthetic role ${w.letters()}`);
    const pinRole = await customRole(
      app,
      'Program PIN manager',
      ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    programPinManager = await scopedActor(
      app,
      'Synthetic PIN manager',
      pinRole,
      'PROGRAM',
      programId,
    );
    const policy = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Synthetic TIMED ${w.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode: 'TIMED', rules: timedRules, effectiveFrom: d(1) },
      },
      randomUUID(),
    );
    expect(policy.status).toBe(201);
    const binding = await call(owner)(
      'post',
      '/attendance/policy-bindings',
      {
        policyId: (policy.body as { id: string }).id,
        level: 'ORGANIZATION',
        effectiveFrom: d(1),
        reason: 'Synthetic',
      },
      randomUUID(),
    );
    expect(binding.status).toBe(201);
    ownerPerson = (await person()).id;
    await fixtureLink(prisma, owner.user.id, ownerPerson);
    clock.advance(2 * 86_400_000);
    await freshSessions();
    reader = { user: reader.user, session: await signIn(app, reader.user) };
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('issuance and kiosk authentication', () => {
    it('an Owner sets 4-, 5- and 6-digit PINs (leading zeros kept); each works at the kiosk; never echoed', async () => {
      const kiosk = await enrolledKiosk();
      for (const digits of [4, 5, 6] as const) {
        const p = await person();
        const pin = pinFor(p.number, digits);
        expect(pin.startsWith('0')).toBe(true);
        const res = ok(await issueCustom(owner, p.id, pin), 200, (v) =>
          issueCustomPinResponseSchema.parse(v),
        );
        expect(res.pin).toBeNull();
        expect(res.custom).toBe(true);
        expect(res.identity.pinSet).toBe(true);
        expect(res.identity.pinSetMethod).toBe('ADMIN_ISSUED');
        expect(JSON.stringify(res)).not.toContain(pin);
        const row = await identity(p.id);
        expect(row.pinHash).toMatch(/^\$argon2id\$/);
        expect(row.pinVersion).toBe(1);
        const who = identified(await kiosk.identify(p.number, pin));
        expect(who.actions.length).toBeGreaterThan(0);
        // Without the leading zero it is a different PIN: wrong at 5-6 digits, invalid at 3.
        if (digits > 4) refused(await kiosk.identify(p.number, pin.slice(1)));
        else problem(await kiosk.identify(p.number, pin.slice(1)), 400, 'VALIDATION_FAILED');
      }
    });

    it('a random PIN is still six digits, shown once, and replaceable by a custom PIN and back', async () => {
      const kiosk = await enrolledKiosk();
      const p = await person();
      const generated = await issueGenerated(owner, p.id);
      expect(generated).toMatch(/^[0-9]{6}$/);
      identified(await kiosk.identify(p.number, generated));
      // Replacement: no identity recreated, the employee ID unchanged, the old PIN refused at once.
      const before = await identity(p.id);
      const custom = pinFor(p.number, 4);
      ok(
        await issueCustom(owner, p.id, custom, { reason: 'Replaced by the Owner' }),
        200,
        (v) => v,
      );
      const after = await identity(p.id);
      expect(after.attendanceNumber).toBe(before.attendanceNumber);
      expect(after.pinVersion).toBe(before.pinVersion + 1);
      refused(await kiosk.identify(p.number, generated));
      identified(await kiosk.identify(p.number, custom));
      // Back to a random PIN: the custom one stops working.
      const again = await issueGenerated(owner, p.id);
      refused(await kiosk.identify(p.number, custom));
      identified(await kiosk.identify(p.number, again));
      // A replacement ends an open kiosk interaction token (AT51 behaviour is unchanged).
      expect(await prisma.kioskInteractionToken.count({ where: { personId: p.id } })).toBe(1);
      ok(await issueCustom(owner, p.id, pinFor(p.number, 5)), 200, (v) => v);
      expect(await prisma.kioskInteractionToken.count({ where: { personId: p.id } })).toBe(0);
    });

    it('existing six-digit PINs (any issuance method) keep working unchanged', async () => {
      const kiosk = await enrolledKiosk();
      const p = await person();
      // A PIN stored the way the previous release stored it: same hash input, same verification.
      const generated = await issueGenerated(orgPinAdmin, p.id);
      identified(await kiosk.identify(p.number, generated));
      refused(await kiosk.identify(p.number, generated.slice(0, 4)));
      refused(await kiosk.identify(p.number, generated.slice(0, 5)));
    });

    it('the kiosk refuses PINs that are not 4 to 6 digits before any check', async () => {
      const kiosk = await enrolledKiosk();
      const p = await person();
      await issueGenerated(owner, p.id);
      const attempts = await prisma.kioskAuthAttempt.count();
      for (const pin of ['', '123', '0482913', '04a2', ' 0482', '04 82']) {
        problem(await kiosk.identify(p.number, pin), 400, 'VALIDATION_FAILED');
      }
      expect(await prisma.kioskAuthAttempt.count()).toBe(attempts);
    });
  });

  // =============================================================================================
  describe('validation', () => {
    it('refuses mismatches, bad lengths, non-digits, trivial PINs and a reason carrying the PIN; nothing changes', async () => {
      const p = await person();
      await issueGenerated(owner, p.id);
      const before = await identity(p.id);
      const pin = pinFor(p.number, 4);
      const bad: [Record<string, unknown>, string][] = [
        [{ customPin: pin, customPinConfirmation: pinFor(p.number, 4) }, 'customPinConfirmation'],
        [{ customPin: pin }, 'customPinConfirmation'],
        [{ customPinConfirmation: pin }, 'customPin'],
        [{ customPin: '048', customPinConfirmation: '048' }, 'customPin'],
        [{ customPin: '0482913', customPinConfirmation: '0482913' }, 'customPin'],
        [{ customPin: '04a2', customPinConfirmation: '04a2' }, 'customPin'],
        [{ customPin: 4829, customPinConfirmation: 4829 }, 'customPin'],
        [{ customPin: '1234', customPinConfirmation: '1234' }, 'customPin'],
        [{ customPin: '0000', customPinConfirmation: '0000' }, 'customPin'],
        [{ customPin: '98765', customPinConfirmation: '98765' }, 'customPin'],
        [
          { customPin: p.number.slice(0, 4), customPinConfirmation: p.number.slice(0, 4) },
          'customPin',
        ],
        [{ customPin: pin, customPinConfirmation: pin, reason: `New PIN ${pin}` }, 'reason'],
      ];
      for (const [extra, path] of bad) {
        const res = await call(owner)(
          'post',
          `/attendance/identities/${p.id}/pin`,
          { reason: 'Synthetic', ...extra },
          randomUUID(),
        );
        const body = problem(res, 400, 'VALIDATION_FAILED');
        expect(body.errors?.map((e) => e.path)).toContain(path);
        // Random identifiers in the response (the instance path) may contain any digit group.
        const text = res.text.replace(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
          '<uuid>',
        );
        for (const v of Object.values(extra)) {
          if (typeof v === 'string' && /^[0-9]{4,}$/.test(v)) expect(text).not.toContain(v);
        }
      }
      const after = await identity(p.id);
      expect(after.pinVersion).toBe(before.pinVersion);
      expect(after.pinHash).toBe(before.pinHash);
    });
  });

  // =============================================================================================
  describe('authorization (Owner only for custom PINs)', () => {
    it('organization-wide and program PIN authority still issue random PINs but never custom ones (audited)', async () => {
      const p = await person();
      await issueGenerated(owner, p.id);
      const before = await identity(p.id);
      for (const actor of [orgPinAdmin, programPinManager]) {
        const pin = pinFor(p.number, 6);
        const res = await issueCustom(actor, p.id, pin);
        problem(res, 403, 'FORBIDDEN');
        expect(res.text).not.toContain(pin);
        // Random issuance is unchanged for them.
        await issueGenerated(actor, p.id);
      }
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', subjectId: p.id },
      });
      expect(
        denied.filter(
          (e) => (e.details as { where?: string } | null)?.where === 'custom_kiosk_pin',
        ),
      ).toHaveLength(2);
      expect((await identity(p.id)).pinVersion).toBe(before.pinVersion + 2);
    });

    it('no PIN permission, no session, and the Owner’s own Person are refused; nothing changes', async () => {
      const p = await person();
      const before = await identity(p.id);
      problem(await issueCustom(reader, p.id, pinFor(p.number, 4)), 403, 'FORBIDDEN');
      const anonymous = await request(httpServer(app))
        .post(`/api/v1/attendance/identities/${p.id}/pin`)
        .set('idempotency-key', randomUUID())
        .send({ reason: 'x', customPin: '0482', customPinConfirmation: '0482' });
      expect(anonymous.status).toBe(401);
      expect((await identity(p.id)).pinVersion).toBe(before.pinVersion);
      const own = await identity(ownerPerson);
      problem(
        await issueCustom(owner, ownerPerson, pinFor(own.attendanceNumber, 4)),
        403,
        'SELF_ENTRY',
      );
      expect((await identity(ownerPerson)).pinVersion).toBe(own.pinVersion);
    });

    it('self-set PINs stay six digits (a 4-digit PIN is refused by the contract)', async () => {
      const res = await call(owner)('post', '/me/attendance/pin', {
        currentPassword: 'not-checked',
        totpCode: '123456',
        newPin: '0482',
      });
      const body = problem(res, 400, 'VALIDATION_FAILED');
      expect(body.errors?.map((e) => e.path)).toContain('newPin');
      expect(res.text).not.toContain('0482');
    });
  });

  // =============================================================================================
  describe('secrecy: idempotency, audit and logs', () => {
    it('a replay is refused; the stored request hash is keyed (no offline guessing); audit says CUSTOM only', async () => {
      const p = await person();
      const pin = pinFor(p.number, 4);
      const key = randomUUID();
      const scope = `POST /attendance/identities/${p.id}/pin`;
      const body = { reason: 'Synthetic custom PIN', customPin: pin, customPinConfirmation: pin };
      ok(await issueCustom(owner, p.id, pin, { key }), 200, (v) => v);
      problem(await issueCustom(owner, p.id, pin, { key }), 409, 'REPLAY_NOT_ALLOWED');
      const other = pinFor(p.number, 4);
      problem(await issueCustom(owner, p.id, other, { key }), 409, 'CONFLICT');
      const stored = await prisma.idempotencyKey.findMany({ where: { key } });
      expect(stored).toHaveLength(1);
      const hash = Buffer.from(stored[0]!.requestHash);
      // Not the plain hash of the body (which a database reader could brute-force in 10^4 tries).
      for (let n = 0; n < 10_000; n++) {
        const guess = String(n).padStart(4, '0');
        const plain = createHash('sha256')
          .update(
            `${scope}\n${canonicalJson({ ...body, customPin: guess, customPinConfirmation: guess })}`,
          )
          .digest();
        expect(plain.equals(hash)).toBe(false);
      }
      expect(JSON.stringify(stored)).not.toContain(pin);
      const audit = await prisma.auditEvent.findMany({
        where: { action: 'attendance.pin.issued', subjectId: p.id },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]!.details).toEqual({ issuance: 'CUSTOM' });
      const generated = await issueGenerated(owner, p.id);
      const both = await prisma.auditEvent.findMany({
        where: { action: 'attendance.pin.issued', subjectId: p.id },
        orderBy: { occurredAt: 'asc' },
      });
      // Same manual-clock instant: compare as a set.
      expect(both.map((e) => (e.details as { issuance: string }).issuance).sort()).toEqual([
        'CUSTOM',
        'GENERATED',
      ]);
      expect(JSON.stringify(both)).not.toContain(pin);
      expect(JSON.stringify(both)).not.toContain(generated);
    });

    it('no PIN this suite set appears in logs, audit events, idempotency records or security logs', async () => {
      const text = [
        logs.text(),
        JSON.stringify(await prisma.auditEvent.findMany()),
        JSON.stringify(await prisma.idempotencyKey.findMany()),
        JSON.stringify(await prisma.kioskSecurityEvent.findMany()),
        JSON.stringify(
          await prisma.kioskAuthAttempt.findMany({ select: { numberHmac: false, outcome: true } }),
        ),
      ]
        .join('\n')
        // Random identifiers and measured request durations can contain any digit group by
        // chance ("…-0483-…", "durationMs":12.0483); neither can carry a PIN. Nothing else is
        // masked (review A6).
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
        .replace(/"durationMs":[0-9]+\.[0-9]+/g, '"durationMs":<n>');
      expect(logs.raw.length).toBeGreaterThan(0);
      for (const pin of used) {
        // Bounded by non-digits, so a PIN inside a longer number (an ID, a timestamp) is not a hit.
        expect(text).not.toMatch(new RegExp(`(?<![0-9])${pin}(?![0-9])`));
      }
    });
  });

  // =============================================================================================
  describe('brute force with short PINs (KIOSK-SECURITY §4.4a)', () => {
    it('repeated locks of a Person on one device escalate 15 min → 30 min → 1 h; a success does not reset it', async () => {
      await freshSessions();
      const kiosk = await enrolledKiosk();
      const p = await person();
      const pin = pinFor(p.number, 4);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      const lockFor = async (minutes: number) => {
        for (let i = 0; i < LOCKOUT.deviceFailures; i++)
          refused(await kiosk.identify(p.number, wrongFor(pin).slice(0, 4)));
        const lock = await deviceLock(p.id, kiosk.deviceId);
        const left = lock.lockedUntil!.getTime() - clock.now().getTime();
        expect(left).toBeGreaterThan(minutes * 60_000 - 50);
        expect(left).toBeLessThanOrEqual(minutes * 60_000);
        // The right PIN is refused while locked.
        refused(await kiosk.identify(p.number, pin));
        clock.advance(left + 1);
      };
      await lockFor(15);
      await lockFor(30);
      await lockFor(60);
      // The right PIN after the lock (review F2): the escalation continues.
      identified(await kiosk.identify(p.number, pin));
      await lockFor(120);
      const events = await prisma.kioskSecurityEvent.findMany({
        where: { type: 'PERSON_DEVICE_LOCKED', personId: p.id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(events.map((e) => (e.details as { minutes: number }).minutes)).toEqual([
        15, 30, 60, 120,
      ]);
      // A repeated-lock notice is raised (unchanged, P4-D5).
      expect(
        await prisma.kioskSecurityEvent.count({
          where: { type: 'PERSON_REPEATED_DEVICE_LOCKS', personId: p.id },
        }),
      ).toBeGreaterThan(0);
    });

    it('changing networks does not reset the counts; an administrator unlock resets the escalation', async () => {
      await freshSessions();
      const kiosk = await enrolledKiosk();
      const p = await person();
      const pin = pinFor(p.number, 5);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      let ip = 10;
      const burst = async () => {
        for (let i = 0; i < LOCKOUT.deviceFailures; i++)
          refused(
            await kiosk.identify(p.number, '13579', {
              headers: { 'x-forwarded-for': `203.0.113.${ip++}` },
            }),
          );
        return deviceLock(p.id, kiosk.deviceId);
      };
      const first = await burst();
      expect(first.lockedUntil!.getTime() - clock.now().getTime()).toBeLessThanOrEqual(15 * 60_000);
      // From yet another network while locked: still refused, the lock is not extended.
      refused(
        await kiosk.identify(p.number, pin, { headers: { 'x-forwarded-for': '192.0.2.77' } }),
      );
      clock.advance(15 * 60_000 + 1);
      const second = await burst();
      expect(second.lockedUntil!.getTime() - clock.now().getTime()).toBeGreaterThan(
        30 * 60_000 - 50,
      );
      await freshSessions();
      clock.advance(1); // an unlock happens after the lock it clears
      ok(
        await call(owner)('post', `/attendance/identities/${p.id}/unlock`, {
          reason: 'Verified identity',
        }),
        200,
        (v) => v,
      );
      const third = await burst();
      expect(third.lockedUntil!.getTime() - clock.now().getTime()).toBeLessThanOrEqual(15 * 60_000);
    });

    it('a second device does not escape the Person-wide limit (10 across 3 devices still locks)', async () => {
      await freshSessions();
      const devices = [await enrolledKiosk(), await enrolledKiosk(), await enrolledKiosk()];
      const p = await person();
      const pin = pinFor(p.number, 4);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      for (const [dev, n] of [
        [devices[0]!, 4],
        [devices[1]!, 4],
        [devices[2]!, 2],
      ] as const) {
        for (let i = 0; i < n; i++) refused(await dev.identify(p.number, '9753'));
      }
      expect((await identity(p.id)).lockedUntil).not.toBeNull();
      refused(await (await enrolledKiosk()).identify(p.number, pin));
    });

    it('a Person-wide lock does not restart a device escalation (review F1)', async () => {
      await freshSessions();
      const [a, b, c] = [await enrolledKiosk(), await enrolledKiosk(), await enrolledKiosk()];
      const p = await person();
      const pin = pinFor(p.number, 4);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      const burst = async () => {
        for (let i = 0; i < LOCKOUT.deviceFailures; i++)
          refused(await a.identify(p.number, '9753'));
        const lock = await deviceLock(p.id, a.deviceId);
        return lock.lockedUntil!.getTime() - clock.now().getTime();
      };
      expect(await burst()).toBeLessThanOrEqual(15 * 60_000);
      clock.advance(15 * 60_000 + 1);
      expect(await burst()).toBeGreaterThan(30 * 60_000 - 50);
      // Two more devices: 12 wrong PINs on 3 devices impose a Person-wide lock.
      refused(await b.identify(p.number, '9753'));
      refused(await c.identify(p.number, '9753'));
      const personLock = await identity(p.id);
      expect(personLock.lockedUntil).not.toBeNull();
      clock.advance(30 * 60_000 + 1);
      expect((await identity(p.id)).lockedUntil!.getTime()).toBeLessThan(clock.now().getTime());
      // Device A continues at 1 hour, not 15 minutes.
      const third = await burst();
      expect(third).toBeGreaterThan(60 * 60_000 - 50);
      expect(third).toBeLessThanOrEqual(60 * 60_000);
    });

    it('a success on another kiosk lifts the device lock: no tablet can be held locked (review F3)', async () => {
      await freshSessions();
      const [a, b] = [await enrolledKiosk(), await enrolledKiosk()];
      const p = await person();
      const pin = pinFor(p.number, 6);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      for (let i = 0; i < LOCKOUT.deviceFailures; i++)
        refused(await a.identify(p.number, '975310'));
      refused(await a.identify(p.number, pin));
      identified(await b.identify(p.number, pin));
      const lock = await deviceLock(p.id, a.deviceId);
      expect(lock.lockedUntil).toBeNull();
      expect(lock.consecutiveFailures).toBe(0);
      identified(await a.identify(p.number, pin));
    });

    it('two kiosks and the victim’s own successes cannot exceed 25 wrong PINs in 30 days; the 10th is announced (review F2, A1)', async () => {
      await freshSessions();
      const [a, b] = [await enrolledKiosk(), await enrolledKiosk()];
      const p = await person();
      const pin = pinFor(p.number, 4);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      // An attacker alternates kiosks; the real Person identifies on the other kiosk in between,
      // which lifts the device lock each time.
      const schedule: [TestKiosk, TestKiosk][] = [
        [a, b],
        [b, a],
        [a, b],
        [b, a],
      ];
      let guesses = 0;
      for (const [attack, victim] of schedule) {
        for (let i = 0; i < LOCKOUT.deviceFailures; i++) {
          refused(await attack.identify(p.number, String(1000 + guesses).slice(-4)));
          guesses++;
        }
        identified(await victim.identify(p.number, pin));
      }
      expect(guesses).toBe(20);
      expect((await identity(p.id)).lockedUntil).toBeNull();
      // Administrators were told (here by the repeated device locks; see the next test for
      // guessing that never locks a device).
      const notices = await prisma.kioskSecurityEvent.findMany({
        where: { type: 'PERSON_REPEATED_DEVICE_LOCKS', personId: p.id },
      });
      expect(notices.length).toBeGreaterThan(0);
      // At most one notice a day per Person (the rest are recorded, not re-sent).
      expect(notices.some((e) => e.notified)).toBe(true);
      for (let i = 0; i < LOCKOUT.cumulativeFailures - guesses - 1; i++)
        refused(await a.identify(p.number, String(2000 + i)));
      // 24 wrong PINs: not yet locked; the 25th locks the Person on every kiosk.
      expect((await identity(p.id)).lockedUntil).toBeNull();
      refused(await a.identify(p.number, '2999'));
      const locked = await identity(p.id);
      expect(locked.lockedUntil!.getTime() - clock.now().getTime()).toBeGreaterThan(
        LOCKOUT.cumulativeLockMs - 50,
      );
      refused(await b.identify(p.number, pin));
      refused(await (await enrolledKiosk()).identify(p.number, pin));
      const event = await prisma.kioskSecurityEvent.findFirstOrThrow({
        where: { type: 'PERSON_LOCKED', personId: p.id },
      });
      expect(event.details).toMatchObject({ cumulativeLimit: true, failures: 25 });
      expect(event.notified).toBe(true);
      // Waiting a week does not help: the lock lasts until an administrator acts (at most 30 days).
      clock.advance(7 * 86_400_000);
      await freshSessions();
      refused(await b.identify(p.number, pin));
      clock.advance(1);
      ok(
        await call(owner)('post', `/attendance/identities/${p.id}/unlock`, {
          reason: 'Verified identity',
        }),
        200,
        (v) => v,
      );
      identified(await b.identify(p.number, pin));
    });

    it.each(['device', 'threeDevices', 'cumulative'] as const)(
      'the Owner can recover a %s lock by an unlock or by a PIN reset',
      async (lock) => {
        for (const recovery of ['unlock', 'customReset', 'generatedReset'] as const) {
          clock.advance(31_000); // a new TOTP step for each round of sign-ins (codes are single-use)
          await freshSessions();
          const kiosks = [await enrolledKiosk(), await enrolledKiosk(), await enrolledKiosk()];
          const [a, b] = kiosks as [TestKiosk, TestKiosk, TestKiosk];
          const p = await person();
          const pin = pinFor(p.number, 4);
          ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
          let guess = 5000;
          const wrong = () => String(guess++).slice(-4);
          if (lock === 'device') {
            for (let i = 0; i < LOCKOUT.deviceFailures; i++)
              refused(await a.identify(p.number, wrong()));
            expect((await deviceLock(p.id, a.deviceId)).lockedUntil, lock).not.toBeNull();
          } else if (lock === 'threeDevices') {
            for (const [dev, n] of [
              [kiosks[0]!, 4],
              [kiosks[1]!, 4],
              [kiosks[2]!, 2],
            ] as const)
              for (let i = 0; i < n; i++) refused(await dev.identify(p.number, wrong()));
            expect((await identity(p.id)).lockedUntil, lock).not.toBeNull();
          } else {
            // 24 wrong PINs in bursts below the device limit, the real Person identifying in between
            // (so neither the device nor the 3-device rule locks), then the 25th.
            for (let i = 0; i < 6; i++) {
              for (let j = 0; j < 4; j++)
                refused(await (i % 2 ? b : a).identify(p.number, wrong()));
              identified(await (i % 2 ? a : b).identify(p.number, pin));
            }
            expect((await identity(p.id)).lockedUntil, lock).toBeNull();
            refused(await a.identify(p.number, wrong()));
            const locked = await identity(p.id);
            expect(locked.lockedUntil!.getTime() - clock.now().getTime(), lock).toBeGreaterThan(
              LOCKOUT.cumulativeLockMs - 50,
            );
          }
          // Locked everywhere the lock applies, even with the right PIN.
          refused(await a.identify(p.number, pin));
          clock.advance(31_000); // a new TOTP step; still well inside every lock
          await freshSessions();
          let current = pin;
          if (recovery === 'unlock') {
            ok(
              await call(owner)('post', `/attendance/identities/${p.id}/unlock`, {
                reason: 'Verified identity',
              }),
              200,
              (v) => v,
            );
          } else if (recovery === 'customReset') {
            current = pinFor(p.number, 5);
            ok(await issueCustom(owner, p.id, current), 200, (v) => v);
          } else {
            current = await issueGenerated(owner, p.id);
          }
          const label = `${lock} → ${recovery}`;
          const after = await identity(p.id);
          expect(after.lockedUntil, label).toBeNull();
          expect(after.lockLevel, label).toBe(0);
          for (const k of kiosks) {
            const row = await prisma.kioskPersonDeviceLock.findUnique({
              where: { personId_deviceId: { personId: p.id, deviceId: k.deviceId } },
            });
            expect(row?.lockedUntil ?? null, label).toBeNull();
          }
          // The Person identifies on the kiosk that was locked; the counts start again, so a new
          // burst gets the first-level 15-minute device lock, not an escalated one.
          identified(await a.identify(p.number, current));
          for (let i = 0; i < LOCKOUT.deviceFailures; i++)
            refused(await a.identify(p.number, wrong()));
          const relock = await deviceLock(p.id, a.deviceId);
          expect(relock.lockedUntil!.getTime() - clock.now().getTime(), label).toBeLessThanOrEqual(
            LOCKOUT.deviceLockMs,
          );
          expect((await identity(p.id)).lockedUntil, label).toBeNull();
          if (recovery !== 'unlock') refused(await b.identify(p.number, pin)); // the old PIN is gone
        }
      },
    );

    it('slow guessing is announced at the 10th; the count covers 30 days and restarts at a PIN reset (review A1)', async () => {
      await freshSessions();
      const [a, b] = [await enrolledKiosk(), await enrolledKiosk()];
      const p = await person();
      const pin = pinFor(p.number, 5);
      ok(await issueCustom(owner, p.id, pin), 200, (v) => v);
      // Six bursts of 4 (below the device lock), each followed by the real Person identifying.
      const bursts = async (current: string, base: number) => {
        for (let i = 0; i < 6; i++) {
          const dev = i % 2 ? b : a;
          for (let j = 0; j < 4; j++)
            refused(await dev.identify(p.number, String(base + i * 10 + j)));
          identified(await (i % 2 ? a : b).identify(p.number, current));
        }
      };
      await bursts(pin, 30000);
      // Review A1: guessing that never locks a device is not silent: the 10th wrong PIN notifies,
      // once.
      const notices = await prisma.kioskSecurityEvent.findMany({
        where: { type: 'PERSON_REPEATED_DEVICE_LOCKS', personId: p.id },
      });
      expect(notices).toHaveLength(1);
      expect(notices[0]!.details).toMatchObject({ wrongPins: 10, windowDays: 30 });
      expect(notices[0]!.notified).toBe(true);
      expect(
        await prisma.kioskSecurityEvent.count({
          where: { personId: p.id, type: 'PERSON_DEVICE_LOCKED' },
        }),
      ).toBe(0);
      // 24 within the window; 31 days later they no longer count.
      clock.advance(31 * 86_400_000);
      await freshSessions();
      refused(await a.identify(p.number, '36000'));
      expect((await identity(p.id)).lockedUntil).toBeNull();
      // A PIN reset also restarts the count: 24 more after it do not lock.
      clock.advance(1);
      const newPin = pinFor(p.number, 6);
      ok(await issueCustom(owner, p.id, newPin), 200, (v) => v);
      await bursts(newPin, 400000);
      expect((await identity(p.id)).lockedUntil).toBeNull();
      identified(await b.identify(p.number, newPin));
    });

    it('the escalation is bounded: 15 min doubling, at most 24 hours', () => {
      expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 50].map((n) => deviceLockMs(n) / 60_000)).toEqual([
        15, 30, 60, 120, 240, 480, 960, 1440, 1440, 1440,
      ]);
    });
  });
});
