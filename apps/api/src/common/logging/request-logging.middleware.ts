import type { NextFunction, Request, Response } from 'express';
import { correlationIdOf, pathOf } from '../context/correlation.middleware.js';
import type { AppLogger } from './logger.js';

/**
 * One structured line per completed request. Deliberately records only method, path
 * (no query string), status and duration: no headers, cookies, bodies or query values.
 */
export function requestLoggingMiddleware(logger: AppLogger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number((process.hrtime.bigint() - startedAt) / 1000n) / 1000;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level](
        {
          event: 'http.request',
          correlationId: correlationIdOf(res),
          method: req.method,
          path: pathOf(req),
          status: res.statusCode,
          durationMs,
        },
        'request completed',
      );
    });
    next();
  };
}
