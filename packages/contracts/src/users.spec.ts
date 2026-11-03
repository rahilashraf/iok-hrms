import { describe, expect, it } from 'vitest';
import {
  adminSessionSchema,
  updateUserRequestSchema,
  userListQuerySchema,
  userSummarySchema,
} from './users.js';

describe('user directory contracts', () => {
  it('applies defaults and parses query-string numbers', () => {
    expect(userListQuerySchema.parse({})).toEqual({
      sort: 'displayName',
      order: 'asc',
      page: 1,
      pageSize: 25,
    });
    expect(userListQuerySchema.parse({ page: '3', pageSize: '100', q: '  ami ' })).toMatchObject({
      page: 3,
      pageSize: 100,
      q: 'ami',
    });
  });

  it.each([
    { page: '0' },
    { page: '01' },
    { page: '-1' },
    { page: '1.5' },
    { page: '' },
    { pageSize: '101' },
    { sort: 'passwordHash' },
    { status: 'DELETED' },
    { roleId: 'x' },
    { q: '' },
    { extra: '1' },
  ])('rejects %o', (query) => {
    expect(userListQuerySchema.safeParse(query).success).toBe(false);
  });

  it('accepts only a display name (with version) in updates: no email, status or roles', () => {
    expect(updateUserRequestSchema.parse({ version: 2, displayName: ' A ' })).toEqual({
      version: 2,
      displayName: 'A',
    });
    for (const extra of [{ email: 'a@example.test' }, { status: 'ACTIVE' }, { roles: [] }]) {
      expect(
        updateUserRequestSchema.safeParse({ version: 1, displayName: 'A', ...extra }).success,
      ).toBe(false);
    }
  });

  it('response schemas are strict: a leaked credential field fails validation', () => {
    const summary = {
      id: '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d',
      email: 'a@example.test',
      displayName: 'A',
      status: 'ACTIVE',
      credentialState: 'PASSWORD_SET',
      createdAt: '2026-11-03T12:00:00.000Z',
      lastLoginAt: null,
      roles: [],
    };
    expect(userSummarySchema.safeParse(summary).success).toBe(true);
    expect(userSummarySchema.safeParse({ ...summary, passwordHash: 'x' }).success).toBe(false);
    expect(
      adminSessionSchema.safeParse({
        id: summary.id,
        state: 'ACTIVE',
        createdAt: summary.createdAt,
        lastSeenAt: summary.createdAt,
        idleExpiresAt: summary.createdAt,
        absoluteExpiresAt: summary.createdAt,
        revokedAt: null,
        revokedReason: null,
        userAgent: null,
        approximateIp: null,
        tokenHash: 'x',
      }).success,
    ).toBe(false);
  });
});
