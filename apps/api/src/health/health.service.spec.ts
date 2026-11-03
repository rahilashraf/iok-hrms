import { livenessResponseSchema, readinessResponseSchema } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { DatabaseProbe } from './database-probe.js';
import { HealthService } from './health.service.js';

class FakeProbe extends DatabaseProbe {
  constructor(private readonly reachable: boolean) {
    super();
  }
  isReachable(): Promise<boolean> {
    return Promise.resolve(this.reachable);
  }
}

describe('HealthService', () => {
  it('liveness is always ok and matches the contract', () => {
    const body = new HealthService(new FakeProbe(false)).liveness();
    expect(livenessResponseSchema.parse(body)).toEqual({ status: 'ok' });
  });

  it('readiness is ok when the database is reachable', async () => {
    const body = await new HealthService(new FakeProbe(true)).readiness();
    expect(readinessResponseSchema.parse(body)).toEqual({
      status: 'ok',
      checks: { database: 'up' },
    });
  });

  it('readiness is unavailable when the database is unreachable', async () => {
    const body = await new HealthService(new FakeProbe(false)).readiness();
    expect(readinessResponseSchema.parse(body)).toEqual({
      status: 'unavailable',
      checks: { database: 'down' },
    });
  });
});
