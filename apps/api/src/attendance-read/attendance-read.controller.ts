import { Controller, Get, Header } from '@nestjs/common';
import {
  type AttendanceDayQuery,
  attendanceDayQuerySchema,
  type AttendanceDayView,
  idParamsSchema,
} from '@iok/contracts';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedParams, ValidatedQuery } from '../common/validation/zod-validation.pipe.js';
import { AttendanceReadService } from './attendance-read.service.js';

type Id = { id: string };

/**
 * Batch 4.5B-2: one Person's attendance day (API-CONTRACTS §6). `attendance.read` covering the
 * Person on the date, decided by the service (the guard only checks the permission is held at
 * some scope): FULL for SELF and ORGANIZATION, CLIPPED for PROGRAM and ASSIGNED_PEOPLE.
 */
@Controller('attendance/people')
export class AttendanceDayController {
  constructor(private readonly reads: AttendanceReadService) {}

  @Get(':id/day')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  day(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(attendanceDayQuerySchema) q: AttendanceDayQuery,
  ): Promise<AttendanceDayView> {
    return this.reads.personDay(auth, p.id, q.date);
  }
}

/** Batch 4.5B-2: the caller's own attendance day (SELF `attendance.read`, the linked Person). */
@Controller('me/attendance')
export class MyAttendanceDayController {
  constructor(private readonly reads: AttendanceReadService) {}

  @Get('day')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  day(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceDayQuerySchema) q: AttendanceDayQuery,
  ): Promise<AttendanceDayView> {
    return this.reads.myDay(auth, q.date);
  }
}
