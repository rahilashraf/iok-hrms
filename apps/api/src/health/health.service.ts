import { Injectable } from '@nestjs/common';
import type { LivenessResponse, ReadinessResponse } from '@iok/contracts';
import { DatabaseProbe } from './database-probe.js';

@Injectable()
export class HealthService {
  constructor(private readonly database: DatabaseProbe) {}

  liveness(): LivenessResponse {
    return { status: 'ok' };
  }

  async readiness(): Promise<ReadinessResponse> {
    const databaseUp = await this.database.isReachable();
    return {
      status: databaseUp ? 'ok' : 'unavailable',
      checks: { database: databaseUp ? 'up' : 'down' },
    };
  }
}
