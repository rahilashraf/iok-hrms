import { z } from 'zod';
import { isAcceptableCorrelationId } from '../common/context/correlation.middleware.js';
import { redactFreeText } from '../common/redaction.js';

/**
 * Who performed an audited action.
 * - USER: an authenticated person (from Batch 3 on), identified by user id.
 * - SYSTEM: the application itself (scheduled work, automatic transitions), by component label.
 * - CLI: an operator command (bootstrap, recovery), labelled with the operator's stated name.
 * - DEVICE: a registered kiosk (Phase 4, Batch 4.2), by its device id; the database refuses an id
 *   that is not a registered device. Never a fictitious user.
 */
export type AuditActor =
  | { readonly type: 'USER'; readonly userId: string }
  | { readonly type: 'SYSTEM'; readonly label: string }
  | { readonly type: 'CLI'; readonly label: string }
  | { readonly type: 'DEVICE'; readonly deviceId: string };

export type AuditOutcomeValue = 'SUCCESS' | 'DENIED' | 'FAILURE';
export type AuditSourceValue = 'API' | 'CLI' | 'SEED' | 'SYSTEM';

/** Dotted lowercase action, 2–6 segments: `auth.login.failed`, `payroll.run.approved`. */
export const AUDIT_ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$/;

/**
 * Human-written text that is stored permanently (reasons, operator labels).
 *
 * Order matters: the raw value is validated first, so redaction can never hide a value
 * that was invalid to begin with; the redacted value is validated again, so a value that
 * redaction lengthened past the column limit is rejected rather than silently truncated.
 */
function freeText(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .transform(redactFreeText)
    .pipe(z.string().max(max, `must be at most ${max} characters after redaction`));
}

const label = freeText(200);

/** Lowercase dotted identifier such as `role`, `payroll_run` or `workforce.person`. */
const SUBJECT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

/**
 * Record identifiers only (UUIDs, numeric or slug IDs, emails), never free text. Tokens are
 * rejected by shape: JWTs and long opaque strings that are not UUIDs.
 */
const SUBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function looksLikeToken(value: string): boolean {
  if (UUID.test(value)) return false;
  const jwt = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
  const opaque = /^[A-Za-z0-9_-]{32,}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);
  return jwt || opaque;
}

export const auditEventInputSchema = z
  .object({
    action: z.string().max(100).regex(AUDIT_ACTION_PATTERN, 'must be a dotted lowercase action'),
    outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']).default('SUCCESS'),
    actor: z.discriminatedUnion('type', [
      z.object({ type: z.literal('USER'), userId: z.uuid() }).strict(),
      z.object({ type: z.literal('SYSTEM'), label }).strict(),
      z.object({ type: z.literal('CLI'), label }).strict(),
      z.object({ type: z.literal('DEVICE'), deviceId: z.uuid() }).strict(),
    ]),
    subject: z
      .object({
        type: z.string().max(64).regex(SUBJECT_TYPE, 'must be a lowercase identifier'),
        id: z
          .string()
          .max(128)
          .regex(SUBJECT_ID, 'must be a record identifier, not free text')
          .refine((id) => !looksLikeToken(id), 'must be a record identifier, not a token')
          .optional(),
      })
      .strict()
      .optional(),
    /** Why the action was taken. Secrets and sensitive identifiers are redacted. */
    reason: freeText(1000).optional(),
    /** Small, purpose-specific facts (e.g. changed field names). Redacted before storage. */
    details: z.record(z.string(), z.unknown()).optional(),
    /** Defaults to API inside an HTTP request, otherwise SYSTEM. */
    source: z.enum(['API', 'CLI', 'SEED', 'SYSTEM']).optional(),
    /** Defaults to the current request's correlation ID. */
    correlationId: z
      .string()
      .refine(isAcceptableCorrelationId, 'must be 8-128 characters of [A-Za-z0-9._:-]')
      .optional(),
  })
  .strict();

export type AuditEventInput = z.input<typeof auditEventInputSchema>;

/** Maximum serialized size of `details`; matches the database CHECK constraint. */
export const MAX_AUDIT_DETAILS_BYTES = 16_384;
