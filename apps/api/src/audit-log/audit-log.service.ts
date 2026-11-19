import { Injectable } from '@nestjs/common';
import type { AuditEvent, AuditEventListQuery, AuditEventListResponse } from '@iok/contracts';
import { AppException } from '../common/errors/app-exception.js';
import { approximateIp } from '../common/ip.js';
import { redact, redactFreeText } from '../common/redaction.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Cursor {
  readonly occurredAt: Date;
  readonly id: string;
}

/** `base64url("<ISO time>|<uuid>")` of the last row of a page. Opaque to clients. */
export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.occurredAt.toISOString()}|${cursor.id}`, 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(value: string): Cursor | null {
  const [time, id, extra] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || !time || !id || !UUID.test(id)) return null;
  const occurredAt = new Date(time);
  if (Number.isNaN(occurredAt.getTime()) || occurredAt.toISOString() !== time) return null;
  return { occurredAt, id };
}

/** Never returned: the full IP address, the user agent. */
const EVENT_SELECT = {
  id: true,
  occurredAt: true,
  action: true,
  outcome: true,
  source: true,
  actorType: true,
  actorDeviceId: true,
  actorUserId: true,
  actorLabel: true,
  subjectType: true,
  subjectId: true,
  correlationId: true,
  reason: true,
  details: true,
  ipAddress: true,
} as const satisfies Prisma.AuditEventSelect;

/**
 * Read-only access to the append-only audit trail (decision Q11). There is no write,
 * update or delete path here; the table's triggers forbid those anyway.
 */
@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: AuditEventListQuery): Promise<AuditEventListResponse> {
    const and: Prisma.AuditEventWhereInput[] = [];
    if (query.action) and.push({ action: query.action });
    if (query.category) and.push({ action: { startsWith: `${query.category}.` } });
    if (query.outcome) and.push({ outcome: query.outcome });
    if (query.actorUserId) and.push({ actorUserId: query.actorUserId });
    if (query.subjectType) and.push({ subjectType: query.subjectType });
    if (query.subjectId) and.push({ subjectId: query.subjectId });
    if (query.correlationId) and.push({ correlationId: query.correlationId });
    if (query.from) and.push({ occurredAt: { gte: new Date(query.from) } });
    if (query.to) and.push({ occurredAt: { lte: new Date(query.to) } });
    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      if (!cursor) {
        throw new AppException('VALIDATION_FAILED', {
          detail: 'The query is invalid.',
          errors: [
            {
              location: 'query',
              path: 'cursor',
              code: 'invalid_cursor',
              message: 'must be a cursor returned by a previous page',
            },
          ],
        });
      }
      // Strictly older than the last row seen, in (occurredAt DESC, id DESC) order.
      and.push({
        OR: [
          { occurredAt: { lt: cursor.occurredAt } },
          { occurredAt: cursor.occurredAt, id: { lt: cursor.id } },
        ],
      });
    }

    // One extra row tells whether another page exists; never more than 101 rows per request.
    const rows = await this.prisma.auditEvent.findMany({
      where: { AND: and },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: query.pageSize + 1,
      select: EVENT_SELECT,
    });
    const page = rows.slice(0, query.pageSize);
    const last = page.at(-1);
    const nextCursor = rows.length > query.pageSize && last ? encodeCursor(last) : null;

    const userIds = new Set<string>();
    for (const row of page) {
      if (row.actorUserId) userIds.add(row.actorUserId);
      if (row.subjectType === 'user' && row.subjectId && UUID.test(row.subjectId)) {
        userIds.add(row.subjectId);
      }
    }
    const names = new Map(
      (
        await this.prisma.user.findMany({
          where: { id: { in: [...userIds] } },
          select: { id: true, displayName: true },
        })
      ).map((u) => [u.id, u.displayName]),
    );

    return { events: page.map((row) => this.toEvent(row, names)), nextCursor };
  }

  private toEvent(
    row: Prisma.AuditEventGetPayload<{ select: typeof EVENT_SELECT }>,
    names: ReadonlyMap<string, string>,
  ): AuditEvent {
    return {
      id: row.id,
      occurredAt: row.occurredAt.toISOString(),
      action: row.action,
      outcome: row.outcome,
      source: row.source,
      actor: {
        type: row.actorType,
        userId: row.actorUserId,
        displayName: row.actorUserId ? (names.get(row.actorUserId) ?? null) : null,
        label: row.actorLabel,
        deviceId: row.actorDeviceId,
      },
      subject: row.subjectType
        ? {
            type: row.subjectType,
            id: row.subjectId,
            displayName:
              row.subjectType === 'user' && row.subjectId
                ? (names.get(row.subjectId) ?? null)
                : null,
          }
        : null,
      correlationId: row.correlationId,
      // Redacted when recorded; redacted again here in case a row predates a rule.
      reason: row.reason === null ? null : redactFreeText(row.reason),
      details: this.safeDetails(row.details),
      approximateIp: approximateIp(row.ipAddress),
    };
  }

  private safeDetails(details: Prisma.JsonValue | null): Record<string, unknown> | null {
    if (details === null || typeof details !== 'object' || Array.isArray(details)) return null;
    const redacted = redact(details, {
      maxDepth: 4,
      maxArrayLength: 25,
      maxStringLength: 500,
      redactText: redactFreeText,
    });
    return redacted !== null && typeof redacted === 'object' && !Array.isArray(redacted)
      ? (redacted as Record<string, unknown>)
      : null;
  }
}
