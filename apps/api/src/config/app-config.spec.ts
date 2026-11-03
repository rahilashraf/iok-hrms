import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from './app-config.js';

const SECRET_PASSWORD = 'super-secret-password-123';
const validEnv = {
  DATABASE_URL: `postgresql://iok:${SECRET_PASSWORD}@db.internal:5432/iok_hrms`,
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
    expect(config.http).toEqual({ host: '0.0.0.0', port: 3001 });
    expect(config.database.healthTimeoutMs).toBe(2000);
    expect(config.defaultTimeZone).toBe('America/Toronto');
    expect(config.logLevels).toEqual(['fatal', 'error', 'warn', 'log']);
  });

  it('parses explicit values', () => {
    const config = loadConfig({
      ...validEnv,
      NODE_ENV: 'production',
      HOST: '::',
      PORT: '8080',
      LOG_LEVEL: 'warn',
      DATABASE_HEALTH_TIMEOUT_MS: '500',
      DEFAULT_TIMEZONE: 'America/Vancouver',
    });

    expect(config.isProduction).toBe(true);
    expect(config.http).toEqual({ host: '::', port: 8080 });
    expect(config.logLevels).toEqual(['fatal', 'error', 'warn']);
    expect(config.database.healthTimeoutMs).toBe(500);
    expect(config.defaultTimeZone).toBe('America/Vancouver');
  });

  it('returns an immutable configuration object', () => {
    const config = loadConfig(validEnv);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.database)).toBe(true);
  });

  it('requires DATABASE_URL', () => {
    const error = captureError({});
    expect(error.problems).toEqual(['DATABASE_URL is required']);
  });

  it('rejects non-PostgreSQL URLs', () => {
    const error = captureError({ DATABASE_URL: 'mysql://user:pw@localhost/db' });
    expect(error.problems).toEqual(['DATABASE_URL must be a postgresql:// connection URL']);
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
});
