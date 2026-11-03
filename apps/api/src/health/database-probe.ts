import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Abstract so the health service can be unit-tested without a database. */
export abstract class DatabaseProbe {
  /** Resolves `true` when the database answered within the timeout; never throws. */
  abstract isReachable(): Promise<boolean>;
}

export class ProbeTimeoutError extends Error {
  constructor() {
    super('Database probe timed out');
    this.name = 'ProbeTimeoutError';
  }
}

/** Reject with {@link ProbeTimeoutError} if `work` does not settle within `timeoutMs`. */
export async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class PrismaDatabaseProbe extends DatabaseProbe {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    super();
  }

  async isReachable(): Promise<boolean> {
    try {
      await withTimeout(this.prisma.$queryRaw`SELECT 1`, this.config.database.healthTimeoutMs);
      return true;
    } catch {
      // Details (host, credentials, driver messages) are intentionally not propagated.
      return false;
    }
  }
}
