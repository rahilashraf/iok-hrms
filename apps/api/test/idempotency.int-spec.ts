import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  positionSchema,
  problemDetailsSchema,
  programSchema,
  programWorkLocationSchema,
  workLocationSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';

/**
 * `Idempotency-Key` on the Batch 2.1 create routes (API-CONTRACTS.md §1): identical replays
 * within 24 hours return the original response; a different payload is a 409; concurrent
 * requests with one key create one record; keys are per actor; failures are not stored; the
 * request itself is never stored. A manual clock drives the 24-hour window.
 */
describe('idempotent create requests (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: ManualClock;
  let admin: Actor;
  let otherAdmin: Actor;

  beforeAll(async () => {
    clock = new ManualClock(Date.UTC(2026, 10, 5, 15, 0, 0));
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    prisma = app.get(PrismaService);
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    otherAdmin = await actorWith(app, ['ADMIN'], 'Synthetic Admin Two');
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (actor: Actor, path: string, body: object, key?: string) => {
    const req = request(httpServer(app))
      .post(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    return (key === undefined ? req : req.set('idempotency-key', key)).send(body);
  };

  const code = (res: request.Response) => problemDetailsSchema.parse(JSON.parse(res.text)).code;
  const unique = (base: string) => `${base} ${randomUUID().slice(0, 8)}`;
  const programsNamed = (name: string) => prisma.program.count({ where: { name } });

  it('replays an identical request with the original status and body, creating one record', async () => {
    const key = randomUUID();
    const body = { name: unique('Idem Program'), code: `I-${randomUUID().slice(0, 6)}` };
    const first = await post(admin, '/organization/programs', body, key);
    expect(first.status).toBe(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();
    const created = programSchema.parse(first.body);

    clock.advance(60_000);
    // Same payload, keys in another order and the key in upper case: still identical.
    const replay = await post(
      admin,
      '/organization/programs',
      { code: body.code, name: body.name },
      key.toUpperCase(),
    );
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);

    expect(await programsNamed(body.name)).toBe(1);
    expect(
      await prisma.auditEvent.count({
        where: { action: 'organization.program.created', subjectId: created.id },
      }),
    ).toBe(1);
  });

  it('refuses the same key with a different payload or route (409), creating nothing', async () => {
    const key = randomUUID();
    const name = unique('Idem Conflict');
    await post(admin, '/organization/programs', { name }, key).expect(201);
    const different = await post(admin, '/organization/programs', { name: `${name} 2` }, key);
    expect(different.status).toBe(409);
    expect(code(different)).toBe('CONFLICT');
    const otherRoute = await post(admin, '/organization/positions', { title: name }, key);
    expect(otherRoute.status).toBe(409);
    expect(await programsNamed(`${name} 2`)).toBe(0);
    expect(await prisma.position.count({ where: { title: name } })).toBe(0);
  });

  it('scopes keys to the signed-in actor', async () => {
    const key = randomUUID();
    await post(admin, '/organization/programs', { name: unique('Idem Actor A') }, key).expect(201);
    // Another user may use the same key for an unrelated request: no conflict, no replay.
    const other = await post(
      otherAdmin,
      '/organization/programs',
      { name: unique('Idem Actor B') },
      key,
    );
    expect(other.status).toBe(201);
    expect(other.headers['idempotency-replayed']).toBeUndefined();
  });

  it('does not store failed requests, so the key can be used once the request is corrected', async () => {
    const existing = unique('Idem Existing');
    await post(admin, '/organization/programs', { name: existing }).expect(201);
    const key = randomUUID();
    const failed = await post(admin, '/organization/programs', { name: existing }, key);
    expect(failed.status).toBe(409); // duplicate name: a business failure, not stored
    expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(0);
    await post(admin, '/organization/programs', { name: unique('Idem Corrected') }, key).expect(
      201,
    );
  });

  it('rejects keys that are not UUIDs, and behaves normally without a key', async () => {
    const bad = await post(
      admin,
      '/organization/programs',
      { name: unique('Idem Bad') },
      'not-a-uuid',
    );
    expect(bad.status).toBe(400);
    expect(code(bad)).toBe('VALIDATION_FAILED');
    const name = unique('Idem None');
    await post(admin, '/organization/programs', { name }).expect(201);
    const again = await post(admin, '/organization/programs', { name });
    expect(again.status).toBe(409); // no key: an ordinary duplicate, not a replay
  });

  it('still requires current authority to replay', async () => {
    const actor = await actorWith(app, ['ADMIN']);
    const key = randomUUID();
    const body = { name: unique('Idem Authority') };
    await post(actor, '/organization/programs', body, key).expect(201);
    await prisma.userRoleGrant.updateMany({
      where: { userId: actor.user.id, revokedAt: null },
      data: { revokedAt: clock.now(), revocationReason: 'REVOKED' },
    });
    const replay = await post(actor, '/organization/programs', body, key);
    expect(replay.status).toBe(403);
  });

  it('creates exactly one record for concurrent requests with the same key', async () => {
    const key = randomUUID();
    const body = { title: unique('Idem Concurrent Position') };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => post(admin, '/organization/positions', body, key)),
    );
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    const ids = new Set(results.map((r) => positionSchema.parse(r.body).id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.headers['idempotency-replayed'] === 'true')).toHaveLength(4);
    expect(await prisma.position.count({ where: { title: body.title } })).toBe(1);
    expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(1);
  });

  it('covers every Batch 2.1 create route, including program–location links', async () => {
    const locationKey = randomUUID();
    const locationBody = { name: unique('Idem Site'), city: 'Synthetic City' };
    const location = workLocationSchema.parse(
      (await post(admin, '/organization/work-locations', locationBody, locationKey).expect(201))
        .body,
    );
    const replayedLocation = await post(
      admin,
      '/organization/work-locations',
      locationBody,
      locationKey,
    );
    expect(replayedLocation.headers['idempotency-replayed']).toBe('true');
    expect(workLocationSchema.parse(replayedLocation.body).id).toBe(location.id);

    const program = programSchema.parse(
      (await post(admin, '/organization/programs', { name: unique('Idem Linked') }).expect(201))
        .body,
    );
    const linkKey = randomUUID();
    const path = `/organization/programs/${program.id}/work-locations`;
    const linkBody = { workLocationId: location.id, startDate: '2026-09-01' };
    const link = programWorkLocationSchema.parse(
      (await post(admin, path, linkBody, linkKey).expect(201)).body,
    );
    const replayedLink = await post(admin, path, linkBody, linkKey);
    expect(replayedLink.status).toBe(201);
    expect(programWorkLocationSchema.parse(replayedLink.body).id).toBe(link.id);
    expect(await prisma.programWorkLocation.count({ where: { programId: program.id } })).toBe(1);
    // The same key against another program's link route is a different request.
    const otherProgram = programSchema.parse(
      (await post(admin, '/organization/programs', { name: unique('Idem Other') }).expect(201))
        .body,
    );
    const crossRoute = await post(
      admin,
      `/organization/programs/${otherProgram.id}/work-locations`,
      linkBody,
      linkKey,
    );
    expect(crossRoute.status).toBe(409);
  });

  it('stores only a hash of the request, the route scope and the successful response', async () => {
    const key = randomUUID();
    const body = { title: unique('Idem Stored'), description: 'Synthetic description' };
    await post(admin, '/organization/positions', body, key).expect(201);
    const row = await prisma.idempotencyKey.findFirstOrThrow({ where: { key } });
    expect(row).toMatchObject({
      actorUserId: admin.user.id,
      scope: 'POST /organization/positions',
      responseStatus: 201,
    });
    expect(row.requestHash).toHaveLength(32);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(24 * 60 * 60 * 1000);
    const columns = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'idempotency_keys'
      ORDER BY column_name`;
    expect(columns.map((c) => c.column_name)).toEqual([
      'actor_user_id',
      'created_at',
      'expires_at',
      'id',
      'key',
      'request_hash',
      'response_body',
      'response_status',
      'scope',
    ]);
    // The database refuses records of failures and oversized or malformed rows.
    await expect(
      prisma.$executeRaw`UPDATE idempotency_keys SET response_status = 409 WHERE id = ${row.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`UPDATE idempotency_keys SET request_hash = '\\x00'::bytea WHERE id = ${row.id}::uuid`,
    ).rejects.toThrow();
  });

  it('expires after 24 hours: the key then starts a new request, and expired rows are purged', async () => {
    const key = randomUUID();
    const name = unique('Idem Expiry');
    await post(admin, '/organization/programs', { name }, key).expect(201);

    // Just inside the window: still replayed.
    clock.advance(24 * 60 * 60 * 1000 - 1_000);
    admin = { user: admin.user, session: await signIn(app, admin.user) };
    otherAdmin = { user: otherAdmin.user, session: await signIn(app, otherAdmin.user) };
    const inside = await post(admin, '/organization/programs', { name }, key);
    expect(inside.headers['idempotency-replayed']).toBe('true');

    // After the window: not a replay. The identical request is processed afresh (and here
    // refused as a duplicate name), and a new payload with the same key succeeds.
    clock.advance(2_000);
    const after = await post(admin, '/organization/programs', { name }, key);
    expect(after.status).toBe(409);
    expect(after.headers['idempotency-replayed']).toBeUndefined();
    const renamed = `${name} renewed`;
    await post(admin, '/organization/programs', { name: renamed }, key).expect(201);
    expect(await programsNamed(renamed)).toBe(1);
    const rows = await prisma.idempotencyKey.findMany({
      where: { key, actorUserId: admin.user.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expiresAt.getTime()).toBeGreaterThan(clock.nowMs());

    // Rows that expired before this write were purged opportunistically.
    expect(await prisma.idempotencyKey.count({ where: { expiresAt: { lte: clock.now() } } })).toBe(
      0,
    );
  });
});
