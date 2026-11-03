import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../../audit/audit.service.js';
import { Clock } from '../../common/clock.js';
import { getRequestContext } from '../../common/context/request-context.js';
import { normalizeIp } from '../../common/ip.js';
import { redactFreeText } from '../../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../../config/app-config.js';
import type { Prisma, SessionRevocationReason } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditThrottle } from '../audit-throttle.js';
import type { AuthContext, AuthenticatedSession } from '../auth-context.js';
import { generateSessionToken, hashSessionToken } from './session-token.js';

export interface IssuedSession {
  /** Raw token for the Set-Cookie header. Never stored, logged or audited. */
  readonly token: string;
  readonly session: AuthenticatedSession;
}

export type SessionCheck =
  { readonly ok: true; readonly context: AuthContext } | { readonly ok: false };

const SESSION_FIELDS = {
  id: true,
  createdAt: true,
  idleExpiresAt: true,
  absoluteExpiresAt: true,
} as const;

/**
 * Server-side session lifecycle: issue, validate (with sliding idle expiry), revoke.
 *
 * Validation rejects every failure the same way (the caller answers 401). The first
 * request that finds a session expired, or its account inactive, revokes the session and
 * writes one audit event; replays of a revoked session are audited at most once per
 * session per 15 minutes.
 */
@Injectable()
export class SessionService {
  private readonly replayAudit = new AuditThrottle(15 * 60_000);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private get settings() {
    return this.config.auth.session;
  }

  /** Create a fresh session (never reuses a presented token: no session fixation). */
  async issue(tx: Prisma.TransactionClient, userId: string): Promise<IssuedSession> {
    const now = this.clock.now();
    const absoluteExpiresAt = new Date(now.getTime() + this.settings.absoluteMs);
    const idleExpiresAt = new Date(
      Math.min(now.getTime() + this.settings.idleMs, absoluteExpiresAt.getTime()),
    );
    const context = getRequestContext();
    const token = generateSessionToken();

    const session = await tx.session.create({
      data: {
        userId,
        tokenHash: hashSessionToken(token),
        createdAt: now,
        lastSeenAt: now,
        idleExpiresAt,
        absoluteExpiresAt,
        ipAddress: normalizeIp(context?.ipAddress),
        userAgent: context?.userAgent ? redactFreeText(context.userAgent).slice(0, 512) : null,
      },
      select: SESSION_FIELDS,
    });
    return { token, session };
  }

  /** Resolve a session token to an authenticated context, or reject. */
  async authenticate(token: string): Promise<SessionCheck> {
    const now = this.clock.now();
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      select: {
        ...SESSION_FIELDS,
        lastSeenAt: true,
        revokedAt: true,
        revokedReason: true,
        user: {
          select: { id: true, email: true, displayName: true, status: true, credentialState: true },
        },
      },
    });

    if (!session) return { ok: false };

    if (session.revokedAt) {
      if (this.replayAudit.shouldRecord(session.id, now.getTime())) {
        await this.audit.record({
          action: 'auth.session.replay_rejected',
          outcome: 'DENIED',
          actor: { type: 'SYSTEM', label: 'auth' },
          subject: { type: 'session', id: session.id },
          details: { revokedReason: session.revokedReason },
        });
      }
      return { ok: false };
    }

    const expiry: SessionRevocationReason | undefined =
      now >= session.absoluteExpiresAt
        ? 'ABSOLUTE_TIMEOUT'
        : now >= session.idleExpiresAt
          ? 'IDLE_TIMEOUT'
          : undefined;
    if (expiry) {
      await this.endOnce(session.id, session.user.id, expiry, 'auth.session.expired');
      return { ok: false };
    }

    // Deactivation (or a pending reset) takes effect on the very next request.
    if (session.user.status !== 'ACTIVE' || session.user.credentialState !== 'PASSWORD_SET') {
      await this.endOnce(session.id, session.user.id, 'ACCOUNT_INACTIVE', 'auth.session.ended');
      return { ok: false };
    }

    let idleExpiresAt = session.idleExpiresAt;
    if (now.getTime() - session.lastSeenAt.getTime() >= this.settings.touchIntervalMs) {
      idleExpiresAt = new Date(
        Math.min(now.getTime() + this.settings.idleMs, session.absoluteExpiresAt.getTime()),
      );
      await this.prisma.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { lastSeenAt: now, idleExpiresAt },
      });
    }

    const { user } = session;
    return {
      ok: true,
      context: {
        token,
        user: { id: user.id, email: user.email, displayName: user.displayName },
        session: {
          id: session.id,
          createdAt: session.createdAt,
          idleExpiresAt,
          absoluteExpiresAt: session.absoluteExpiresAt,
        },
      },
    };
  }

  /** Revoke one session if still active. Returns whether this call revoked it. */
  async revoke(
    tx: Prisma.TransactionClient,
    where: Prisma.SessionWhereInput,
    reason: SessionRevocationReason,
  ): Promise<number> {
    const result = await tx.session.updateMany({
      where: { ...where, revokedAt: null },
      data: { revokedAt: this.clock.now(), revokedReason: reason },
    });
    return result.count;
  }

  /** Where-clause for sessions that are usable right now. */
  activeWhere(): Prisma.SessionWhereInput {
    const now = this.clock.now();
    return { revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } };
  }

  /** Revoke and audit exactly once, even under concurrent requests with the same cookie. */
  private async endOnce(
    sessionId: string,
    userId: string,
    reason: SessionRevocationReason,
    action: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const ended = await this.revoke(tx, { id: sessionId }, reason);
      if (ended === 1) {
        await this.audit.record(
          {
            action,
            outcome: 'SUCCESS',
            actor: { type: 'SYSTEM', label: 'auth' },
            subject: { type: 'session', id: sessionId },
            details: { reason, userId },
          },
          tx,
        );
      }
    });
  }
}
