import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'] as const;

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'postgresql:' || url.protocol === 'postgres:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * Environment variables accepted by the API in Batch 1. Later batches extend this schema.
 * Messages must never echo the received value: some variables contain credentials.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z
    .string()
    .trim()
    .min(1, 'must not be empty')
    .default('0.0.0.0')
    .describe('Bind address. Use "::" for Railway private networking (IPv6).'),
  PORT: z.coerce
    .number({ error: 'must be an integer between 1 and 65535' })
    .int('must be an integer between 1 and 65535')
    .min(1, 'must be an integer between 1 and 65535')
    .max(65535, 'must be an integer between 1 and 65535')
    .default(3001),
  LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` })
    .default('log'),
  DATABASE_URL: z
    .string({ error: 'is required' })
    .trim()
    .min(1, 'is required')
    .refine(isPostgresUrl, 'must be a postgresql:// connection URL'),
  DATABASE_HEALTH_TIMEOUT_MS: z.coerce
    .number({ error: 'must be an integer between 100 and 30000' })
    .int('must be an integer between 100 and 30000')
    .min(100, 'must be an integer between 100 and 30000')
    .max(30_000, 'must be an integer between 100 and 30000')
    .default(2000),
  DEFAULT_TIMEZONE: z
    .string()
    .trim()
    .default('America/Toronto')
    .refine(isValidTimeZone, 'must be a valid IANA time zone, e.g. America/Toronto'),
});

export type LogLevel = (typeof LOG_LEVELS)[number];
export type Env = z.infer<typeof envSchema>;
