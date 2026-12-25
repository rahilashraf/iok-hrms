import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  personCreatedResponseSchema,
  personDetailSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * Batch 2.3 interleavings. Person mutations take the access-control lock SHARED and re-read
 * the actor's session and grants inside the transaction; access changes take it EXCLUSIVELY.
 * The Person row lock serializes changes to one Person; identity-key advisory locks
 * serialize creations of the same identity.
 */
describe('people concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;
  let owner: Actor;
  let hr: Actor;
  let safeguardManager: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    authz = app.get(AuthorizationService);
    owner = await actorWith(app, ['OWNER']);
    hr = await actorWithPermissions(app, [
      'workforce.read',
      'workforce.manage',
      'workforce.read_protected',
    ]);
    safeguardManager = await actorWithPermissions(app, [
      'workforce.read',
      'workforce.manage',
      'workforce.read_minors',
      'workforce.read_protected',
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  type Method = 'get' | 'post' | 'patch' | 'put';
  const call = (actor: Actor, method: Method, path: string, body?: object) => {
    const client = request(httpServer(app));
    const req = client[method]
      .bind(client)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    return body === undefined ? req : req.send(body);
  };
  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);
  const surname = () =>
    `Race${randomUUID()
      .replace(/[^a-f]/g, '')
      .slice(0, 8)}`;

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

  /** Hold `work` open inside a transaction until `release()` is called. */
  function holdTransaction(
    work: (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => Promise<void>,
  ) {
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await work(tx);
        ready();
        await gate;
      },
      { timeout: 20_000 },
    );
    return { started, release, done };
  }

  async function adult(): Promise<string> {
    const res = await call(owner, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Amina',
      legalFamilyName: surname(),
      ageCategory: 'KNOWN_ADULT',
    });
    expect(res.status).toBe(201);
    return personCreatedResponseSchema.parse(res.body).id;
  }

  const activeGrant = async (userId: string) =>
    (await prisma.userRoleGrant.findFirstOrThrow({ where: { userId, revokedAt: null } })).id;

  it('a role revoked after authorization cannot complete a creation', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const grantId = await activeGrant(admin.user.id);
    const original = authz.loadGrants.bind(authz);
    let fired = false;
    vi.spyOn(authz, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (reader && !fired) {
        fired = true;
        await prisma.userRoleGrant.update({
          where: { id: grantId },
          data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
        });
      }
      return original(userId, reader);
    });
    const family = surname();
    const res = await call(admin, 'post', '/people', {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Hana',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    });
    expect(codeOf(res)).toBe('FORBIDDEN');
    expect(await prisma.person.count({ where: { legalFamilyName: family } })).toBe(0);
  });

  it('a session ended during a change refuses it (401) and writes nothing', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const id = await adult();
    const original = authz.loadGrants.bind(authz);
    vi.spyOn(authz, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (!reader) {
        // After the guard authorized the request, before the transaction re-checks it.
        await prisma.session.updateMany({
          where: { userId: admin.user.id },
          data: { revokedAt: new Date(), revokedReason: 'ADMIN_REVOKED' },
        });
      }
      return original(userId, reader);
    });
    const res = await call(admin, 'patch', `/people/${id}`, { version: 1, preferredName: 'Late' });
    expect(codeOf(res)).toBe('UNAUTHENTICATED');
    expect((await prisma.person.findUniqueOrThrow({ where: { id } })).preferredName).toBeNull();
  });

  it('a change waits for a concurrent exclusive access change and then sees the revocation', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const id = await adult();
    const grantId = await activeGrant(admin.user.id);
    const revocation = holdTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
      await tx.userRoleGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
    });
    await revocation.started;
    const pending = call(admin, 'post', `/people/${id}/deactivate`, {
      version: 1,
      reason: 'Racing a revocation',
    }).then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false);
    revocation.release();
    await revocation.done;
    expect(codeOf(await pending)).toBe('FORBIDDEN');
    expect((await prisma.person.findUniqueOrThrow({ where: { id } })).status).toBe('ACTIVE');
  });

  it('two edits of the same version: exactly one succeeds', async () => {
    const id = await adult();
    const results = await Promise.all([
      call(owner, 'patch', `/people/${id}`, { version: 1, preferredName: 'One' }),
      call(hr, 'patch', `/people/${id}`, { version: 1, preferredName: 'Two' }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    expect((await prisma.person.findUniqueOrThrow({ where: { id } })).version).toBe(2);
    expect(
      await prisma.workforceRevision.count({ where: { entityId: id, entityType: 'person' } }),
    ).toBe(2);
  });

  it('two simultaneous identical creations: one Person, one POSSIBLE_DUPLICATE', async () => {
    const family = surname();
    const body = {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Twin',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    };
    const results = await Promise.all([
      call(owner, 'post', '/people', body),
      call(hr, 'post', '/people', { ...body, workEmail: `twin.${family}@example.test` }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'POSSIBLE_DUPLICATE']);
    expect(await prisma.person.count({ where: { legalFamilyName: family } })).toBe(1);
  });

  it('two simultaneous creations sharing only a work email are serialized too', async () => {
    const email = `shared.${surname()}@example.test`.toLowerCase();
    const results = await Promise.all([
      call(owner, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'First',
        legalFamilyName: surname(),
        ageCategory: 'KNOWN_ADULT',
        workEmail: email,
      }),
      call(hr, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Second',
        legalFamilyName: surname(),
        ageCategory: 'KNOWN_ADULT',
        workEmail: email,
      }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'POSSIBLE_DUPLICATE']);
    expect(await prisma.personContactPoint.count({ where: { value: email } })).toBe(1);
  });

  it('one confirmation token used twice at once creates exactly one Person', async () => {
    const family = surname();
    const body = {
      employeeId: nextEmployeeId(),
      legalGivenNames: 'Sami',
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    };
    expect((await call(hr, 'post', '/people', body)).status).toBe(201);
    const dup = problemDetailsSchema.parse(
      JSON.parse((await call(hr, 'post', '/people', body)).text),
    );
    const confirm = {
      ...body,
      employeeId: nextEmployeeId(), // the first Person holds body.employeeId
      duplicateConfirmationToken: dup.duplicateConfirmationToken,
      duplicateConfirmationReason: 'A different Sami',
    };
    const results = await Promise.all([
      call(hr, 'post', '/people', confirm),
      call(hr, 'post', '/people', confirm),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'POSSIBLE_DUPLICATE']);
    expect(await prisma.person.count({ where: { legalFamilyName: family } })).toBe(2);
    expect(
      await prisma.personDuplicateReview.count({ where: { reason: 'A different Sami' } }),
    ).toBe(1);
  });

  it('a protected read waits for a concurrent reclassification and then honours it', async () => {
    const id = await adult();
    // An age reclassification in progress (row lock + category change, not yet committed).
    const reclassification = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM persons WHERE id = ${id}::uuid FOR UPDATE`;
      await tx.$executeRaw`SELECT set_config('iok.allow_age_reclassification', 'on', true)`;
      await tx.$executeRaw`UPDATE persons SET age_category = 'KNOWN_MINOR', version = version + 1
                           WHERE id = ${id}::uuid`;
    });
    await reclassification.started;
    const read = call(hr, 'get', `/people/${id}/protected-details`).then((r) => r);
    const write = call(hr, 'put', `/people/${id}/protected-details`, {
      version: 1,
      dateOfBirth: '1990-01-01',
      reason: 'Racing a reclassification',
    }).then((r) => r);
    expect(await settlesWithin(read, 400)).toBe(false);
    expect(await settlesWithin(write, 100)).toBe(false);
    reclassification.release();
    await reclassification.done;
    // HR holds no read_minors: once the Person is protected it is hidden from both.
    expect(codeOf(await read)).toBe('NOT_FOUND');
    expect(codeOf(await write)).toBe('NOT_FOUND');
    const details = await prisma.personProtectedDetails.findUniqueOrThrow({
      where: { personId: id },
    });
    expect(details.dateOfBirth).toBeNull();
  });

  it('a reclassification and a protected update of the same Person are serialized', async () => {
    const created = personCreatedResponseSchema.parse(
      (
        await call(owner, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Musa',
          legalFamilyName: surname(),
          ageCategory: 'UNKNOWN',
        })
      ).body,
    );
    const results = await Promise.all([
      call(safeguardManager, 'post', `/people/${created.id}/age-classification`, {
        version: 1,
        ageCategory: 'KNOWN_ADULT',
        reason: 'Document sighted',
      }),
      call(safeguardManager, 'put', `/people/${created.id}/protected-details`, {
        version: 1,
        dateOfBirth: '2012-01-01',
        reason: 'Date of birth recorded',
      }),
    ]);
    expect(results.map(codeOf)).toEqual(['200', '200']);
    const person = personDetailSchema.parse(
      (await call(owner, 'get', `/people/${created.id}`)).body,
    );
    // Whatever the order, the result is protective: an adult category with a minor's date.
    expect(person).toMatchObject({ ageCategory: 'KNOWN_ADULT', ageProtected: true });
  });

  it('two contacts made primary at once: exactly one primary remains', async () => {
    const id = await adult();
    const results = await Promise.all(
      ['a', 'b', 'c'].map((n) =>
        call(owner, 'post', `/people/${id}/contacts`, {
          kind: 'EMAIL',
          purpose: 'WORK',
          value: `${n}.${id.slice(0, 8)}@example.test`,
          isPrimary: true,
        }),
      ),
    );
    expect(results.map(codeOf)).toEqual(['201', '201', '201']);
    expect(
      await prisma.personContactPoint.count({
        where: { personId: id, isPrimary: true, status: 'ACTIVE' },
      }),
    ).toBe(1);
  });
});
