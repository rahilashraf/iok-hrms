import { Controller, Get, Header, HttpStatus, Res } from '@nestjs/common';
import type { LivenessResponse, ReadinessResponse } from '@iok/contracts';
import { Public } from '../auth/auth-context.js';
import { HealthService } from './health.service.js';

/** Minimal response surface used here, so the controller does not depend on express types. */
interface StatusSettable {
  status(code: number): unknown;
}

/**
 * Public, unauthenticated health endpoints for the platform (Railway health checks).
 * They expose no versions, hostnames or error details.
 * Explicitly public: the platform probes them without a session.
 */
@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get('live')
  @Header('Cache-Control', 'no-store')
  live(): LivenessResponse {
    return this.health.liveness();
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  async ready(@Res({ passthrough: true }) res: StatusSettable): Promise<ReadinessResponse> {
    const result = await this.health.readiness();
    res.status(result.status === 'ok' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return result;
  }
}
