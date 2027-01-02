import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  KIOSK_INTERACTION_MAX_ACTIONS,
  KIOSK_INTERACTION_TTL_MS,
  type KioskAction,
  type KioskIdentifyRequest,
  type KioskIdentifyResponse,
} from '@iok/contracts';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Prisma } from '../generated/prisma/client.js';
import { localDate } from '../common/local-date.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { numberHmac, type Pepper, PinHasher, randomSecret, secretHash } from './kiosk-crypto.js';
import { type DeviceContext, KioskDeviceAuth } from './kiosk-device-auth.js';
import { type AttendanceSnapshot, loadAttendanceState } from './attendance-state.js';
import { kioskDisplayName, kioskEligibility } from './kiosk-eligibility.js';
import { recordSecurityEvent } from './kiosk-security-events.js';
import { presenceChoices as presenceChoicesFor } from '../attendance-presence/presence-responsibilities.js';

type Tx = Prisma.TransactionClient;

/**
 * P4-D5 as corrected by review F15 (KIOSK-SECURITY §4.4), hardened for 4-digit custom PINs (Owner
 * decision 2026-12-30, KIOSK-SECURITY §4.4a):
 * - a Person's lock on one device doubles with each earlier lock of that Person on that device in
 *   the last 24 hours, from 15 minutes up to 24 hours. Only a PIN reset or an administrative
 *   unlock restarts the escalation (`failure_epoch_at`); a successful identification does not;
 * - a successful identification lifts that Person's device locks on every device, so locking a
 *   Person on one tablet does not keep them off another;
 * - a device-independent cumulative limit: 25 wrong PINs within 30 days (since the last PIN reset
 *   or unlock) lock the Person on every device until an administrator unlocks or resets the PIN
 *   (bounded at 30 days); the 10th raises an administrator notice, so slow guessing kept below
 *   the limit is never silent. Successful identifications do not restart this count.
 * A single tablet still locks the Person on that tablet only below these limits (review F15).
 */
export const LOCKOUT = Object.freeze({
  deviceFailures: 5,
  deviceLockMs: 15 * 60_000,
  deviceMaxLockMs: 24 * 3_600_000,
  deviceLockWindowMs: 24 * 3_600_000,
  personFailures: 10,
  personDistinctDevices: 3,
  personWindowMs: 24 * 3_600_000,
  personBaseLockMs: 15 * 60_000,
  personMaxLockMs: 4 * 3_600_000,
  deviceThrottleFailures: 20,
  deviceThrottleWindowMs: 10 * 60_000,
  deviceThrottleSpacingMs: 10_000,
  organizationFailuresPerHour: 100,
  repeatedDeviceLocks: 2,
  cumulativeFailures: 25,
  cumulativeNoticeFailures: 10,
  cumulativeWindowMs: 30 * 86_400_000,
  cumulativeLockMs: 30 * 86_400_000,
});

const IDENTIFY_LOCK_CLASS = 7_402;
const FAILURES = Prisma.sql`('WRONG_PIN','UNKNOWN_NUMBER','LOCKED_DEVICE','LOCKED_PERSON','SUSPENDED','NO_PIN','INELIGIBLE')`;
const NIL_PERSON = '00000000-0000-0000-0000-000000000000';

type Outcome =
  | 'SUCCESS'
  | 'WRONG_PIN'
  | 'UNKNOWN_NUMBER'
  | 'LOCKED_DEVICE'
  | 'LOCKED_PERSON'
  | 'SUSPENDED'
  | 'NO_PIN'
  | 'INELIGIBLE'
  | 'THROTTLED';

interface IdentityRow {
  person_id: string;
  pin_hash: string | null;
  pin_pepper_version: number | null;
  pin_version: number;
  suspended_at: Date | null;
  failure_epoch_at: Date;
  locked_until: Date | null;
  lock_level: number;
  legal_given_names: string;
  legal_family_name: string | null;
  preferred_name: string | null;
  age_protected: boolean;
}

/** A validated interaction (for the capture batches; Batch 4.2 records no attendance action). */
export interface ValidInteraction {
  readonly tokenHash: Buffer;
  readonly personId: string;
  readonly actionsRemaining: number;
}

