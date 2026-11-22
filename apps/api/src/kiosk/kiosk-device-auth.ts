import { Injectable } from '@nestjs/common';
import {
  API_BASE_PATH,
  KIOSK_HEADERS,
  KIOSK_INTERACTION_TOKEN_PATTERN,
  type KioskAction,
  kioskSigningInput,
} from '@iok/contracts';
import type { Request } from 'express';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { secretHash, sha256Hex, verifyP256 } from './kiosk-crypto.js';
import { recordSecurityEvent } from './kiosk-security-events.js';

type Tx = Prisma.TransactionClient;

/** At most this many `DEVICE_REFUSED` rows per device per window (review M1). */
export const REFUSAL_LOG_CAP = 10;
const REFUSAL_LOG_WINDOW_MS = 60_000;
/** Advisory lock class serializing refusal logging per device (taken alone, after authentication). */
const REFUSAL_LOCK_CLASS = 7_405;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a verified request carries forward. Re-checked under the operation's own lock. */
export interface DeviceContext {
  readonly deviceId: string;
  readonly credentialVersion: number;
  readonly status: 'ACTIVE' | 'SUSPENDED';
  readonly workLocationId: string;
  readonly permittedActions: readonly KioskAction[];
  readonly sourceIp: string | null;
  /** P4-D7 flag mode: the request came from outside the location's configured allowlist. */
  readonly networkUnexpected: boolean;
}

interface DeviceRow {
  id: string;
  status: string;
  public_key: Buffer | null;
  credential_version: number;
  work_location_id: string;
  permitted_actions: KioskAction[];
}

/** The raw body bytes, captured by the kiosk body parser before JSON parsing. */
export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

