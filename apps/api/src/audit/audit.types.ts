import { z } from 'zod';

/**
 * Who performed an audited action.
 * - USER: an authenticated person (from Batch 3 on), identified by user id.
 * - SYSTEM: the application itself (scheduled work, automatic transitions), by component label.
 * - CLI: an operator command (bootstrap, recovery), labelled with the operator's stated name.
 */
export type AuditActor =
  | { readonly type: 'USER'; readonly userId: string }
  | { readonly type: 'SYSTEM'; readonly label: string }
  | { readonly type: 'CLI'; readonly label: string };

export type AuditOutcomeValue = 'SUCCESS' | 'DENIED' | 'FAILURE';
export type AuditSourceValue = 'API' | 'CLI' | 'SEED' | 'SYSTEM';

/** Dotted lowercase action, 2–6 segments: `auth.login.failed`, `payroll.run.approved`. */
export const AUDIT_ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$/;

const label = z.string().trim().min(1).max(200);

export const auditEventInputSchema = z
  .object({
    action: z.string().max(100).regex(AUDIT_ACTION_PATTERN, 'must be a dotted lowercase action'),
    outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']).default('SUCCESS'),
    actor: z.discriminatedUnion('type', [
      z.object({ type: z.literal('USER'), userId: z.uuid() }).strict(),
      z.object({ type: z.literal('SYSTEM'), label }).strict(),
      z.object({ type: z.literal('CLI'), label }).strict(),
    ]),
    subject: z
      .object({
        type: z.string().trim().min(1).max(64),
        id: z.string().trim().min(1).max(128).optional(),
      })
      .strict()
      .optional(),
    reason: z.string().trim().min(1).max(1000).optional(),
    /** Small, purpose-specific facts (e.g. changed field names). Redacted before storage. */
    details: z.record(z.string(), z.unknown()).optional(),
    /** Defaults to API inside an HTTP request, otherwise SYSTEM. */
    source: z.enum(['API', 'CLI', 'SEED', 'SYSTEM']).optional(),
    /** Defaults to the current request's correlation ID. */
    correlationId: z.string().min(1).max(128).optional(),
  })
  .strict();

export type AuditEventInput = z.input<typeof auditEventInputSchema>;

/** Maximum serialized size of `details`; matches the database CHECK constraint. */
export const MAX_AUDIT_DETAILS_BYTES = 16_384;
