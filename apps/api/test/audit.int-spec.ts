import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService, InvalidAuditEventError } from '../src/audit/audit.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp } from './helpers.js';
import { ProbeModule } from './support/probe.module.js';

// Synthetic token, assembled at runtime so secret scanners do not flag the test fixture.
const FAKE_TOKEN = ['AbC123', 'xYz789'].join('');

/**
 * Real-PostgreSQL tests for the append-only audit trail. Audit rows cannot be deleted
 * (that is the point), so every test uses unique subject IDs / correlation IDs instead of
 * cleaning up. Only the guarded *_test database is ever used.
 */
describe('audit logging (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let audit: AuditService;

  // A stand-in "business" table, so transactional behaviour is tested with a real change.
  const PROBE_TABLE = 'zz_audit_probe_business_changes';

  beforeAll(async () => {
    app = await startApp(undefined, { extraModules: [ProbeModule] });
    prisma = app.get(PrismaService);
    audit = app.get(AuditService);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (id uuid PRIMARY KEY, label text NOT NULL)`,
    );
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${PROBE_TABLE}`);
    await app.close();
  });

  const systemActor = { type: 'SYSTEM', label: 'integration-test' } as const;

  async function auditRowsFor(subjectId: string) {
    return prisma.auditEvent.findMany({ where: { subjectId }, orderBy: { occurredAt: 'asc' } });
  }

  async function businessRow(id: string) {
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM ${PROBE_TABLE} WHERE id = $1::uuid`,
      id,
    );
    return rows[0];
  }

  describe('creating events', () => {
    it('stores every field for a USER actor', async () => {
      const subjectId = randomUUID();
      const userId = randomUUID();
      const recorded = await audit.record({
        action: 'access.role.updated',
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId },
        subject: { type: 'role', id: subjectId },
        reason: 'Quarterly access review',
        details: { changedFields: ['name', 'permissions'] },
        correlationId: 'audit-test-corr-0001',
      });

      const [row] = await auditRowsFor(subjectId);
      expect(row).toMatchObject({
        id: recorded.id,
        actorType: 'USER',
        actorUserId: userId,
        actorLabel: null,
        action: 'access.role.updated',
        outcome: 'SUCCESS',
        source: 'SYSTEM',
        subjectType: 'role',
        reason: 'Quarterly access review',
        correlationId: 'audit-test-corr-0001',
        details: { changedFields: ['name', 'permissions'] },
      });
      expect(row?.occurredAt).toBeInstanceOf(Date);
      // UUIDv7: time-ordered identifiers.
      expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    });

    it.each([
      ['SYSTEM', { type: 'SYSTEM', label: 'scheduler' }],
      ['CLI', { type: 'CLI', label: 'bootstrap:owner (operator: J. Example)' }],
    ] as const)('stores a %s actor by label', async (type, actor) => {
      const subjectId = randomUUID();
      await audit.record({
        action: 'system.probe.ran',
        actor,
        subject: { type: 'probe', id: subjectId },
        source: type === 'CLI' ? 'CLI' : 'SYSTEM',
        outcome: 'FAILURE',
      });
      const [row] = await auditRowsFor(subjectId);
      expect(row).toMatchObject({
        actorType: type,
        actorUserId: null,
        actorLabel: actor.label,
        outcome: 'FAILURE',
      });
    });

    it('redacts secrets in details before they reach the database', async () => {
      const subjectId = randomUUID();
      await audit.record({
        action: 'identity.invitation.created',
        actor: systemActor,
        subject: { type: 'invitation', id: subjectId },
        details: {
          email: 'synthetic@example.org',
          activationToken: 'tok_live_should_not_be_stored',
          nested: { password: 'P@ssw0rd-never', kioskPin: '1234' },
          note: 'db=postgresql://iok:DbPw123@host/db',
        },
      });
      const [row] = await auditRowsFor(subjectId);
      const stored = JSON.stringify(row?.details);
      expect(stored).not.toContain('tok_live_should_not_be_stored');
      expect(stored).not.toContain('P@ssw0rd-never');
      expect(stored).not.toContain('1234');
      expect(stored).not.toContain('DbPw123');
      expect(row?.details).toMatchObject({
        activationToken: '[REDACTED]',
        nested: { password: '[REDACTED]' },
      });
    });

    it('rejects malformed events before writing anything', async () => {
      const subjectId = randomUUID();
      await expect(
        audit.record({
          action: 'Not A Valid Action',
          actor: systemActor,
          subject: { type: 'probe', id: subjectId },
        }),
      ).rejects.toBeInstanceOf(InvalidAuditEventError);
      await expect(
        audit.record({ action: 'probe.bad', actor: { type: 'USER', userId: 'not-a-uuid' } }),
      ).rejects.toBeInstanceOf(InvalidAuditEventError);
      await expect(
        audit.record({
          action: 'probe.too_big',
          actor: systemActor,
          details: {
            items: Array.from({ length: 25 }, () => 'x'.repeat(500)),
            more: 'y'.repeat(500),
          },
          subject: { type: 'probe', id: subjectId },
        }),
      ).resolves.toBeDefined(); // bounded by redaction limits, still under 16 KiB
      expect(await auditRowsFor(subjectId)).toHaveLength(1);
    });
  });

  describe('free-text protection', () => {
    it('stores reasons and actor labels with secrets and identifiers redacted', async () => {
      const id = randomUUID();
      const secrets = [
        'Welcome2026!',
        FAKE_TOKEN,
        'DbPw-991',
        '046 454 286',
        '00123456789',
        'Op3rator!',
      ];
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'reset')`,
          id,
        );
        await audit.record(
          {
            action: 'identity.password.reset',
            actor: { type: 'CLI', label: 'reset-tool operator=J. Example password=Op3rator!' },
            subject: { type: 'probe', id },
            reason:
              `Locked out; temporary password is Welcome2026! sent with token=${FAKE_TOKEN}. ` +
              'Restored from postgresql://iok:DbPw-991@db.internal/iok, SIN 046 454 286 and ' +
              'account number 00123456789 verified by HR.',
          },
          tx,
        );
      });

      const rows = await prisma.$queryRawUnsafe<{ reason: string; actor_label: string }[]>(
        'SELECT reason, actor_label FROM audit_events WHERE subject_id = $1',
        id,
      );
      expect(rows).toHaveLength(1);
      const stored = JSON.stringify(rows[0]);
      for (const secret of secrets) expect(stored).not.toContain(secret);

      // Still useful: the narrative and non-secret facts survive.
      expect(rows[0]?.reason).toBe(
        'Locked out; temporary password is [REDACTED] sent with token=[REDACTED]. ' +
          'Restored from postgresql://iok:[REDACTED]@db.internal/iok, SIN [REDACTED] and ' +
          'account number [REDACTED] verified by HR.',
      );
      expect(rows[0]?.actor_label).toBe('reset-tool operator=J. Example password=[REDACTED]');
      expect(await businessRow(id)).toBeDefined();
    });

    it('writes nothing, and rolls back the business change, when a reason is invalid', async () => {
      const id = randomUUID();
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'x')`,
            id,
          );
          await audit.record(
            {
              action: 'probe.reason.invalid',
              actor: systemActor,
              subject: { type: 'probe', id },
              reason: `${'r'.repeat(989)} pin: 1`,
            },
            tx,
          );
        }),
      ).rejects.toBeInstanceOf(InvalidAuditEventError);
      expect(await businessRow(id)).toBeUndefined();
      expect(await auditRowsFor(id)).toHaveLength(0);
    });
  });

  describe('request context propagation', () => {
    it('fills correlation ID, source, IP and user agent from the HTTP request', async () => {
      const correlationId = `audit-http-${randomUUID()}`;
      const res = await request(httpServer(app))
        .post('/api/v1/__probe/audit')
        .set('x-correlation-id', correlationId)
        .set('user-agent', 'IOK-Integration-Test/1.0');
      expect(res.status).toBe(201);

      const row = await prisma.auditEvent.findUniqueOrThrow({
        where: { id: (res.body as { id: string }).id },
      });
      expect(row).toMatchObject({
        correlationId,
        source: 'API',
        userAgent: 'IOK-Integration-Test/1.0',
        details: { field: 'name', password: '[REDACTED]' },
      });
      expect(row.ipAddress).toMatch(/^(127\.0\.0\.1|::1)$/);
    });
  });

  describe('transactions', () => {
    it('commits the audit row together with the business change', async () => {
      const id = randomUUID();
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'created')`,
          id,
        );
        await audit.record(
          { action: 'probe.change.created', actor: systemActor, subject: { type: 'probe', id } },
          tx,
        );
      });

      expect(await businessRow(id)).toBeDefined();
      expect(await auditRowsFor(id)).toHaveLength(1);
    });

    it('rolls back the audit row when the business change fails afterwards', async () => {
      const id = randomUUID();
      await expect(
        prisma.$transaction(async (tx) => {
          await audit.record(
            { action: 'probe.change.created', actor: systemActor, subject: { type: 'probe', id } },
            tx,
          );
          // Primary-key violation after the audit write.
          await tx.$executeRawUnsafe(
            `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'a')`,
            id,
          );
          await tx.$executeRawUnsafe(
            `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'b')`,
            id,
          );
        }),
      ).rejects.toThrow();

      expect(await businessRow(id)).toBeUndefined();
      expect(await auditRowsFor(id)).toHaveLength(0);
    });

    it('rolls back the business change when the audit write fails', async () => {
      const id = randomUUID();
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'created')`,
            id,
          );
          await audit.record(
            { action: 'INVALID', actor: systemActor, subject: { type: 'probe', id } },
            tx,
          );
        }),
      ).rejects.toBeInstanceOf(InvalidAuditEventError);

      expect(await businessRow(id)).toBeUndefined();
      expect(await auditRowsFor(id)).toHaveLength(0);
    });

    it('rolls back the business change when the database rejects the audit row', async () => {
      const id = randomUUID();
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            `INSERT INTO ${PROBE_TABLE} (id, label) VALUES ($1::uuid, 'created')`,
            id,
          );
          // Bypass the service validation to prove the database CHECK also protects the trail.
          await tx.$executeRawUnsafe(
            `INSERT INTO audit_events (id, actor_type, action, outcome, source, subject_type, subject_id)
             VALUES ($1::uuid, 'USER', 'probe.missing_user', 'SUCCESS', 'API', 'probe', $2)`,
            randomUUID(),
            id,
          );
        }),
      ).rejects.toThrow(/audit_events_actor_check/);

      expect(await businessRow(id)).toBeUndefined();
    });
  });

  describe('database-level append-only protection', () => {
    async function seedEvent() {
      const subjectId = randomUUID();
      const { id } = await audit.record({
        action: 'probe.immutable.created',
        actor: systemActor,
        subject: { type: 'probe', id: subjectId },
      });
      return { id, subjectId };
    }

    it('rejects UPDATE, even by the table owner', async () => {
      const { id } = await seedEvent();
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE audit_events SET action = 'probe.tampered' WHERE id = $1::uuid`,
          id,
        ),
      ).rejects.toThrow(/append-only: UPDATE is not permitted/);
      await expect(
        prisma.auditEvent.update({ where: { id }, data: { reason: 'tampered' } }),
      ).rejects.toThrow(/append-only/);
      expect((await prisma.auditEvent.findUniqueOrThrow({ where: { id } })).action).toBe(
        'probe.immutable.created',
      );
    });

    it('rejects DELETE', async () => {
      const { id } = await seedEvent();
      await expect(
        prisma.$executeRawUnsafe(`DELETE FROM audit_events WHERE id = $1::uuid`, id),
      ).rejects.toThrow(/append-only: DELETE is not permitted/);
      await expect(prisma.auditEvent.deleteMany({ where: { id } })).rejects.toThrow(/append-only/);
      expect(await prisma.auditEvent.findUnique({ where: { id } })).not.toBeNull();
    });

    it('rejects TRUNCATE', async () => {
      await seedEvent();
      await expect(prisma.$executeRawUnsafe('TRUNCATE audit_events')).rejects.toThrow(
        /append-only: TRUNCATE is not permitted/,
      );
      expect(await prisma.auditEvent.count()).toBeGreaterThan(0);
    });

    it('enforces the action format and details shape in the database', async () => {
      const insert = (action: string, details: string) =>
        prisma.$executeRawUnsafe(
          `INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source, details)
           VALUES ($1::uuid, 'SYSTEM', 'raw-sql', $2, 'SUCCESS', 'SYSTEM', $3::jsonb)`,
          randomUUID(),
          action,
          details,
        );
      await expect(insert('Bad Action', '{}')).rejects.toThrow(/audit_events_action_format_check/);
      await expect(insert('probe.array', '[1,2,3]')).rejects.toThrow(/audit_events_details_check/);
    });
  });
});
