import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import {
  type ErrorCode,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
  problemTypeFor,
} from '@iok/contracts';
import type { Response } from 'express';
import { correlationIdOf } from '../context/correlation.middleware.js';
import { getRequestContext } from '../context/request-context.js';
import {
  AppException,
  ERROR_DEFINITIONS,
  type PossibleDuplicateExtension,
  type ScheduleExtension,
} from './app-exception.js';

/**
 * Map an HTTP status from a framework exception to our closest error code.
 * Application code throws {@link AppException} (e.g. `NOT_FOUND` for a missing record), so
 * a framework 404 only ever comes from Nest's unmatched-route handler.
 */
const STATUS_TO_CODE: Readonly<Record<number, ErrorCode>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'ROUTE_NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};

export interface NormalizedError {
  readonly code: ErrorCode;
  readonly status: number;
  readonly detail: string | undefined;
  readonly errors: AppException['errors'];
  readonly headers: Readonly<Record<string, string>>;
  readonly duplicate?: PossibleDuplicateExtension;
  readonly schedule?: ScheduleExtension;
  /** True when the error was unexpected and must be logged as a server fault. */
  readonly unexpected: boolean;
}

/**
 * Turn any thrown value into a client-safe description.
 *
 * Only {@link AppException} contributes a `detail`. Framework and library errors are
 * reduced to a status and code: their messages can contain request fragments (body-parser
 * echoes invalid JSON), internal names or driver details, so they are never forwarded.
 */
export function normalizeError(error: unknown): NormalizedError {
  if (error instanceof AppException) {
    return {
      code: error.code,
      status: error.status,
      detail: error.detail,
      errors: error.errors,
      headers: error.headers,
      ...(error.duplicate ? { duplicate: error.duplicate } : {}),
      ...(error.schedule ? { schedule: error.schedule } : {}),
      unexpected: false,
    };
  }

  if (error instanceof HttpException) {
    const status = error.getStatus();
    // Unmapped statuses collapse to a generic code; the response status always matches it.
    const code = STATUS_TO_CODE[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST');
    return {
      code,
      status: ERROR_DEFINITIONS[code].status,
      detail: undefined,
      errors: undefined,
      headers: {},
      unexpected: status >= 500,
    };
  }

  return {
    code: 'INTERNAL_ERROR',
    status: 500,
    detail: undefined,
    errors: undefined,
    headers: {},
    unexpected: true,
  };
}

export function buildProblem(error: NormalizedError, correlationId: string, instance?: string) {
  const problem: ProblemDetails = {
    type: problemTypeFor(error.code),
    title: ERROR_DEFINITIONS[error.code].title,
    status: error.status,
    code: error.code,
    correlationId,
    ...(error.detail ? { detail: error.detail } : {}),
    ...(instance ? { instance } : {}),
    ...(error.errors && error.errors.length > 0 ? { errors: [...error.errors] } : {}),
    ...(error.duplicate
      ? {
          subject: error.duplicate.subject,
          candidates: error.duplicate.candidates.map((c) =>
            'matchedRules' in c ? { ...c, matchedRules: [...c.matchedRules] } : { ...c },
          ),
          hiddenCandidates: error.duplicate.hiddenCandidates,
          ...(error.duplicate.duplicateConfirmationToken
            ? { duplicateConfirmationToken: error.duplicate.duplicateConfirmationToken }
            : {}),
        }
      : {}),
    ...(error.schedule?.scheduleImpact
      ? { scheduleImpact: { ...error.schedule.scheduleImpact } }
      : {}),
    ...(error.schedule?.scheduleOverlaps
      ? { scheduleOverlaps: error.schedule.scheduleOverlaps.map((o) => ({ ...o })) }
      : {}),
    ...(error.schedule?.publicationProblems
      ? { publicationProblems: error.schedule.publicationProblems.map((p) => ({ ...p })) }
      : {}),
    ...(error.schedule?.publicationWarnings
      ? {
          publicationWarnings: error.schedule.publicationWarnings.map((w) => ({
            code: w.code,
            subjectIds: [...w.subjectIds],
          })),
        }
      : {}),
    ...(error.schedule?.undeliverable
      ? {
          undeliverable: {
            count: error.schedule.undeliverable.count,
            people: error.schedule.undeliverable.people.map((p) => ({ ...p })),
          },
        }
      : {}),
    ...(error.schedule?.eligibilityFindings
      ? { eligibilityFindings: error.schedule.eligibilityFindings.map((f) => ({ ...f })) }
      : {}),
    ...(error.schedule?.activationCounts
      ? { activationCounts: { ...error.schedule.activationCounts } }
      : {}),
    ...(error.schedule?.unknownIssueDates
      ? {
          unknownIssueDates: {
            count: error.schedule.unknownIssueDates.count,
            qualifications: error.schedule.unknownIssueDates.qualifications.map((q) => ({
              ...q,
              requirementIds: [...q.requirementIds],
            })),
          },
        }
      : {}),
    ...(error.schedule?.coverageRefusals
      ? { coverageRefusals: [...error.schedule.coverageRefusals] }
      : {}),
    ...(error.schedule?.coverageWarnings
      ? { coverageWarnings: [...error.schedule.coverageWarnings] }
      : {}),
    ...(error.schedule?.attendancePolicyDiagnostic
      ? {
          attendancePolicyDiagnostic: {
            ...error.schedule.attendancePolicyDiagnostic,
            ...(error.schedule.attendancePolicyDiagnostic.bindingIds
              ? { bindingIds: [...error.schedule.attendancePolicyDiagnostic.bindingIds] }
              : {}),
          },
        }
      : {}),
    ...(error.schedule?.attendanceState
      ? { attendanceState: { ...error.schedule.attendanceState } }
      : {}),
    ...(error.schedule?.presenceConfirmedAt
      ? { presenceConfirmedAt: error.schedule.presenceConfirmedAt }
      : {}),
  };
  return problem;
}

/** Write a problem response. Safe to call from filters and plain Express handlers. */
export function sendProblem(res: Response, error: NormalizedError): ProblemDetails {
  const context = getRequestContext();
  const correlationId = context?.correlationId ?? correlationIdOf(res) ?? randomUUID();
  const problem = buildProblem(error, correlationId, context?.path);

  if (!res.headersSent) {
    for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
    res.status(error.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
  }
  return problem;
}