/**
 * The kiosk action categories offered after identification (Batch 4.3A): what the Person's
 * current policies allow, plus what closing an open session needs (CLOCK to clock out, BREAK to
 * end a break) while it is within its maximum length (KIOSK-SECURITY §4.6; 4.3-Q3: recorded
 * session rules, not today's policy, govern an open session) — always within the device's
 * permitted actions.
 */
export function offeredActions(
  policyActions: readonly KioskAction[],
  snapshot: AttendanceSnapshot,
  devicePermitted: readonly KioskAction[],
): KioskAction[] {
  const wanted = new Set<KioskAction>(policyActions);
  if (snapshot.state.session === 'OPEN' && snapshot.state.clockOutAllowed) {
    wanted.add('CLOCK');
    if (snapshot.state.break === 'OPEN') wanted.add('BREAK');
  }
  return (['CLOCK', 'BREAK', 'PRESENCE'] as const).filter(
    (a: KioskAction) => wanted.has(a) && devicePermitted.includes(a),
  );
}

function identificationFailed(): AppException {
  return new AppException('KIOSK_IDENTIFICATION_FAILED', {
    detail: 'Number or PIN not recognised',
  });
}

function interactionExpired(): AppException {
  return new AppException('INTERACTION_EXPIRED', {
    detail: 'This interaction has ended. Enter your number and PIN again.',
  });
}

/**
 * Kiosk identification (KIOSK-SECURITY §4; API-CONTRACTS §3; P4-D3, P4-D5, P4-D9, P4-D10).
 *
 * One transaction per attempt, after the signed-request check consumed its nonce:
 * 1. the device row `FOR SHARE` (still ACTIVE, same credential version; suspended: 403);
 * 2. a per-device advisory lock, so the device's throttle accounting is exact;
 * 3. the device throttle (20 failures in 10 minutes: one attempt per 10 seconds, `429`);
 * 4. the identity by attendance number, `FOR UPDATE` (serializes one Person's attempts and any
 *    concurrent reset, suspension or unlock — CONCURRENCY §3 (5), §4.8);
 * 5. eligibility, evaluated for EVERY attempt on a known number (timing parity);
 * 6. an unknown number, a suspended or PIN-less identity, a Person-wide lock or this device's lock
 *    of the Person: a dummy Argon2 verification (never the real hash), and the attempt counts only
 *    toward the device limits — it neither extends nor accumulates a Person lock;
 * 7. otherwise the real peppered Argon2id verification: a wrong PIN counts toward this device's
 *    lock of the Person (5 consecutive → 15 minutes) and the Person-wide lock (10 within 24 hours
 *    across at least 3 devices → every device, 15 minutes doubling to 4 hours); a right PIN resets
 *    this device's count and the Person-wide count, then requires eligibility;
 * 8. success: a 256-bit interaction token (hash stored; 60 s; 3 actions; bound to device, Person,
 *    PIN version and credential version), replacing any open interaction on this device.
 *
 * Unknown number, wrong PIN, locked, suspended, PIN-less and ineligible all return the same
 * `401 KIOSK_IDENTIFICATION_FAILED` "Number or PIN not recognised", after the same Argon2 work;
 * the attempt (device, HMAC of the number, Person where known, outcome, time, source address) is
 * committed before the response. The PIN is never stored or logged.
 */
@Injectable()
export class KioskIdentifyService implements OnModuleInit {
  private readonly hasher = new PinHasher();

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly deviceAuth: KioskDeviceAuth,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Create the dummy PIN hash before the API accepts requests (equal cost from the first). */
  async onModuleInit(): Promise<void> {
    await this.hasher.prepare();
  }

