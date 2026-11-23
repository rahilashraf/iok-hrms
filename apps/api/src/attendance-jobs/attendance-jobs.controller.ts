import { Controller, Get, Res } from '@nestjs/common';
import type { AttendanceJobsStatus } from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissions } from '../access/access-decorators.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { AttendanceJobsService } from './attendance-jobs.service.js';

/**
 * `GET /attendance/jobs/status` (Batch 4.3B; 4.3B-D5): read-only, aggregate operational data
 * only. ORGANIZATION `attendance.policies.manage` (a restricted permission: the existing MFA rule
 * applies), re-checked at read time. No job-control API exists.
 */
@Controller('attendance/jobs')
export class AttendanceJobsController {
  constructor(
    private readonly jobs: AttendanceJobsService,
    private readonly authz: AuthorizationService,
  ) {}

  @Get('status')
  @RequirePermissions('attendance.policies.manage')
  async status(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceJobsStatus> {
    const grants = await this.authz.grantsFor(auth);
    const org = grants.some(
      (g) => g.scopeType === 'ORGANIZATION' && g.permissions.has('attendance.policies.manage'),
    );
    if (!org) {
      throw new AppException('FORBIDDEN', {
        detail: 'You do not have permission to perform this action.',
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    return this.jobs.status();
  }
}
