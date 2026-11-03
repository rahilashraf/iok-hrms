import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { AppException } from '../errors/app-exception.js';

export interface HttpSecurityConfig {
  readonly hstsEnabled: boolean;
}

/**
 * Security headers for a JSON-only API that is reached through the web app's same-origin
 * proxy. Nothing here is ever rendered as a document, so the CSP denies everything.
 */
export function securityHeaders(config: HttpSecurityConfig) {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' },
    // HSTS only makes sense behind TLS (production); it is configurable for that reason.
    strictTransportSecurity: config.hstsEnabled
      ? { maxAge: 31_536_000, includeSubDomains: true, preload: false }
      : false,
    xFrameOptions: { action: 'deny' },
  });
}

/** API responses can contain personal data: never let browsers or proxies cache them. */
export function noStoreMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

interface ParserError {
  readonly type?: unknown;
  readonly status?: unknown;
}

function isParserError(error: unknown): error is ParserError {
  return typeof error === 'object' && error !== null && 'type' in error;
}

/**
 * JSON body parser whose failures are converted to safe problems. The underlying parser's
 * messages quote the rejected input (which may contain a password), so they are replaced.
 */
export function jsonBodyParser(limitBytes: number) {
  const parse = express.json({ limit: limitBytes, strict: true });
  return (req: Request, res: Response, next: NextFunction): void => {
    parse(req, res, (error?: unknown) => {
      if (!error) {
        next();
        return;
      }
      const type = isParserError(error) ? error.type : undefined;
      if (type === 'entity.too.large') {
        next(new AppException('PAYLOAD_TOO_LARGE', { detail: 'The request body is too large.' }));
      } else if (type === 'entity.parse.failed') {
        next(new AppException('MALFORMED_JSON', { detail: 'The request body is not valid JSON.' }));
      } else if (type === 'encoding.unsupported' || type === 'charset.unsupported') {
        next(new AppException('UNSUPPORTED_MEDIA_TYPE', { detail: 'Unsupported body encoding.' }));
      } else {
        next(new AppException('BAD_REQUEST', { detail: 'The request body could not be read.' }));
      }
    });
  };
}
