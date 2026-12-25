import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { DATABASE_SESSION_OPTIONS } from './session-options.js';

/**
 * Application-wide Prisma client using the node-postgres driver adapter (Prisma 7).
 *
 * Connections are opened lazily on first query. The API therefore starts even when the
 * database is temporarily unavailable and reports that through the readiness endpoint. Every
 * connection pins READ COMMITTED against a role preset ({@link DATABASE_SESSION_OPTIONS}).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super({
      adapter: new PrismaPg({
        connectionString: config.database.url,
        connectionTimeoutMillis: config.database.healthTimeoutMs,
        options: DATABASE_SESSION_OPTIONS,
      }),
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
