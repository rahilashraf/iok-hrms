import { Injectable } from '@nestjs/common';
import {
  KIOSK_NONCE_TTL_MS,
  type KioskEnrollRequest,
  type KioskEnrollResponse,
  type KioskHeartbeatRequest,
  type KioskHeartbeatResponse,
  type KioskNonceResponse,
  type KioskRotateRequest,
  kioskRotationProofInput,
} from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { codeHash, parseP256Spki, randomSecret, sha256Hex, verifyP256 } from './kiosk-crypto.js';
import type { DeviceContext } from './kiosk-device-auth.js';
import { KioskDeviceAuth } from './kiosk-device-auth.js';
import { recordSecurityEvent } from './kiosk-security-events.js';

type Tx = Prisma.TransactionClient;

/** Review F14: failed enrollments per source IP (15 min) and organization-wide (1 h). */
export const ENROLLMENT_IP_LIMIT = 5;
export const ENROLLMENT_IP_WINDOW_MS = 15 * 60_000;
export const ENROLLMENT_GLOBAL_LIMIT = 30;
export const ENROLLMENT_GLOBAL_WINDOW_MS = 60 * 60_000;
/** Outstanding (unexpired, unused) nonces per device; more are refused, never evicted. */
export const MAX_OUTSTANDING_NONCES = 10;
const ENROLLMENT_LOCK_CLASS = 7_404;
const SKEW_LIMIT_MS = 2_000_000_000;

function enrollmentInvalid(): AppException {
  return new AppException('ENROLLMENT_INVALID', {
    detail: 'The enrollment code was not accepted. Ask an administrator for a new code.',
  });
}

function throttled(detail: string): AppException {
  return new AppException('KIOSK_THROTTLED', { detail });
}

/**
 * Device-side flows (API-CONTRACTS §3; KIOSK-SECURITY §2; Owner decision 4.2-Q1).
 *
 * - **Enrollment** (`POST /kiosk/enroll`): code plus public key; the only device route without a
 *   signature. A failed attempt cannot be tied to a device (review F14), so it never cancels a
 *   pending device: it counts toward per-IP (5 / 15 min) and global (30 / h) database limits,
 *   with a security event when a limit is reached. Concurrent use of one code yields exactly one
 *   enrollment (the device row is locked; the code hash is cleared in the same transaction).
 * - **Rotation** (`POST /kiosk/rotate`): signed with the CURRENT key (and a nonce), carrying the
 *   administrator-issued rotation code, the new public key and a proof signed by the NEW key over
 *   the device id, the next credential version and the new key's hash. The key and version change
 *   together; the old key, its nonces and every interaction token bound to it stop working at the
 *   commit. The device keeps its identity. There is no code-only replacement (4.2-Q1).
 * - **Nonces**: issued only to a signed bootstrap request, at most {@link MAX_OUTSTANDING_NONCES}
 *   outstanding per device (refused beyond, never evicted), each valid 5 minutes.
 * - **Heartbeat**: app version and reported skew, diagnostic only.
 */
