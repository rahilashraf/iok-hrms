import { isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import {
  type CreateKioskDeviceRequest,
  type CreateKioskDeviceResponse,
  KIOSK_CODE_TTL_MS,
  type KioskAction,
  type KioskDevice,
  type KioskDeviceListQuery,
  type KioskDeviceListResponse,
  type KioskLifecycleRequest,
  type KioskNetworksRequest,
  type KioskNetworksResponse,
  type ReEnrollKioskResponse,
  type UpdateKioskDeviceRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Prisma } from '../generated/prisma/client.js';
import { databaseCause } from '../scheduling/scheduling.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { codeHash, generateCode } from './kiosk-crypto.js';
import { invalidateDeviceCredentials } from './kiosk-device-flow.service.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND = 'No kiosk device with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';

interface DeviceRow {
  id: string;
  name: string;
  work_location_id: string;
  status: KioskDevice['status'];
  permitted_actions: KioskAction[];
  network_mode: 'FLAG' | 'REFUSE';
  credential_version: number;
  enrollment_code_hash: Buffer | null;
  enrollment_expires_at: Date | null;
  rotation_code_hash: Buffer | null;
  rotation_expires_at: Date | null;
  enrolled_at: Date | null;
  credential_rotated_at: Date | null;
  suspended_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
  version: number;
  last_seen_at: Date | null;
  last_heartbeat_at: Date | null;
  app_version: string | null;
  last_skew_ms: number | null;
  network_configured: boolean;
}

const SELECT_DEVICE = Prisma.sql`
  SELECT d.id, d.name::text AS name, d.work_location_id, d.status::text AS status,
         d.permitted_actions::text[] AS permitted_actions, d.network_mode::text AS network_mode,
         d.credential_version, d.enrollment_code_hash, d.enrollment_expires_at,
         d.rotation_code_hash, d.rotation_expires_at, d.enrolled_at, d.credential_rotated_at,
         d.suspended_at, d.revoked_at, d.created_at, d.updated_at, d.version,
         h.last_seen_at, h.last_heartbeat_at, h.app_version, h.last_skew_ms,
         EXISTS (SELECT 1 FROM kiosk_location_networks n
                 WHERE n.work_location_id = d.work_location_id) AS network_configured
  FROM kiosk_devices d LEFT JOIN kiosk_device_health h ON h.device_id = d.id`;

/**
 * Kiosk device administration (API-CONTRACTS §2; KIOSK-SECURITY §2; 4.2-Q1).
 *
 * Every route needs `kiosks.manage` ORGANIZATION-wide with MFA (the existing mutation runner
 * re-reads the actor's authority and session under the shared access lock). Device locations and
 * health are visible only here (AT42). Responses never contain key material; an enrollment or
 * rotation code is returned once, by the request that creates it, and its idempotent replay is
 * refused rather than stored (`runSecret`).
 *
 * Lifecycle: suspend (ACTIVE → SUSPENDED: identification refused, interaction tokens invalidated,
 * key kept), resume (SUSPENDED → ACTIVE), revoke (any → REVOKED, terminal: key, nonces and tokens
 * stop at the commit; the device row stays for history). Revocation takes the device row
 * `FOR UPDATE`, so it waits for, and then refuses after, any kiosk request holding it `FOR SHARE`.
 */
@Injectable()
export class KioskDevicesService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(
    auth: AuthContext,
    body: CreateKioskDeviceRequest,
    key: string | null,
  ): Promise<{ status: number; body: CreateKioskDeviceResponse }> {
    refuseRefuseMode(body.networkMode);
    try {
      return await this.mutations.run(
        auth,
        ['kiosks.manage'],
        (tx) =>
          this.idempotency.runSecret(
            tx,
            { actorUserId: auth.user.id, key, scope: 'POST /attendance/kiosks', body },
            async () => {
              await this.assertLocation(tx, body.workLocationId);
              const now = this.clock.now();
              const id = uuid7(now.getTime());
              const code = generateCode();
              const expiresAt = new Date(now.getTime() + KIOSK_CODE_TTL_MS);
              await tx.$executeRaw`
                INSERT INTO kiosk_devices (id, name, work_location_id, permitted_actions,
                  network_mode, enrollment_code_hash, enrollment_expires_at, created_by_id,
                  updated_by_id, created_at, updated_at)
                VALUES (${id}::uuid, ${body.name}, ${body.workLocationId}::uuid,
                        ${sortedActions(body.permittedActions)}::kiosk_action[], 'FLAG',
                        ${codeHash('enrollment', code)}, ${expiresAt}::timestamptz,
                        ${auth.user.id}::uuid, ${auth.user.id}::uuid, ${now}::timestamptz,
                        ${now}::timestamptz)`;
              await this.audit.record(
                {
                  action: 'attendance.kiosk.created',
                  actor: { type: 'USER', userId: auth.user.id },
                  subject: { type: 'kiosk_device', id },
                  details: {
                    workLocationId: body.workLocationId,
                    permittedActions: sortedActions(body.permittedActions),
                  },
                },
                tx,
              );
              return {
                status: 201,
                body: {
                  device: await this.view(tx, id),
                  enrollmentCode: code,
                  enrollmentExpiresAt: expiresAt.toISOString(),
                },
              };
            },
          ),
        { lock: 'shared' },
      );
    } catch (error) {
      throw mapDeviceError(error);
    }
  }

  list(auth: AuthContext, q: KioskDeviceListQuery): Promise<KioskDeviceListResponse> {
    return this.mutations.run(
      auth,
      ['kiosks.manage'],
      async (tx) => {
        const rows = await tx.$queryRaw<DeviceRow[]>`
          ${SELECT_DEVICE}
          WHERE (${q.status ?? null}::kiosk_device_status IS NULL OR d.status = ${q.status ?? null}::kiosk_device_status)
            AND (${q.workLocationId ?? null}::uuid IS NULL OR d.work_location_id = ${q.workLocationId ?? null}::uuid)
          ORDER BY d.name`;
        return {
          items: rows.map((r) => this.toView(r)),
          offlineAfterMinutes: this.config.kiosk.offlineAfterMinutes,
        };
      },
      { lock: 'shared' },
    );
  }

  get(auth: AuthContext, id: string): Promise<KioskDevice> {
    return this.mutations.run(auth, ['kiosks.manage'], (tx) => this.view(tx, id), {
      lock: 'shared',
    });
  }

  async update(
    auth: AuthContext,
    id: string,
    body: UpdateKioskDeviceRequest,
  ): Promise<KioskDevice> {
    if (body.networkMode !== undefined) refuseRefuseMode(body.networkMode);
    try {
      return await this.mutations.run(
        auth,
        ['kiosks.manage'],
        async (tx) => {
          const row = await this.lockRow(tx, id);
          if (row.version !== body.version) throw new AccessRefusal('CONFLICT', STALE);
          if (row.status === 'REVOKED') {
            throw new AccessRefusal('CONFLICT', 'A revoked kiosk device cannot be changed.');
          }
          if (body.workLocationId !== undefined) {
            await this.assertLocation(tx, body.workLocationId);
            await this.refuseRelocationWithHistory(tx, id, body.workLocationId);
          }
          const now = this.clock.now();
          const actions = body.permittedActions ? sortedActions(body.permittedActions) : null;
          await tx.$executeRaw`
            UPDATE kiosk_devices SET
              name = coalesce(${body.name ?? null}, name),
              work_location_id = coalesce(${body.workLocationId ?? null}::uuid, work_location_id),
              permitted_actions = coalesce(${actions}::kiosk_action[], permitted_actions),
              updated_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
              version = version + 1
            WHERE id = ${id}::uuid`;
          await this.audit.record(
            {
              action: 'attendance.kiosk.updated',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'kiosk_device', id },
              details: {
                changed: Object.keys(body).filter((k) => k !== 'version'),
              },
            },
            tx,
          );
          return this.view(tx, id);
        },
        { lock: 'shared' },
      );
    } catch (error) {
      throw mapDeviceError(error);
    }
  }

  suspend(auth: AuthContext, id: string, body: KioskLifecycleRequest): Promise<KioskDevice> {
    return this.transition(auth, id, body, 'suspend');
  }

  resume(auth: AuthContext, id: string, body: KioskLifecycleRequest): Promise<KioskDevice> {
    return this.transition(auth, id, body, 'resume');
  }

  revoke(auth: AuthContext, id: string, body: KioskLifecycleRequest): Promise<KioskDevice> {
    return this.transition(auth, id, body, 'revoke');
  }

  private transition(
    auth: AuthContext,
    id: string,
    body: KioskLifecycleRequest,
    op: 'suspend' | 'resume' | 'revoke',
  ): Promise<KioskDevice> {
    return this.mutations.run(
      auth,
      ['kiosks.manage'],
      async (tx) => {
        const row = await this.lockRow(tx, id);
        if (row.version !== body.version) throw new AccessRefusal('CONFLICT', STALE);
        const now = this.clock.now();
        if (op === 'suspend') {
          if (row.status !== 'ACTIVE') {
            throw new AccessRefusal('CONFLICT', 'Only an active kiosk device can be suspended.');
          }
          await tx.$executeRaw`
            UPDATE kiosk_devices SET status = 'SUSPENDED', suspended_at = ${now}::timestamptz,
              rotation_code_hash = NULL, rotation_expires_at = NULL,
              updated_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
              version = version + 1
            WHERE id = ${id}::uuid`;
          // A suspended device identifies no one: its open interactions end now.
          await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE device_id = ${id}::uuid`;
        } else if (op === 'resume') {
          if (row.status !== 'SUSPENDED') {
            throw new AccessRefusal('CONFLICT', 'Only a suspended kiosk device can be resumed.');
          }
          await tx.$executeRaw`
            UPDATE kiosk_devices SET status = 'ACTIVE', suspended_at = NULL,
              updated_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
              version = version + 1
            WHERE id = ${id}::uuid`;
        } else {
          if (row.status === 'REVOKED') {
            throw new AccessRefusal('CONFLICT', 'This kiosk device is already revoked.');
          }
          await tx.$executeRaw`
            UPDATE kiosk_devices SET status = 'REVOKED', revoked_at = ${now}::timestamptz,
              enrollment_code_hash = NULL, enrollment_expires_at = NULL,
              rotation_code_hash = NULL, rotation_expires_at = NULL,
              updated_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
              version = version + 1
            WHERE id = ${id}::uuid`;
          await invalidateDeviceCredentials(tx, id);
        }
        await this.audit.record(
          {
            action: `attendance.kiosk.${op === 'resume' ? 'resumed' : op === 'suspend' ? 'suspended' : 'revoked'}`,
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'kiosk_device', id },
            reason: body.reason,
            details: { from: row.status },
          },
          tx,
        );
        return this.view(tx, id);
      },
      { lock: 'shared' },
    );
  }

  /**
   * 4.2-Q1: PENDING device → a fresh enrollment code (the previous one stops working); ACTIVE
   * device → a single-use rotation code, usable only in `POST /kiosk/rotate` signed with the
   * device's CURRENT key. A suspended or revoked device gets nothing; a tablet that lost its key is
   * revoked and registered as a new device.
   */
  reEnroll(
    auth: AuthContext,
    id: string,
    body: KioskLifecycleRequest,
    key: string | null,
  ): Promise<{ status: number; body: ReEnrollKioskResponse }> {
    return this.mutations.run(
      auth,
      ['kiosks.manage'],
      (tx) =>
        this.idempotency.runSecret(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /attendance/kiosks/${id}/re-enroll`,
            body,
          },
          async () => {
            const row = await this.lockRow(tx, id);
            if (row.version !== body.version) throw new AccessRefusal('CONFLICT', STALE);
            const now = this.clock.now();
            const code = generateCode();
            const expiresAt = new Date(now.getTime() + KIOSK_CODE_TTL_MS);
            let purpose: 'ENROLLMENT' | 'ROTATION';
            if (row.status === 'PENDING_ENROLLMENT') {
              purpose = 'ENROLLMENT';
              await tx.$executeRaw`
                UPDATE kiosk_devices SET enrollment_code_hash = ${codeHash('enrollment', code)},
                  enrollment_expires_at = ${expiresAt}::timestamptz,
                  updated_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
                  version = version + 1
                WHERE id = ${id}::uuid`;
            } else if (row.status === 'ACTIVE') {
              purpose = 'ROTATION';
              await tx.$executeRaw`
                UPDATE kiosk_devices SET rotation_code_hash = ${codeHash('rotation', code)},
                  rotation_expires_at = ${expiresAt}::timestamptz,
                  updated_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
                  version = version + 1
                WHERE id = ${id}::uuid`;
            } else {
              throw new AccessRefusal(
                'CONFLICT',
                row.status === 'SUSPENDED'
                  ? 'Resume the kiosk device before rotating its credential.'
                  : 'A revoked kiosk device cannot be re-enrolled. Register the tablet as a new device.',
              );
            }
            await this.audit.record(
              {
                action:
                  purpose === 'ENROLLMENT'
                    ? 'attendance.kiosk.enrollment_reissued'
                    : 'attendance.kiosk.rotation_started',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'kiosk_device', id },
                reason: body.reason,
              },
              tx,
            );
            return {
              status: 200,
              body: {
                enrollmentCode: code,
                expiresAt: expiresAt.toISOString(),
                purpose,
                device: await this.view(tx, id),
              },
            };
          },
        ),
      { lock: 'shared' },
    );
  }

  getNetworks(auth: AuthContext, workLocationId: string): Promise<KioskNetworksResponse> {
    return this.mutations.run(
      auth,
      ['kiosks.manage'],
      async (tx) => {
        await this.assertLocation(tx, workLocationId, { allowInactive: true });
        return { workLocationId, cidrs: await networksOf(tx, workLocationId) };
      },
      { lock: 'shared' },
    );
  }

  /** P4-D7: replace a location's allowlist (flag mode only). An empty list clears it. */
  putNetworks(
    auth: AuthContext,
    workLocationId: string,
    body: KioskNetworksRequest,
  ): Promise<KioskNetworksResponse> {
    const cidrs = [...new Set(body.cidrs.map(normalizeCidr))].sort();
    return this.mutations.run(
      auth,
      ['kiosks.manage'],
      async (tx) => {
        await this.assertLocation(tx, workLocationId, { allowInactive: true });
        await tx.$executeRaw`SELECT 1 FROM work_locations WHERE id = ${workLocationId}::uuid FOR UPDATE`;
        const now = this.clock.now();
        await tx.$executeRaw`DELETE FROM kiosk_location_networks WHERE work_location_id = ${workLocationId}::uuid`;
        if (cidrs.length > 0) {
          await tx.$executeRaw`
            INSERT INTO kiosk_location_networks (work_location_id, cidr, created_by_id, created_at)
            SELECT DISTINCT ${workLocationId}::uuid,
                   set_masklen(network(c::inet)::inet, masklen(c::inet)),
                   ${auth.user.id}::uuid, ${now}::timestamptz
            FROM unnest(${cidrs}::text[]) AS c`;
        }
        await this.audit.record(
          {
            action: 'attendance.kiosk.networks_replaced',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'work_location', id: workLocationId },
            details: { count: cidrs.length },
          },
          tx,
        );
        return { workLocationId, cidrs: await networksOf(tx, workLocationId) };
      },
      { lock: 'shared' },
    );
  }

  private async assertLocation(
    tx: Tx,
    id: string,
    options: { allowInactive?: boolean } = {},
  ): Promise<void> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM work_locations WHERE id = ${id}::uuid`;
    if (!rows[0]) throw new AccessRefusal('NOT_FOUND', 'No work location with this ID.');
    if (!options.allowInactive && rows[0].status !== 'ACTIVE') {
      throw new AccessRefusal('CONFLICT', 'The work location is not active.');
    }
  }

  /**
   * Imam PRESENCE exception (D3, 2027-01-01): a registration that has recorded any attendance
   * event keeps its work location. The clock-in kiosk's location is the location of a timed
   * session (sessions store none), so moving a used registration would silently reinterpret
   * the location of its past sessions (LOCATION_MISMATCH, PRESENCE coverage). Moving a kiosk
   * needs a new registration; the old one is revoked. Runs after `lockRow` (`FOR UPDATE`, which
   * waits for any capture holding the device row through its foreign key), so no event can be
   * recorded between this check and the update.
   */
  private async refuseRelocationWithHistory(tx: Tx, id: string, workLocationId: string) {
    const rows = await tx.$queryRaw<{ moved: boolean; used: boolean }[]>`
      SELECT d.work_location_id <> ${workLocationId}::uuid AS moved,
             EXISTS (SELECT 1 FROM attendance_events e WHERE e.device_id = d.id) AS used
      FROM kiosk_devices d WHERE d.id = ${id}::uuid`;
    if (rows[0]?.moved && rows[0].used) {
      throw new AccessRefusal(
        'CONFLICT',
        'This kiosk has recorded attendance, so its work location cannot be changed. To move it, register a new kiosk at the new location and revoke this one.',
      );
    }
  }

  private async lockRow(tx: Tx, id: string): Promise<{ status: string; version: number }> {
    const rows = await tx.$queryRaw<{ status: string; version: number }[]>`
      SELECT status::text AS status, version FROM kiosk_devices WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows[0]) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    return rows[0];
  }

  private async view(tx: Tx, id: string): Promise<KioskDevice> {
    const rows = await tx.$queryRaw<DeviceRow[]>`${SELECT_DEVICE} WHERE d.id = ${id}::uuid`;
    if (!rows[0]) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    return this.toView(rows[0]);
  }

  private toView(r: DeviceRow): KioskDevice {
    const now = this.clock.now().getTime();
    const offline = this.config.kiosk.offlineAfterMinutes * 60_000;
    const iso = (d: Date | null) => d?.toISOString() ?? null;
    const enrollmentPending =
      r.enrollment_code_hash !== null && (r.enrollment_expires_at?.getTime() ?? 0) > now;
    const rotationPending =
      r.rotation_code_hash !== null && (r.rotation_expires_at?.getTime() ?? 0) > now;
    return {
      id: r.id,
      name: r.name,
      workLocationId: r.work_location_id,
      status: r.status,
      permittedActions: r.permitted_actions,
      networkMode: r.network_mode,
      networkConfigured: r.network_configured,
      credentialVersion: r.credential_version,
      enrollmentPending,
      rotationPending,
      codeExpiresAt: enrollmentPending
        ? iso(r.enrollment_expires_at)
        : rotationPending
          ? iso(r.rotation_expires_at)
          : null,
      enrolledAt: iso(r.enrolled_at),
      credentialRotatedAt: iso(r.credential_rotated_at),
      suspendedAt: iso(r.suspended_at),
      revokedAt: iso(r.revoked_at),
      lastSeenAt: iso(r.last_seen_at),
      lastHeartbeatAt: iso(r.last_heartbeat_at),
      appVersion: r.app_version,
      clockSkewMs: r.last_skew_ms,
      health:
        r.last_seen_at === null
          ? 'NEVER_SEEN'
          : now - r.last_seen_at.getTime() > offline
            ? 'STALE'
            : 'ONLINE',
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      version: r.version,
    };
  }
}

