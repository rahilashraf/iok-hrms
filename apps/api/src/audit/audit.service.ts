import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { getRequestContext } from '../common/context/request-context.js';
import { redact, redactFreeText } from '../common/redaction.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  type AuditEventInput,
  auditEventInputSchema,
  MAX_AUDIT_DETAILS_BYTES,
} from './audit.types.js';

/** Either the root client or an interactive-transaction client. */
type AuditWriter = Pick<PrismaService, 'auditEvent'> | Prisma.TransactionClient;

export interface RecordedAuditEvent {
  readonly id: string;
  readonly occurredAt: Date;
}

/** Thrown for programming errors in audit calls (bad action names, oversized details). */
export class InvalidAuditEventError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid audit event: ${problems.join('; ')}`);
    this.name = 'InvalidAuditEventError';
  }
}

/**
 * Append-only audit writer shared by every module.
 *
 * Business changes MUST pass their transaction client so the audit row commits or rolls
 * back with the change:
 *
 *   await prisma.$transaction(async (tx) => {
 *     const role = await tx.role.update(...);
 *     await audit.record({ action: 'access.role.updated', actor, subject }, tx);
 *   });
 *
 * Events with no business change (e.g. a denied request) may be recorded on their own.
 */
@Injectable()
export class AuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  async record(input: AuditEventInput, tx?: Prisma.TransactionClient): Promise<RecordedAuditEvent> {
    const parsed = auditEventInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new InvalidAuditEventError(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'event'} ${i.message}`),
      );
    }
    const event = parsed.data;
    const context = getRequestContext();
    const details = event.details === undefined ? undefined : this.safeDetails(event.details);

    const writer: AuditWriter = tx ?? this.prisma;
    const created = await writer.auditEvent.create({
      data: {
        occurredAt: this.clock.now(),
        actorType: event.actor.type,
        actorUserId: event.actor.type === 'USER' ? event.actor.userId : null,
        actorLabel: event.actor.type === 'USER' ? null : event.actor.label,
        action: event.action,
        outcome: event.outcome,
        source: event.source ?? (context ? 'API' : 'SYSTEM'),
        subjectType: event.subject?.type ?? null,
        subjectId: event.subject?.id ?? null,
        correlationId: event.correlationId ?? context?.correlationId ?? null,
        reason: event.reason ?? null,
        ...(details === undefined ? {} : { details }),
        ipAddress: normalizeIp(context?.ipAddress),
        // A client-controlled header: redact, then re-bound to the column size.
        userAgent: context?.userAgent ? redactFreeText(context.userAgent).slice(0, 512) : null,
      },
      select: { id: true, occurredAt: true },
    });
    return created;
  }

  /** Redact secrets and bound size; oversized details are a caller bug, not silently cut. */
  private safeDetails(details: Record<string, unknown>): Prisma.InputJsonObject {
    const redacted = redact(details, {
      maxDepth: 4,
      maxArrayLength: 25,
      maxStringLength: 500,
      redactText: redactFreeText,
    });
    const serialized = JSON.stringify(redacted);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_AUDIT_DETAILS_BYTES) {
      throw new InvalidAuditEventError([
        `details exceed ${MAX_AUDIT_DETAILS_BYTES} bytes; record identifiers, not whole records`,
      ]);
    }
    return JSON.parse(serialized) as Prisma.InputJsonObject;
  }
}

/** Store only valid IP literals (inet column); strip the IPv4-mapped IPv6 prefix. */
function normalizeIp(ip: string | undefined): string | null {
  if (!ip) return null;
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  return isIP(plain) ? plain : null;
}
