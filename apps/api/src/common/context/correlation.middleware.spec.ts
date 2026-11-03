import { describe, expect, it } from 'vitest';
import { isAcceptableCorrelationId, resolveCorrelationId } from './correlation.middleware.js';
import { getRequestContext, runWithRequestContext } from './request-context.js';

describe('correlation IDs', () => {
  it.each([
    '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d',
    'web.req:2026-11-03_0001',
    'abcdefgh',
    'A'.repeat(128),
  ])('accepts %s', (id) => {
    expect(isAcceptableCorrelationId(id)).toBe(true);
    expect(resolveCorrelationId(id)).toBe(id);
  });

  it.each([
    ['empty', ''],
    ['too short', 'abc'],
    ['too long', 'a'.repeat(129)],
    ['spaces', 'abcd efgh'],
    ['newline (log forging)', 'abcdefgh\nlevel=fatal'],
    ['quotes', 'abcdefgh"x'],
    ['leading punctuation', '-abcdefgh'],
    ['non-string', 12345678],
    ['array (repeated header)', ['abcdefgh', 'ijklmnop']],
  ])('replaces an unacceptable value: %s', (_label, value) => {
    expect(isAcceptableCorrelationId(value)).toBe(false);
    expect(resolveCorrelationId(value)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('generates a fresh ID each time', () => {
    expect(resolveCorrelationId(undefined)).not.toBe(resolveCorrelationId(undefined));
  });
});

describe('request context', () => {
  it('is available through async boundaries and absent outside', async () => {
    expect(getRequestContext()).toBeUndefined();
    const context = {
      correlationId: 'ctx-test-0001',
      method: 'GET',
      path: '/x',
      ipAddress: '127.0.0.1',
      userAgent: undefined,
    };
    await runWithRequestContext(context, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(getRequestContext()?.correlationId).toBe('ctx-test-0001');
    });
    expect(getRequestContext()).toBeUndefined();
  });
});
