import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Batch 2.4 interleavings. Work mutations take the access-control lock SHARED, re-read the
 * actor's session and grants in the transaction, then lock Person → engagement → assignments
 * → (FOR SHARE) program, position and location. Only valid committed states are observable.
 */
describe('engagement and assignment concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let hr: Actor;
  let program: string;
  let position: string;
  const today = torontoToday();
  const past = addDays(today, -30);

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    authz = app.get(AuthorizationService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER']);
    hr = await actorWithPermissions(app, [
      'workforce.read',
      'workforce.manage',
      'assignments.manage',
    ]);
    program = await w.program(owner);
    position = await w.position(owner);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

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

  /** Every non-cancelled assignment lies within its non-cancelled engagement. */
  async function containmentHolds(personId: string): Promise<boolean> {
    const bad = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM assignments a JOIN engagements e ON e.id = a.engagement_id
      WHERE a.person_id = ${personId}::uuid AND a.status = 'ACTIVE'
        AND (e.status = 'CANCELLED' OR a.start_date < e.start_date
             OR (e.end_date IS NOT NULL AND (a.end_date IS NULL OR a.end_date > e.end_date)))`;
    return Number(bad[0]?.n) === 0;
  }

  it('two simultaneous same-kind engagements: one created, one POSSIBLE_DUPLICATE', async () => {
    const person = await w.person(owner);
    const results = await Promise.all([
      w.call(owner, 'post', `/people/${person}/engagements`, {
        kind: 'EMPLOYMENT',
        startDate: past,
      }),
      w.call(hr, 'post', `/people/${person}/engagements`, { kind: 'EMPLOYMENT', startDate: today }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'POSSIBLE_DUPLICATE']);
    expect(await prisma.engagement.count({ where: { personId: person } })).toBe(1);
  });

  it('two simultaneous exact-duplicate assignments: one created, one POSSIBLE_DUPLICATE', async () => {
    const person = await w.person(owner);
    const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
    const body = { positionId: position, programId: program, startDate: past };
    const results = await Promise.all([
      w.call(owner, 'post', `/engagements/${e.id}/assignments`, body),
      w.call(hr, 'post', `/engagements/${e.id}/assignments`, body),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['201', 'POSSIBLE_DUPLICATE']);
    expect(await prisma.assignment.count({ where: { engagementId: e.id } })).toBe(1);
  });

  it('ending an engagement while an assignment is added: serialized, always contained', async () => {
    for (let i = 0; i < 3; i += 1) {
      const person = await w.person(owner);
      const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
      const [end, add] = await Promise.all([
        w.call(owner, 'post', `/engagements/${e.id}/end`, {
          version: 1,
          endDate: today,
          endReasonCategory: 'COMPLETED',
          reason: 'Race',
        }),
        w.call(hr, 'post', `/engagements/${e.id}/assignments`, {
          positionId: position,
          programId: program,
          startDate: past,
        }),
      ]);
      expect(codeOf(end)).toBe('200');
      // Either the assignment came first (and the end shortened it) or it was refused after.
      expect(['201', 'VALIDATION_FAILED']).toContain(codeOf(add));
      expect(await containmentHolds(person)).toBe(true);
    }
  });

  it('correcting an engagement while its assignment is edited: the result stays contained', async () => {
    const person = await w.person(owner);
    const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
    const a = await w.assignment(owner, e.id, {
      positionId: position,
      programId: program,
      startDate: addDays(past, 10),
    });
    const [patchE, patchA] = await Promise.all([
      w.call(owner, 'patch', `/engagements/${e.id}`, {
        version: 1,
        startDate: addDays(past, 8),
        reason: 'Race',
      }),
      w.call(hr, 'patch', `/assignments/${a.id}`, {
        version: 1,
        startDate: addDays(past, 5),
        reason: 'Race',
      }),
    ]);
    const codes = [codeOf(patchE), codeOf(patchA)];
    expect(codes.filter((c) => c === '200').length).toBeGreaterThanOrEqual(1);
    expect(await containmentHolds(person)).toBe(true);
  });

  it('two changes of one assignment at the same version: exactly one wins', async () => {
    const person = await w.person(owner);
    const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
    const a = await w.assignment(owner, e.id, {
      positionId: position,
      programId: program,
      startDate: past,
    });
    const results = await Promise.all([
      w.call(owner, 'post', `/assignments/${a.id}/end`, {
        version: 1,
        endDate: today,
        endReasonCategory: 'COMPLETED',
        reason: 'Race',
      }),
      w.call(hr, 'patch', `/assignments/${a.id}`, {
        version: 1,
        kind: 'SUPPLY_POOL',
        reason: 'Race',
      }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    expect((await prisma.assignment.findUniqueOrThrow({ where: { id: a.id } })).version).toBe(2);
  });

  it('a program deactivation in progress makes a concurrent assignment wait and then fail', async () => {
    const closing = await w.program(owner);
    const person = await w.person(owner);
    const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
    const deactivation = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM programs WHERE id = ${closing}::uuid FOR UPDATE`;
      await tx.$executeRaw`UPDATE programs SET status = 'INACTIVE', version = version + 1 WHERE id = ${closing}::uuid`;
    });
    await deactivation.started;
    const pending = w
      .call(hr, 'post', `/engagements/${e.id}/assignments`, {
        positionId: position,
        programId: closing,
        startDate: past,
      })
      .then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false);
    deactivation.release();
    await deactivation.done;
    expect(codeOf(await pending)).toBe('CONFLICT');
    expect(await prisma.assignment.count({ where: { engagementId: e.id } })).toBe(0);
  });

  it('an assignment being created makes a concurrent position deactivation wait and then fail', async () => {
    const pos = await w.position(owner);
    const person = await w.person(owner);
    const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
    // An assignment creation in progress holding its FOR SHARE lock on the position.
    const creation = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM positions WHERE id = ${pos}::uuid FOR SHARE`;
      await tx.$executeRaw`INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
        VALUES (gen_random_uuid(), ${e.id}::uuid, ${person}::uuid, ${pos}::uuid, ${program}::uuid, ${past}::date, now())`;
    });
    await creation.started;
    const pending = w
      .call(owner, 'post', `/organization/positions/${pos}/deactivate`, {
        version: 1,
        reason: 'Closing',
      })
      .then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false);
    creation.release();
    await creation.done;
    expect(codeOf(await pending)).toBe('CONFLICT');
  });

  it('a role revoked after authorization cannot complete an engagement or assignment change', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const person = await w.person(owner);
    const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: past });
    const grant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: admin.user.id, revokedAt: null },
    });
    const original = authz.loadGrants.bind(authz);
    vi.spyOn(authz, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (reader) {
        await prisma.userRoleGrant.updateMany({
          where: { id: grant.id, revokedAt: null },
          data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
        });
      }
      return original(userId, reader);
    });
    const add = await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
      positionId: position,
      programId: program,
      startDate: past,
    });
    expect(codeOf(add)).toBe('FORBIDDEN');
    const end = await w.call(admin, 'post', `/engagements/${e.id}/end`, {
      version: 1,
      endDate: today,
      endReasonCategory: 'OTHER',
      reason: 'x',
    });
    expect(codeOf(end)).toBe('FORBIDDEN');
    expect(await prisma.assignment.count({ where: { engagementId: e.id } })).toBe(0);
    expect((await prisma.engagement.findUniqueOrThrow({ where: { id: e.id } })).endDate).toBeNull();
  });
});
