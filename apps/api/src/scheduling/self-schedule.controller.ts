import { Controller, Get } from '@nestjs/common';
import {
  type ExpectedSegmentsQuery,
  expectedSegmentsQuerySchema,
  type ExpectedSegmentsResponse,
  type MyScheduleQuery,
  myScheduleQuerySchema,
  type MyScheduleResponse,
} from '@iok/contracts';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedQuery } from '../common/validation/zod-validation.pipe.js';
import { ExpectedWorkService } from './expected-work.service.js';
import { MyScheduleService } from './my-schedule.service.js';

/**
 * Batch 3.5: the employee's own published schedule (SELF `schedules.read` covering the linked
 * Person; the service checks it in its transaction).
 */
@Controller('me')
export class MyScheduleController {
  constructor(private readonly mine: MyScheduleService) {}

  @Get('schedule')
  @RequirePermissionsForResource('schedules.read')
  schedule(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(myScheduleQuerySchema) q: MyScheduleQuery,
  ): Promise<MyScheduleResponse> {
    return this.mine.schedule(auth, q);
  }
}

/**
 * Batch 3.5: the Phase 4 contract on a read endpoint (`schedules.read` covering the Person;
 * segments filtered per assignment by the service, P35-14).
 */
@Controller('schedules')
export class ExpectedWorkController {
  constructor(private readonly expected: ExpectedWorkService) {}

  @Get('expected-segments')
  @RequirePermissionsForResource('schedules.read')
  segments(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(expectedSegmentsQuerySchema) q: ExpectedSegmentsQuery,
  ): Promise<ExpectedSegmentsResponse> {
    return this.expected.segments(auth, q);
  }
}
