import { describe, expect, it } from 'vitest';
import { API_BASE_PATH, API_GLOBAL_PREFIX } from './api.js';
import { livenessResponseSchema, readinessResponseSchema } from './health.js';

describe('api prefix', () => {
  it('is versioned as /api/v1', () => {
    expect(API_GLOBAL_PREFIX).toBe('api/v1');
    expect(API_BASE_PATH).toBe('/api/v1');
  });
});

describe('health contracts', () => {
  it('accepts a valid liveness body', () => {
    expect(livenessResponseSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
  });

  it('accepts ready and unavailable readiness bodies', () => {
    expect(
      readinessResponseSchema.safeParse({ status: 'ok', checks: { database: 'up' } }).success,
    ).toBe(true);
    expect(
      readinessResponseSchema.safeParse({ status: 'unavailable', checks: { database: 'down' } })
        .success,
    ).toBe(true);
  });

  it('rejects readiness bodies that leak extra details', () => {
    const leaky = {
      status: 'unavailable',
      checks: { database: 'down' },
      error: 'connect ECONNREFUSED 10.0.0.5:5432',
    };
    expect(readinessResponseSchema.safeParse(leaky).success).toBe(false);
  });

  it('rejects unknown statuses', () => {
    expect(
      readinessResponseSchema.safeParse({ status: 'degraded', checks: { database: 'up' } }).success,
    ).toBe(false);
  });
});
