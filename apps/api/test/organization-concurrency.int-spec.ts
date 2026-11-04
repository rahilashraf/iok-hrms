import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { organizationSchema, programSchema, workLocationSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';

/**
 * Batch 2.1 interleavings. Organization changes take the access-control lock in SHARED mode
 * and re-read the actor's authority inside the transaction; access changes take it
 * EXCLUSIVELY. Row locks serialise changes to the same record.
 */
describe('organization structure concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;
  let owner: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    authz = app.get(AuthorizationService);
    owner = await actorWith(app, ['OWNER']);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const agent = (method: 'post' | 'patch' | 'put') => {
    const client = request(httpServer(app));
    return client[method].bind(client);
  };

  const call = (actor: Actor, method: 'post' | 'patch' | 'put', path: string, body: object) =>
    agent(method)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken)
      .send(body);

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

  async function revokeGrantOf(userId: string) {
    const grant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId, revokedAt: null },
    });
    return grant.id;
  }

  it('an Admin whose role is revoked after authorisation cannot complete the change', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const grantId = await revokeGrantOf(admin.user.id);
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
    const name = `Race Program ${randomUUID().slice(0, 8)}`;
    const res = await call(admin, 'post', '/organization/programs', { name });
    expect(res.status).toBe(403);
    expect(await prisma.program.count({ where: { name } })).toBe(0);
  });

  it('a change waits for a concurrent exclusive access change and then sees the revocation', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const grantId = await revokeGrantOf(admin.user.id);
    // An access-control mutation in progress: exclusive lock + revocation, not yet committed.
    const revocation = holdTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
      await tx.userRoleGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
    });
    await revocation.started;
    const name = `Blocked Program ${randomUUID().slice(0, 8)}`;
    const pending = call(admin, 'post', '/organization/programs', { name }).then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false); // blocked on the shared lock
    revocation.release();
    await revocation.done;
    expect((await pending).status).toBe(403);
    expect(await prisma.program.count({ where: { name } })).toBe(0);
  });

  it('two identical creations: exactly one succeeds', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const name = `Twin Program ${randomUUID().slice(0, 8)}`;
    const results = await Promise.all([
      call(admin, 'post', '/organization/programs', { name }),
      call(owner, 'post', '/organization/programs', { name: name.toUpperCase() }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.program.count({ where: { name } })).toBe(1);
  });

  it('two edits of the same version: exactly one succeeds', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const created = programSchema.parse(
      (
        await call(admin, 'post', '/organization/programs', {
          name: `Edit ${randomUUID().slice(0, 8)}`,
        })
      ).body,
    );
    const results = await Promise.all([
      call(admin, 'patch', `/organization/programs/${created.id}`, {
        version: 1,
        description: 'First edit',
      }),
      call(owner, 'patch', `/organization/programs/${created.id}`, {
        version: 1,
        description: 'Second edit',
      }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await prisma.program.findUniqueOrThrow({ where: { id: created.id } })).version).toBe(2);
  });

  it('a link waits for a concurrent deactivation of its work location and is then refused', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const program = programSchema.parse(
      (
        await call(admin, 'post', '/organization/programs', {
          name: `Link ${randomUUID().slice(0, 8)}`,
        })
      ).body,
    );
    const location = workLocationSchema.parse(
      (
        await call(admin, 'post', '/organization/work-locations', {
          name: `Site ${randomUUID().slice(0, 8)}`,
        })
      ).body,
    );
    const deactivation = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM work_locations WHERE id = ${location.id}::uuid FOR UPDATE`;
      await tx.$executeRaw`UPDATE work_locations SET status = 'INACTIVE' WHERE id = ${location.id}::uuid`;
    });
    await deactivation.started;
    const pending = call(admin, 'post', `/organization/programs/${program.id}/work-locations`, {
      workLocationId: location.id,
      startDate: '2026-09-01',
    }).then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false); // waiting for the location row
    deactivation.release();
    await deactivation.done;
    expect((await pending).status).toBe(409);
    expect(await prisma.programWorkLocation.count({ where: { programId: program.id } })).toBe(0);
  });

  it('an Owner identity change and an ordinary edit of the same version: exactly one succeeds', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const org = organizationSchema.parse(
      (
        await request(httpServer(app))
          .get('/api/v1/organization')
          .set('cookie', owner.session.cookie)
      ).body,
    );
    const renamed = 'Synthetic Concurrent Foundation';
    const results = await Promise.all([
      call(owner, 'put', '/organization/identity', {
        version: org.version,
        legalName: renamed,
        confirmLegalName: renamed,
        reason: 'Concurrent identity change (synthetic)',
      }),
      call(admin, 'patch', '/organization', { version: org.version, shortName: 'IOK-C' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    // Restore the seeded values for any later suite.
    const current = await prisma.organization.findFirstOrThrow();
    if (current.legalName !== 'Institute of Knowledge Foundation') {
      await call(owner, 'put', '/organization/identity', {
        version: current.version,
        legalName: 'Institute of Knowledge Foundation',
        confirmLegalName: 'Institute of Knowledge Foundation',
        reason: 'Restore the registered legal name (synthetic)',
      }).expect(200);
    } else {
      await call(admin, 'patch', '/organization', {
        version: current.version,
        shortName: 'IOK',
      }).expect(200);
    }
  });
});
