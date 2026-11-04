import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  auditEventListResponseSchema,
  type AuditEventListResponse,
  problemDetailsSchema,
  roleSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../src/audit-log/audit-log.service.js';
import { AuditService } from '../src/audit/audit.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { authed } from './support/invitations.js';

// Synthetic secret-shaped values, assembled at runtime so scanners do not flag fixtures.
const FAKE_PASSWORD = ['Hunter', 'Two', 'Synthetic', '42'].join('-');
const FAKE_TOKEN = ['tok', 'Abc123Def456Ghi789Jkl012Mno345Pqr'].join('_');

const FORBIDDEN_KEYS = /hash|token|password|secret|cookie|csrf|userAgent|ipAddress/i;

function keysOf(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, into));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      keysOf(v, into);
    }
  }
  return into;
}

/**
 * The read-only audit-log API (Batch 9, decision Q11) against real PostgreSQL. Audit rows
 * cannot be deleted, so every test scopes its queries by a unique subject or correlation ID.
 */
describe('audit log API (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let audit: AuditService;
  let owner: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    audit = app.get(AuditService);
    owner = await actorWith(app, ['OWNER'], 'Audit Owner');
  });

  afterAll(async () => {
    await app.close();
  });

  async function list(actor: Actor, query: Record<string, string>) {
    const res = await authed(app, actor).get(
      `/audit/events?${new URLSearchParams(query).toString()}`,
    );
    return res;
  }

  async function page(
    actor: Actor,
    query: Record<string, string>,
  ): Promise<AuditEventListResponse> {
    const res = await list(actor, query);
    expect(res.status, res.text).toBe(200);
    return auditEventListResponseSchema.parse(res.body);
  }

  describe('who may read', () => {
    it('Owner may; Admin, Payroll Staff and Employee may not (decision Q3)', async () => {
      const subjectId = randomUUID();
      await audit.record({
        action: 'identity.user.updated',
        actor: { type: 'SYSTEM', label: 'audit-read-test' },
        subject: { type: 'user', id: subjectId },
      });
      const result = await page(owner, { subjectType: 'user', subjectId });
      expect(result.events).toHaveLength(1);

      for (const roles of [
        ['ADMIN'],
        ['PAYROLL_STAFF'],
        ['EMPLOYEE'],
        ['ADMIN', 'EMPLOYEE'],
      ] as const) {
        const actor = await actorWith(app, roles);
        const res = await list(actor, {});
        expect(res.status, roles.join('+')).toBe(403);
        expect(problemDetailsSchema.parse(res.body).code).toBe('FORBIDDEN');
      }
    });

    it('needs a session', async () => {
      const res = await request(httpServer(app)).get('/api/v1/audit/events');
      expect(res.status).toBe(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
    });

    it('a custom role with audit.read grants it; revoked or future grants do not', async () => {
      const created = await authed(app, owner).post('/access/roles', {
        name: `Auditor ${randomUUID().slice(0, 6)}`,
        permissionKeys: ['audit.read'],
        grantableScopes: ['ORGANIZATION'],
      });
      expect(created.status, created.text).toBe(201);
      const role = roleSchema.parse(created.body);

      const auditor = await createTestUser(app, { displayName: 'Custom Auditor' });
      const grantId = await grantRole(app, auditor.id, { id: role.id }, 'ORGANIZATION');
      const actor = { user: auditor, session: await signIn(app, auditor) };
      expect((await list(actor, { pageSize: '1' })).status).toBe(200);

      // Revoked: refused on the very next request.
      await prisma.userRoleGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      expect((await list(actor, {})).status).toBe(403);

      // A grant that only starts tomorrow confers nothing today.
      const later = await createTestUser(app, { displayName: 'Future Auditor' });
      const future = await prisma.userRoleGrant.create({
        data: {
          userId: later.id,
          roleId: role.id,
          scopeType: 'ORGANIZATION',
          validFrom: new Date(Date.now() + 86_400_000),
          grantedAt: new Date(),
        },
        select: { id: true },
      });
      expect(future.id).toBeTruthy();
      await grantRole(app, later.id, 'EMPLOYEE');
      const laterActor = { user: later, session: await signIn(app, later) };
      expect((await list(laterActor, {})).status).toBe(403);
    });

    it('is read-only: no method changes or exports events', async () => {
      const server = httpServer(app);
      for (const method of ['post', 'put', 'patch', 'delete'] as const) {
        const agent = request(server);
        const res = await agent[method]('/api/v1/audit/events')
          .set('cookie', owner.session.cookie)
          .set('x-csrf-token', owner.session.csrfToken)
          .send({});
        expect([404, 405], method).toContain(res.status);
      }
      for (const path of ['/audit/events/export', '/audit/events.csv', '/audit']) {
        expect((await authed(app, owner).get(path)).status, path).toBe(404);
      }
    });
  });

  describe('ordering and pagination', () => {
    it('is newest first with a deterministic tie-breaker, and pages without gaps or repeats', async () => {
      const correlationId = `audit-page-${randomUUID()}`;
      const same = new Date('2026-10-01T10:00:00.000Z');
      const older = new Date('2026-10-01T09:00:00.000Z');
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const row = await prisma.auditEvent.create({
          data: {
            occurredAt: i < 4 ? same : older,
            actorType: 'SYSTEM',
            actorLabel: 'pagination-test',
            action: 'identity.user.updated',
            outcome: 'SUCCESS',
            source: 'SYSTEM',
            correlationId,
          },
          select: { id: true },
        });
        ids.push(row.id);
      }
      const expected = [...ids.slice(0, 4)]
        .sort()
        .reverse()
        .concat(ids[4] ?? '');

      const seen: string[] = [];
      let cursor: string | null = null;
      let requests = 0;
      do {
        const result: AuditEventListResponse = await page(owner, {
          correlationId,
          pageSize: '2',
          ...(cursor ? { cursor } : {}),
        });
        expect(result.events.length).toBeLessThanOrEqual(2);
        seen.push(...result.events.map((e) => e.id));
        cursor = result.nextCursor;
        requests += 1;
      } while (cursor && requests < 10);
      expect(seen).toEqual(expected);
      expect(requests).toBe(3);
    });

    it('bounds the page size and rejects invalid queries with problem+json', async () => {
      const invalid: Record<string, string>[] = [
        { pageSize: '101' },
        { pageSize: '0' },
        { cursor: 'not a cursor!' },
        { cursor: Buffer.from('2026-01-01T00:00:00.000Z|nope').toString('base64url') },
        { from: '2026-11-04T00:00:00Z', to: '2026-11-01T00:00:00Z' },
        { action: "auth.login'; DROP TABLE audit_events; --" },
        { subjectId: 'x' },
        { unknown: '1' },
      ];
      for (const query of invalid) {
        const res = await list(owner, query);
        expect(res.status, JSON.stringify(query)).toBe(400);
        const body = problemDetailsSchema.parse(res.body);
        expect(body.code).toBe('VALIDATION_FAILED');
        expect(body.correlationId).toBe(res.headers['x-correlation-id']);
      }
      expect((await page(owner, { pageSize: '100' })).events.length).toBeLessThanOrEqual(100);
    });

    it('round-trips cursors and refuses tampered ones', () => {
      const cursor = { occurredAt: new Date('2026-11-01T12:00:00.123Z'), id: randomUUID() };
      expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
      expect(decodeCursor(Buffer.from('2026-11-01T12:00:00Z|x').toString('base64url'))).toBeNull();
      expect(decodeCursor(Buffer.from(`a|${cursor.id}|b`).toString('base64url'))).toBeNull();
    });
  });

  describe('filters', () => {
    it('filters by action, category, outcome, actor, subject, correlation and time', async () => {
      const subjectId = randomUUID();
      const correlationId = `audit-filter-${randomUUID()}`;
      const actorUser = owner.user.id;
      const base = { subject: { type: 'user', id: subjectId }, correlationId } as const;
      await audit.record({
        ...base,
        action: 'auth.login.failed',
        outcome: 'FAILURE',
        actor: { type: 'USER', userId: actorUser },
      });
      await audit.record({
        ...base,
        action: 'access.grant.created',
        actor: { type: 'USER', userId: actorUser },
      });
      await audit.record({
        ...base,
        action: 'access.denied',
        outcome: 'DENIED',
        actor: { type: 'SYSTEM', label: 'filter-test' },
      });

      const scoped = { correlationId };
      const actions = async (q: Record<string, string>) =>
        (await page(owner, { ...scoped, ...q })).events.map((e) => e.action).sort();

      expect(await actions({})).toEqual([
        'access.denied',
        'access.grant.created',
        'auth.login.failed',
      ]);
      expect(await actions({ action: 'access.denied' })).toEqual(['access.denied']);
      expect(await actions({ category: 'access' })).toEqual([
        'access.denied',
        'access.grant.created',
      ]);
      expect(await actions({ outcome: 'FAILURE' })).toEqual(['auth.login.failed']);
      expect(await actions({ actorUserId: actorUser })).toEqual([
        'access.grant.created',
        'auth.login.failed',
      ]);
      expect(await actions({ subjectType: 'user', subjectId })).toHaveLength(3);
      expect(await actions({ subjectType: 'role' })).toEqual([]);
      expect(await actions({ from: new Date(Date.now() + 60_000).toISOString() })).toEqual([]);
      expect(await actions({ to: new Date(Date.now() - 3_600_000).toISOString() })).toEqual([]);
    });
  });

  describe('safe content', () => {
    it('returns names, a coarsened IP and redacted details; never secrets or the user agent', async () => {
      const subject = await createTestUser(app, { displayName: 'Audited Person' });
      const correlationId = `audit-safe-${randomUUID()}`;
      await prisma.auditEvent.create({
        data: {
          actorType: 'USER',
          actorUserId: owner.user.id,
          action: 'identity.user.updated',
          outcome: 'SUCCESS',
          source: 'API',
          subjectType: 'user',
          subjectId: subject.id,
          correlationId,
          // Written directly (bypassing the writer's redaction) to prove the read side redacts too.
          reason: `password is ${FAKE_PASSWORD}`,
          details: { field: 'displayName', password: FAKE_PASSWORD, nested: { token: FAKE_TOKEN } },
          ipAddress: '203.0.113.77',
          userAgent: 'Mozilla/5.0 Synthetic',
        },
      });
      const res = await list(owner, { correlationId });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
      const [event] = auditEventListResponseSchema.parse(res.body).events;
      expect(event).toMatchObject({
        actor: { type: 'USER', userId: owner.user.id, displayName: 'Audit Owner' },
        subject: { type: 'user', id: subject.id, displayName: 'Audited Person' },
        approximateIp: '203.0.113.x',
        correlationId,
      });
      expect(res.text).not.toContain(FAKE_PASSWORD);
      expect(res.text).not.toContain(FAKE_TOKEN);
      expect(res.text).not.toContain('203.0.113.77');
      expect(res.text).not.toContain('Mozilla');
      expect(event?.details).toMatchObject({ field: 'displayName' });
      const keys = [...keysOf(res.body)].filter((k) => FORBIDDEN_KEYS.test(k));
      // Redacted detail keys may remain with masked values; no top-level secret fields exist.
      expect(Object.keys(event ?? {}).filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);
      expect(keys.every((k) => k === 'password' || k === 'token')).toBe(true);
    });

    it('reading changes nothing: no rows are written, altered or removed', async () => {
      const before = await prisma.auditEvent.count();
      const sample = await prisma.auditEvent.findFirstOrThrow({ orderBy: { occurredAt: 'asc' } });
      await page(owner, { pageSize: '100' });
      await page(owner, { pageSize: '100', category: 'auth' });
      // The guard records denied requests; successful reads record nothing.
      expect(await prisma.auditEvent.count()).toBe(before);
      expect(await prisma.auditEvent.findUniqueOrThrow({ where: { id: sample.id } })).toEqual(
        sample,
      );
    });
  });
});
