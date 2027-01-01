import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { DestinationStream } from 'pino';
import { type CreateAppOptions, createApp } from '../src/app.factory.js';
import { type AppConfig, loadConfig } from '../src/config/app-config.js';

/**
 * Synthetic MFA encryption key for tests only: derived at runtime from a public label, so
 * it is reproducible and obviously not a production secret (production keys are random).
 */
export const TEST_MFA_ENCRYPTION_KEY = createHash('sha256')
  .update('iok-hrms synthetic test key - not a secret')
  .digest('base64');

/** Synthetic kiosk PIN pepper for tests only (Batch 4.2), derived from a public label. */
export const TEST_KIOSK_PIN_PEPPER = createHash('sha256')
  .update('iok-hrms synthetic kiosk pepper - not a secret')
  .digest('base64');

/** Environment additions every test process needs (also for spawned CLI processes). */
export const TEST_ENV: NodeJS.ProcessEnv = {
  MFA_ENCRYPTION_KEY: process.env.MFA_ENCRYPTION_KEY ?? TEST_MFA_ENCRYPTION_KEY,
  KIOSK_PIN_PEPPER: process.env.KIOSK_PIN_PEPPER ?? TEST_KIOSK_PIN_PEPPER,
};

/**
 * Load configuration from the test environment, with optional overrides.
 *
 * P38C-L2: the per-user preview limit (Owner-approved default 10 per minute) is raised here, because
 * suites preview many times as one user under a clock that does not advance. The limit itself is
 * covered with its approved values by `preview-rate-limit.int-spec.ts`; the concurrency cap keeps
 * its default (1) everywhere. A suite or the environment can still set either value.
 *
 * SF-2 option A: the failed sign-in floor (default 300 ms) is lowered to 20 ms here, because
 * suites refuse many sign-ins. The mechanism is still exercised on every refusal; its default
 * value is covered by `auth-login-floor.int-spec.ts`, which also tests 300 ms.
 */
export function testConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return loadConfig({
    PREVIEW_RATE_LIMIT_MAX: '1000',
    LOGIN_FAILURE_MIN_MS: '20',
    ...process.env,
    ...TEST_ENV,
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    ...overrides,
  });
}

/** Create and initialise the real application (same factory as production). */
export async function startApp(
  config: AppConfig = testConfig(),
  options: CreateAppOptions = {},
): Promise<INestApplication> {
  const app = await createApp(config, options);
  await app.init();
  return app;
}

/** Typed accessor: Nest declares `getHttpServer()` as `any`. */
export function httpServer(app: INestApplication): Server {
  return app.getHttpServer() as Server;
}

/** In-memory pino destination: every log line, parsed. */
export class LogCapture implements DestinationStream {
  readonly raw: string[] = [];

  write(chunk: string): void {
    this.raw.push(chunk);
  }

  get entries(): Record<string, unknown>[] {
    return this.raw.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  text(): string {
    return this.raw.join('');
  }
}
