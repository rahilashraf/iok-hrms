import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../../audit/audit.service.js';
import { Clock } from '../../common/clock.js';
import { getRequestContext } from '../../common/context/request-context.js';
import { normalizeIp } from '../../common/ip.js';
import { redactFreeText } from '../../common/redaction.js';
import { APP_CONFIG, type AppConfig } from '../../config/app-config.js';
import type {
  CredentialState,
  Prisma,
  SessionRevocationReason,
  UserStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditThrottle } from '../audit-throttle.js';
import type { AuthContext, AuthenticatedSession } from '../auth-context.js';
import { generateSessionToken, hashSessionToken } from './session-token.js';

export interface IssuedSession {
  /** Raw token for the Set-Cookie header. Never stored, logged or audited. */
  readonly token: string;
  readonly session: AuthenticatedSession;
}

interface LoadedSessionRow {
  id: string;
  created_at: Date;
  last_seen_at: Date;
  idle_expires_at: Date;
  absolute_expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: SessionRevocationReason | null;
  mfa_verified_at: Date | null;
  mfa_enrolled: boolean;
  user_id: string;
  email: string;
  display_name: string;
  status: UserStatus;
  credential_state: CredentialState;
  person_id: string | null;
}

interface LoadedSession extends AuthenticatedSession {
  readonly lastSeenAt: Date;
  readonly revokedAt: Date | null;
  readonly revokedReason: SessionRevocationReason | null;
  readonly mfaEnrolled: boolean;
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string;
    readonly status: UserStatus;
    readonly credentialState: CredentialState;
    readonly personId: string | null;
  };
}

export type SessionCheck =
  { readonly ok: true; readonly context: AuthContext } | { readonly ok: false };

const SESSION_FIELDS = {
  id: true,
  createdAt: true,
  idleExpiresAt: true,
  absoluteExpiresAt: true,
  mfaVerifiedAt: true,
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

  /**
   * Create a fresh session (never reuses a presented token: no session fixation).
   * `mfaVerifiedAt` records that the second factor was proved for this session.
   */
  async issue(
    tx: Prisma.TransactionClient,
    userId: string,
    options: { mfaVerifiedAt?: Date | null } = {},
  ): Promise<IssuedSession> {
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
        mfaVerifiedAt: options.mfaVerifiedAt ?? null,
      },
      select: SESSION_FIELDS,
    });
    return { token, session };
  }

  /**
   * Resolve a session token to an authenticated context, or reject.
   *
   * Consistency: the decision is taken by the *last* database statement of this method, so
   * a request is authorised only against state committed before validation finished:
   *
   * - Within the activity-write interval, validation is the single read below (session and
   *   user in one statement snapshot). Nothing else touches the database before returning.
   * - When activity is due, the decisive statement is a conditional UPDATE that re-checks,
   *   against the latest committed rows, that the session is unrevoked and unexpired and the
   *   account still active with a password. If anything changed after the read (logout,
   *   revocation, password change, deactivation, credential reset), zero rows match: the
   *   request is rejected and the session is never extended.
   *
   * Unavoidable: a revocation that commits *after* validation finished does not affect a
   * request already being processed; it takes effect from that user's next request.
   */
  async authenticate(token: string): Promise<SessionCheck> {
    const now = this.clock.now();
    const session = await this.loadSession(hashSessionToken(token));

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
      const touched = await this.prisma.$executeRaw`
        UPDATE sessions s
        SET last_seen_at = ${now}::timestamptz, idle_expires_at = ${idleExpiresAt}::timestamptz
        WHERE s.id = ${session.id}::uuid
          AND s.revoked_at IS NULL
          AND s.idle_expires_at > ${now}::timestamptz
          AND s.absolute_expires_at > ${now}::timestamptz
          AND EXISTS (
            SELECT 1 FROM users u
            WHERE u.id = s.user_id AND u.status = 'ACTIVE' AND u.credential_state = 'PASSWORD_SET'
          )`;
      // Zero rows: the session or account changed after the read. Never proceed on stale
      // state; the next request classifies (and audits) the new state.
      if (touched !== 1) return { ok: false };
    }

    const { user } = session;
    return {
      ok: true,
      context: {
        token,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          personId: user.personId,
        },
        session: {
          id: session.id,
          createdAt: session.createdAt,
          idleExpiresAt,
          absoluteExpiresAt: session.absoluteExpiresAt,
          mfaVerifiedAt: session.mfaVerifiedAt,
        },
        mfaEnrolled: session.mfaEnrolled,
      },
    };
  }

  /**
   * The session and its user in ONE SQL statement, so both come from the same snapshot.
   * (A relation `select` may be split into several queries by the ORM; this is explicit.)
   */
  private async loadSession(
    tokenHash: Uint8Array<ArrayBuffer>,
  ): Promise<LoadedSession | undefined> {
    const rows = await this.prisma.$queryRaw<LoadedSessionRow[]>`
      SELECT s.id, s.created_at, s.last_seen_at, s.idle_expires_at, s.absolute_expires_at,
             s.revoked_at, s.revoked_reason::text AS revoked_reason, s.mfa_verified_at,
             EXISTS (SELECT 1 FROM totp_credentials t
                     WHERE t.user_id = u.id AND t.status = 'ACTIVE') AS mfa_enrolled,
             u.id AS user_id, u.email::text AS email, u.display_name,
             u.status::text AS status, u.credential_state::text AS credential_state,
             u.person_id
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${tokenHash}`;
    const row = rows[0];
    if (!row) return undefined;
    return {
      id: row.id,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      idleExpiresAt: row.idle_expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
      revokedAt: row.revoked_at,
      revokedReason: row.revoked_reason,
      mfaVerifiedAt: row.mfa_verified_at,
      mfaEnrolled: row.mfa_enrolled,
      user: {
        id: row.user_id,
        email: row.email,
        displayName: row.display_name,
        status: row.status,
        credentialState: row.credential_state,
        personId: row.person_id,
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
