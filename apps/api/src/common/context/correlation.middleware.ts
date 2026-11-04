import { clientIp } from '../ip.js';
import { randomUUID } from 'node:crypto';
import { CORRELATION_ID_HEADER } from '@iok/contracts';
import type { NextFunction, Request, Response } from 'express';
import { runWithRequestContext } from './request-context.js';

/**
 * Accept a caller-supplied correlation ID only when it is a short, plain token, so it is
 * safe to place in logs and headers (no spaces, quotes, control characters or newlines,
 * which could forge log lines or split headers). Anything else is replaced.
 */
const ACCEPTABLE_CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export function isAcceptableCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && ACCEPTABLE_CORRELATION_ID.test(value);
}

export function resolveCorrelationId(incoming: unknown): string {
  return isAcceptableCorrelationId(incoming) ? incoming : randomUUID();
}

const MAX_USER_AGENT_LENGTH = 512;

/** Request path without query string or fragment. */
export function pathOf(req: Request): string {
  return (req.originalUrl || req.url || '/').split(/[?#]/, 1)[0] ?? '/';
}

/**
 * First middleware in the chain: establishes the correlation ID, echoes it in the
 * response header, and runs the rest of the request inside its RequestContext.
 */
export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const correlationId = resolveCorrelationId(req.get(CORRELATION_ID_HEADER));
  res.setHeader(CORRELATION_ID_HEADER, correlationId);
  res.locals.correlationId = correlationId;

  const userAgent = req.get('user-agent');
  runWithRequestContext(
    {
      correlationId,
      method: req.method,
      path: pathOf(req),
      ipAddress: clientIp(req),
      userAgent: userAgent ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : undefined,
    },
    next,
  );
}

/** Correlation ID for a response, from the request context or the response locals. */
export function correlationIdOf(res: Response): string | undefined {
  const value: unknown = res.locals.correlationId;
  return typeof value === 'string' ? value : undefined;
}
