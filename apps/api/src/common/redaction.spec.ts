import { describe, expect, it } from 'vitest';
import { isSecretKey, REDACTED, redact, redactString } from './redaction.js';

describe('isSecretKey', () => {
  it.each([
    'password',
    'newPassword',
    'PASSWORD_CONFIRMATION',
    'passwordHash',
    'x-api-key',
    'apiKey',
    'authorization',
    'Cookie',
    'set-cookie',
    'sessionToken',
    'sessionId',
    'csrfToken',
    'activationToken',
    'refresh_token',
    'clientSecret',
    'totpSecret',
    'recoveryCodes',
    'mfaCode',
    'pin',
    'kioskPin',
    'pinHash',
    'otp',
    'otp_code',
    'DATABASE_URL',
    'databaseUrl',
    'connectionString',
    'privateKey',
    'credentials',
    'sin',
    'socialInsuranceNumber',
    'bankAccountNumber',
    'transitNumber',
  ])('treats %s as secret', (key) => {
    expect(isSecretKey(key)).toBe(true);
  });

  it.each([
    'email',
    'name',
    'pinned',
    'spinner',
    'shipping',
    'business',
    'since',
    'single',
    'option',
    'hostname',
    'status',
    'changedFields',
    'id',
  ])('does not treat %s as secret', (key) => {
    expect(isSecretKey(key)).toBe(false);
  });
});

describe('redactString', () => {
  it('masks credentials in connection URLs but keeps the rest', () => {
    expect(redactString('postgresql://iok:S3cret!@db.internal:5432/iok_hrms')).toBe(
      `postgresql://iok:${REDACTED}@db.internal:5432/iok_hrms`,
    );
  });

  it('masks bearer/basic tokens and JWTs', () => {
    expect(redactString('Authorization: Bearer abcdef123456.ghij')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
    expect(redactString('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl')).not.toContain(
      'eyJhbGciOiJIUzI1NiJ9',
    );
  });

  it('masks key=value secrets in free text', () => {
    const out = redactString('login failed password=hunter22 pin: 1234 api_key="k-999"');
    expect(out).not.toContain('hunter22');
    expect(out).not.toContain('1234');
    expect(out).not.toContain('k-999');
  });

  it('truncates very long strings', () => {
    expect(redactString('x'.repeat(5000), 100)).toHaveLength(100 + '…[truncated]'.length);
  });
});

describe('redact', () => {
  it('replaces secret fields at any depth without mutating the input', () => {
    const input = {
      user: { email: 'person@example.org', password: 'pw', profile: { kioskPin: '4321' } },
      headers: { cookie: 'iok_session=abc', 'user-agent': 'test' },
      list: [{ token: 't1' }, { label: 'ok' }],
    };
    const copy = structuredClone(input);

    expect(redact(input)).toEqual({
      user: { email: 'person@example.org', password: REDACTED, profile: { kioskPin: REDACTED } },
      headers: { cookie: REDACTED, 'user-agent': 'test' },
      list: [{ token: REDACTED }, { label: 'ok' }],
    });
    expect(input).toEqual(copy);
  });

  it('redacts credentials inside string values', () => {
    expect(redact({ note: 'use postgresql://u:pw@h/db' })).toEqual({
      note: `use postgresql://u:${REDACTED}@h/db`,
    });
  });

  it('reduces Error objects to name and redacted message (no stack or attached fields)', () => {
    const error = Object.assign(new Error('failed for postgresql://u:pw@h/db'), {
      connectionString: 'postgresql://u:pw@h/db',
      config: { password: 'pw' },
    });
    expect(redact({ error })).toEqual({
      error: { name: 'Error', message: `failed for postgresql://u:${REDACTED}@h/db` },
    });
  });

  it('handles circular references, dates, bigints, buffers and functions', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    expect(
      redact({
        circular,
        at: new Date('2026-11-03T12:00:00Z'),
        big: 12n,
        buf: Buffer.from('secret-bytes'),
        fn: () => 1,
      }),
    ).toEqual({
      circular: { name: 'loop', self: '[Circular]' },
      at: '2026-11-03T12:00:00.000Z',
      big: '12',
      buf: '[Binary]',
      fn: '[function]',
    });
  });

  it('bounds depth, array length and key count', () => {
    const deep = { a: { b: { c: { d: 1 } } } };
    expect(redact(deep, { maxDepth: 2 })).toEqual({ a: { b: '[Object]' } });

    const list = redact(
      Array.from({ length: 5 }, (_, i) => i),
      { maxArrayLength: 2 },
    );
    expect(list).toEqual([0, 1, '…[3 more]']);

    const wide = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`k${i}`, i]));
    expect(redact(wide, { maxKeys: 2 })).toEqual({ k0: 0, k1: 1, '…': '[3 more keys]' });
  });
});
