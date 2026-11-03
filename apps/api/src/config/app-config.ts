import type { LogLevel as NestLogLevel } from '@nestjs/common';
import { envSchema, type LogLevel } from './env.schema.js';

/** Injection token for the validated, immutable application configuration. */
export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly isProduction: boolean;
  readonly http: {
    readonly host: string;
    readonly port: number;
    /** 0 = do not trust X-Forwarded-For; n = trust the n nearest proxies. */
    readonly trustProxyHops: number;
    readonly hstsEnabled: boolean;
    readonly bodyLimitBytes: number;
  };
  readonly rateLimit: {
    readonly enabled: boolean;
    readonly windowMs: number;
    readonly max: number;
  };
  readonly logLevels: readonly NestLogLevel[];
  readonly database: { readonly url: string; readonly healthTimeoutMs: number };
  readonly defaultTimeZone: string;
}

/** Thrown when the environment is invalid. Its message lists variable names, never values. */
export class ConfigValidationError extends Error {
  constructor(public readonly problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigValidationError';
  }
}

const LEVEL_ORDER: readonly LogLevel[] = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'];

/** Nest enables an explicit list of levels; expand the threshold into that list. */
function expandLogLevels(threshold: LogLevel): NestLogLevel[] {
  return LEVEL_ORDER.slice(0, LEVEL_ORDER.indexOf(threshold) + 1);
}

/**
 * Validate the environment and build the configuration object.
 * Fails fast with every problem at once so operators can fix them in one pass.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.') || '(root)';
      // Only the variable name and our own message: zod messages never include the input here.
      return `${name} ${issue.message}`;
    });
    throw new ConfigValidationError(problems);
  }

  const env = result.data;

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    http: Object.freeze({
      host: env.HOST,
      port: env.PORT,
      trustProxyHops: env.TRUST_PROXY_HOPS,
      hstsEnabled: env.HTTP_HSTS_ENABLED ?? env.NODE_ENV === 'production',
      bodyLimitBytes: env.REQUEST_BODY_LIMIT_KB * 1024,
    }),
    rateLimit: Object.freeze({
      enabled: env.RATE_LIMIT_ENABLED,
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      max: env.RATE_LIMIT_MAX,
    }),
    logLevels: Object.freeze(expandLogLevels(env.LOG_LEVEL)),
    database: Object.freeze({
      url: env.DATABASE_URL,
      healthTimeoutMs: env.DATABASE_HEALTH_TIMEOUT_MS,
    }),
    defaultTimeZone: env.DEFAULT_TIMEZONE,
  });
}