function refuseRefuseMode(mode: 'FLAG' | 'REFUSE'): void {
  if (mode === 'REFUSE') {
    throw new AppException('NETWORK_MODE_NOT_AUTHORIZED', {
      detail: 'Refuse mode needs separate Owner authorization (P4-D7). Use FLAG.',
    });
  }
}

function sortedActions(actions: readonly KioskAction[]): KioskAction[] {
  const order: KioskAction[] = ['CLOCK', 'BREAK', 'PRESENCE'];
  return order.filter((a) => actions.includes(a));
}

/** An address with its prefix length; host bits are cleared when stored (`192.0.2.0/24`). */
function normalizeCidr(text: string): string {
  const [addr, prefixText, extra] = text.split('/');
  const family = addr ? isIP(addr) : 0;
  const prefix = prefixText === undefined ? (family === 4 ? 32 : 128) : Number(prefixText);
  if (
    extra !== undefined ||
    family === 0 ||
    !Number.isInteger(prefix) ||
    prefix < (family === 4 ? 8 : 16) ||
    prefix > (family === 4 ? 32 : 128) ||
    (prefixText !== undefined && !/^[0-9]{1,3}$/.test(prefixText))
  ) {
    throw new AppException('VALIDATION_FAILED', {
      errors: [
        {
          location: 'body',
          path: 'cidrs',
          code: 'custom',
          message: 'each entry must be an IPv4 /8–/32 or IPv6 /16–/128 network',
        },
      ],
    });
  }
  return `${addr}/${prefix}`;
}

async function networksOf(tx: Tx, workLocationId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ cidr: string }[]>`
    SELECT cidr::text AS cidr FROM kiosk_location_networks
    WHERE work_location_id = ${workLocationId}::uuid ORDER BY cidr`;
  return rows.map((r) => r.cidr);
}

function mapDeviceError(error: unknown): unknown {
  if (error instanceof AppException) return error;
  const cause = databaseCause(error);
  if (cause.code === '23505' && (cause.message ?? '').includes('kiosk_devices_name_key')) {
    return new AppException('CONFLICT', { detail: 'A kiosk device with this name exists.' });
  }
  return error;
}
