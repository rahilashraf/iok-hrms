import { type ArgumentsHost, Catch, type ExceptionFilter, Inject } from '@nestjs/common';
import type { Response } from 'express';
import { APP_LOGGER, type AppLogger } from '../logging/logger.js';
import { normalizeError, sendProblem } from './problem-details.js';

/**
 * Global exception filter: every error leaves the API as `application/problem+json`.
 * Unexpected errors are logged server-side (redacted) and reported to clients only as a
 * generic 500 carrying the correlation ID, so support can find the log line.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  constructor(@Inject(APP_LOGGER) private readonly logger: AppLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const normalized = normalizeError(exception);
    const problem = sendProblem(res, normalized);

    if (normalized.unexpected) {
      this.logger.error(
        { event: 'http.unhandled_error', err: exception, code: problem.code },
        'Unhandled error while processing request',
      );
    }
  }
}
