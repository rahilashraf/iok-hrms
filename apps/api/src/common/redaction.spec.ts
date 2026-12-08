import { describe, expect, it } from 'vitest';
import { isSecretKey, REDACTED, redact, redactFreeText, redactString } from './redaction.js';

// Synthetic token, assembled at runtime so secret scanners do not flag the test fixture.
const FAKE_TOKEN = ['AbC123', 'xYz789'].join('');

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
    'newPin',
    'nonce',
    'kioskNonce',
    'pinPepper',
    'enrollmentCode',
    'rotationCode',
    'x-kiosk-interaction',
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
  it('removes authenticator provisioning URIs whole (they carry the TOTP secret)', () => {
    const uri =
      'otpauth://totp/IOK%20HRMS:a%40example.test?issuer=IOK%20HRMS&secret=JBSWY3DPEHPK3PXP&digits=6';
    const out = redactString(`enrolment link ${uri} issued`);
    expect(out).toBe(`enrolment link ${REDACTED} issued`);
    expect(out).not.toContain('JBSWY3DPEHPK3PXP');
  });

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

describe('redactFreeText (human-written audit text)', () => {
  it.each([
    ['key=value password', 'Reset after lockout, password=Welcome2026!', 'Welcome2026!'],
    ['colon password', 'Issued temporary password: Tmp#4417x to the employee', 'Tmp#4417x'],
    ['stated password', 'Their temporary password is Spring2026! until first login', 'Spring2026!'],
    ['quoted stated password', 'New passphrase was "correct-horse-42"', 'correct-horse-42'],
    ['PIN', 'Kiosk PIN reset to 4821 by supervisor', '4821'],
    ['recovery code', 'Used recovery code is 7KQ2-9XWM to regain access', '7KQ2-9XWM'],
    [
      'token in URL fragment',
      'Resent link https://hrms.example.org/activate#token=Zx81QpLm',
      'Zx81QpLm',
    ],
    ['bearer token', 'Call failed with Authorization: Bearer abcDEF123456ghi', 'abcDEF123456ghi'],
    ['JWT', 'Session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlMTIz revoked', 'eyJhbGci'],
    ['connection string', 'Restored from postgresql://iok:DbPw-991@db.internal/iok', 'DbPw-991'],
    [
      'opaque API key',
      'Rotated key sk9f8a7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1',
      'sk9f8a7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1',
    ],
    ['grouped SIN', 'Corrected SIN 046 454 286 after HR review', '046 454 286'],
    ['dashed SIN', 'Corrected SIN 046-454-286', '046-454-286'],
    ['ungrouped SIN', 'Corrected social insurance number 046454286', '046454286'],
    ['card number', 'Refund to card 4111 1111 1111 1111 approved', '4111 1111 1111 1111'],
    ['bank account', 'Updated deposit account number 00123456789', '00123456789'],
    ['transit number', 'Changed transit #12345 per payroll request', '12345'],
  ])('redacts %s', (_label, input, secret) => {
    const output = redactFreeText(input);
    expect(output).not.toContain(secret);
    expect(output).toContain(REDACTED);
  });

  it('keeps the surrounding words so the reason stays readable', () => {
    expect(redactFreeText('Their temporary password is Spring2026! until first login')).toBe(
      `Their temporary password is ${REDACTED} until first login`,
    );
    expect(redactFreeText('Corrected SIN 046 454 286 after HR review')).toBe(
      `Corrected SIN ${REDACTED} after HR review`,
    );
    expect(redactFreeText('Updated deposit account number 00123456789')).toBe(
      `Updated deposit account number ${REDACTED}`,
    );
  });

  it.each([
    'Quarterly access review by the Owner',
    'Password reset is required after the security review',
    'Token expired before activation; a new invitation was sent',
    'PIN was changed at the employee’s request',
    'Approved overtime for the 2026-11-03 school event (Hifdh program)',
    'Rate changed from 25.50 to 27.00 effective 2026-12-01 per board minute 2026-14',
    'Linked to role 0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d and ticket HR-1042',
    'Call the office at 416-555-0199 to confirm the schedule',
    'Supply coverage for Grade 4 on 3 November, 8:30–15:30',
  ])('leaves legitimate text unchanged: %s', (reason) => {
    expect(redactFreeText(reason)).toBe(reason);
  });

  it('keeps sentence punctuation after a redacted value, but not inside it', () => {
    expect(redactFreeText(`Sent with token=${FAKE_TOKEN}. Then retried.`)).toBe(
      `Sent with token=${REDACTED}. Then retried.`,
    );
    expect(redactFreeText('Temporary password is Spring2026, changed next day')).toBe(
      `Temporary password is ${REDACTED}, changed next day`,
    );
    expect(redactFreeText('password=pw.with.dots ok')).toBe(`password=${REDACTED} ok`);
  });

  it('never truncates (callers own length validation)', () => {
    const long = 'a '.repeat(3000);
    expect(redactFreeText(long)).toBe(long);
  });
});

describe('redact with a custom text redactor', () => {
  it('applies the redactor to every string value, including nested ones', () => {
    expect(
      redact(
        { note: 'SIN 046 454 286', nested: { list: ['card 4111111111111111'] } },
        {
          redactText: redactFreeText,
        },
      ),
    ).toEqual({ note: `SIN ${REDACTED}`, nested: { list: [`card ${REDACTED}`] } });
  });
});

describe('redactFreeText and identifiers (Batch 4.6-min A review F1)', () => {
  it('keeps a whole UUID intact even when its last groups are all digits', () => {
    for (const id of [
      '01a24c2e-0fb8-7abc-8123-456789012345',
      '00000000-0000-7000-8000-000000000000',
      '01a24c2e-0fb8-7abc-a123-456789012345',
    ]) {
      expect(redactFreeText(id)).toBe(id);
      expect(redact({ userId: id }, { redactText: redactFreeText })).toEqual({ userId: id });
    }
  });

  it('still masks card-like numbers that are not a whole UUID', () => {
    expect(redactFreeText('card 4111 1111 1111 1111')).toBe(`card ${REDACTED}`);
    expect(redactFreeText('8123-456789012345')).toBe(REDACTED);
  });
});
