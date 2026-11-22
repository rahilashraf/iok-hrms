import 'reflect-metadata';
import type { DocumentStore } from './documents/storage/document-store.js';
import { type INestApplication, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type NestExpressApplication } from '@nestjs/platform-express';
import {
  API_BASE_PATH,
  API_GLOBAL_PREFIX,
  HEALTH_ROUTES,
  SCHEDULE_ROUTES,
  TIMETABLE_BODY_LIMIT_BYTES,
} from '@iok/contracts';
import type { Request, Response } from 'express';
import type { DestinationStream } from 'pino';
import { AppModule } from './app.module.js';
import { type Clock, SystemClock } from './common/clock.js';
import { correlationMiddleware } from './common/context/correlation.middleware.js';
import { AppException } from './common/errors/app-exception.js';
import { normalizeError, sendProblem } from './common/errors/problem-details.js';
import { createLogger, NestLoggerAdapter } from './common/logging/logger.js';
import { requestLoggingMiddleware } from './common/logging/request-logging.middleware.js';
import {
  jsonBodyParser,
  noStoreMiddleware,
  securityHeaders,
} from './common/security/http-security.js';
import { originCheckMiddleware } from './common/security/origin-check.js';
import { FixedWindowRateLimiter, rateLimitMiddleware } from './common/security/rate-limit.js';
import type { AppConfig } from './config/app-config.js';

export interface CreateAppOptions {
  /** Where structured logs go (default: stdout). Tests capture logs with this. */
  readonly logDestination?: DestinationStream;
  readonly clock?: Clock;
  /** Test harness only: extra modules mounted into the application. */
  readonly extraModules?: readonly Type[];
  /** Test harness only: the document store (memory or a mocked Drive) instead of config. */
  readonly documentStore?: DocumentStore | null;
}

/**
 * Build and initialise the Nest application with all global behaviour applied.
 * Shared by `main.ts` and the integration tests so both exercise identical behaviour.
 *
 * Express middleware order (first to last):
 *   correlation ID → request log → security headers → no-store → rate limit → Origin check
 *   → JSON body
 *   → Nest routes → JSON 404 fallback; all errors → problem+json.
 */
export async function createApp(
  config: AppConfig,
  options: CreateAppOptions = {},
): Promise<INestApplication> {
  const logger = createLogger(config, options.logDestination);
  const clock = options.clock ?? new SystemClock();

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot(config, {
      logger,
      clock,
      extraModules: options.extraModules,
      ...(options.documentStore !== undefined ? { documentStore: options.documentStore } : {}),
    }),
    {
      logger: new NestLoggerAdapter(logger),
      // Registered explicitly below so parse errors never echo request content.
      bodyParser: false,
      abortOnError: false,
    },
  );

  app.disable('x-powered-by');
  // Never `true`: trusting every X-Forwarded-For hop lets clients spoof their IP and
  // evade rate limits. Only the configured number of nearest proxies is trusted.
  app.set('trust proxy', config.http.trustProxyHops > 0 ? config.http.trustProxyHops : false);

  app.use(correlationMiddleware);
  app.use(requestLoggingMiddleware(logger));
  app.use(securityHeaders({ hstsEnabled: config.http.hstsEnabled }));
  app.use(noStoreMiddleware);
  if (config.rateLimit.enabled) {
    const limiter = new FixedWindowRateLimiter(
      clock,
      config.rateLimit.max,
      config.rateLimit.windowMs,
    );
    app.use(
      rateLimitMiddleware(limiter, {
        // Platform health probes must never be throttled into a false "unhealthy".
        exemptPaths: Object.values(HEALTH_ROUTES).map((route) => `${API_BASE_PATH}${route}`),
      }),
    );
  }
  app.use(originCheckMiddleware(config.auth.allowedOrigins));
  // Batch 3.1B: a Salah timetable save carries up to 1,000 cells (R13.5, up to ≈ 1.1 MB), more than
  // the general limit. Only this route gets the larger limit; the parser below then skips the
  // already-parsed body. The cell count itself is bounded by the request schema.
  app.use(
    `${API_BASE_PATH}${SCHEDULE_ROUTES.timetable}`,
    jsonBodyParser(Math.max(config.http.bodyLimitBytes, TIMETABLE_BODY_LIMIT_BYTES)),
  );
  // Batch 4.2: device routes keep the raw body bytes for signature verification.
  app.use(
    `${API_BASE_PATH}/kiosk`,
    jsonBodyParser(config.http.bodyLimitBytes, { captureRaw: true }),
  );
  app.use(jsonBodyParser(config.http.bodyLimitBytes));

  app.setGlobalPrefix(API_GLOBAL_PREFIX);
  app.enableShutdownHooks();
  await app.init();

  // Nest's own 404 handler covers only the /api/v1 prefix. Everything else ends here, so
  // no request ever receives Express's default HTML error page.
  // It writes the response itself: Nest's error handler is registered earlier in the
  // Express stack, so an error thrown here would skip it and reach Express's default page.
  app.use((_req: Request, res: Response) => {
    sendProblem(res, normalizeError(new AppException('ROUTE_NOT_FOUND')));
  });

  return app;
}
