import { describe, expect, it } from 'vitest';
import { AUDIT_ACTION_FORMAT, AUDIT_ACTIONS, auditEventListQuerySchema } from './audit.js';
import { PERMISSION_BY_KEY, SYSTEM_ROLES } from './permissions.js';

describe('audit-log query', () => {
  it('defaults the page size and accepts every filter', () => {
    const parsed = auditEventListQuerySchema.parse({
      action: 'auth.login.failed',
      category: 'auth',
      outcome: 'DENIED',
      actorUserId: '0193a1a1-0000-7000-8000-000000000001',
      subjectType: 'user',
      subjectId: '0193a1a1-0000-7000-8000-000000000002',
      correlationId: 'req-12345678',
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-04T00:00:00Z',
      cursor: 'abc_DEF-123',
    });
    expect(parsed.pageSize).toBe(50);
    expect(auditEventListQuerySchema.parse({ pageSize: '100' }).pageSize).toBe(100);
  });

  it.each([
    [{ pageSize: '0' }],
    [{ pageSize: '101' }],
    [{ pageSize: '1e3' }],
    [{ action: 'DROP TABLE' }],
    [{ action: 'auth' }],
    [{ category: 'payroll' }],
    [{ outcome: 'OK' }],
    [{ actorUserId: 'me' }],
    [{ subjectId: 'abc' }], // needs subjectType
    [{ subjectType: 'User' }],
    [{ correlationId: 'short' }],
    [{ from: 'yesterday' }],
    [{ from: '2026-11-04T00:00:00Z', to: '2026-11-01T00:00:00Z' }],
    [{ cursor: 'not a cursor!' }],
    [{ limit: '10' }],
  ])('rejects %j', (query) => {
    expect(auditEventListQuerySchema.safeParse(query).success).toBe(false);
  });

  it('lists only well-formed, unique actions', () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
    for (const action of AUDIT_ACTIONS) expect(action).toMatch(AUDIT_ACTION_FORMAT);
  });
});

describe('audit.read permission (decision Q3, Q11)', () => {
  it('is active, organisation-wide and sensitive', () => {
    expect(PERMISSION_BY_KEY.get('audit.read')).toMatchObject({
      status: 'ACTIVE',
      allowedScopes: ['ORGANIZATION'],
      sensitivity: 'SENSITIVE',
    });
  });

  it('belongs to Owner but not automatically to Admin', () => {
    expect(SYSTEM_ROLES.OWNER.permissions).toContain('audit.read');
    expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain('audit.read');
    expect(SYSTEM_ROLES.PAYROLL_STAFF.permissions).not.toContain('audit.read');
    expect(SYSTEM_ROLES.EMPLOYEE.permissions).not.toContain('audit.read');
  });
});