@Injectable()
export class KioskDeviceFlowService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly deviceAuth: KioskDeviceAuth,
  ) {}

  async enroll(body: KioskEnrollRequest, sourceIp: string | null): Promise<KioskEnrollResponse> {
    const now = this.clock.now();
    const key = parseP256Spki(body.publicKey);
    const result = await this.prisma.$transaction(async (tx) => {
      // Serialize the counting (exact limits under concurrency).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ENROLLMENT_LOCK_CLASS}::int, 0)`;
      const counts = await tx.$queryRaw<{ ip: bigint; global: bigint }[]>`
        SELECT count(*) FILTER (WHERE source_ip IS NOT DISTINCT FROM ${sourceIp}::inet
                                  AND occurred_at > ${new Date(now.getTime() - ENROLLMENT_IP_WINDOW_MS)}::timestamptz) AS ip,
               count(*) AS global
        FROM kiosk_auth_attempts
        WHERE outcome = 'ENROLLMENT_FAILED'
          AND occurred_at > ${new Date(now.getTime() - ENROLLMENT_GLOBAL_WINDOW_MS)}::timestamptz`;
      const ip = Number(counts[0]?.ip ?? 0);
      const global = Number(counts[0]?.global ?? 0);
      if (ip >= ENROLLMENT_IP_LIMIT) return { kind: 'throttled' as const };
      if (global >= ENROLLMENT_GLOBAL_LIMIT) return { kind: 'throttled' as const };

      const found = key
        ? await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM kiosk_devices
            WHERE enrollment_code_hash = ${codeHash('enrollment', body.code)}
              AND status = 'PENDING_ENROLLMENT' AND enrollment_expires_at > ${now}::timestamptz
            FOR UPDATE`
        : [];
      const device = found[0];
      const keyFree =
        device && key
          ? (
              await tx.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM kiosk_devices WHERE public_key = ${key}`
            )[0]?.n === 0n
          : false;
      if (!device || !key || !keyFree) {
        await tx.$executeRaw`
          INSERT INTO kiosk_auth_attempts (id, occurred_at, outcome, source_ip)
          VALUES (${uuid7(now.getTime())}::uuid, ${now}::timestamptz,
                  'ENROLLMENT_FAILED'::kiosk_auth_outcome, ${sourceIp}::inet)`;
        if (ip + 1 >= ENROLLMENT_IP_LIMIT) {
          await recordSecurityEvent(tx, {
            type: 'ENROLLMENT_IP_LIMIT',
            at: now,
            sourceIp,
            details: { failures: ip + 1, windowMinutes: ENROLLMENT_IP_WINDOW_MS / 60_000 },
          });
        }
        if (global + 1 >= ENROLLMENT_GLOBAL_LIMIT) {
          await recordSecurityEvent(tx, {
            type: 'ENROLLMENT_GLOBAL_LIMIT',
            at: now,
            details: { failures: global + 1, windowMinutes: ENROLLMENT_GLOBAL_WINDOW_MS / 60_000 },
          });
        }
        return { kind: 'failed' as const };
      }
      await tx.$executeRaw`
        UPDATE kiosk_devices SET
          status = 'ACTIVE', public_key = ${key}, credential_version = 1,
          enrollment_code_hash = NULL, enrollment_expires_at = NULL,
          enrolled_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
          version = version + 1
        WHERE id = ${device.id}::uuid`;
      await tx.$executeRaw`
        INSERT INTO kiosk_device_health (device_id, last_seen_at, app_version, last_source_ip)
        VALUES (${device.id}::uuid, ${now}::timestamptz, ${body.deviceInfo?.appVersion ?? null},
                ${sourceIp}::inet)
        ON CONFLICT (device_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at,
          app_version = coalesce(EXCLUDED.app_version, kiosk_device_health.app_version),
          last_source_ip = EXCLUDED.last_source_ip`;
      await this.audit.record(
        {
          action: 'attendance.kiosk.enrolled',
          actor: { type: 'DEVICE', deviceId: device.id },
          subject: { type: 'kiosk_device', id: device.id },
          details: { credentialVersion: 1 },
        },
        tx,
      );
      return { kind: 'enrolled' as const, deviceId: device.id };
    });
    if (result.kind === 'throttled') {
      throw throttled('Too many failed enrollment attempts. Please wait before trying again.');
    }
    if (result.kind === 'failed') throw enrollmentInvalid();
    return { deviceId: result.deviceId, credentialVersion: 1, serverTime: now.toISOString() };
  }

  async rotate(ctx: DeviceContext, body: KioskRotateRequest): Promise<KioskEnrollResponse> {
    const now = this.clock.now();
    const key = parseP256Spki(body.publicKey);
    const result = await this.prisma.$transaction(async (tx) => {
      // Rotation changes the device row: FOR UPDATE (waits for in-flight FOR SHARE readers).
      const rows = await tx.$queryRaw<
        {
          status: string;
          credential_version: number;
          public_key: Buffer | null;
          ok_code: boolean;
        }[]
      >`
        SELECT status::text AS status, credential_version, public_key,
               (rotation_code_hash = ${codeHash('rotation', body.code)}
                AND rotation_expires_at > ${now}::timestamptz) AS ok_code
        FROM kiosk_devices WHERE id = ${ctx.deviceId}::uuid FOR UPDATE`;
      const d = rows[0];
      if (!d || d.status !== 'ACTIVE' || d.credential_version !== ctx.credentialVersion) {
        return { ok: false as const, gone: true };
      }
      const next = d.credential_version + 1;
      const keyFree =
        key !== null &&
        (
          await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM kiosk_devices WHERE public_key = ${key}`
        )[0]?.n === 0n;
      const proofOk =
        key !== null &&
        verifyP256(
          key,
          kioskRotationProofInput({
            deviceId: ctx.deviceId,
            newCredentialVersion: next,
            newPublicKeySha256Hex: sha256Hex(key),
          }),
          body.proof,
        );
      if (d.ok_code !== true || !key || !keyFree || !proofOk)
        return { ok: false as const, gone: false };
      await tx.$executeRaw`
        UPDATE kiosk_devices SET
          public_key = ${key}, credential_version = ${next},
          rotation_code_hash = NULL, rotation_expires_at = NULL,
          credential_rotated_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
          version = version + 1
        WHERE id = ${ctx.deviceId}::uuid`;
      await invalidateDeviceCredentials(tx, ctx.deviceId);
      await this.audit.record(
        {
          action: 'attendance.kiosk.rotated',
          actor: { type: 'DEVICE', deviceId: ctx.deviceId },
          subject: { type: 'kiosk_device', id: ctx.deviceId },
          details: { credentialVersion: next },
        },
        tx,
      );
      return { ok: true as const, version: next };
    });
    if (!result.ok) {
      if (!result.gone) {
        await this.prisma.$executeRaw`
          INSERT INTO kiosk_auth_attempts (id, occurred_at, device_id, outcome, source_ip)
          VALUES (${uuid7(now.getTime())}::uuid, ${now}::timestamptz, ${ctx.deviceId}::uuid,
                  'ROTATION_FAILED'::kiosk_auth_outcome, ${ctx.sourceIp}::inet)`;
        throw new AppException('ROTATION_INVALID', {
          detail: 'The rotation was not accepted. The current device key remains valid.',
        });
      }
      throw new AppException('DEVICE_NOT_REGISTERED', { detail: 'This device is not registered.' });
    }
    return {
      deviceId: ctx.deviceId,
      credentialVersion: result.version,
      serverTime: now.toISOString(),
    };
  }

  async nonce(ctx: DeviceContext): Promise<KioskNonceResponse> {
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + KIOSK_NONCE_TTL_MS);
    const issued = await this.prisma.$transaction(async (tx) => {
      await this.deviceAuth.lockDevice(tx, ctx, { allowSuspended: true });
      // Bounded clean-up of this device's expired nonces, then the outstanding cap.
      await tx.$executeRaw`
        DELETE FROM kiosk_nonces WHERE device_id = ${ctx.deviceId}::uuid
          AND expires_at <= ${now}::timestamptz`;
      const outstanding = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM kiosk_nonces WHERE device_id = ${ctx.deviceId}::uuid`;
      if (Number(outstanding[0]?.n ?? 0) >= MAX_OUTSTANDING_NONCES) return null;
      const nonce = randomSecret();
      await tx.$executeRaw`
        INSERT INTO kiosk_nonces (device_id, nonce_hash, credential_version, issued_at, expires_at)
        VALUES (${ctx.deviceId}::uuid, ${nonce.hash}, ${ctx.credentialVersion},
                ${now}::timestamptz, ${expiresAt}::timestamptz)`;
      return nonce.value;
    });
    if (issued === null) {
      throw throttled('Too many outstanding requests from this device. Please wait a moment.');
    }
    return { nonce: issued, expiresAt: expiresAt.toISOString() };
  }

  async heartbeat(
    ctx: DeviceContext,
    body: KioskHeartbeatRequest,
  ): Promise<KioskHeartbeatResponse> {
    const now = this.clock.now();
    const skew = Math.max(
      -SKEW_LIMIT_MS,
      Math.min(SKEW_LIMIT_MS, Date.parse(body.clientTime) - now.getTime()),
    );
    const status = await this.prisma.$transaction(async (tx) => {
      const d = await this.deviceAuth.lockDevice(tx, ctx, { allowSuspended: true });
      await tx.$executeRaw`
        INSERT INTO kiosk_device_health (device_id, last_seen_at, last_heartbeat_at, app_version,
                                         last_skew_ms, last_source_ip)
        VALUES (${ctx.deviceId}::uuid, ${now}::timestamptz, ${now}::timestamptz, ${body.appVersion},
                ${skew}, ${ctx.sourceIp}::inet)
        ON CONFLICT (device_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at,
          last_heartbeat_at = EXCLUDED.last_heartbeat_at, app_version = EXCLUDED.app_version,
          last_skew_ms = EXCLUDED.last_skew_ms, last_source_ip = EXCLUDED.last_source_ip`;
      return d.status;
    });
    return { serverTime: now.toISOString(), status };
  }
}

/** A changed or ended credential: its nonces and interaction tokens stop working now. */
export async function invalidateDeviceCredentials(tx: Tx, deviceId: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM kiosk_nonces WHERE device_id = ${deviceId}::uuid`;
  await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE device_id = ${deviceId}::uuid`;
}
