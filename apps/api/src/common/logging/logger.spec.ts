import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config/app-config.js';
import { runWithRequestContext } from '../context/request-context.js';
import { createLogger, NestLoggerAdapter } from './logger.js';

function capture(logLevel = 'debug') {
  const lines: string[] = [];
  const config = loadConfig({
    DATABASE_URL: 'postgresql://u:p@localhost/db',
    LOG_LEVEL: logLevel,
    // Synthetic, derived at runtime: configuration requires an MFA key in every environment.
    MFA_ENCRYPTION_KEY: createHash('sha256').update('logger.spec synthetic key').digest('base64'),
  });
  const logger = createLogger(config, { write: (chunk: string) => void lines.push(chunk) });
  return {
    logger,
    lines,
    entries: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes structured JSON with level, time and service', () => {
    const { logger, entries } = capture();
    logger.info({ event: 'test.event' }, 'hello');
    expect(entries()[0]).toMatchObject({
      level: 'info',
      service: 'iok-hrms-api',
      event: 'test.event',
      msg: 'hello',
    });
    expect(typeof entries()[0]?.time).toBe('string');
  });

  it('redacts secret fields in log objects', () => {
    const { logger, lines } = capture();
    logger.info({
      password: 'pw-123',
      headers: { authorization: 'Bearer tok-456', cookie: 'iok_session=s-789' },
      user: { kioskPin: '2468', email: 'person@example.org' },
    });
    const text = lines.join('');
    for (const secret of ['pw-123', 'tok-456', 's-789', '2468']) expect(text).not.toContain(secret);
    expect(text).toContain('person@example.org');
  });

  it('redacts credentials in messages', () => {
    const { logger, lines } = capture();
    logger.warn('could not reach postgresql://iok:DbPassword1@db:5432/iok (password=again)');
    expect(lines.join('')).not.toContain('DbPassword1');
    expect(lines.join('')).not.toContain('again');
  });

  it('serializes errors with redacted message and stack, without attached fields', () => {
    const { logger, entries } = capture();
    const err = Object.assign(new Error('failed: postgresql://u:SecretPw@h/db'), {
      config: { password: 'x1' },
    });
    logger.error({ err }, 'boom');
    const entry = entries()[0] as { err: { type: string; message: string; stack: string } };
    expect(entry.err.type).toBe('Error');
    expect(entry.err.message).not.toContain('SecretPw');
    expect(entry.err.stack).not.toContain('SecretPw');
    expect(JSON.stringify(entry)).not.toContain('x1');
  });

  it('adds the correlation ID inside a request context', () => {
    const { logger, entries } = capture();
    runWithRequestContext(
      {
        correlationId: 'corr-logger-0001',
        method: 'GET',
        path: '/',
        ipAddress: undefined,
        userAgent: undefined,
      },
      () => logger.info('inside'),
    );
    logger.info('outside');
    expect(entries()[0]?.correlationId).toBe('corr-logger-0001');
    expect(entries()[1]?.correlationId).toBeUndefined();
  });

  it('honours LOG_LEVEL', () => {
    const { logger, lines } = capture('warn');
    logger.info('dropped');
    logger.debug('dropped');
    logger.warn('kept');
    expect(lines).toHaveLength(1);
  });
});

describe('NestLoggerAdapter', () => {
  it('maps Nest calls (message, context) and redacts', () => {
    const { logger, entries } = capture();
    const adapter = new NestLoggerAdapter(logger);
    adapter.log('Mapped route', 'RouterExplorer');
    adapter.error('failed token=abc123', 'Error: failed\n    at x', 'ExceptionsHandler');
    adapter.warn({ password: 'pw' }, 'Ctx');

    const [log, error, warn] = entries();
    expect(log).toMatchObject({ level: 'info', context: 'RouterExplorer', msg: 'Mapped route' });
    expect(error).toMatchObject({ level: 'error', context: 'ExceptionsHandler' });
    expect(JSON.stringify(error)).not.toContain('abc123');
    expect(warn).toMatchObject({ level: 'warn', data: { password: '[REDACTED]' } });
  });
});
