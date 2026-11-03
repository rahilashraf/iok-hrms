import { describe, expect, it } from 'vitest';
import {
  AUTH_ROUTES,
  authSessionResponseSchema,
  changePasswordRequestSchema,
  loginRequestSchema,
  sessionSummarySchema,
} from './auth.js';

describe('auth contracts', () => {
  it('trims the login email and bounds the password', () => {
    expect(loginRequestSchema.parse({ email: '  a@example.org ', password: 'x' })).toEqual({
      email: 'a@example.org',
      password: 'x',
    });
    expect(loginRequestSchema.safeParse({ email: 'a@example.org', password: '' }).success).toBe(
      false,
    );
    expect(
      loginRequestSchema.safeParse({ email: 'a@example.org', password: 'x'.repeat(129) }).success,
    ).toBe(false);
    expect(
      loginRequestSchema.safeParse({ email: 'a@example.org', password: 'x', remember: true })
        .success,
    ).toBe(false);
  });

  it('requires 12–128 characters for a new password', () => {
    const ok = { currentPassword: 'x', newPassword: 'a'.repeat(12) };
    expect(changePasswordRequestSchema.safeParse(ok).success).toBe(true);
    expect(
      changePasswordRequestSchema.safeParse({ ...ok, newPassword: 'a'.repeat(11) }).success,
    ).toBe(false);
  });

  it('never allows session secrets in responses', () => {
    const response = {
      user: {
        id: '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d',
        email: 'a@example.org',
        displayName: 'A',
      },
      session: {
        id: '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d',
        createdAt: '2026-11-03T12:00:00.000Z',
        idleExpiresAt: '2026-11-03T12:30:00.000Z',
        absoluteExpiresAt: '2026-11-04T00:00:00.000Z',
      },
      csrfToken: 'csrf',
      mfa: { required: false, enrolled: false, verified: false },
    };
    expect(authSessionResponseSchema.safeParse(response).success).toBe(true);
    expect(
      authSessionResponseSchema.safeParse({
        ...response,
        session: { ...response.session, token: 'raw' },
      }).success,
    ).toBe(false);
    expect(
      authSessionResponseSchema.safeParse({
        ...response,
        user: { ...response.user, passwordHash: 'h' },
      }).success,
    ).toBe(false);
    expect(
      sessionSummarySchema.safeParse({
        id: response.session.id,
        current: true,
        createdAt: response.session.createdAt,
        lastSeenAt: response.session.createdAt,
        idleExpiresAt: response.session.idleExpiresAt,
        absoluteExpiresAt: response.session.absoluteExpiresAt,
        userAgent: null,
        approximateIp: '203.0.113.x',
        tokenHash: 'abc',
      }).success,
    ).toBe(false);
  });

  it('builds session routes', () => {
    expect(AUTH_ROUTES.session('abc')).toBe('/auth/sessions/abc');
  });
});
