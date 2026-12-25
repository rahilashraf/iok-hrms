import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../common/clock.js';
import { runWithRequestContext } from '../common/context/request-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AuditService, InvalidAuditEventError } from './audit.service.js';

// Synthetic token, assembled at runtime so secret scanners do not flag the test fixture.
const FAKE_TOKEN = ['AbC123', 'xYz789'].join('');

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
      actorDeviceId: null,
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

  it('maps a DEVICE actor to the device foreign key only (Batch 4.2)', async () => {
    const { service, create } = setup();
    const deviceId = '5d2f8a1e-3c4b-4a6d-8e9f-0a1b2c3d4e5f';
    await service.record({
      action: 'kiosk.device.enrolled',
      actor: { type: 'DEVICE', deviceId },
      subject: { type: 'kiosk_device', id: deviceId },
    });
    expect(create.mock.calls[0]?.[0].data).toMatchObject({
      actorType: 'DEVICE',
      actorUserId: null,
      actorDeviceId: deviceId,
      actorLabel: null,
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

describe('AuditService.record free-text protection', () => {
  const actor = { type: 'SYSTEM', label: 'hr-console' } as const;

  async function storedReason(reason: string) {
    const { service, create } = setup();
    await service.record({ action: 'probe.reason.recorded', actor, reason });
    return create.mock.calls[0]?.[0].data.reason as string;
  }

  it.each([
    ['password', 'Reset after lockout; temporary password is Welcome2026!', 'Welcome2026!'],
    ['password (key=value)', 'Unlocked account, password=Hunter2-Example', 'Hunter2-Example'],
    ['token', `Re-sent activation link with token=${FAKE_TOKEN}`, FAKE_TOKEN],
    ['bearer credential', 'Sync rejected: Bearer qwe123RTY456uio', 'qwe123RTY456uio'],
    ['database credential', 'Restored from postgresql://iok:DbPw-991@db.internal/iok', 'DbPw-991'],
    ['SIN', 'Corrected SIN 046 454 286 after HR review', '046 454 286'],
    ['bank account', 'Updated deposit account number 00123456789', '00123456789'],
    ['card number', 'Refund to card 4111 1111 1111 1111 approved', '4111 1111 1111 1111'],
    ['kiosk PIN', 'Kiosk PIN reset to 4821 by supervisor', '4821'],
  ])('redacts a %s embedded in the reason', async (_label, reason, secret) => {
    const stored = await storedReason(reason);
    expect(stored).not.toContain(secret);
    expect(stored).toContain('[REDACTED]');
  });

  it('keeps legitimate reasons exactly as written', async () => {
    const reason =
      'Quarterly access review: removed payroll access for role 0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d (ticket HR-1042)';
    expect(await storedReason(reason)).toBe(reason);
  });

  it('keeps the reason understandable around the redaction', async () => {
    expect(await storedReason('Reset after lockout; temporary password is Welcome2026!')).toBe(
      'Reset after lockout; temporary password is [REDACTED]',
    );
  });

  it('still validates the raw reason before redacting (no bypass)', async () => {
    const { service, create } = setup();
    // Too long before redaction: rejected, even though redaction would not shorten it enough.
    await expect(
      service.record({ action: 'a.b', actor, reason: `password=${'x'.repeat(1000)}` }),
    ).rejects.toBeInstanceOf(InvalidAuditEventError);
    // Blank after trimming: rejected.
    await expect(service.record({ action: 'a.b', actor, reason: '   ' })).rejects.toBeInstanceOf(
      InvalidAuditEventError,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects, rather than truncates, a reason that redaction pushes past the limit', async () => {
    const { service, create } = setup();
    // 989 characters + " pin: 1" (7) = 996, valid; redaction adds 9 characters -> 1005.
    const reason = `${'r'.repeat(989)} pin: 1`;
    expect(reason.length).toBeLessThanOrEqual(1000);
    await expect(service.record({ action: 'a.b', actor, reason })).rejects.toThrow(
      /reason must be at most 1000 characters after redaction/,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('redacts secrets typed into SYSTEM and CLI actor labels', async () => {
    const { service, create } = setup();
    await service.record({
      action: 'identity.owner.bootstrapped',
      actor: { type: 'CLI', label: 'bootstrap:owner operator=J. Example password=Op3rator!' },
    });
    const label = create.mock.calls[0]?.[0].data.actorLabel as string;
    expect(label).not.toContain('Op3rator!');
    expect(label).toContain('operator=J. Example');
  });

  it('applies identifier redaction to string values in details', async () => {
    const { service, create } = setup();
    await service.record({
      action: 'probe.details.recorded',
      actor,
      details: { note: 'SIN 046 454 286 on file', changedFields: ['sin'] },
    });
    expect(create.mock.calls[0]?.[0].data.details).toEqual({
      note: 'SIN [REDACTED] on file',
      changedFields: ['sin'],
    });
  });

  // Owner decision 2026-12-25: only the named, validated employee-ID fields keep a 9-digit value.
  it('keeps a valid 9-digit employee ID in the named fields and nowhere else', async () => {
    const { service, create } = setup();
    await service.record({
      action: 'probe.employee_id.corrected',
      actor,
      reason: 'Typing error: was 046454286, see SIN 046 454 286',
      details: {
        employeeId: '046454286',
        previousEmployeeId: '123456789',
        note: 'ID 046454286 assigned',
        otherId: '046454286',
        nested: { employeeId: '046454286' },
      },
    });
    const data = create.mock.calls[0]?.[0].data as Record<string, unknown>;
    expect(data.details).toEqual({
      employeeId: '046454286',
      previousEmployeeId: '123456789',
      note: 'ID [REDACTED] assigned',
      otherId: '[REDACTED]',
      nested: { employeeId: '[REDACTED]' },
    });
    expect(data.reason).toBe('Typing error: was [REDACTED], see SIN [REDACTED]');
  });

  it.each([
    ['grouped like a SIN', '046 454 286'],
    ['dashed like a SIN', '046-454-286'],
    ['with text around it', 'SIN 046454286'],
    ['with trailing punctuation', '046454286.'],
    ['all zeros then a SIN', '000000000 046454286'],
  ])(
    'still redacts an exempt-named field whose value is not a valid employee ID (%s)',
    async (_, value) => {
      const { service, create } = setup();
      await service.record({
        action: 'probe.employee_id.invalid',
        actor,
        details: { employeeId: value, previousEmployeeId: value },
      });
      const details = create.mock.calls[0]?.[0].data.details as Record<string, string>;
      for (const v of Object.values(details)) {
        expect(v).not.toMatch(/046[ -]?454[ -]?286/);
        expect(v).toContain('[REDACTED]');
      }
    },
  );

  it('redacts credentials in the stored user agent', async () => {
    const { service, create } = setup();
    await runWithRequestContext(
      {
        correlationId: 'c-ua-000001',
        method: 'POST',
        path: '/',
        ipAddress: '127.0.0.1',
        userAgent: 'curl/8.0 token=Leaked123Token',
      },
      () => service.record({ action: 'probe.ua.recorded', actor }),
    );
    const userAgent = create.mock.calls[0]?.[0].data.userAgent as string;
    expect(userAgent).toBe('curl/8.0 token=[REDACTED]');
  });

  it.each([
    ['free-text subject type', { type: 'Payroll Run', id: 'r-1' }],
    ['free-text subject id', { type: 'person', id: 'Jane Example SIN 046454286' }],
    ['URL-ish subject id', { type: 'link', id: 'https://x.example/a?token=1' }],
    ['JWT as subject id', { type: 'session', id: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln' }],
    ['opaque token as subject id', { type: 'invitation', id: 'Zx81QpLm7Yt2Wv9Bn4Kd6Hs3Jf5Gc8Ar' }],
  ])('rejects a %s', async (_label, subject) => {
    const { service, create } = setup();
    await expect(
      service.record({ action: 'probe.subject.checked', actor, subject }),
    ).rejects.toBeInstanceOf(InvalidAuditEventError);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'role', id: '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d' },
    { type: 'payroll_run', id: '2026-11' },
    { type: 'workforce.person', id: 'HR-1042' },
    { type: 'user', id: 'person@example.org' },
  ])('accepts record identifiers as subjects (%o)', async (subject) => {
    const { service } = setup();
    await expect(
      service.record({ action: 'probe.subject.checked', actor, subject }),
    ).resolves.toBeDefined();
  });

  it('rejects an explicit correlation ID that is not a safe token', async () => {
    const { service, create } = setup();
    await expect(
      service.record({ action: 'a.b', actor, correlationId: 'id with password=x' }),
    ).rejects.toBeInstanceOf(InvalidAuditEventError);
    expect(create).not.toHaveBeenCalled();
  });
});
