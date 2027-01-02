import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from './app-config.js';

const SECRET_PASSWORD = 'super-secret-password-123';
/** Synthetic MFA key derived at runtime (never a real secret). */
const MFA_KEY = createHash('sha256').update('app-config.spec synthetic key').digest('base64');
const validEnv = {
  DATABASE_URL: `postgresql://iok:${SECRET_PASSWORD}@db.internal:5432/iok_hrms`,
  MFA_ENCRYPTION_KEY: MFA_KEY,
};
/** Production additionally requires the browser origins of the web app. */
const productionEnv = {
  ...validEnv,
  NODE_ENV: 'production',
  ALLOWED_ORIGINS: 'https://hrms.example.org',
  APP_PUBLIC_URL: 'https://hrms.example.org',
  TRUST_PROXY_HOPS: '1',
};

const bounds: Record<string, string> = {
  PREVIEW_RATE_LIMIT_MAX: '1 and 1000',
  PREVIEW_RATE_LIMIT_WINDOW_MS: '1000 and 3600000',
  PREVIEW_CONCURRENCY_MAX: '1 and 10',
};

function captureError(env: NodeJS.ProcessEnv): ConfigValidationError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigValidationError) return error;
    throw error;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig', () => {
  it('applies safe defaults when only DATABASE_URL is provided', () => {
    const config = loadConfig(validEnv);

    expect(config.nodeEnv).toBe('development');
    expect(config.isProduction).toBe(false);
    expect(config.http).toMatchObject({ host: '0.0.0.0', port: 3001 });
    expect(config.database.healthTimeoutMs).toBe(2000);
    expect(config.defaultTimeZone).toBe('America/Toronto');
    expect(config.logLevels).toEqual(['fatal', 'error', 'warn', 'log']);
  });

  it('parses explicit values', () => {
    const config = loadConfig({
      ...productionEnv,
      HOST: '::',
      PORT: '8080',
      LOG_LEVEL: 'warn',
      DATABASE_HEALTH_TIMEOUT_MS: '500',
      DEFAULT_TIMEZONE: 'America/Vancouver',
    });

    expect(config.isProduction).toBe(true);
    expect(config.http).toMatchObject({ host: '::', port: 8080 });
    expect(config.logLevels).toEqual(['fatal', 'error', 'warn']);
    expect(config.database.healthTimeoutMs).toBe(500);
    expect(config.defaultTimeZone).toBe('America/Vancouver');
  });

  it('applies safe security defaults', () => {
    const config = loadConfig(validEnv);
    expect(config.http.trustProxyHops).toBe(0);
    expect(config.http.hstsEnabled).toBe(false);
    expect(config.http.bodyLimitBytes).toBe(100 * 1024);
    expect(config.rateLimit).toEqual({ enabled: true, windowMs: 60_000, max: 300 });
  });

  it('enables HSTS by default in production, and lets it be overridden', () => {
    expect(loadConfig(productionEnv).http.hstsEnabled).toBe(true);
    expect(loadConfig({ ...productionEnv, HTTP_HSTS_ENABLED: 'false' }).http.hstsEnabled).toBe(
      false,
    );
    expect(loadConfig({ ...validEnv, HTTP_HSTS_ENABLED: '1' }).http.hstsEnabled).toBe(true);
  });

  it('parses security settings', () => {
    const config = loadConfig({
      ...validEnv,
      TRUST_PROXY_HOPS: '2',
      RATE_LIMIT_ENABLED: 'false',
      RATE_LIMIT_WINDOW_MS: '5000',
      RATE_LIMIT_MAX: '10',
      REQUEST_BODY_LIMIT_KB: '256',
    });
    expect(config.http.trustProxyHops).toBe(2);
    expect(config.http.bodyLimitBytes).toBe(256 * 1024);
    expect(config.rateLimit).toEqual({ enabled: false, windowMs: 5000, max: 10 });
  });

  it('rejects ambiguous booleans and out-of-range security settings', () => {
    const error = captureError({
      ...validEnv,
      RATE_LIMIT_ENABLED: 'yes',
      HTTP_HSTS_ENABLED: 'on',
      TRUST_PROXY_HOPS: '-1',
      RATE_LIMIT_MAX: '0',
      RATE_LIMIT_WINDOW_MS: '10',
      REQUEST_BODY_LIMIT_KB: '999999',
    });
    expect(error.problems.map((p) => p.split(' ')[0]).sort()).toEqual(
      [
        'HTTP_HSTS_ENABLED',
        'RATE_LIMIT_ENABLED',
        'RATE_LIMIT_MAX',
        'RATE_LIMIT_WINDOW_MS',
        'REQUEST_BODY_LIMIT_KB',
        'TRUST_PROXY_HOPS',
      ].sort(),
    );
  });

  describe('preview rate limit (P38C-L2; Owner-approved defaults)', () => {
    it('defaults to 10 per user per route per minute, one at a time, also in production', () => {
      const expected = { max: 10, windowMs: 60_000, concurrency: 1 };
      expect(loadConfig(validEnv).previewRateLimit).toEqual(expected);
      expect(loadConfig(productionEnv).previewRateLimit).toEqual(expected);
    });

    it('parses explicit values at the bounds', () => {
      expect(
        loadConfig({
          ...validEnv,
          PREVIEW_RATE_LIMIT_MAX: '1',
          PREVIEW_RATE_LIMIT_WINDOW_MS: '1000',
          PREVIEW_CONCURRENCY_MAX: '1',
        }).previewRateLimit,
      ).toEqual({ max: 1, windowMs: 1000, concurrency: 1 });
      expect(
        loadConfig({
          ...validEnv,
          PREVIEW_RATE_LIMIT_MAX: '1000',
          PREVIEW_RATE_LIMIT_WINDOW_MS: '3600000',
          PREVIEW_CONCURRENCY_MAX: '10',
        }).previewRateLimit,
      ).toEqual({ max: 1000, windowMs: 3_600_000, concurrency: 10 });
    });

    it.each([
      ['PREVIEW_RATE_LIMIT_MAX', '0'],
      ['PREVIEW_RATE_LIMIT_MAX', '1001'],
      ['PREVIEW_RATE_LIMIT_MAX', '2.5'],
      ['PREVIEW_RATE_LIMIT_MAX', 'unlimited'],
      ['PREVIEW_RATE_LIMIT_WINDOW_MS', '999'],
      ['PREVIEW_RATE_LIMIT_WINDOW_MS', '3600001'],
      ['PREVIEW_CONCURRENCY_MAX', '0'],
      ['PREVIEW_CONCURRENCY_MAX', '11'],
    ])('rejects %s=%s without echoing the value', (name, value) => {
      const error = captureError({ ...validEnv, [name]: value });
      expect(error.problems).toEqual([`${name} must be an integer between ${bounds[name]}`]);
    });
  });

  describe('authentication settings', () => {
    it('defaults to 30-minute idle / 12-hour absolute sessions and local-only cookies', () => {
      const { auth } = loadConfig(validEnv);
      expect(auth.session).toEqual({
        idleMs: 30 * 60_000,
        absoluteMs: 12 * 3_600_000,
        touchIntervalMs: 60_000,
        cookieSecure: false,
        cookieName: 'iok_session',
      });
      expect(auth.allowedOrigins).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000']);
      expect(auth.lockout).toEqual({ threshold: 5, baseSeconds: 60, maxSeconds: 1800 });
      expect(auth.loginRateLimit).toEqual({ windowMs: 900_000, perIp: 50, perAccount: 10 });
      expect(auth.loginFailureMinMs).toBe(300);
    });

    it('parses the failed sign-in floor at its bounds (SF-2 option A)', () => {
      expect(loadConfig({ ...validEnv, LOGIN_FAILURE_MIN_MS: '0' }).auth.loginFailureMinMs).toBe(0);
      expect(loadConfig({ ...validEnv, LOGIN_FAILURE_MIN_MS: '2000' }).auth.loginFailureMinMs).toBe(
        2000,
      );
      expect(loadConfig(productionEnv).auth.loginFailureMinMs).toBe(300);
    });

    it.each([['-1'], ['2001'], ['12.5'], ['abc']])(
      'rejects LOGIN_FAILURE_MIN_MS=%s without echoing the value',
      (value) => {
        const error = captureError({ ...validEnv, LOGIN_FAILURE_MIN_MS: value });
        expect(error.problems).toEqual([
          'LOGIN_FAILURE_MIN_MS must be an integer between 0 and 2000',
        ]);
      },
    );

    it('uses a Secure __Host- cookie in production', () => {
      const { auth } = loadConfig(productionEnv);
      expect(auth.session.cookieSecure).toBe(true);
      expect(auth.session.cookieName).toBe('__Host-iok_session');
      expect(auth.allowedOrigins).toEqual(['https://hrms.example.org']);
    });

    it('parses a comma-separated origin list', () => {
      const { auth } = loadConfig({
        ...validEnv,
        ALLOWED_ORIGINS: ' https://a.example.org , http://localhost:3000 ',
      });
      expect(auth.allowedOrigins).toEqual(['https://a.example.org', 'http://localhost:3000']);
    });

    it.each([
      [{ SESSION_COOKIE_SECURE: 'false' }, 'SESSION_COOKIE_SECURE must not be false in production'],
      [{ ALLOWED_ORIGINS: undefined }, 'ALLOWED_ORIGINS is required in production'],
      [{ ALLOWED_ORIGINS: 'http://hrms.example.org' }, 'ALLOWED_ORIGINS must use https://'],
      // Batch 10: configurations known to undermine the client-IP trust boundary.
      [{ TRUST_PROXY_HOPS: undefined }, 'TRUST_PROXY_HOPS must be 1 in production'],
      [{ TRUST_PROXY_HOPS: '0' }, 'TRUST_PROXY_HOPS must be 1 in production'],
      [{ TRUST_PROXY_HOPS: '2' }, 'TRUST_PROXY_HOPS must be 1 in production'],
      [{ RATE_LIMIT_ENABLED: 'false' }, 'RATE_LIMIT_ENABLED must not be false in production'],
      [{ LOGIN_FAILURE_MIN_MS: '0' }, 'LOGIN_FAILURE_MIN_MS must not be 0 in production'],
    ])('rejects unsafe production settings %o', (overrides, message) => {
      const error = captureError({ ...productionEnv, ...overrides });
      expect(error.problems.join('\n')).toContain(message);
    });

    it.each([
      [{ ALLOWED_ORIGINS: 'https://hrms.example.org/app' }, 'ALLOWED_ORIGINS'],
      [{ ALLOWED_ORIGINS: '*' }, 'ALLOWED_ORIGINS'],
      [{ SESSION_IDLE_MINUTES: '120', SESSION_ABSOLUTE_HOURS: '1' }, 'SESSION_IDLE_MINUTES'],
      [
        { LOGIN_LOCKOUT_BASE_SECONDS: '600', LOGIN_LOCKOUT_MAX_SECONDS: '300' },
        'LOGIN_LOCKOUT_MAX_SECONDS',
      ],
      [{ LOGIN_LOCKOUT_THRESHOLD: '1' }, 'LOGIN_LOCKOUT_THRESHOLD'],
      [{ SESSION_COOKIE_SECURE: 'maybe' }, 'SESSION_COOKIE_SECURE'],
    ])('rejects invalid settings %o', (overrides, variable) => {
      const error = captureError({ ...validEnv, ...overrides });
      expect(error.problems.some((p) => p.startsWith(variable))).toBe(true);
    });
  });

  it('returns an immutable configuration object', () => {
    const config = loadConfig(validEnv);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.database)).toBe(true);
  });

  it('requires DATABASE_URL', () => {
    const error = captureError({ MFA_ENCRYPTION_KEY: MFA_KEY });
    expect(error.problems).toEqual(['DATABASE_URL is required']);
  });

  it('rejects non-PostgreSQL URLs', () => {
    const error = captureError({
      DATABASE_URL: 'mysql://user:pw@localhost/db',
      MFA_ENCRYPTION_KEY: MFA_KEY,
    });
    expect(error.problems).toEqual(['DATABASE_URL must be a postgresql:// connection URL']);
  });

  it('refuses an options parameter in DATABASE_URL (it would replace the pinned isolation, review S4)', () => {
    for (const query of [
      '?options=-c%20default_transaction_isolation%3Dserializable',
      '?sslmode=require&OPTIONS=-c%20statement_timeout%3D1',
    ]) {
      const error = captureError({
        DATABASE_URL: `postgresql://iok:${SECRET_PASSWORD}@db.internal:5432/iok_hrms${query}`,
        MFA_ENCRYPTION_KEY: MFA_KEY,
      });
      expect(error.problems).toEqual([
        'DATABASE_URL must not carry an options parameter (the API sets its session options itself)',
      ]);
      expect(error.message).not.toContain(SECRET_PASSWORD);
    }
    const config = loadConfig({
      DATABASE_URL: `postgresql://iok:${SECRET_PASSWORD}@db.internal:5432/iok_hrms?sslmode=require`,
      MFA_ENCRYPTION_KEY: MFA_KEY,
    });
    expect(config.database.url).toContain('sslmode=require');
  });

  it('reports every invalid variable at once', () => {
    const error = captureError({
      ...validEnv,
      NODE_ENV: 'staging',
      PORT: '70000',
      LOG_LEVEL: 'chatty',
      DEFAULT_TIMEZONE: 'Mars/Olympus_Mons',
      DATABASE_HEALTH_TIMEOUT_MS: '5',
    });
    const names = error.problems.map((p) => p.split(' ')[0]);
    expect(names.sort()).toEqual(
      ['DATABASE_HEALTH_TIMEOUT_MS', 'DEFAULT_TIMEZONE', 'LOG_LEVEL', 'NODE_ENV', 'PORT'].sort(),
    );
  });

  it('never echoes received values (which may be credentials) in error output', () => {
    const leakyUrl = `mysql://iok:${SECRET_PASSWORD}@db.internal/iok`;
    const error = captureError({ DATABASE_URL: leakyUrl, PORT: SECRET_PASSWORD });

    expect(error.message).not.toContain(SECRET_PASSWORD);
    expect(error.message).not.toContain('db.internal');
    expect(JSON.stringify(error.problems)).not.toContain(SECRET_PASSWORD);
  });
  describe('account links (invitations, password resets)', () => {
    it('defaults: manual delivery, 72 h invitations, 60 min resets, local web origin', () => {
      const config = loadConfig(validEnv);
      expect(config.accounts).toEqual({
        publicUrl: 'http://localhost:3000',
        invitationTtlMs: 72 * 3_600_000,
        passwordResetTtlMs: 60 * 60_000,
        delivery: 'manual',
        devMailboxDir: '.dev-mailbox',
        tokenRateLimitPerIp: 30,
      });
    });

    it('parses explicit values', () => {
      const config = loadConfig({
        ...validEnv,
        APP_PUBLIC_URL: 'http://localhost:4000',
        INVITATION_TTL_HOURS: '24',
        PASSWORD_RESET_TTL_MINUTES: '15',
        INVITATION_DELIVERY: 'dev-mailbox',
        DEV_MAILBOX_DIR: '/tmp/mailbox',
        ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '5',
      });
      expect(config.accounts).toMatchObject({
        publicUrl: 'http://localhost:4000',
        invitationTtlMs: 24 * 3_600_000,
        passwordResetTtlMs: 15 * 60_000,
        delivery: 'dev-mailbox',
        devMailboxDir: '/tmp/mailbox',
        tokenRateLimitPerIp: 5,
      });
    });

    it('rejects out-of-range lifetimes and unknown delivery channels', () => {
      const error = captureError({
        ...validEnv,
        INVITATION_TTL_HOURS: '0',
        PASSWORD_RESET_TTL_MINUTES: '5',
        INVITATION_DELIVERY: 'smtp',
        APP_PUBLIC_URL: 'http://localhost:3000/activate',
      });
      expect(error.problems.map((p) => p.split(' ')[0]).sort()).toEqual([
        'APP_PUBLIC_URL',
        'INVITATION_DELIVERY',
        'INVITATION_TTL_HOURS',
        'PASSWORD_RESET_TTL_MINUTES',
      ]);
    });

    it('production requires an https APP_PUBLIC_URL and refuses the development mailbox', () => {
      const { APP_PUBLIC_URL: _omit, ...withoutUrl } = productionEnv;
      void _omit;
      expect(captureError(withoutUrl).problems).toContain(
        'APP_PUBLIC_URL is required in production',
      );
      expect(
        captureError({ ...productionEnv, APP_PUBLIC_URL: 'http://hrms.example.org' }).problems,
      ).toContain('APP_PUBLIC_URL must use https:// in production');
      expect(
        captureError({ ...productionEnv, INVITATION_DELIVERY: 'dev-mailbox' }).problems,
      ).toContain('INVITATION_DELIVERY dev-mailbox is not allowed in production');
      expect(loadConfig(productionEnv).accounts.publicUrl).toBe('https://hrms.example.org');
    });
  });
  describe('MFA encryption keys', () => {
    it('is required in every environment (MFA is never silently disabled)', () => {
      for (const NODE_ENV of ['development', 'test', 'production']) {
        const { MFA_ENCRYPTION_KEY: _omit, ...env } = { ...productionEnv, NODE_ENV };
        void _omit;
        expect(captureError(env).problems.some((p) => p.startsWith('MFA_ENCRYPTION_KEY'))).toBe(
          true,
        );
      }
    });

    it.each([
      ['too short', Buffer.alloc(16, 7).toString('base64')],
      ['too long', Buffer.alloc(48, 7).toString('base64')],
      ['not base64', '!'.repeat(43)],
      ['a degenerate placeholder', Buffer.alloc(32, 0).toString('base64')],
      ['empty', ''],
    ])('rejects a key that is %s, without echoing it', (_label, key) => {
      const error = captureError({ ...validEnv, MFA_ENCRYPTION_KEY: key });
      expect(error.problems).toEqual([
        'MFA_ENCRYPTION_KEY must be base64 of exactly 32 random bytes',
      ]);
      if (key) expect(error.message).not.toContain(key);
    });

    it('decodes the current key first, then retired keys; rejects reusing the current key', () => {
      const old = createHash('sha256').update('retired synthetic key').digest('base64url');
      const config = loadConfig({ ...validEnv, MFA_ENCRYPTION_PREVIOUS_KEYS: ` ${old} ` });
      expect(config.mfa.encryptionKeys).toHaveLength(2);
      expect(config.mfa.encryptionKeys.every((k) => k.length === 32)).toBe(true);
      expect(config.mfa.encryptionKeys[0]?.toString('base64')).toBe(MFA_KEY);
      expect(captureError({ ...validEnv, MFA_ENCRYPTION_PREVIOUS_KEYS: MFA_KEY }).problems).toEqual(
        ['MFA_ENCRYPTION_PREVIOUS_KEYS must not contain the current MFA_ENCRYPTION_KEY'],
      );
      expect(captureError({ ...validEnv, MFA_ENCRYPTION_PREVIOUS_KEYS: 'abc' }).problems).toEqual([
        'MFA_ENCRYPTION_PREVIOUS_KEYS must be comma-separated base64 keys of exactly 32 bytes each',
      ]);
    });

    it('defaults: 5-minute challenges, 10-minute enrollment, 5 attempts', () => {
      expect(loadConfig(validEnv).mfa).toMatchObject({
        issuer: 'IOK HRMS',
        challengeTtlMs: 300_000,
        enrollmentTtlMs: 600_000,
        challengeMaxAttempts: 5,
      });
    });
  });

  describe('production secrets (Batch 10)', () => {
    it.each([['iok-hrms synthetic test key - not a secret'], ['iok-hrms e2e synthetic key']])(
      'refuses the published synthetic MFA key %j',
      (label) => {
        const key = createHash('sha256').update(label).digest('base64');
        const error = captureError({ ...productionEnv, MFA_ENCRYPTION_KEY: key });
        expect(error.problems.join('\n')).toContain('MFA_ENCRYPTION_KEY is a published test key');
        // The message never echoes the key itself.
        expect(error.message).not.toContain(key);
        // Outside production the same key is fine (the test suites use it).
        expect(() => loadConfig({ ...validEnv, MFA_ENCRYPTION_KEY: key })).not.toThrow();
      },
    );
  });
});
