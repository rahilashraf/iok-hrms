import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  attendanceIdentitySchema,
  personCreatedResponseSchema,
  personDetailSchema,
  personHistoryResponseSchema,
  personListResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { legacyPerson, nextEmployeeId } from './support/employee-ids.js';
import { fixtureLink } from './support/scoped-world.js';
import { signIn } from './support/identity.js';
import { workClient } from './support/work.js';
import { syntheticLetters } from './support/markers.js';

/**
 * The permanent employee ID (Owner decisions ID-1 to ID-5, 2026-12-25; EMPLOYEE-ID.md): the
 * attendance number of 4.2-Q4, chosen when the profile is created, 5-10 digits kept as entered,
 * unique including zero-equivalence (live or retired), Owner-only correction with a reason, and
 * remediation for profiles from before employee IDs. Synthetic data only.
 */
describe('employee ID (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  let payroll: Actor;
  let hr: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    hr = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'attendance.manage_pins'],
      'Synthetic HR Officer',
    );
  });

  afterAll(async () => {
    await app.close();
  });

  type Method = 'get' | 'post' | 'patch';
  const call = (actor: Actor, method: Method, path: string, body?: object, key?: string) => {
    const client = request(httpServer(app));
    let req = client[method](`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    if (key) req = req.set('idempotency-key', key);
    return body === undefined ? req : req.send(body);
  };
  function problem(res: request.Response, status: number, code: string) {
    expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status });
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.code).toBe(code);
    return body;
  }
  const family = () => `Emp${syntheticLetters()}`;
  async function create(actor: Actor, employeeId: string, extra: object = {}) {
    return call(actor, 'post', '/people', {
      legalGivenNames: 'Yusuf',
      legalFamilyName: family(),
      ageCategory: 'KNOWN_ADULT',
      employeeId,
      ...extra,
    });
  }
  async function created(actor: Actor, employeeId: string, extra: object = {}) {
    const res = await create(actor, employeeId, extra);
    expect({ status: res.status, body: res.text.slice(0, 300) }).toMatchObject({ status: 201 });
    return personCreatedResponseSchema.parse(res.body).id;
  }
  const detail = async (actor: Actor, id: string) =>
    personDetailSchema.parse((await call(actor, 'get', `/people/${id}`).expect(200)).body);
  const search = async (actor: Actor, q: string, status = 'ACTIVE') =>
    personListResponseSchema.parse(
      (
        await call(
          actor,
          'get',
          `/people?q=${encodeURIComponent(q)}&status=${status}&pageSize=100`,
        ).expect(200)
      ).body,
    ).items;
  /**
   * Seven-digit IDs `8xxxxxx` (outside the shared `9xxxxxxxxx` range), counting up from the highest
   * already reserved, so reruns on one database never collide (with leading zeros added, up to
   * ten digits).
   */
  let short = 0n;
  const nextShort = () => String((short += 1n));
  beforeAll(async () => {
    const rows = await prisma.$queryRaw<{ max: string | null }[]>`
      SELECT max(ltrim(attendance_number, '0')::bigint)::text AS max
      FROM attendance_number_reservations WHERE ltrim(attendance_number, '0') ~ '^8[0-9]{6}$'`;
    short = rows[0]?.max ? BigInt(rows[0].max) : 8_000_000n;
  });

  it('is required at creation, 5-10 digits, kept as entered (leading zeros), shown and searchable', async () => {
    const before = await prisma.person.count();
    // All-zero IDs are refused (Owner decision 2026-12-25), at any length.
    for (const bad of [
      undefined,
      '',
      '1234',
      '12345678901',
      '12a45',
      ' 12345',
      12345,
      '00000',
      '0000000000',
    ]) {
      problem(
        await call(owner, 'post', '/people', {
          legalGivenNames: 'Yusuf',
          ageCategory: 'KNOWN_ADULT',
          ...(bad === undefined ? {} : { employeeId: bad }),
        }),
        400,
        'VALIDATION_FAILED',
      );
    }
    expect(await prisma.person.count()).toBe(before);

    const id = `0${nextShort()}`; // eight digits, a leading zero
    const person = await created(admin, id);
    expect((await detail(admin, person)).employeeId).toBe(id);
    // Reserved atomically with the profile, with an identity that has no PIN.
    const identity = attendanceIdentitySchema.parse(
      (await call(owner, 'get', `/attendance/identities?personId=${person}`).expect(200)).body,
    );
    expect(identity).toMatchObject({ attendanceNumber: id, pinSet: false, suspended: false });
    // No assignment: not kiosk-eligible (an ID never makes anyone eligible).
    expect(identity.eligibility).toBe('NOT_ELIGIBLE');
    // Directory: shown, and found by exact ID with or without the leading zeros.
    for (const q of [id, id.replace(/^0+/, ''), `0${id}`]) {
      const items = await search(payroll, q);
      expect(items.map((p) => p.id)).toEqual([person]);
      expect(items[0]?.employeeId).toBe(id);
    }
    // A prefix is not an ID match.
    expect((await search(payroll, id.slice(0, 5))).map((p) => p.id)).not.toContain(person);
    // Audit and history record the ID.
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.person.created', subjectId: person },
    });
    expect(audit.details).toMatchObject({ employeeId: id });
  });

  // Owner decision 2026-12-25: the named, validated employee-ID audit fields keep a 9-digit ID;
  // general SIN detection (reasons, free text, other fields) is unchanged.
  it('a nine-digit ID is stored, shown and audited intact; a SIN-shaped number elsewhere is still masked', async () => {
    const id = `00${nextShort()}`; // nine digits
    const person = await created(owner, id);
    expect((await detail(owner, person)).employeeId).toBe(id);
    expect(
      (
        await prisma.attendanceNumberReservation.findUniqueOrThrow({
          where: { attendanceNumber: id },
        })
      ).personId,
    ).toBe(person);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.person.created', subjectId: person },
    });
    expect(audit.details).toMatchObject({ employeeId: id });
    const history = personHistoryResponseSchema.parse(
      (await call(owner, 'get', `/people/${person}/history?limit=5`).expect(200)).body,
    );
    expect(history.items[0]).toMatchObject({ changeKind: 'created', snapshot: { employeeId: id } });

    // A correction to another nine-digit ID: both IDs kept in the named fields, while a
    // SIN-shaped number (a synthetic, checksum-valid example) typed in the reason is masked.
    const next = `00${nextShort()}`;
    personDetailSchema.parse(
      (
        await call(owner, 'post', `/people/${person}/employee-id`, {
          employeeId: next,
          version: (await detail(owner, person)).version,
          reason: 'Typed the SIN 046 454 286 instead of the ID (synthetic)',
        }).expect(200)
      ).body,
    );
    const corrected = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.person.employee_id_corrected', subjectId: person },
    });
    expect(corrected.details).toMatchObject({ employeeId: next, previousEmployeeId: id });
    const stored = JSON.stringify(corrected);
    expect(stored).not.toMatch(/046[ -]?454[ -]?286/);
    expect(corrected.reason).toBe('Typed the SIN [REDACTED] instead of the ID (synthetic)');
  });

  it('refuses a taken ID or one that differs only by leading zeros; nothing is created', async () => {
    const id = nextShort();
    await created(owner, id);
    const count = await prisma.person.count();
    for (const clash of [id, `0${id}`, `000${id}`]) {
      const body = problem(await create(admin, clash), 409, 'ATTENDANCE_NUMBER_UNAVAILABLE');
      expect(body.detail).toMatch(/leading zeros/);
    }
    // The leading-zero rule also applies the other way round.
    const padded = `0${nextShort()}`;
    await created(owner, padded);
    problem(await create(admin, padded.slice(1)), 409, 'ATTENDANCE_NUMBER_UNAVAILABLE');
    expect(await prisma.person.count()).toBe(count + 1);
  });

  it('concurrent creations with the same or a zero-equivalent ID: exactly one succeeds', async () => {
    for (const pad of ['', '00']) {
      const base = nextShort();
      const results = await Promise.all([create(owner, base), create(hr, `${pad}${base}`)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const rows = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM attendance_number_reservations
        WHERE ltrim(attendance_number, '0') = ${base}`;
      expect(rows).toEqual([{ n: 1 }]);
    }
  });

  it('is kept across work changes, deactivation and reactivation', async () => {
    const id = nextEmployeeId();
    const person = await created(owner, id);
    const w = workClient(app);
    const program = await w.program(owner);
    const position = await w.position(owner);
    const today = new Date().toISOString().slice(0, 10);
    const engagement = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: today });
    await w.assignment(owner, engagement.id, {
      positionId: position,
      programId: program,
      startDate: today,
    });
    expect((await detail(owner, person)).employeeId).toBe(id);
    // A Person without open work, deactivated and reactivated, keeps the same ID.
    const other = nextEmployeeId();
    const idle = await created(owner, other);
    let v = (await detail(owner, idle)).version;
    await call(owner, 'post', `/people/${idle}/deactivate`, { version: v, reason: 'Left' }).expect(
      200,
    );
    expect((await search(owner, other, 'INACTIVE')).map((p) => p.employeeId)).toEqual([other]);
    v = (await detail(owner, idle)).version;
    await call(owner, 'post', `/people/${idle}/reactivate`, {
      version: v,
      reason: 'Returned',
    }).expect(200);
    expect((await detail(owner, idle)).employeeId).toBe(other);
    // Still reserved: nobody else can take it.
    problem(await create(owner, other), 409, 'ATTENDANCE_NUMBER_UNAVAILABLE');
  });

  it('Owner-only correction with a reason; the old ID is retired forever; history stays attributed', async () => {
    const first = nextShort();
    const person = await created(owner, first);
    // An attendance event keyed by the Person (as every attendance record is).
    const eventId = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
        local_date, actor_user_id, reason)
      VALUES (${eventId}::uuid, ${person}::uuid, 'CLOCK_IN', 'MANUAL', now() - interval '2 hours',
        now(), attendance_local_date(now() - interval '2 hours'), ${owner.user.id}::uuid,
        'Synthetic history')`;
    // With its recompute request, as the capture path writes it (keeps invariant T1 clean).
    await prisma.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, source_ref)
      VALUES (gen_random_uuid(), ${person}::uuid, attendance_local_date(now() - interval '2 hours'),
        'EVENT', ${eventId}::uuid)`;
    let v = (await detail(owner, person)).version;
    const next = `0${nextShort()}`;
    // Not an Owner (workforce.manage only): refused and audited.
    problem(
      await call(admin, 'post', `/people/${person}/employee-id`, {
        employeeId: next,
        version: v,
        reason: 'Typo',
      }),
      403,
      'FORBIDDEN',
    );
    expect(
      await prisma.auditEvent.count({
        where: { action: 'access.denied', subjectId: person, outcome: 'DENIED' },
      }),
    ).toBeGreaterThanOrEqual(1);
    // Without permission to manage profiles at all: refused by the route.
    problem(
      await call(payroll, 'post', `/people/${person}/employee-id`, {
        employeeId: next,
        version: v,
        reason: 'Typo',
      }),
      403,
      'FORBIDDEN',
    );
    // An all-zero ID is refused (Owner decision 2026-12-25).
    problem(
      await call(owner, 'post', `/people/${person}/employee-id`, {
        employeeId: '0000000',
        version: v,
        reason: 'Typo',
      }),
      400,
      'VALIDATION_FAILED',
    );
    // A reason is mandatory; a stale version is refused.
    problem(
      await call(owner, 'post', `/people/${person}/employee-id`, { employeeId: next, version: v }),
      400,
      'VALIDATION_FAILED',
    );
    problem(
      await call(owner, 'post', `/people/${person}/employee-id`, {
        employeeId: next,
        version: v + 5,
        reason: 'Typo',
      }),
      409,
      'CONFLICT',
    );
    // The Owner corrects it.
    const corrected = personDetailSchema.parse(
      (
        await call(owner, 'post', `/people/${person}/employee-id`, {
          employeeId: next,
          version: v,
          reason: 'Typo at creation (synthetic)',
        }).expect(200)
      ).body,
    );
    expect(corrected.employeeId).toBe(next);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.person.employee_id_corrected', subjectId: person },
    });
    expect(audit).toMatchObject({
      outcome: 'SUCCESS',
      actorUserId: owner.user.id,
      reason: 'Typo at creation (synthetic)',
      details: { employeeId: next, previousEmployeeId: first },
    });
    const history = personHistoryResponseSchema.parse(
      (await call(owner, 'get', `/people/${person}/history?limit=5`).expect(200)).body,
    );
    expect(history.items[0]).toMatchObject({
      changeKind: 'employee_id_corrected',
      reason: 'Typo at creation (synthetic)',
      snapshot: { employeeId: next, previousEmployeeId: first },
    });
    // The old ID is retired, never reusable by anyone (nor as a zero-equivalent), even the same
    // Person.
    const retired = await prisma.attendanceNumberReservation.findUniqueOrThrow({
      where: { attendanceNumber: first },
    });
    expect(retired.retiredAt).not.toBeNull();
    for (const reuse of [first, `0${first}`]) {
      problem(await create(owner, reuse), 409, 'ATTENDANCE_NUMBER_UNAVAILABLE');
    }
    v = (await detail(owner, person)).version;
    problem(
      await call(owner, 'post', `/people/${person}/employee-id`, {
        employeeId: first,
        version: v,
        reason: 'Back',
      }),
      409,
      'ATTENDANCE_NUMBER_UNAVAILABLE',
    );
    // The same ID again is a conflict, not a silent no-op.
    problem(
      await call(owner, 'post', `/people/${person}/employee-id`, {
        employeeId: next,
        version: v,
        reason: 'Same',
      }),
      409,
      'CONFLICT',
    );
    // Attendance history is keyed by the Person: untouched by the correction.
    const event = await prisma.attendanceEvent.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.personId).toBe(person);
    // No attendance or audit table stores the ID itself except the two identity tables (the
    // kiosk security log keeps only a peppered HMAC, next to the Person id).
    const columns = await prisma.$queryRaw<{ t: string }[]>`
      SELECT table_name AS t FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'attendance_number' ORDER BY 1`;
    expect(columns.map((c) => c.t)).toEqual([
      'attendance_identities',
      'attendance_number_reservations',
    ]);
  });

  it('remediation: a profile without an ID is listed, cannot get a PIN, and is assigned one once', async () => {
    const legacy = await legacyPerson(prisma);
    const missing = personListResponseSchema.parse(
      (await call(owner, 'get', '/people?hasEmployeeId=false&pageSize=100').expect(200)).body,
    );
    expect(missing.items.find((p) => p.id === legacy)?.employeeId).toBeNull();
    problem(
      await call(
        owner,
        'post',
        `/attendance/identities/${legacy}/pin`,
        { reason: 'x' },
        randomUUID(),
      ),
      409,
      'ATTENDANCE_NUMBER_REQUIRED',
    );
    // Anyone who may create profiles (no Owner needed) assigns the missing ID.
    const id = nextEmployeeId();
    const v = (await detail(hr, legacy)).version;
    const assigned = personDetailSchema.parse(
      (
        await call(hr, 'post', `/people/${legacy}/employee-id`, {
          employeeId: id,
          version: v,
          reason: 'Remediation (synthetic)',
        }).expect(200)
      ).body,
    );
    expect(assigned.employeeId).toBe(id);
    expect(
      await prisma.auditEvent.count({
        where: { action: 'workforce.person.employee_id_assigned', subjectId: legacy },
      }),
    ).toBe(1);
    // Once assigned, changing it is a correction: Owner only.
    problem(
      await call(hr, 'post', `/people/${legacy}/employee-id`, {
        employeeId: nextEmployeeId(),
        version: assigned.version,
        reason: 'Again',
      }),
      403,
      'FORBIDDEN',
    );
    const withId = personListResponseSchema.parse(
      (await call(owner, 'get', `/people?hasEmployeeId=true&q=${id}`).expect(200)).body,
    );
    expect(withId.items.map((p) => p.id)).toEqual([legacy]);
  });

  // Owner decision 2026-12-25: an Owner never corrects their own ID; another Owner must.
  it('never on the caller’s own profile: another Owner corrects it', async () => {
    const ownerB = await actorWith(app, ['OWNER'], 'Synthetic Second Owner');
    const own = await created(owner, nextShort());
    await fixtureLink(prisma, ownerB.user.id, own);
    const b: Actor = { user: ownerB.user, session: await signIn(app, ownerB.user) };
    const before = await detail(owner, own);
    problem(
      await call(b, 'post', `/people/${own}/employee-id`, {
        employeeId: nextShort(),
        version: before.version,
        reason: 'Mine',
      }),
      403,
      'SELF_ENTRY',
    );
    expect((await detail(owner, own)).employeeId).toBe(before.employeeId);
    // Owner A corrects Owner B's ID.
    const next = nextShort();
    const corrected = personDetailSchema.parse(
      (
        await call(owner, 'post', `/people/${own}/employee-id`, {
          employeeId: next,
          version: before.version,
          reason: 'Correcting a second Owner (synthetic)',
        }).expect(200)
      ).body,
    );
    expect(corrected.employeeId).toBe(next);
  });

  it('a hidden (age-protected) Person is not found by ID, and needs read_minors to be assigned one', async () => {
    const id = nextEmployeeId();
    const minor = await created(owner, id, { ageCategory: 'KNOWN_MINOR' });
    expect(await search(admin, id)).toEqual([]);
    expect((await search(owner, id)).map((p) => p.id)).toEqual([minor]);
    const legacyMinor = await legacyPerson(prisma, 'KNOWN_MINOR');
    problem(
      await call(admin, 'post', `/people/${legacyMinor}/employee-id`, {
        employeeId: nextEmployeeId(),
        version: 1,
        reason: 'x',
      }),
      404,
      'NOT_FOUND',
    );
  });
});