  async identify(ctx: DeviceContext, body: KioskIdentifyRequest): Promise<KioskIdentifyResponse> {
    const pepper = this.config.kiosk.pepper;
    if (!pepper) {
      throw new AppException('SERVICE_UNAVAILABLE', { detail: 'Kiosk PINs are not configured.' });
    }
    let now = this.clock.now();
    const hmac = numberHmac(pepper, body.attendanceNumber);
    const result = await this.prisma.$transaction(
      async (tx) => {
        const device = await this.deviceAuth.lockDevice(tx, ctx);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${IDENTIFY_LOCK_CLASS}::int,
                                                         hashtext(${ctx.deviceId}))`;
        if (await this.throttled(tx, ctx.deviceId, now)) {
          await this.recordAttempt(tx, ctx, now, null, null, null, 'THROTTLED');
          return { kind: 'throttled' as const };
        }

        const today = await organizationToday(tx, now);
        const rows = await tx.$queryRaw<IdentityRow[]>`
          SELECT i.person_id, i.pin_hash, i.pin_pepper_version, i.pin_version, i.suspended_at,
                 i.failure_epoch_at, i.locked_until, i.lock_level,
                 p.legal_given_names, p.legal_family_name, p.preferred_name,
                 person_age_protected(p.age_category, d.date_of_birth, ${today}::date) AS age_protected
          FROM attendance_identities i
          JOIN persons p ON p.id = i.person_id
          LEFT JOIN person_protected_details d ON d.person_id = p.id
          WHERE i.attendance_number = ${body.attendanceNumber}
          FOR UPDATE OF i`;
        const identity = rows[0];
        // Review A3: time is read again once the identity row is held, so an attempt that waited
        // for a concurrent unlock or PIN reset is dated after it and is counted from it.
        const later = this.clock.now();
        if (later > now) now = later;
        if (!identity) {
          await kioskEligibility(tx, NIL_PERSON, now);
          await loadAttendanceState(tx, NIL_PERSON, now, today, { lock: false });
          await this.hasher.verifyDummy(body.pin);
          await this.fail(tx, ctx, now, pepper, hmac, null, 'UNKNOWN_NUMBER');
          return { kind: 'failed' as const };
        }
        const personId = identity.person_id;
        const eligibility = await kioskEligibility(tx, personId, now);
        // Batch 4.3A: the Person's own session state, read for every known number (timing parity).
        const snapshot = await loadAttendanceState(tx, personId, now, today, { lock: false });
        const lockRows = await tx.$queryRaw<
          { consecutive_failures: number; locked_until: Date | null }[]
        >`
          SELECT consecutive_failures, locked_until FROM kiosk_person_device_locks
          WHERE person_id = ${personId}::uuid AND device_id = ${ctx.deviceId}::uuid FOR UPDATE`;
        const deviceLock = lockRows[0];
        const pinPepper = this.pepperFor(identity.pin_pepper_version);

        let refused: Outcome | null = null;
        if (identity.suspended_at) refused = 'SUSPENDED';
        else if (!identity.pin_hash || !pinPepper) refused = 'NO_PIN';
        else if (identity.locked_until && identity.locked_until > now) refused = 'LOCKED_PERSON';
        else if (deviceLock?.locked_until && deviceLock.locked_until > now)
          refused = 'LOCKED_DEVICE';
        if (refused) {
          await this.hasher.verifyDummy(body.pin);
          await this.fail(tx, ctx, now, pepper, hmac, personId, refused);
          return { kind: 'failed' as const };
        }

        const ok = await this.hasher.verify(
          identity.pin_hash as string,
          pinPepper as Pepper,
          personId,
          body.pin,
        );
        if (!ok) {
          await this.wrongPin(
            tx,
            ctx,
            now,
            pepper,
            hmac,
            identity,
            deviceLock?.consecutive_failures ?? 0,
          );
          return { kind: 'failed' as const };
        }

        // The PIN is right: the Person's consecutive counts and device locks end on every device
        // (§4.4a: an attacker cannot keep them off one tablet). The escalation history and the
        // cumulative count stay: only a PIN reset or an administrative unlock restarts them.
        await tx.$executeRaw`
          UPDATE kiosk_person_device_locks SET consecutive_failures = 0, locked_until = NULL,
            updated_at = ${now}::timestamptz
          WHERE person_id = ${personId}::uuid
            AND (consecutive_failures <> 0 OR locked_until IS NOT NULL)`;
        await tx.$executeRaw`
          UPDATE attendance_identities SET lock_level = 0
          WHERE person_id = ${personId}::uuid AND lock_level <> 0`;
        const actions = offeredActions(
          eligibility.eligible ? eligibility.policyActions : [],
          snapshot,
          device.permittedActions,
        );
        // KIOSK-SECURITY §4.6 (review F21): a Person whose eligibility lapsed may still identify
        // to close an open session (clock out, end a break); nothing else is offered.
        if (!eligibility.eligible && actions.length === 0) {
          await this.fail(tx, ctx, now, pepper, hmac, personId, 'INELIGIBLE');
          return { kind: 'failed' as const };
        }
        // Batch 4.4 (4.4-Q3): the Person's own presence choices, only when PRESENCE is offered
        // (published state; today and yesterday; nothing about anyone else).
        const presenceChoices = actions.includes('PRESENCE')
          ? await presenceChoicesFor(tx, personId, now, today)
          : [];
        const token = randomSecret();
        const expiresAt = new Date(now.getTime() + KIOSK_INTERACTION_TTL_MS);
        // One interaction per kiosk: a new identification ends the previous one on this device.
        await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE device_id = ${ctx.deviceId}::uuid`;
        await tx.$executeRaw`
          INSERT INTO kiosk_interaction_tokens (token_hash, device_id, person_id, pin_version,
            credential_version, issued_at, expires_at, actions_remaining)
          VALUES (${token.hash}, ${ctx.deviceId}::uuid, ${personId}::uuid, ${identity.pin_version},
                  ${ctx.credentialVersion}, ${now}::timestamptz, ${expiresAt}::timestamptz,
                  ${KIOSK_INTERACTION_MAX_ACTIONS})`;
        await this.recordAttempt(tx, ctx, now, pepper, hmac, personId, 'SUCCESS');
        return {
          kind: 'ok' as const,
          response: {
            interactionToken: token.value,
            expiresAt: expiresAt.toISOString(),
            displayName: kioskDisplayName({
              legalGivenNames: identity.legal_given_names,
              legalFamilyName: identity.legal_family_name,
              preferredName: identity.preferred_name,
              ageProtected: identity.age_protected,
            }),
            state: snapshot.state,
            actions,
            presenceChoices,
          },
        };
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
    if (result.kind === 'throttled') {
      throw new AppException('KIOSK_THROTTLED', {
        detail: 'Too many attempts on this device. Please wait a few seconds.',
        headers: { 'Retry-After': String(Math.ceil(LOCKOUT.deviceThrottleSpacingMs / 1000)) },
      });
    }
    if (result.kind === 'failed') throw identificationFailed();
    return result.response;
  }

  /** `POST /kiosk/end-interaction`: ends the token early (idempotent; reveals nothing). */
  async endInteraction(ctx: DeviceContext, token: string | undefined): Promise<void> {
    const hash = token ? secretHash(token) : null;
    await this.prisma.$transaction(async (tx) => {
      await this.deviceAuth.lockDevice(tx, ctx, { allowSuspended: true });
      if (hash) {
        await tx.$executeRaw`
          DELETE FROM kiosk_interaction_tokens
          WHERE token_hash = ${hash} AND device_id = ${ctx.deviceId}::uuid`;
      }
    });
  }

  /**
   * The interaction-token check for the kiosk action routes (Batch 4.3 and 4.4 call this inside
   * their capture transaction, after the device lock and the idempotency replay lookup;
   * CONCURRENCY §5). Valid only on the device that obtained it, before expiry, with actions left,
   * while the device's credential version and the Person's PIN version are unchanged and the PIN
   * is not suspended. The token row is locked, so consumption is serialized.
   */
  async validateInteraction(
    tx: Tx,
    ctx: DeviceContext,
    token: string | undefined,
  ): Promise<ValidInteraction> {
    const hash = token ? secretHash(token) : null;
    if (!hash) throw interactionExpired();
    const now = this.clock.now();
    const rows = await tx.$queryRaw<{ person_id: string; actions_remaining: number }[]>`
      SELECT t.person_id, t.actions_remaining
      FROM kiosk_interaction_tokens t
      JOIN kiosk_devices d ON d.id = t.device_id
      JOIN attendance_identities i ON i.person_id = t.person_id
      WHERE t.token_hash = ${hash} AND t.device_id = ${ctx.deviceId}::uuid
        AND t.expires_at > ${now}::timestamptz AND t.actions_remaining > 0
        AND t.credential_version = d.credential_version AND d.status = 'ACTIVE'
        AND d.credential_version = ${ctx.credentialVersion}
        AND t.pin_version = i.pin_version AND i.suspended_at IS NULL
      FOR UPDATE OF t`;
    const row = rows[0];
    if (!row) throw interactionExpired();
    return { tokenHash: hash, personId: row.person_id, actionsRemaining: row.actions_remaining };
  }

  /**
   * Consume one action of a validated token, in the same transaction that records the action
   * (Batch 4.3/4.4). Exactly one decrement; a token with no action left is refused.
   */
  async consumeInteractionAction(tx: Tx, interaction: ValidInteraction): Promise<number> {
    const rows = await tx.$queryRaw<{ actions_remaining: number }[]>`
      UPDATE kiosk_interaction_tokens SET actions_remaining = actions_remaining - 1
      WHERE token_hash = ${interaction.tokenHash} AND actions_remaining > 0
      RETURNING actions_remaining`;
    if (!rows[0]) throw interactionExpired();
    return rows[0].actions_remaining;
  }

  private pepperFor(version: number | null): Pepper | null {
    if (version === null) return null;
    const { pepper, previousPeppers } = this.config.kiosk;
    if (pepper?.version === version) return pepper;
    return previousPeppers.find((p) => p.version === version) ?? null;
  }

  /** 20 failures in 10 minutes: at most one evaluated attempt per 10 seconds on this device. */
  private async throttled(tx: Tx, deviceId: string, now: Date): Promise<boolean> {
    const rows = await tx.$queryRaw<{ failures: bigint; last: Date | null }[]>`
      SELECT count(*) FILTER (WHERE outcome IN ${FAILURES}) AS failures,
             max(occurred_at) FILTER (WHERE outcome IN ${FAILURES} OR outcome = 'SUCCESS') AS last
      FROM kiosk_auth_attempts
      WHERE device_id = ${deviceId}::uuid
        AND occurred_at > ${new Date(now.getTime() - LOCKOUT.deviceThrottleWindowMs)}::timestamptz`;
    const failures = Number(rows[0]?.failures ?? 0);
    const last = rows[0]?.last ?? null;
    return (
      failures >= LOCKOUT.deviceThrottleFailures &&
      last !== null &&
      now.getTime() - last.getTime() < LOCKOUT.deviceThrottleSpacingMs
    );
  }

  private async recordAttempt(
    tx: Tx,
    ctx: DeviceContext,
    now: Date,
    pepper: Pepper | null,
    hmac: Buffer | null,
    personId: string | null,
    outcome: Outcome,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO kiosk_auth_attempts (id, occurred_at, device_id, person_id, number_hmac,
                                       pepper_version, outcome, source_ip)
      VALUES (${uuid7(now.getTime())}::uuid, ${now}::timestamptz, ${ctx.deviceId}::uuid,
              ${personId}::uuid, ${hmac}, ${pepper?.version ?? null},
              ${outcome}::kiosk_auth_outcome, ${ctx.sourceIp}::inet)`;
  }

  /** Any failed identification: the log row, then the device and organization limits. */
  private async fail(
    tx: Tx,
    ctx: DeviceContext,
    now: Date,
    pepper: Pepper,
    hmac: Buffer,
    personId: string | null,
    outcome: Outcome,
  ): Promise<void> {
    await this.recordAttempt(tx, ctx, now, pepper, hmac, personId, outcome);
    const rows = await tx.$queryRaw<{ device: bigint; org: bigint }[]>`
      SELECT count(*) FILTER (WHERE device_id = ${ctx.deviceId}::uuid
               AND occurred_at > ${new Date(now.getTime() - LOCKOUT.deviceThrottleWindowMs)}::timestamptz) AS device,
             count(*) AS org
      FROM kiosk_auth_attempts
      WHERE outcome IN ${FAILURES}
        AND occurred_at > ${new Date(now.getTime() - 3_600_000)}::timestamptz`;
    const device = Number(rows[0]?.device ?? 0);
    const org = Number(rows[0]?.org ?? 0);
    if (device >= LOCKOUT.deviceThrottleFailures) {
      await recordSecurityEvent(tx, {
        type: 'DEVICE_THROTTLED',
        at: now,
        deviceId: ctx.deviceId,
        details: { failures: device, windowMinutes: LOCKOUT.deviceThrottleWindowMs / 60_000 },
      });
    }
    if (org > LOCKOUT.organizationFailuresPerHour) {
      await recordSecurityEvent(tx, {
        type: 'ORGANIZATION_FAILURE_THRESHOLD',
        at: now,
        details: { failures: org, windowMinutes: 60 },
      });
    }
  }

  /** A wrong PIN: device-level and Person-wide accounting (review F15). */
  private async wrongPin(
    tx: Tx,
    ctx: DeviceContext,
    now: Date,
    pepper: Pepper,
    hmac: Buffer,
    identity: IdentityRow,
    previousConsecutive: number,
  ): Promise<void> {
    const personId = identity.person_id;
    await this.fail(tx, ctx, now, pepper, hmac, personId, 'WRONG_PIN');
    const consecutive = previousConsecutive + 1;
    if (consecutive >= LOCKOUT.deviceFailures) {
      // Escalation (§4.4a): earlier locks of this Person on this device in the window, counted
      // from the last PIN reset or unlock only (failure_epoch_at); neither a success nor a
      // Person-wide lock restarts it.
      const earlier = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM kiosk_security_events
        WHERE type = 'PERSON_DEVICE_LOCKED' AND person_id = ${personId}::uuid
          AND device_id = ${ctx.deviceId}::uuid
          AND occurred_at > ${new Date(now.getTime() - LOCKOUT.deviceLockWindowMs)}::timestamptz
          AND occurred_at >= ${identity.failure_epoch_at}::timestamptz`;
      const ms = deviceLockMs(Number(earlier[0]?.n ?? 0));
      await tx.$executeRaw`
        INSERT INTO kiosk_person_device_locks (person_id, device_id, consecutive_failures,
                                               locked_until, last_locked_at, updated_at)
        VALUES (${personId}::uuid, ${ctx.deviceId}::uuid, 0,
                ${new Date(now.getTime() + ms)}::timestamptz, ${now}::timestamptz,
                ${now}::timestamptz)
        ON CONFLICT (person_id, device_id) DO UPDATE SET consecutive_failures = 0,
          locked_until = EXCLUDED.locked_until, last_locked_at = EXCLUDED.last_locked_at,
          updated_at = EXCLUDED.updated_at`;
      await recordSecurityEvent(tx, {
        type: 'PERSON_DEVICE_LOCKED',
        at: now,
        personId,
        deviceId: ctx.deviceId,
        details: { minutes: ms / 60_000 },
      });
      const locks = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM kiosk_security_events
        WHERE type = 'PERSON_DEVICE_LOCKED' AND person_id = ${personId}::uuid
          AND occurred_at > ${new Date(now.getTime() - 86_400_000)}::timestamptz`;
      if (Number(locks[0]?.n ?? 0) >= LOCKOUT.repeatedDeviceLocks) {
        await recordSecurityEvent(tx, {
          type: 'PERSON_REPEATED_DEVICE_LOCKS',
          at: now,
          personId,
          details: { deviceLocksToday: Number(locks[0]?.n ?? 0) },
        });
      }
    } else {
      await tx.$executeRaw`
        INSERT INTO kiosk_person_device_locks (person_id, device_id, consecutive_failures, updated_at)
        VALUES (${personId}::uuid, ${ctx.deviceId}::uuid, ${consecutive}, ${now}::timestamptz)
        ON CONFLICT (person_id, device_id) DO UPDATE
          SET consecutive_failures = EXCLUDED.consecutive_failures, updated_at = EXCLUDED.updated_at`;
    }
    // Person-wide: 10 wrong PINs within 24 h on at least 3 devices, counted since the last PIN
    // reset or unlock, the last successful identification and the end of the last Person-wide
    // lock (no wrong PIN is counted during a lock: those attempts are refused as LOCKED_PERSON).
    const lastSuccess = await tx.$queryRaw<{ at: Date | null }[]>`
      SELECT max(occurred_at) AS at FROM kiosk_auth_attempts
      WHERE person_id = ${personId}::uuid AND outcome = 'SUCCESS'
        AND occurred_at > ${new Date(now.getTime() - LOCKOUT.personWindowMs)}::timestamptz`;
    const since = new Date(
      Math.max(
        now.getTime() - LOCKOUT.personWindowMs,
        identity.failure_epoch_at.getTime(),
        lastSuccess[0]?.at?.getTime() ?? 0,
        identity.locked_until?.getTime() ?? 0,
      ),
    );
    const totals = await tx.$queryRaw<{ n: bigint; devices: bigint }[]>`
      SELECT count(*) AS n, count(DISTINCT device_id) AS devices
      FROM kiosk_auth_attempts
      WHERE person_id = ${personId}::uuid AND outcome = 'WRONG_PIN'
        AND occurred_at > ${since}::timestamptz`;
    const n = Number(totals[0]?.n ?? 0);
    const devices = Number(totals[0]?.devices ?? 0);
    let lockedUntil: Date | null = null;
    if (n >= LOCKOUT.personFailures && devices >= LOCKOUT.personDistinctDevices) {
      const ms = Math.min(
        LOCKOUT.personMaxLockMs,
        LOCKOUT.personBaseLockMs * 2 ** identity.lock_level,
      );
      lockedUntil = new Date(now.getTime() + ms);
      await tx.$executeRaw`
        UPDATE attendance_identities SET
          locked_until = ${lockedUntil}::timestamptz,
          lock_level = LEAST(lock_level + 1, 10), updated_at = ${now}::timestamptz
        WHERE person_id = ${personId}::uuid`;
      await recordSecurityEvent(tx, {
        type: 'PERSON_LOCKED',
        at: now,
        personId,
        details: { minutes: ms / 60_000, devices, failures: n },
      });
    }
    // §4.4a cumulative limit, independent of devices, networks and successes: bounds online
    // guessing of a short PIN however the attempts are spread, and announces slow guessing early.
    const windowSince = new Date(
      Math.max(now.getTime() - LOCKOUT.cumulativeWindowMs, identity.failure_epoch_at.getTime()),
    );
    const cumulative = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM kiosk_auth_attempts
      WHERE person_id = ${personId}::uuid AND outcome = 'WRONG_PIN'
        AND occurred_at >= ${windowSince}::timestamptz`;
    const cumulativeN = Number(cumulative[0]?.n ?? 0);
    // One repeated-attempts notice per Person per day: a second device lock at the same failure
    // has already raised one.
    const alreadyNoticed =
      cumulativeN === LOCKOUT.cumulativeNoticeFailures &&
      Number(
        (
          await tx.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM kiosk_security_events
            WHERE type = 'PERSON_REPEATED_DEVICE_LOCKS' AND person_id = ${personId}::uuid
              AND occurred_at > ${new Date(now.getTime() - 86_400_000)}::timestamptz`
        )[0]?.n ?? 0,
      ) > 0;
    if (cumulativeN === LOCKOUT.cumulativeNoticeFailures && !alreadyNoticed) {
      await recordSecurityEvent(tx, {
        type: 'PERSON_REPEATED_DEVICE_LOCKS',
        at: now,
        personId,
        details: {
          wrongPins: cumulativeN,
          windowDays: LOCKOUT.cumulativeWindowMs / 86_400_000,
        },
      });
    }
    if (cumulativeN >= LOCKOUT.cumulativeFailures) {
      const until = new Date(now.getTime() + LOCKOUT.cumulativeLockMs);
      if (!lockedUntil || lockedUntil < until) {
        await tx.$executeRaw`
          UPDATE attendance_identities SET locked_until = ${until}::timestamptz,
            updated_at = ${now}::timestamptz
          WHERE person_id = ${personId}::uuid`;
        await recordSecurityEvent(tx, {
          type: 'PERSON_LOCKED',
          at: now,
          personId,
          details: {
            cumulativeLimit: true,
            failures: cumulativeN,
            windowDays: LOCKOUT.cumulativeWindowMs / 86_400_000,
            untilAdministratorUnlock: true,
          },
        });
      }
    }
  }
}

/** §4.4a: 15 min, 30 min, 1 h, 2 h, … doubling per earlier lock, at most 24 h. */
export function deviceLockMs(earlierLocks: number): number {
  return Math.min(LOCKOUT.deviceMaxLockMs, LOCKOUT.deviceLockMs * 2 ** Math.min(earlierLocks, 20));
}

/** The organization-local date (age protection is decided per local date). */
export async function organizationToday(tx: Tx, now: Date): Promise<string> {
  const org = await tx.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return localDate(now, org[0]?.tz ?? 'America/Toronto');
}
