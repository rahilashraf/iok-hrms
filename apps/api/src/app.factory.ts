import 'reflect-metadata';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { API_GLOBAL_PREFIX } from '@iok/contracts';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config/app-config.js';

/**
 * Build the Nest application with all global settings applied.
 * Shared by `main.ts` and the integration tests so both exercise identical behaviour.
 */
export async function createApp(config: AppConfig): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), {
    logger: [...config.logLevels],
    abortOnError: false,
  });

  app.disable('x-powered-by');
  app.setGlobalPrefix(API_GLOBAL_PREFIX);
  app.enableShutdownHooks();

  return app;
}
