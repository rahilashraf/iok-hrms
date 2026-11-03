import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { createApp } from '../src/app.factory.js';
import { type AppConfig, loadConfig } from '../src/config/app-config.js';

/** Load configuration from the test environment, with optional overrides. */
export function testConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'error', ...overrides });
}

/** Create and initialise the real application (same factory as production). */
export async function startApp(config: AppConfig = testConfig()): Promise<INestApplication> {
  const app = await createApp(config);
  await app.init();
  return app;
}

/** Typed accessor: Nest declares `getHttpServer()` as `any`. */
export function httpServer(app: INestApplication): Server {
  return app.getHttpServer() as Server;
}
