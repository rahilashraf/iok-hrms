import { Controller, Get, Header } from '@nestjs/common';
import {
  type AttendanceDayList,
  type AttendanceDayListQuery,
  attendanceDayListQuerySchema,
  type AttendanceDayQuery,
  attendanceDayQuerySchema,
  type AttendanceDayView,
  type AttendanceTimesheet,
  type AttendanceTimesheetList,
  type AttendanceTimesheetListQuery,
  attendanceTimesheetListQuerySchema,
  type AttendanceTimesheetQuery,
  attendanceTimesheetQuerySchema,
  idParamsSchema,
} from '@iok/contracts';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedParams, ValidatedQuery } from '../common/validation/zod-validation.pipe.js';
import { AttendancePeriodService } from './attendance-period.service.js';
import { AttendanceReadService } from './attendance-read.service.js';

type Id = { id: string };

/**
 * Batch 4.5B-2: one Person's attendance day (API-CONTRACTS §6). `attendance.read` covering the
 * Person on the date, decided by the service (the guard only checks the permission is held at
 * some scope): FULL for SELF and ORGANIZATION, CLIPPED for PROGRAM and ASSIGNED_PEOPLE.
 */
@Controller('attendance/people')
export class AttendanceDayController {
  constructor(
    private readonly reads: AttendanceReadService,
    private readonly periods: AttendancePeriodService,
  ) {}

  /** Phase 4.8 A1 (G1): one Person's timesheet (a Monday–Sunday week or ≤ 31 days, P4-D23). */
  @Get(':id/timesheet')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  timesheet(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(attendanceTimesheetQuerySchema) q: AttendanceTimesheetQuery,
  ): Promise<AttendanceTimesheet> {
    return this.periods.personTimesheet(auth, p.id, q);
  }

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
  constructor(
    private readonly reads: AttendanceReadService,
    private readonly periods: AttendancePeriodService,
  ) {}

  /** Phase 4.8 A1 (G1): the caller's own timesheet (SELF, FULL). */
  @Get('timesheet')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  timesheet(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceTimesheetQuerySchema) q: AttendanceTimesheetQuery,
  ): Promise<AttendanceTimesheet> {
    return this.periods.personTimesheet(auth, null, q);
  }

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

/**
 * Phase 4.8 A1 (G1): the daily list and program timesheets (API-CONTRACTS §6). The guard only
 * checks the permission is held at some scope; the service decides each Person and date with
 * the day view's rules (historical coverage, FULL for ORGANIZATION, CLIPPED otherwise).
 */
@Controller('attendance')
export class AttendanceListsController {
  constructor(private readonly periods: AttendancePeriodService) {}

  @Get('day')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  dayList(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceDayListQuerySchema) q: AttendanceDayListQuery,
  ): Promise<AttendanceDayList> {
    return this.periods.dayList(auth, q);
  }

  @Get('timesheets')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  timesheets(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceTimesheetListQuerySchema) q: AttendanceTimesheetListQuery,
  ): Promise<AttendanceTimesheetList> {
    return this.periods.programTimesheets(auth, q);
  }
}