/** Normalize the trusted client address (IPv4-mapped IPv6 to IPv4). */
export function sourceIpOf(req: Request): string | null {
  const ip = req.ip;
  if (!ip) return null;
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/** `none`: the route takes no body at all; `json`: a body, if any, must be signed JSON. */
export type KioskBody = 'none' | 'json';

/** Whether the request announces a body (any transfer coding, or a length other than "0"). */
function announcesBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

function notRegistered(): AppException {
  return new AppException('DEVICE_NOT_REGISTERED', {
    detail: 'This device is not registered.',
  });
}

/**
 * Signed kiosk requests (P4-D6 option A; KIOSK-SECURITY §2.2; API-CONTRACTS §3).
 *
 * Every device route except enrollment proves possession of the device key. The device signs the
 * canonical text built by `kioskSigningInput` (contracts): signature version, method, the full
 * route path (no query string: any query is refused), the SHA-256 of the exact raw body bytes,
 * the single-use server nonce (empty only for `GET /kiosk/nonce`), the SHA-256 of the
 * `X-Kiosk-Interaction` header (empty when absent; closeout correction), the device id and the
 * credential version. A route that takes an interaction token requires the header and gets the
 * verified token back ({@link authenticateWithInteraction}); every other route refuses the header,
 * so an unsigned token can never be substituted or smuggled. The server rebuilds that text from the route it is serving, not from
 * client-supplied path text, so path normalization cannot diverge.
 *
 * Order (CONCURRENCY §5): the device row is locked `FOR SHARE` and must be ACTIVE or SUSPENDED
 * with the stated credential version; the signature is verified; only then is the nonce consumed
 * (atomic DELETE … RETURNING, bound to the device and credential version, server time only). A
 * replay or a wrong key can therefore never consume a legitimate nonce. Every failure is the same
 * generic `401 DEVICE_NOT_REGISTERED`; failures of a known device are logged (after the rollback)
 * as `DEVICE_REFUSED`.
 *
 * After the commit: the network flag (P4-D7 flag mode: never a refusal) and the throttled
 * last-seen update. Operations re-lock the device `FOR SHARE` and re-check status and version
 * ({@link lockDevice}), so a revocation or rotation committed in between refuses them.
 */
@Injectable()
export class KioskDeviceAuth {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  /** A device route that takes no interaction token (the header is refused). */
  async authenticate(
    req: RawBodyRequest,
    route: string,
    options: { readonly nonce: boolean; readonly body: KioskBody },
  ): Promise<DeviceContext> {
    return (
      await this.verify(req, route, {
        nonce: options.nonce,
        interaction: false,
        body: options.body,
      })
    ).ctx;
  }

  /**
   * A device route that acts on an interaction token: the token in `X-Kiosk-Interaction` is bound
   * by its SHA-256 in the signed text, so the returned token is exactly the one the device signed.
   * Always nonce-protected. Batch 4.3 capture routes use this (BATCH-4.2-NOTES §9).
   */
  async authenticateWithInteraction(
    req: RawBodyRequest,
    route: string,
    options: { readonly body: KioskBody },
  ): Promise<{ ctx: DeviceContext; interactionToken: string }> {
    const { ctx, interactionToken } = await this.verify(req, route, {
      nonce: true,
      interaction: true,
      body: options.body,
    });
    return { ctx, interactionToken: interactionToken as string };
  }

  private async verify(
    req: RawBodyRequest,
    route: string,
    options: {
      readonly nonce: boolean;
      readonly interaction: boolean;
      readonly body: KioskBody;
    },
  ): Promise<{ ctx: DeviceContext; interactionToken: string | null }> {
    if (req.originalUrl.includes('?')) {
      throw new AppException('BAD_REQUEST', { detail: 'Kiosk routes take no query parameters.' });
    }
    // 4.3-Q2: the idempotency key travels only inside the signed body; an unsigned header could
    // change the meaning of a request, so it is refused (before the database: no nonce consumed).
    if (req.headers['idempotency-key'] !== undefined) {
      throw new AppException('BAD_REQUEST', {
        detail: 'Kiosk requests carry their idempotency key inside the signed body.',
      });
    }
    // Every body byte must be signed (closeout review M1). Only the kiosk JSON parser captures the
    // raw bytes that are hashed, so a body it did not capture (another content type, or any body
    // on a route that takes none) would be unsigned: refused here, before the database, so no
    // nonce is consumed.
    const bodyAnnounced = announcesBody(req);
    if (options.body === 'none') {
      if (bodyAnnounced || (req.rawBody?.length ?? 0) > 0) {
        throw new AppException('BAD_REQUEST', { detail: 'This request takes no body.' });
      }
    } else if (bodyAnnounced && req.rawBody === undefined) {
      throw new AppException('BAD_REQUEST', {
        detail: 'Kiosk request bodies must be JSON (application/json).',
      });
    }
    const path = `${API_BASE_PATH}${route}`;
    if (req.originalUrl !== path) throw notRegistered();
    const deviceId = req.get(KIOSK_HEADERS.device) ?? '';
    const versionText = req.get(KIOSK_HEADERS.credentialVersion) ?? '';
    const nonce = req.get(KIOSK_HEADERS.nonce) ?? '';
    const signature = req.get(KIOSK_HEADERS.signature) ?? '';
    // One representation only: a single header value of the exact token format, required where
    // the route takes a token and refused everywhere else (repeated headers arrive joined and fail
    // the format). The token itself is never logged; only its digest is signed.
    const interactionHeader = req.headers[KIOSK_HEADERS.interaction];
    if (options.interaction) {
      if (
        typeof interactionHeader !== 'string' ||
        !KIOSK_INTERACTION_TOKEN_PATTERN.test(interactionHeader)
      ) {
        throw notRegistered();
      }
    } else if (interactionHeader !== undefined) {
      throw notRegistered();
    }
    const interactionToken = options.interaction ? (interactionHeader as string) : null;
    if (
      !UUID.test(deviceId) ||
      !/^[1-9][0-9]{0,8}$/.test(versionText) ||
      (options.nonce ? !/^[A-Za-z0-9_-]{43}$/.test(nonce) : nonce !== '')
    ) {
      throw notRegistered();
    }
    const claimedVersion = Number(versionText);
    const body = req.rawBody ?? Buffer.alloc(0);
    const signed = kioskSigningInput({
      method: req.method.toUpperCase(),
      path,
      bodySha256Hex: sha256Hex(body),
      nonce,
      interactionSha256Hex:
        interactionToken === null ? '' : sha256Hex(Buffer.from(interactionToken, 'ascii')),
      deviceId,
      credentialVersion: claimedVersion,
    });
    const sourceIp = sourceIpOf(req);
    const now = this.clock.now();

    const outcome = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<DeviceRow[]>`
        SELECT id, status::text AS status, public_key, credential_version, work_location_id,
               permitted_actions::text[] AS permitted_actions
        FROM kiosk_devices WHERE id = ${deviceId}::uuid FOR SHARE`;
      const device = rows[0];
      if (!device) return { ok: false as const, known: false };
      if (
        (device.status !== 'ACTIVE' && device.status !== 'SUSPENDED') ||
        !device.public_key ||
        device.credential_version !== claimedVersion ||
        !verifyP256(device.public_key, signed, signature)
      ) {
        return { ok: false as const, known: true };
      }
      if (options.nonce) {
        const hash = secretHash(nonce);
        const consumed = hash
          ? await tx.$queryRaw<{ ok: number }[]>`
              DELETE FROM kiosk_nonces
              WHERE device_id = ${deviceId}::uuid AND nonce_hash = ${hash}
                AND credential_version = ${device.credential_version}
                AND expires_at > ${now}::timestamptz
              RETURNING 1 AS ok`
          : [];
        if (consumed.length === 0) return { ok: false as const, known: true };
      }
      return { ok: true as const, device };
    });

    if (!outcome.ok) {
      if (outcome.known) await this.logRefusal(deviceId, sourceIp, now);
      throw notRegistered();
    }
    const device = outcome.device;
    const networkUnexpected = await this.afterAuthentication(device, sourceIp, now);
    return {
      ctx: {
        deviceId,
        credentialVersion: device.credential_version,
        status: device.status as 'ACTIVE' | 'SUSPENDED',
        workLocationId: device.work_location_id,
        permittedActions: device.permitted_actions,
        sourceIp,
        networkUnexpected,
      },
      interactionToken,
    };
  }

  /**
   * Inside an operation's transaction: lock the device `FOR SHARE` (CONCURRENCY §3 (3)) and check
   * it is still in the authenticated state. A revocation or rotation that committed after the
   * signature check refuses the operation.
   */
  async lockDevice(
    tx: Tx,
    ctx: DeviceContext,
    options: { readonly allowSuspended?: boolean } = {},
  ): Promise<{ status: 'ACTIVE' | 'SUSPENDED'; permittedActions: KioskAction[] }> {
    const rows = await tx.$queryRaw<
      { status: string; credential_version: number; permitted_actions: KioskAction[] }[]
    >`
      SELECT status::text AS status, credential_version, permitted_actions::text[] AS permitted_actions
      FROM kiosk_devices WHERE id = ${ctx.deviceId}::uuid FOR SHARE`;
    const d = rows[0];
    if (!d || d.credential_version !== ctx.credentialVersion) throw notRegistered();
    if (d.status === 'SUSPENDED') {
      if (options.allowSuspended)
        return { status: 'SUSPENDED', permittedActions: d.permitted_actions };
      throw new AppException('DEVICE_SUSPENDED', { detail: 'This device is suspended.' });
    }
    if (d.status !== 'ACTIVE') throw notRegistered();
    return { status: 'ACTIVE', permittedActions: d.permitted_actions };
  }

  /**
   * Refused requests of a known device are logged as `DEVICE_REFUSED`, but at most
   * {@link REFUSAL_LOG_CAP} rows per device per minute (review M1): the device id is not secret,
   * so an unsigned flood must not fill the 90-day log. When the cap is reached, one
   * `DEVICE_REFUSAL_SPIKE` security event (deduplicated per window) records the spike with a notice.
   * A separate event type, so a flood cannot mask a genuine PIN-failure `DEVICE_THROTTLED` alert
   * (re-review); a per-device advisory lock makes the cap exact under concurrency.
   */
  private async logRefusal(deviceId: string, sourceIp: string | null, at: Date): Promise<void> {
    const since = new Date(at.getTime() - REFUSAL_LOG_WINDOW_MS);
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUSAL_LOCK_CLASS}::int, hashtext(${deviceId}))`;
      const inserted = await tx.$executeRaw`
        INSERT INTO kiosk_auth_attempts (id, occurred_at, device_id, outcome, source_ip)
        SELECT ${uuid7(at.getTime())}::uuid, ${at}::timestamptz, ${deviceId}::uuid,
               'DEVICE_REFUSED'::kiosk_auth_outcome, ${sourceIp}::inet
        WHERE (SELECT count(*) FROM kiosk_auth_attempts
               WHERE device_id = ${deviceId}::uuid AND outcome = 'DEVICE_REFUSED'
                 AND occurred_at > ${since}::timestamptz) < ${REFUSAL_LOG_CAP}`;
      if (inserted === 0) {
        await recordSecurityEvent(tx, {
          type: 'DEVICE_REFUSAL_SPIKE',
          at,
          deviceId,
          sourceIp,
          details: { refusedRequestsPerMinuteAtLeast: REFUSAL_LOG_CAP },
        });
      }
    });
  }

  /** Network flag (P4-D7, flag mode) and the throttled last-seen update (once a minute). */
  private async afterAuthentication(
    device: DeviceRow,
    sourceIp: string | null,
    now: Date,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const net = await tx.$queryRaw<{ configured: boolean; inside: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM kiosk_location_networks
                       WHERE work_location_id = ${device.work_location_id}::uuid) AS configured,
               EXISTS (SELECT 1 FROM kiosk_location_networks
                       WHERE work_location_id = ${device.work_location_id}::uuid
                         AND ${sourceIp}::inet <<= cidr) AS inside`;
      // No allowlist configured: nothing to compare (P4-R2 is a production prerequisite).
      const unexpected = net[0]?.configured === true && net[0]?.inside !== true;
      if (unexpected) {
        await recordSecurityEvent(tx, {
          type: 'NETWORK_UNEXPECTED',
          at: now,
          deviceId: device.id,
          sourceIp,
        });
      }
      await tx.$executeRaw`
        INSERT INTO kiosk_device_health (device_id, last_seen_at, last_source_ip)
        VALUES (${device.id}::uuid, ${now}::timestamptz, ${sourceIp}::inet)
        ON CONFLICT (device_id) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at, last_source_ip = EXCLUDED.last_source_ip
          WHERE kiosk_device_health.last_seen_at IS NULL
             OR kiosk_device_health.last_seen_at <= EXCLUDED.last_seen_at - interval '1 minute'`;
      return unexpected;
    });
  }
}
