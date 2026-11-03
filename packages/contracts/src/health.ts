import { z } from 'zod';

/** Routes are relative to {@link API_BASE_PATH}. */
export const HEALTH_ROUTES = {
  live: '/health/live',
  ready: '/health/ready',
} as const;

/**
 * Liveness: the process is running and able to serve HTTP.
 * Never depends on external systems, so a database outage does not restart the process.
 */
export const livenessResponseSchema = z
  .object({
    status: z.literal('ok'),
  })
  .strict();
export type LivenessResponse = z.infer<typeof livenessResponseSchema>;

export const dependencyStatusSchema = z.enum(['up', 'down']);
export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;

/**
 * Readiness: the instance can serve real traffic (database reachable).
 * HTTP 200 when `status` is `ok`, HTTP 503 when `unavailable`.
 * Deliberately carries no error messages, hostnames or versions.
 */
export const readinessResponseSchema = z
  .object({
    status: z.enum(['ok', 'unavailable']),
    checks: z
      .object({
        database: dependencyStatusSchema,
      })
      .strict(),
  })
  .strict();
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
