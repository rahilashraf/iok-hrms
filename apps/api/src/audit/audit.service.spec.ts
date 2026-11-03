import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../common/clock.js';
import { runWithRequestContext } from '../common/context/request-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AuditService, InvalidAuditEventError } from './audit.service.js';

function setup() {
  const create = vi.fn((args: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: 'evt-1', occurredAt: args.data.occurredAt as Date }),
  );
  const prisma = { auditEvent: { create } } as unknown as PrismaService;
  const clock = new ManualClock(Date.UTC(2026, 10, 3, 15, 30));
  return { service: new AuditService(prisma, clock), create, clock };
}

const userId = '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d';

describe('AuditService.record', () => {
  it('maps a USER event and timestamps it with the clock', async () => {
    const { service, create } = setup();
    await service.record({
      action: 'access.role.updated',
      actor: { type: 'USER', userId },
      subject: { type: 'role', id: 'r-1' },
    });
    expect(create.mock.calls[0]?.[0].data).toEqual({
      occurredAt: new Date(Date.UTC(2026, 10, 3, 15, 30)),
      actorType: 'USER',
      actorUserId: userId,
      actorLabel: null,
      action: 'access.role.updated',
      outcome: 'SUCCESS',
      source: 'SYSTEM',
      subjectType: 'role',
      subjectId: 'r-1',
      correlationId: null,
      reason: null,
      ipAddress: null,
      userAgent: null,
    });
  });

  it('takes correlation ID, IP and user agent from the request context', async () => {
    const { service, create } = setup();
    await runWithRequestContext(
      {
        correlationId: 'corr-audit-0001',
        method: 'POST',
        path: '/api/v1/x',
        ipAddress: '::ffff:192.0.2.10',
        userAgent: 'agent/1.0',
      },
      () =>
        service.record({
          action: 'auth.login.failed',
          outcome: 'FAILURE',
          actor: { type: 'SYSTEM', label: 'auth' },
        }),
    );
    expect(create.mock.calls[0]?.[0].data).toMatchObject({
      source: 'API',
      correlationId: 'corr-audit-0001',
      ipAddress: '192.0.2.10',
      userAgent: 'agent/1.0',
    });
  });

  it('drops an IP value that is not an IP literal', async () => {
    const { service, create } = setup();
    await runWithRequestContext(
      {
        correlationId: 'c-12345678',
        method: 'GET',
        path: '/',
        ipAddress: 'not-an-ip',
        userAgent: undefined,
      },
      () => service.record({ action: 'probe.ip.check', actor: { type: 'SYSTEM', label: 's' } }),
    );
    expect(create.mock.calls[0]?.[0].data.ipAddress).toBeNull();
  });

  it('writes through the transaction client when one is given', async () => {
    const { service, create } = setup();
    const txCreate = vi.fn(() => Promise.resolve({ id: 'evt-tx', occurredAt: new Date() }));
    const tx = { auditEvent: { create: txCreate } };
    await service.record(
      { action: 'probe.tx.used', actor: { type: 'CLI', label: 'op' } },
      tx as unknown as Parameters<AuditService['record']>[1],
    );
    expect(txCreate).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('redacts secret fields in details', async () => {
    const { service, create } = setup();
    await service.record({
      action: 'identity.user.created',
      actor: { type: 'SYSTEM', label: 's' },
      details: { email: 'p@example.org', password: 'pw', nested: { recoveryCodes: ['a', 'b'] } },
    });
    expect(create.mock.calls[0]?.[0].data.details).toEqual({
      email: 'p@example.org',
      password: '[REDACTED]',
      nested: { recoveryCodes: '[REDACTED]' },
    });
  });

  it.each([
    ['bad action', { action: 'Login Failed', actor: { type: 'SYSTEM', label: 's' } }],
    ['single-segment action', { action: 'login', actor: { type: 'SYSTEM', label: 's' } }],
    ['USER without uuid', { action: 'a.b', actor: { type: 'USER', userId: 'x' } }],
    ['SYSTEM without label', { action: 'a.b', actor: { type: 'SYSTEM', label: ' ' } }],
    ['unknown field', { action: 'a.b', actor: { type: 'SYSTEM', label: 's' }, password: 'x' }],
    [
      'oversized reason',
      { action: 'a.b', actor: { type: 'SYSTEM', label: 's' }, reason: 'r'.repeat(1001) },
    ],
  ])('rejects invalid input: %s', async (_label, input) => {
    const { service, create } = setup();
    await expect(service.record(input as never)).rejects.toBeInstanceOf(InvalidAuditEventError);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects details that are too large even after redaction limits', async () => {
    const { service, create } = setup();
    const details = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`field${i}`, 'v'.repeat(400)]),
    );
    await expect(
      service.record({
        action: 'probe.big.details',
        actor: { type: 'SYSTEM', label: 's' },
        details,
      }),
    ).rejects.toThrow(/details exceed 16384 bytes/);
    expect(create).not.toHaveBeenCalled();
  });
});
