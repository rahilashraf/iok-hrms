import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { AppException } from '../errors/app-exception.js';
import { originCheckMiddleware } from './origin-check.js';

const middleware = originCheckMiddleware(['https://hrms.example.org']);

function run(method: string, headers: Record<string, string>) {
  const req = {
    method,
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
  const next = vi.fn();
  middleware(req, {} as Response, next);
  const [arg] = next.mock.calls[0] as [unknown];
  return arg;
}

describe('originCheckMiddleware', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('never blocks safe method %s', (method) => {
    expect(run(method, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).toBe(
      undefined,
    );
  });

  it.each([
    [
      'same-origin browser request',
      { origin: 'https://hrms.example.org', 'sec-fetch-site': 'same-origin' },
    ],
    ['user-initiated navigation', { 'sec-fetch-site': 'none' }],
    ['non-browser client (no headers)', {}],
  ])('allows %s', (_label, headers) => {
    expect(run('POST', headers)).toBeUndefined();
  });

  it.each([
    ['foreign Origin', { origin: 'https://evil.example' }],
    ['opaque Origin (sandboxed frame)', { origin: 'null' }],
    ['look-alike Origin', { origin: 'https://hrms.example.org.evil.example' }],
    ['Origin with different scheme', { origin: 'http://hrms.example.org' }],
    ['cross-site Fetch Metadata', { 'sec-fetch-site': 'cross-site' }],
    ['same-site sibling subdomain', { 'sec-fetch-site': 'same-site' }],
    [
      'allowed Origin but cross-site metadata',
      { origin: 'https://hrms.example.org', 'sec-fetch-site': 'cross-site' },
    ],
  ])('rejects %s on unsafe methods', (_label, headers) => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = run(method, headers);
      expect(result).toBeInstanceOf(AppException);
      expect((result as AppException).code).toBe('CSRF_REJECTED');
    }
  });
});
