import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { DestinationStream } from 'pino';
import { type CreateAppOptions, createApp } from '../src/app.factory.js';
import { type AppConfig, loadConfig } from '../src/config/app-config.js';

/** Load configuration from the test environment, with optional overrides. */
export function testConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'error', ...overrides });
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
